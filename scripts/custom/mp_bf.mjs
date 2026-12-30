// Multi-process bruteforce v2 para o WR do KJSAGE (inputs/wr_kjsage.replay, 9967 frames).
//
// Por que este e "melhor" que scripts/custom/bf.mjs / tm_bf.mjs / bf_fix.mjs:
//  1. PARALELISMO: orquestrador + N workers (child_process.fork), cada um com sua
//     própria instância WASM. bf.mjs media ~2.2 evals/s em 1 processo; aqui ~Nx.
//  2. CADEIA DE SNAPSHOTS BARATA: em vez de N snapshots cheios (23 MB cada), cada
//     worker guarda snap0 (heap completo em frame 0) + um delta esparso por
//     fronteira de SNAP frames (diff vs snap0, ~100 KB). Restaurar qualquer
//     fronteira = restore(snap0) + aplicar as palavras do delta (~2 ms, bit-exato).
//  3. MUTAÇÕES ESTRUTURADAS: além do shift de toggle isolado do bf.mjs (que quebra a
//     linha a 350 km/h), existem cluster-shift (desloca todos os toques num raio R —
//     preserva a forma da linha), pair-shift/pair-resize (press+release),
//     inserção/remoção de pulsos e patches de pedal (coast/brake tap).
//  4. BUSCA EM SEGMENTOS ENCADEADOS COM LINHA DE TRABALHO: a volta é dividida em
//     segmentos por progresso na rota (route_wr.json). Otimiza-se segmento a
//     segmento (beam); o vencedor é spliceado numa "linha de trabalho" (downstream
//     deslocado em Δt). Splices que fecham volta — mesmo mais lentos que o best —
//     são adotados e os segmentos seguintes são re-otimizados a partir do novo
//     estado (assim ganhos de segmento se compõem, como no BF encadeado que foi
//     de 15.642s → 12.585s no LOG.md). Só vira best com verificação do zero.
//  5. COORDINATE DESCENT MULTI-ESCALA: varredura determinística de cada toggle com
//     deltas ±1..±64 ms (o BF aleatório quase nunca acertava os ±1–16 ms que valem).
//  6. ES DE RESÍDUOS: (1+λ) evolution strategy sobre shifts contínuos por toggle.
//  7. REJEIÇÃO PRECOCE: stuck (|v|<2 por 640 ticks), off-route (>max-route-dist da
//     rota) e stall (sem progresso na rota por 1500 frames) abortam candidatos cedo.
//  8. VERIFICAÇÃO DO ZERO: todo ganho é re-simulado de frame 0 (sem savestate) antes
//     de ser escrito — regra do repo (LOG.md).
//
// Uso:
//   node scripts/custom/mp_bf.mjs --seconds 900 --procs 7 --rng 42
//   node scripts/custom/mp_bf.mjs --analyze            # só analisa o seed e sai
//
// Saída (estilo TMInterface): <out>/best.replay, best.json, result.txt, progress.log
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PolyTrackSim, parseCarState } from "../../sim/engine.mjs";
import { ReplayRecorder } from "../../sim/replay.mjs";

const __filename = fileURLToPath(import.meta.url);
const REPO = path.resolve(".");
const ASSET_DIR = path.join(REPO, "vendor/polytrack/0.6.3");

const argOf = (name, dflt = null) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : dflt;
};
const hasFlag = (name) => process.argv.includes(`--${name}`);

const CHANNELS = ["up", "right", "down", "left"];
const ALL_CH = CHANNELS.concat(["reset"]);

// ------------------------------------------------------------------ helpers
function normalizeToggles(t) {
  const out = {};
  for (const k of ALL_CH) {
    const arr = Array.isArray(t[k]) ? t[k].map((v) => Math.max(0, Math.round(v))) : [];
    arr.sort((a, b) => a - b);
    const cleaned = [];
    for (const f of arr) {
      if (cleaned.length > 0 && cleaned[cleaned.length - 1] === f) cleaned.pop();
      else cleaned.push(f);
    }
    out[k] = cleaned;
  }
  return out;
}
const cloneToggles = (t) => {
  const o = {};
  for (const k of ALL_CH) o[k] = [...(t[k] || [])];
  return o;
};
function serializeToggles(toggles) {
  const r = new ReplayRecorder();
  for (const k of ALL_CH) r.toggles[k] = [...(toggles[k] || [])];
  return r.serialize();
}
// Primeiro frame em que os controles de dois replays podem divergir.
function earliestChange(a, b) {
  let m = Infinity;
  for (const ch of ALL_CH) {
    const A = a[ch] || [], B = b[ch] || [];
    const n = Math.min(A.length, B.length);
    let i = 0;
    while (i < n && A[i] === B[i]) i++;
    if (i < n) m = Math.min(m, A[i], B[i]);
    else if (A.length !== B.length) {
      const v = i < A.length ? A[i] : B[i];
      if (v !== undefined) m = Math.min(m, v);
    }
  }
  return m;
}
// Estado do canal (0/1) no frame t: contagem de toques <= t, mod 2.
const channelState = (arr, t) => {
  let lo = 0, hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] <= t) lo = mid + 1; else hi = mid;
  }
  return lo & 1;
};

// ------------------------------------------------------------------ worker
if (process.env.MP_BF_WORKER === "1") {
  const cfg = JSON.parse(process.env.MP_BF_CFG);
  const sim = await PolyTrackSim.create(cfg.assetDir);
  const track = sim.loadTrackFile(cfg.trackPath);
  const carId = sim.createCar(track);
  const updateCarModel = sim.mod._updateCarModel; // export direto: sem marshaling ccall/tick
  const route = cfg.routePath ? JSON.parse(fs.readFileSync(cfg.routePath, "utf8")) : null;
  const routePts = route ? route.points : null;
  const routeCum = route ? route.cumLen : null;

  let dv = new DataView(sim.mod.HEAPU8.buffer);
  const refreshDV = () => {
    if (sim.mod.HEAPU8.buffer !== dv.buffer) dv = new DataView(sim.mod.HEAPU8.buffer);
  };

  function projectRoute(x, y, z, hint = -1) {
    // janela local ao redor do ultimo indice (progresso e quase monotonico);
    // fallback p/ busca completa se o melhor cair na borda ou longe da rota.
    let lo = 0, hi = routePts.length;
    if (hint >= 0) { lo = Math.max(0, hint - 40); hi = Math.min(routePts.length, hint + 160); }
    let best = lo, bd2 = Infinity;
    for (let i = lo; i < hi; i++) {
      const p = routePts[i];
      const d2 = (p[0] - x) ** 2 + (p[1] - y) ** 2 + (p[2] - z) ** 2;
      if (d2 < bd2) { bd2 = d2; best = i; }
    }
    if (hint >= 0 && (best === lo || best === hi - 1 || bd2 > 2500)) {
      lo = 0; hi = routePts.length; best = 0; bd2 = Infinity;
      for (let i = 0; i < hi; i++) {
        const p = routePts[i];
        const d2 = (p[0] - x) ** 2 + (p[1] - y) ** 2 + (p[2] - z) ** 2;
        if (d2 < bd2) { bd2 = d2; best = i; }
      }
    }
    return { prog: routeCum[best], dist: Math.sqrt(bd2), idx: best };
  }
  const routeTotal = routeCum ? routeCum[routeCum.length - 1] : 0;
  // curva de ritmo do seed/best (frame->prog), enviada pelo orquestrador
  let paceCurve = null; // {frames:[], progs:[]}
  function paceProgAt(f) {
    const { frames, progs } = paceCurve;
    if (f <= frames[0]) return progs[0];
    let lo = 0, hi = frames.length - 1;
    if (f >= frames[hi]) return progs[hi];
    while (hi - lo > 1) { const mid = (lo + hi) >>> 1; if (frames[mid] <= f) lo = mid; else hi = mid; }
    const t = (f - frames[lo]) / Math.max(1, frames[hi] - frames[lo]);
    return progs[lo] + t * (progs[hi] - progs[lo]);
  }

  // ---- cadeias de snapshots: snap0 compartilhado + deltas esparos por cadeia ----
  // snap0 = heap em frame 0 (independe dos toggles). Cada cadeia guarda só os
  // deltas por fronteira (diff vs snap0). Cadeias nomeadas: "best" e "line".
  let snap0 = null;
  const chains = Object.create(null); // name -> { finishFrames, deltas }

  function ensureSnap0() {
    if (!snap0) {
      sim.resetCar(carId);
      refreshDV();
      snap0 = sim.snapshot();
    }
  }

  function buildChain(name, toggles, snapInterval) {
    ensureSnap0();
    sim.restore(snap0);
    refreshDV();
    const deltas = new Map();
    const ptr = sim.stateBufPtr;
    const events = [];
    for (const ch of ALL_CH) for (const fr of toggles[ch] || []) events.push(fr);
    events.sort((a, b) => a - b);
    const limit = 60000;
    let ei = 0, f = 0, finishFrames = null;
    while (f < limit) {
      const bnd = (Math.floor(f / snapInterval) + 1) * snapInterval;
      const ctrl = ReplayRecorder.getControlsAtFrame(toggles, f);
      let next = ei < events.length ? events[ei] : limit;
      if (next > limit) next = limit;
      if (bnd < next) next = bnd; // para na fronteira para capturar o delta
      const steps = next - f;
      for (let s = 0; s < steps; s++) {
        updateCarModel(carId, ctrl.up ? 1 : 0, ctrl.right ? 1 : 0, ctrl.down ? 1 : 0, ctrl.left ? 1 : 0, ctrl.reset ? 1 : 0, ptr);
        f++;
        refreshDV();
        if (sim.mod.HEAPU8[ptr + 11] & 2) {
          finishFrames = sim.mod.HEAPU8[ptr + 12] | (sim.mod.HEAPU8[ptr + 13] << 8) | (sim.mod.HEAPU8[ptr + 14] << 16);
          break;
        }
      }
      if (finishFrames !== null) break;
      if (f > 0 && f % snapInterval === 0) deltas.set(f, sim.snapshotDelta(snap0));
      while (ei < events.length && events[ei] <= f) ei++;
    }
    chains[name] = { finishFrames, deltas };
    return finishFrames;
  }

  const chainLastBoundary = (name) => {
    const chain = chains[name];
    let m = 0;
    if (chain) for (const k of chain.deltas.keys()) if (k > m) m = k;
    return m;
  };

  function restoreBoundary(name, k) {
    sim.restore(snap0);
    const chain = chains[name];
    const d = chain ? chain.deltas.get(k) : undefined;
    if (!d) return;
    refreshDV();
    const heap = sim.mod.HEAPU8;
    const cur = new Uint32Array(heap.buffer, heap.byteOffset, heap.byteLength >>> 2);
    const { indices, values } = d;
    for (let i = 0; i < indices.length; i++) cur[indices[i]] = values[i];
  }

  // ---- simulação com rejeição precoce ----
  // opt: { targetProg, checkRoute, routeEvery, maxRouteDist, sampleEvery }
  function simulate(toggles, startFrame, limitFrame, opt = {}) {
    const ptr = sim.stateBufPtr;
    const events = [];
    for (const ch of ALL_CH) {
      for (const fr of toggles[ch] || []) if (fr > startFrame && fr < limitFrame) events.push(fr);
    }
    events.sort((a, b) => a - b);
    let ei = 0, f = startFrame;
    let maxImp = 0, lowSpeedRun = 0, impSinceSample = 0;
    let lastProgF = startFrame, bestProg = -1, routeHint = -1;
    const useRoute = opt.checkRoute && routePts;
    const routeEvery = opt.routeEvery ?? 200;
    const samples = opt.sampleEvery ? [] : null;
    const withSamples = (r) => (samples ? { ...r, samples } : r);
    const maxRouteDist = opt.maxRouteDist ?? 40;

    while (f < limitFrame) {
      const ctrl = ReplayRecorder.getControlsAtFrame(toggles, f);
      let next = ei < events.length ? events[ei] : limitFrame;
      if (next > limitFrame) next = limitFrame;
      const steps = next - f;
      for (let s = 0; s < steps; s++) {
        updateCarModel(carId, ctrl.up ? 1 : 0, ctrl.right ? 1 : 0, ctrl.down ? 1 : 0, ctrl.left ? 1 : 0, ctrl.reset ? 1 : 0, ptr);
        f++;
        refreshDV();
        const heap = sim.mod.HEAPU8;
        const flags = heap[ptr + 11];
        if (flags & 2) {
          const ff = heap[ptr + 12] | (heap[ptr + 13] << 8) | (heap[ptr + 14] << 16);
          const stf = parseCarState(new Uint8Array(heap.buffer, ptr, 227));
          return withSamples({ finished: true, finishFrames: ff, frame: f, maxImp, dead: null, speedKmh: stf.speedKmh });
        }
        const numImp = heap[ptr + 42];
        if (numImp > 0) {
          for (let k = 0; k < numImp; k++) {
            const v = dv.getFloat32(ptr + 43 + k * 4, true);
            if (v > maxImp) maxImp = v;
            if (v > impSinceSample) impSinceSample = v;
          }
        }
        if ((f & 31) === 0) {
          const sp = dv.getFloat32(ptr + 7, true);
          if (Math.abs(sp) < 2) lowSpeedRun++; else lowSpeedRun = 0;
          if (lowSpeedRun >= 20 && f > 2600) {
            return withSamples({ finished: false, finishFrames: null, frame: f, maxImp, dead: "stuck" });
          }
        }
        if (useRoute && f > 2000 && f % routeEvery === 0) {
          const x = dv.getFloat32(ptr + 14, true);
          const y = dv.getFloat32(ptr + 18, true);
          const z = dv.getFloat32(ptr + 22, true);
          const pr = projectRoute(x, y, z, routeHint);
          routeHint = pr.idx;
          if (pr.dist > maxRouteDist) {
            return withSamples({ finished: false, finishFrames: null, frame: f, maxImp, dead: "offroute", dist: pr.dist });
          }
          // Cortes de ritmo (2026-12-29, agressivos calibrados — nunca cortam
          // vencedor): seed Frigid Tombs media 65,6 m/s, restante ~72-85 m/s,
          // ganhos observados por rodada sao de ms (deficit de vencedor ~0).
          // a) velocidade media necessaria > 88 m/s (margem 25m): acima de
          //    qualquer trecho sustentado do seed;
          // b) deficit vs curva do seed > 15m + 5 m/s * tempo restante:
          //    recuperar exige >5 m/s sustentado sobre o seed (~7% mais
          //    rapido) — mutacao local nunca fez isso; margem antiga era
          //    60m + 20 m/s (ex. aos 10s: 281m -> 70m; aos 18s: 121m -> 30m).
          // So fases de volta inteira (sem targetProg); segmento/splice e
          // verify nao sao cortados por (b).
          {
            const remainSec = (limitFrame - f) / 1000;
            const target = opt.targetProg !== undefined ? opt.targetProg : routeTotal;
            if (remainSec > 0 && (target - pr.prog - 25) / remainSec > 88) {
              return withSamples({ finished: false, finishFrames: null, frame: f, maxImp, dead: "pace", prog: pr.prog });
            }
            if (paceCurve && opt.targetProg === undefined && f > 2000) {
              const deficit = paceProgAt(f) - pr.prog;
              if (deficit > 15 + 5 * remainSec) {
                return withSamples({ finished: false, finishFrames: null, frame: f, maxImp, dead: "pace", prog: pr.prog });
              }
            }
          }
          if (pr.prog > bestProg + 0.5) { bestProg = pr.prog; lastProgF = f; }
          else if (f - lastProgF > 1500 && f > 2600) {
            return withSamples({ finished: false, finishFrames: null, frame: f, maxImp, dead: "stalled", prog: bestProg });
          }
          if (opt.targetProg !== undefined && pr.prog >= opt.targetProg) {
            const st = parseCarState(new Uint8Array(heap.buffer, ptr, 227));
            return withSamples({
              finished: false, finishFrames: null, frame: f, maxImp, dead: null,
              reached: true, arrivalFrame: f, speedKmh: st.speedKmh, prog: pr.prog,
            });
          }
        }
        if (samples && f % opt.sampleEvery === 0) {
          const st = parseCarState(new Uint8Array(heap.buffer, ptr, 227));
          let pr = { prog: -1, dist: -1 };
          if (routePts) { pr = projectRoute(st.position.x, st.position.y, st.position.z, routeHint); routeHint = pr.idx; }
          samples.push({ f, sp: st.speedKmh, x: st.position.x, y: st.position.y, z: st.position.z, prog: pr.prog, dist: pr.dist, imp: impSinceSample });
          impSinceSample = 0;
        }
      }
      while (ei < events.length && events[ei] <= f) ei++;
    }
    return withSamples({ finished: false, finishFrames: null, frame: f, maxImp, dead: "timeout" });
  }

  process.on("message", (msg) => {
    try {
      if (msg.type === "chain") {
        const ff = buildChain(msg.name || "best", msg.toggles, msg.snap);
        process.send({ type: "res", id: msg.id, ok: true, finishFrames: ff });
      } else if (msg.type === "eval") {
        if (msg.pace) paceCurve = msg.pace;
        const results = [];
        for (const cand of msg.cands) {
          const cname = cand.chain || "best";
          if (!chains[cname]) {
            results.push({ finished: false, dead: "nochain", chain: cname });
            continue;
          }
          const rb = Math.min(cand.rewindFrame, chainLastBoundary(cname));
          restoreBoundary(cname, rb);
          results.push(
            simulate(cand.toggles, rb, cand.horizon, {
              checkRoute: true,
              targetProg: cand.targetProg,
              routeEvery: cand.targetProg !== undefined ? 50 : 100,
              maxRouteDist: msg.maxRouteDist,
            })
          );
        }
        process.send({ type: "res", id: msg.id, results });
      } else if (msg.type === "verify") {
        sim.resetCar(carId);
        refreshDV();
        const r = simulate(msg.toggles, 0, msg.maxFrames, {});
        process.send({ type: "res", id: msg.id, result: r });
      } else if (msg.type === "analyze") {
        sim.resetCar(carId);
        refreshDV();
        const r = simulate(msg.toggles, 0, msg.maxFrames, { sampleEvery: 50, checkRoute: true, routeEvery: 100 });
        process.send({ type: "res", id: msg.id, result: r });
      } else if (msg.type === "exit") {
        sim.dispose();
        process.exit(0);
      }
    } catch (err) {
      process.send({ type: "res", id: msg.id, error: String((err && err.stack) || err) });
    }
  });
} else {
  // ------------------------------------------------------------ orquestrador
  const SEED_PATH = path.resolve(argOf("seed", path.join(REPO, "inputs/wr_kjsage.replay")));
  const TRACK_PATH = path.resolve(argOf("track", path.join(ASSET_DIR, "tracks/custom/twisty_turny_ii.track")));
  const ROUTE_PATH = path.resolve(argOf("route", path.join(REPO, "route_wr.json")));
  const SECONDS = Number(argOf("seconds", 900));
  const N_PROCS = Math.max(1, Number(argOf("procs", Math.min(7, os.cpus().length - 1))));
  const RNG_SEED = Number(argOf("rng", 42));
  const OUT_DIR = path.resolve(argOf("out", path.join(REPO, "runs/mp_bf_kjsage")));
  const SNAP = Math.max(100, Number(argOf("snap", 1000)));
  const PHASES = String(argOf("phases", "1,2,3,4")).split(",").map((s) => s.trim());
  const PHASE_FRAC = String(argOf("phase-frac", "0.30,0.35,0.25,0.10")).split(",").map(Number);
  const MAX_ROUTE_DIST = Number(argOf("max-route-dist", 40));
  // --win-after N: restringe TODAS as mutações a toques >= N (ex.: otimizar só
  // o trecho após uma espera forçada da pista). Padrão 0 = sem restrição.
  const MUT_MIN_FRAME = Number(argOf("win-after", 0));
  const ES_LAMBDA = Math.max(4, Number(argOf("es-lambda", 14)));
  const ES_SIGMA0 = Number(argOf("es-sigma0", 16));
  const ANALYZE_ONLY = hasFlag("analyze");

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const PROGRESS_PATH = path.join(OUT_DIR, "progress.log");
  fs.writeFileSync(PROGRESS_PATH, "");
  function log(...args) {
    const line = args.join(" ");
    console.log(line);
    fs.appendFileSync(PROGRESS_PATH, line + "\n");
  }
  const logJSON = (obj) => log(JSON.stringify(obj));

  // RNG determinístico (mesmo padrão dos scripts do repo)
  let rngState = RNG_SEED >>> 0;
  const rnd = () => {
    rngState |= 0; rngState = (rngState + 0x6D2B79F5) | 0;
    let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const gauss = () => {
    let u = 0, v = 0;
    while (u === 0) u = rnd();
    while (v === 0) v = rnd();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };

  // ---- workers ----
  const workerCfg = JSON.stringify({ assetDir: ASSET_DIR, trackPath: TRACK_PATH, routePath: ROUTE_PATH });
  const workers = [];
  for (let i = 0; i < N_PROCS; i++) {
    workers.push(fork(__filename, [], { env: { ...process.env, MP_BF_WORKER: "1", MP_BF_CFG: workerCfg } }));
  }
  let msgId = 0;
  const pending = new Map();
  for (const w of workers) {
    w.on("message", (m) => {
      const p = pending.get(m.id);
      if (p) { pending.delete(m.id); p.resolve(m); }
    });
    w.on("error", (err) => log(`WORKER ERROR: ${err}`));
  }
  const rpc = (w, msg) => new Promise((resolve) => {
    const id = ++msgId;
    msg.id = id;
    pending.set(id, { resolve });
    w.send(msg);
  });
  const rpcAll = async (msgFn) => {
    const rs = await Promise.all(workers.map((w) => rpc(w, msgFn())));
    for (const r of rs) if (r.error) throw new Error(r.error);
    return rs;
  };

  // ---- estado global ----
  let best = null;          // toggles do melhor replay completo
  let bestFinish = Infinity;
  let maxFrameCap = 60000;
  let seedSamples = null;   // trajetória analisada do best atual
  let segBounds = null;     // frames das fronteiras de segmento no best atual
  let segTargets = null;    // progresso na rota nas fronteiras
  let totalEvals = 0;
  let evalsWindow = 0;
  let lastRateT = Date.now();
  let ratePerSec = 0;
  let segBoundsStale = true;

  const tStart = Date.now();
  const globalDeadline = tStart + SECONDS * 1000;
  const timeLeft = () => globalDeadline - Date.now();

  function writeResult(extra = {}) {
    const replayStr = serializeToggles(best);
    fs.writeFileSync(path.join(OUT_DIR, "best.replay"), replayStr);
    fs.writeFileSync(path.join(OUT_DIR, "best.json"), JSON.stringify({
      finish_frames: bestFinish,
      finish_sec: bestFinish / 1000,
      toggles_1ms: best,
      replay: replayStr,
      source: `mp_bf.mjs multi-process BF v2 seeded from ${path.basename(SEED_PATH)}`,
      ...extra,
    }, null, 1));
    const lines = [`finish_frames=${bestFinish} finish_sec=${(bestFinish / 1000).toFixed(3)}`];
    for (const ch of ALL_CH) lines.push(`${ch}: ${(best[ch] || []).join(",")}`);
    fs.writeFileSync(path.join(OUT_DIR, "result.txt"), lines.join("\n") + "\n");
  }

  // ---- avaliação em lote (resultados mapeados de volta ao job original) ----
  async function evalBatch(jobs) {
    if (!jobs.length) return [];
    const chunks = Array.from({ length: N_PROCS }, () => []);
    jobs.forEach((_, idx) => chunks[idx % N_PROCS].push(idx));
    const out = new Array(jobs.length);
    const rs = await Promise.all(
      workers.map((w, wi) =>
        chunks[wi].length
          ? rpc(w, { type: "eval", cands: chunks[wi].map((i) => jobs[i]), maxRouteDist: MAX_ROUTE_DIST,
              pace: seedSamples && seedSamples.length > 2
                ? { frames: seedSamples.map((x) => x.f), progs: seedSamples.map((x) => x.prog) }
                : null })
          : Promise.resolve({ results: [] })
      )
    );
    rs.forEach((r, wi) => {
      chunks[wi].forEach((jobIdx, k) => { out[jobIdx] = r.results ? r.results[k] : undefined; });
    });
    totalEvals += jobs.length;
    evalsWindow += jobs.length;
    const now = Date.now();
    if (now - lastRateT > 5000) {
      ratePerSec = evalsWindow / ((now - lastRateT) / 1000);
      evalsWindow = 0;
      lastRateT = now;
    }
    return out;
  }

  // Job de volta inteira: rewind na fronteira <= primeiro toque alterado (vs base).
  // Retorna null quando a 1ª mudança é >= bestFinish e o alvo é a chegada
  // (nunca pode melhorar o best).
  function jobFor(cand, horizon, targetProg, base = best, chain = "best") {
    const ec = earliestChange(cand, base);
    if (targetProg === undefined && ec >= bestFinish) return null;
    const rewindFrame = ec === Infinity ? 0 : Math.max(0, Math.floor(ec / SNAP) * SNAP);
    return { toggles: cand, rewindFrame, horizon, targetProg, chain };
  }

  // ---- mutações estruturadas ----
  function sampleDelta(maxDiff) {
    const mag = Math.max(1, Math.round(maxDiff * Math.pow(rnd(), 1.8)));
    return rnd() < 0.5 ? -mag : mag;
  }
  const inWin = (f, w0, w1) => f >= w0 && f <= w1;

  function mutate(src, w0, w1, maxDiff) {
    const c = cloneToggles(src);
    const cap = maxFrameCap;
    const op = rnd();
    // --win-after: nada muta/insere/exclui antes de MUT_MIN_FRAME
    if (MUT_MIN_FRAME > 0) {
      w0 = Math.max(w0, MUT_MIN_FRAME);
      if (w1 <= w0) return null;
    }

    const winToggles = [];
    for (const ch of CHANNELS) {
      (c[ch] || []).forEach((f, j) => { if (inWin(f, w0, w1)) winToggles.push([ch, j, f]); });
    }
    if (!winToggles.length) return null;

    if (op < 0.28) {
      // 1) shift de toggle isolado
      const [ch, j, f] = pick(winToggles);
      const lo = j > 0 ? c[ch][j - 1] + 1 : 0;
      const hi = j < c[ch].length - 1 ? c[ch][j + 1] - 1 : cap;
      const nf = Math.max(lo, Math.min(hi, f + sampleDelta(maxDiff)));
      if (nf === f) return null;
      c[ch][j] = nf;
    } else if (op < 0.42) {
      // 2) pair-shift: press+release juntos (preserva duração do pulso)
      const pairs = winToggles.filter(([ch, j]) => j % 2 === 0 && j + 1 < c[ch].length);
      if (!pairs.length) return null;
      const [ch, j] = pick(pairs);
      const d = sampleDelta(maxDiff);
      const n0 = c[ch][j] + d, n1 = c[ch][j + 1] + d;
      if (n0 < 0 || n1 > cap || n1 <= n0) return null;
      c[ch][j] = n0; c[ch][j + 1] = n1;
    } else if (op < 0.52) {
      // 3) pair-resize: bordas do pulso independentes
      const pairs = winToggles.filter(([ch, j]) => j % 2 === 0 && j + 1 < c[ch].length);
      if (!pairs.length) return null;
      const [ch, j] = pick(pairs);
      const n0 = c[ch][j] + sampleDelta(maxDiff);
      const n1 = c[ch][j + 1] + sampleDelta(maxDiff);
      if (n0 < 0 || n1 > cap || n1 <= n0) return null;
      c[ch][j] = n0; c[ch][j + 1] = n1;
    } else if (op < 0.68) {
      // 4) cluster-shift: todos os toques num raio R do anchor deslocam juntos
      const anchor = pick(winToggles)[2];
      const R = 150 + Math.floor(rnd() * 650);
      const d = sampleDelta(maxDiff);
      let touched = false;
      for (const ch of CHANNELS) {
        c[ch] = c[ch].map((f) => {
          if (Math.abs(f - anchor) <= R && inWin(f, w0 - R, w1 + R)) {
            const nf = Math.max(0, Math.min(cap, f + d));
            if (nf !== f) touched = true;
            return nf;
          }
          return f;
        });
      }
      if (!touched) return null;
    } else if (op < 0.82) {
      // 5) inserir pulso (canal enviesado: mais steer/brake que gás)
      const chWeights = { up: 0.12, down: 0.2, left: 0.34, right: 0.34 };
      let r = rnd(), ch = "left";
      for (const [k2, wgt] of Object.entries(chWeights)) { r -= wgt; if (r <= 0) { ch = k2; break; } }
      const f0 = Math.max(0, Math.min(cap - 10, w0 + Math.floor(rnd() * Math.max(1, w1 - w0))));
      const dur = pick([10, 20, 40, 80, 150, 300]);
      const f1 = Math.min(cap, f0 + dur);
      if (f1 <= f0 || c[ch].includes(f0) || c[ch].includes(f1)) return null;
      c[ch].push(f0, f1);
      c[ch].sort((a, b) => a - b);
    } else if (op < 0.92) {
      // 6) deletar pulso curto
      const delPairs = [];
      for (const ch of CHANNELS) {
        const arr = c[ch];
        for (let j = 0; j + 1 < arr.length; j += 2) {
          if (arr[j] >= w0 && arr[j + 1] <= w1 && arr[j + 1] - arr[j] < 500) delPairs.push([ch, j]);
        }
      }
      if (!delPairs.length) return null;
      const [ch, j] = pick(delPairs);
      c[ch].splice(j, 2);
    } else {
      // 7) pedal patch: coast (solta up) ou brake tap dentro da janela
      const ch = rnd() < 0.5 ? "up" : "down";
      const f0 = Math.max(0, Math.min(cap - 10, w0 + Math.floor(rnd() * Math.max(1, w1 - w0))));
      const dur = pick([30, 60, 120, 250]);
      const f1 = Math.min(cap, f0 + dur);
      if (f1 <= f0 || c[ch].includes(f0) || c[ch].includes(f1)) return null;
      c[ch].push(f0, f1);
      c[ch].sort((a, b) => a - b);
    }
    return normalizeToggles(c);
  }

  // ---- fase 0: análise da trajetória ----
  async function analyzeCurrent() {
    const r = await rpc(workers[0], { type: "analyze", toggles: best, maxFrames: bestFinish + 500 });
    if (r.error) throw new Error(r.error);
    return r.result;
  }

  function frameAtProg(prog) {
    const s = seedSamples;
    if (!s || !s.length) return null;
    for (let i = 1; i < s.length; i++) {
      if (s[i].prog >= prog) {
        const t = (prog - s[i - 1].prog) / Math.max(1e-6, s[i].prog - s[i - 1].prog);
        return Math.round(s[i - 1].f + t * (s[i].f - s[i - 1].f));
      }
    }
    return s[s.length - 1].f;
  }
  function progAtFrame(f) {
    const s = seedSamples;
    if (!s || !s.length) return 0;
    let bestS = s[0], bd = Infinity;
    for (const p of s) { const d = Math.abs(p.f - f); if (d < bd) { bd = d; bestS = p; } }
    return bestS.prog;
  }

  // ---- aceitação de improvement ----
  async function onImprovement(newBest, newFinish, phaseName) {
    // verificação do zero (regra do repo)
    const v = await rpc(workers[0], { type: "verify", toggles: newBest, maxFrames: newFinish + 500 });
    if (v.error) throw new Error(v.error);
    if (!v.result.finished || v.result.finishFrames !== newFinish) {
      logJSON({ event: "verify_mismatch", phase: phaseName, expected: newFinish, got: v.result.finishFrames ?? null, finished: v.result.finished });
      return false;
    }
    best = newBest;
    bestFinish = newFinish;
    maxFrameCap = Math.max(maxFrameCap, newFinish + 2000);
    writeResult({ last_improvement_phase: phaseName, at_ms: Date.now() - tStart });
    logJSON({
      event: "improve", phase: phaseName, finishFrames: bestFinish,
      finishSec: +(bestFinish / 1000).toFixed(3), evals: totalEvals,
      rate: +ratePerSec.toFixed(1),
    });
    // reconstrói cadeia "best" em todos os workers
    await rpcAll(() => ({ type: "chain", name: "best", toggles: best, snap: SNAP }));
    segBoundsStale = true; // fronteiras de segmento serão recalculadas na P2
    return true;
  }

  // fronteiras de segmento: frames do best nas metas de progresso.
  // Poucos segmentos grandes: cada um precisa de orçamento p/ compor ganhos
  // downstream (segmentos minúsculos não recuperam a dessincronização).
  const SEG_PROGS = [80, 200, 320, 440];
  function rebuildSegBounds() {
    segBounds = [0];
    for (const p of SEG_PROGS) {
      const f = frameAtProg(p);
      if (f !== null && f > segBounds[segBounds.length - 1] + 200) segBounds.push(f);
    }
    // Última fronteira ~500ms antes do finish: a meta de rota precisa ser
    // ALCANÇÁVEL pela projeção (o detector de finish dispara antes). Os ~500ms
    // finais ficam a cargo de P1/P3/P4.
    const lastF = frameAtProg(progAtFrame(Math.max(0, bestFinish - 500)));
    if (lastF !== null && lastF > segBounds[segBounds.length - 1] + 200) segBounds.push(lastF);
    segTargets = segBounds.map((f) => progAtFrame(f));
  }

  // ---- fase 1: hill-climbing com janelas ----
  async function phase1(budgetMs) {
    const deadline = Math.min(globalDeadline, Date.now() + budgetMs);
    let wi = 0, round = 0;
    while (Date.now() < deadline) {
      round++;
      // Janelas absolutas (calibradas p/ voltas ~10s do KJSAGE); em pistas
      // curtas (w0 >= bestFinish) filtramos as mortas p/ não girar em falso.
      const windows = [
        [0, 2600], [2000, 5200], [4600, 7400], [6800, bestFinish], [0, bestFinish],
      ]
        .map(([a, b]) => [Math.max(a, MUT_MIN_FRAME), Math.min(b, bestFinish)])
        .filter(([a, b]) => b > a + 200);
      const [w0, w1] = windows[wi++ % windows.length];
      // escala de delta em onda triangular (~120s de ciclo): alterna picos
      // finos (±8ms) e grossos (±150ms) em vez de annealing monótono
      const cyc = ((Date.now() - tStart) % 120000) / 120000;
      const maxDiff = Math.max(8, Math.round(8 + 142 * (cyc < 0.5 ? cyc * 2 : (1 - cyc) * 2)));
      const jobs = [];
      const cands = [];
      const target = N_PROCS * 2;
      let guard = 0;
      while (jobs.length < target && guard++ < target * 6) {
        const c = mutate(best, w0, w1, maxDiff);
        if (!c) continue;
        const j = jobFor(c, bestFinish, undefined);
        if (!j) continue;
        cands.push(c);
        jobs.push(j);
      }
      const results = await evalBatch(jobs);
      let bestIdx = -1, bestFF = bestFinish;
      for (let i = 0; i < results.length; i++) {
        const r = results[i];
        if (r && r.finished && r.finishFrames < bestFF) { bestFF = r.finishFrames; bestIdx = i; }
      }
      if (bestIdx >= 0) {
        await onImprovement(cands[bestIdx], bestFF, "P1");
      }
      if (round % 10 === 0) {
        log(`  [P1 round=${round} win=${w0}-${w1} diff=${maxDiff}] best=${bestFinish} (${(bestFinish / 1000).toFixed(3)}s) evals=${totalEvals} rate=${ratePerSec.toFixed(1)}/s left=${Math.round(timeLeft() / 1000)}s`);
      }
    }
  }

  // ---- fase 2: segmentos encadeados com LINHA DE TRABALHO ----
  // Ideia (TM TAS "triggers" + propagação do upstream): otimizar segmento a
  // segmento; o vencedor é spliceado na linha de trabalho (downstream deslocado
  // em Δt). Se o splice fecha uma volta (mesmo mais lenta que o best), ele é
  // ADOTADO como nova linha e os segmentos seguintes são re-otimizados a partir
  // do novo estado — é assim que ganhos de segmento se compõem. Só vira novo
  // best (com verificação do zero) quando a volta inteira melhora de verdade.
  // Se a linha não consegue mais atravessar um segmento, volta ao best.
  async function phase2(budgetMs, startSeg = 0) {
    const deadline = Math.min(globalDeadline, Date.now() + budgetMs);
    if (segBoundsStale || !segBounds || segBounds.length < 3) {
      const ana = await analyzeCurrent();
      seedSamples = ana.samples;
      rebuildSegBounds();
      segBoundsStale = false;
    }
    if (!segBounds || segBounds.length < 3) return;
    const nSeg = segBounds.length - 1;
    const BEAM = 3;
    const ADOPT_MARGIN = 1200; // adota linha até bestFinish+1200ms (composição)
    // Fechar a volta (flag de finish) conta como "alcançou o segmento": a meta do
    // último segmento é o fim da rota, e o detector de finish pode disparar antes
    // de a projeção na rota amostrar aquele progresso exato.
    const normSegRes = (r) => {
      if (!r) return null;
      if (r.reached) return r;
      if (r.finished) {
        return { reached: true, arrivalFrame: r.finishFrames, speedKmh: r.speedKmh ?? 0, maxImp: r.maxImp, prog: Infinity };
      }
      return r;
    };
    const segScore = (r) =>
      r && r.reached ? r.arrivalFrame - 0.1 * (r.speedKmh ?? 0) + 0.002 * Math.min(r.maxImp, 3000) : Infinity;

    let line = cloneToggles(best);       // linha de trabalho (pode ≠ best)
    let lineBounds = [...segBounds];     // frames da linha nas fronteiras de progresso
    let lineFinish = bestFinish;

    const ensureLineChain = async (toggles) => {
      await rpcAll(() => ({ type: "chain", name: "line", toggles, snap: SNAP }));
    };
    // a cadeia "line" precisa existir antes de qualquer eval com rewind > 0
    await ensureLineChain(line);

    for (let si = startSeg; si < nSeg && Date.now() < deadline; si++) {
      const B0 = lineBounds[si], B1 = lineBounds[si + 1];
      const targetProg = segTargets[si + 1];
      const win0 = Math.max(0, B0 - 300), win1 = Math.min(maxFrameCap, B1 + 400);
      const timeout = B1 + 3000;
      const cyc = ((Date.now() - tStart) % 90000) / 90000;
      const maxDiff = Math.max(6, Math.round(6 + 114 * (cyc < 0.5 ? cyc * 2 : (1 - cyc) * 2)));
      const segDeadline = Math.min(deadline, Date.now() + Math.max(8000, (deadline - Date.now()) / Math.max(1, nSeg - si)));

      // baseline da linha neste segmento
      const baseRes = normSegRes((await evalBatch([{ toggles: cloneToggles(line), rewindFrame: 0, horizon: timeout, targetProg, chain: "line" }]))[0]);
      const baseScore = segScore(baseRes);
      if (baseScore === Infinity) {
        log(`  [P2 seg ${si + 1}/${nSeg}] linha não atravessa o segmento -> rollback p/ best (${bestFinish})`);
        line = cloneToggles(best);
        lineBounds = [...segBounds];
        lineFinish = bestFinish;
        await ensureLineChain(line);
        continue;
      }

      let beam = [{ toggles: cloneToggles(line), score: baseScore, arrivalFrame: baseRes.arrivalFrame }];
      let iter = 0, noImprove = 0;
      while (Date.now() < segDeadline) {
        iter++;
        const jobs = [], cands = [];
        let guard = 0;
        while (jobs.length < N_PROCS * 2 && guard++ < N_PROCS * 12) {
          const parent = beam.length ? pick(beam).toggles : line;
          const c = mutate(parent, win0, win1, maxDiff);
          if (!c) continue;
          cands.push(c);
          // rewind por candidato: a cadeia "line" é da linha, então o rewind é a
          // fronteira <= 1ª diferença vs linha (cluster-shifts podem alterar antes de win0).
          const ec = earliestChange(c, line);
          const rw = ec === Infinity ? 0 : Math.max(0, Math.floor(ec / SNAP) * SNAP);
          jobs.push({ toggles: c, rewindFrame: rw, horizon: timeout, targetProg, chain: "line" });
        }
        const results = await evalBatch(jobs);
        let roundBest = null;
        for (let i = 0; i < results.length; i++) {
          const r = normSegRes(results[i]);
          if (!r || !r.reached) continue;
          const sc = segScore(r);
          if (!roundBest || sc < roundBest.score) roundBest = { toggles: cands[i], score: sc, arrivalFrame: r.arrivalFrame };
        }
        if (roundBest) {
          const key = JSON.stringify(roundBest.toggles);
          if (!beam.some((b) => JSON.stringify(b.toggles) === key)) {
            beam.push(roundBest);
            beam.sort((a, b) => a.score - b.score);
            beam = beam.slice(0, BEAM);
          }
          noImprove = roundBest.score < baseScore ? 0 : noImprove + 1;
        } else noImprove++;

        // splice + volta inteira para cada membro do beam que bateu o baseline.
        // Regras de adoção (evitam tanto o loop ocioso quanto a espiral de
        // degradação — cada adoção piora a linha um pouco até a composição pagar):
        //  a) splice fecha mais rápido que o best  -> vira novo best (verificado);
        //  b) splice melhora a linha de trabalho   -> adota;
        //  c) ganho REAL de segmento (≥25ms) e splice custar ≤300ms -> aposta
        //     de composição (os próximos segmentos re-otimizam a partir daqui).
        const segGain = beam.length ? baseScore - beam[0].score : 0;
        if (beam.length && segGain > 0.5) {
          let adopted = false;
          const lineKey = JSON.stringify(line);
          for (const member of beam) {
            if (Date.now() >= segDeadline) break;
            const spliced = spliceCandidate(member.toggles, member.arrivalFrame, B1, line);
            if (!spliced || JSON.stringify(spliced) === lineKey) continue;
            const v = await rpc(workers[0], { type: "verify", toggles: spliced, maxFrames: bestFinish + ADOPT_MARGIN });
            if (v.error) throw new Error(v.error);
            const sf = v.result.finished ? v.result.finishFrames : Infinity;
            if (v.result.finished && sf < bestFinish) {
              log(`  [P2 seg ${si + 1}/${nSeg} ${B0}-${B1}ms] splice MELHORA ${bestFinish} -> ${sf} (iter=${iter}, ganhoSeg=${segGain.toFixed(0)}ms)`);
              await onImprovement(spliced, sf, "P2");
              // best mudou: linha := best, fronteiras recalculadas, recomeça no mesmo segmento
              line = cloneToggles(best);
              lineFinish = bestFinish;
              await ensureLineChain(line);
              const ana = await analyzeCurrent();
              seedSamples = ana.samples;
              rebuildSegBounds();
              segBoundsStale = false;
              lineBounds = [...segBounds];
              return phase2(Math.max(10000, deadline - Date.now()), si);
            } else if (
              v.result.finished &&
              (sf < lineFinish || (segGain >= 25 && sf <= lineFinish + 300 && sf <= bestFinish + ADOPT_MARGIN))
            ) {
              line = spliced;
              lineFinish = sf;
              lineBounds[si + 1] = member.arrivalFrame;
              await ensureLineChain(line);
              log(`  [P2 seg ${si + 1}/${nSeg} ${B0}-${B1}ms] linha adotada (volta ${lineFinish}, chegada seg ${member.arrivalFrame} vs base ${baseRes.arrivalFrame}, ganhoSeg=${segGain.toFixed(0)}ms)`);
              adopted = true;
              break;
            }
            // DNF ou cara: tenta o próximo membro do beam
          }
          if (adopted) continue; // próximo segmento na nova linha
        }
        if (noImprove > 40) break; // segmento parado: devolve tempo aos próximos
      }
      // rollback: linha muito pior que o best => bacia ruim, volta ao best
      if (lineFinish > bestFinish + 600) {
        log(`  [P2] linha ${lineFinish} > best+600 (${bestFinish + 600}) -> rollback p/ best`);
        line = cloneToggles(best);
        lineBounds = [...segBounds];
        lineFinish = bestFinish;
        await ensureLineChain(line);
      }
      log(`  [P2 seg ${si + 1}/${nSeg} ${B0}-${B1}ms] iters=${iter} baseScore=${baseScore.toFixed(1)} beamTop=${beam.length ? beam[0].score.toFixed(1) : "-"} line=${lineFinish} best=${bestFinish}`);
    }
  }

  // splice: toques do candidato até arrivalFrame + downstream do best após endFrame
  // deslocado por Δ = arrivalFrame - endFrame, com correção de paridade de canal.
  function spliceCandidate(segT, arrivalFrame, endFrame, bestT) {
    const delta = arrivalFrame - endFrame;
    const out = {};
    for (const ch of ALL_CH) {
      const a = (segT[ch] || []).filter((f) => f <= arrivalFrame);
      const b = (bestT[ch] || [])
        .filter((f) => f > endFrame)
        .map((f) => f + delta)
        .filter((f) => f > arrivalFrame);
      const arr = [...a, ...b].sort((x, y) => x - y);
      // paridade: estado do canal em arrivalFrame deve igualar o estado do best em endFrame
      const wantState = channelState(bestT[ch] || [], endFrame);
      const gotState = channelState(arr, arrivalFrame);
      if (wantState !== gotState) {
        for (let t = arrivalFrame + 1; t <= arrivalFrame + 5; t++) {
          if (!arr.includes(t)) { arr.push(t); arr.sort((x, y) => x - y); break; }
        }
      }
      out[ch] = arr;
    }
    return normalizeToggles(out);
  }

  // ---- fase 3: coordinate descent multi-escala ----
  async function phase3(budgetMs) {
    const deadline = Math.min(globalDeadline, Date.now() + budgetMs);
    const schedules = [
      [-64, -32, -16, -8, -4, -2, -1, 1, 2, 4, 8, 16, 32, 64],
      [-8, -4, -2, -1, 1, 2, 4, 8],
      [-3, -2, -1, 1, 2, 3],
      [-1, 1],
    ];
    for (let sp = 0; sp < schedules.length && Date.now() < deadline; sp++) {
      const deltas = schedules[sp];
      let passImproved = 0;
      const passStart = bestFinish;
      for (const ch of ["right", "left", "up", "down"]) {
        for (let j = 0; j < (best[ch] || []).length; j++) {
          if (Date.now() >= deadline) break;
          const arr = best[ch];
          const orig = arr[j];
          if (orig >= bestFinish) continue;
          if (orig < MUT_MIN_FRAME) continue;
          const lo = j > 0 ? arr[j - 1] + 1 : 0;
          const hi = j < arr.length - 1 ? arr[j + 1] - 1 : bestFinish + 500;
          const jobs = [], cands = [];
          for (const d of deltas) {
            const nf = Math.max(lo, Math.min(hi, orig + d));
            if (nf === orig) continue;
            const c = normalizeToggles((() => { const cc = cloneToggles(best); cc[ch][j] = nf; return cc; })());
            const j2 = jobFor(c, bestFinish, undefined);
            if (!j2) continue;
            cands.push(c);
            jobs.push(j2);
          }
          if (!jobs.length) continue;
          const results = await evalBatch(jobs);
          let bestIdx = -1, bestFF = bestFinish;
          for (let i = 0; i < results.length; i++) {
            const r = results[i];
            if (r && r.finished && r.finishFrames < bestFF) { bestFF = r.finishFrames; bestIdx = i; }
          }
          if (bestIdx >= 0) {
            await onImprovement(cands[bestIdx], bestFF, "P3");
            passImproved++;
          }
        }
      }
      log(`  [P3 schedule ${sp + 1}] ${passStart} -> ${bestFinish} (-${passStart - bestFinish}ms, ${passImproved} toggles)`);
      if (passImproved === 0 && sp >= 1) break;
    }
  }

  // ---- fase 4: ES de resíduos (shifts contínuos por toggle) ----
  async function phase4(budgetMs) {
    const deadline = Math.min(globalDeadline, Date.now() + budgetMs);
    const flat = [];
    for (const ch of CHANNELS) (best[ch] || []).forEach((f, j) => { if (f >= MUT_MIN_FRAME) flat.push([ch, j]); });
    const n = flat.length;
    if (!n) return;
    let x = new Float64Array(n); // shifts realizados sobre o best atual (ms)
    let sigma = ES_SIGMA0;
    let success = 0, attempts = 0;

    const bounds = () =>
      flat.map(([ch, j]) => {
        const arr = best[ch];
        const lo = (j > 0 ? arr[j - 1] + 1 : 0) - arr[j];
        const hi = (j < arr.length - 1 ? arr[j + 1] - 1 : bestFinish + 500) - arr[j];
        return [lo, hi];
      });
    let bnds = bounds();

    const decode = (xx) => {
      const c = cloneToggles(best);
      for (let i = 0; i < n; i++) {
        const [ch, j] = flat[i];
        const base = best[ch][j];
        const [lo, hi] = bnds[i];
        c[ch][j] = Math.max(base + lo, Math.min(base + hi, base + Math.round(xx[i])));
      }
      return normalizeToggles(c);
    };

    let gen = 0;
    while (Date.now() < deadline) {
      gen++;
      const jobs = [], cands = [];
      for (let l = 0; l < ES_LAMBDA; l++) {
        const xx = x.slice();
        for (let i = 0; i < n; i++) if (rnd() < 0.4) xx[i] += gauss() * sigma;
        const c = decode(xx);
        cands.push({ xx, c });
        const j = jobFor(c, bestFinish, undefined);
        if (j) { cands[cands.length - 1].job = j; jobs.push(j); }
      }
      const results = await evalBatch(jobs);
      // mapeia resultados de volta (jobs na ordem de cands filtrados)
      let bi = -1, bestFF = bestFinish;
      for (let i = 0; i < jobs.length; i++) {
        const r = results[i];
        if (r && r.finished && r.finishFrames < bestFF) { bestFF = r.finishFrames; bi = i; }
      }
      attempts++;
      if (bi >= 0) {
        const accepted = cands.find((c) => c.job === jobs[bi]);
        const ok = await onImprovement(accepted.c, bestFF, "P4");
        if (ok) {
          x = new Float64Array(n); // shifts viraram o novo best: zera
          bnds = bounds();
          success++;
        }
      }
      if (attempts >= 4) {
        const rate = success / attempts;
        sigma = rate > 0.15 ? Math.min(48, sigma * 1.2) : Math.max(0.5, sigma * 0.82);
        success = 0; attempts = 0;
      }
      if (gen % 8 === 0) {
        log(`  [P4 gen=${gen} sigma=${sigma.toFixed(1)}] best=${bestFinish} rate=${ratePerSec.toFixed(1)}/s`);
      }
    }
  }

  // ------------------------------------------------------------------ main
  process.on("SIGINT", () => {
    logJSON({ event: "interrupt", best: bestFinish, evals: totalEvals });
    try { if (best) writeResult({ note: "interrupted" }); } catch {}
    for (const w of workers) { try { w.kill(); } catch {} }
    process.exit(130);
  });

  (async () => {
    logJSON({ event: "start", seed: SEED_PATH, track: TRACK_PATH, procs: N_PROCS, seconds: SECONDS, snap: SNAP, rng: RNG_SEED, winAfter: MUT_MIN_FRAME, out: path.relative(REPO, OUT_DIR) });

    // seed: carrega e verifica do zero
    const seedToggles = normalizeToggles(ReplayRecorder.deserialize(fs.readFileSync(SEED_PATH, "utf8").trim()));
    const v = await rpc(workers[0], { type: "verify", toggles: seedToggles, maxFrames: 60000 });
    if (v.error) throw new Error(v.error);
    if (!v.result.finished) { logJSON({ event: "fatal", error: "seed does not finish" }); process.exit(1); }
    best = seedToggles;
    bestFinish = v.result.finishFrames;
    maxFrameCap = bestFinish + 2000;
    logJSON({ event: "seed", finishFrames: bestFinish, finishSec: +(bestFinish / 1000).toFixed(3), maxImp: +v.result.maxImp.toFixed(0) });
    writeResult({ note: "seed baseline" });

    // análise da trajetória do seed
    const ana = await analyzeCurrent();
    seedSamples = ana.samples;
    rebuildSegBounds();
    const hits = (seedSamples || []).filter((s) => s.imp > 1);
    logJSON({
      event: "analysis", samples: (seedSamples || []).length,
      wallHits: hits.map((h) => ({ f: h.f, imp: Math.round(h.imp), pos: [+h.x.toFixed(1), +h.y.toFixed(1), +h.z.toFixed(1)] })),
      totalProg: seedSamples && seedSamples.length ? +seedSamples[seedSamples.length - 1].prog.toFixed(1) : null,
      segBounds,
    });

    if (ANALYZE_ONLY) {
      for (const w of workers) w.send({ type: "exit" });
      setTimeout(() => process.exit(0), 300);
      return;
    }

    // cadeia "best" inicial em todos os workers
    await rpcAll(() => ({ type: "chain", name: "best", toggles: best, snap: SNAP }));
    logJSON({ event: "chains_ready", snap: SNAP });

    const phaseFns = { 1: phase1, 2: (ms) => phase2(ms, 0), 3: phase3, 4: phase4 };
    let round = 0;
    while (Date.now() < globalDeadline) {
      round++;
      for (let pi = 0; pi < PHASES.length; pi++) {
        const p = PHASES[pi];
        const fn = phaseFns[p];
        if (!fn || timeLeft() <= 0) continue;
        const frac = PHASE_FRAC[pi] ?? 0.25;
        const budget = Math.max(10000, Math.min(timeLeft(), Math.round(SECONDS * 1000 * frac)));
        const before = bestFinish;
        logJSON({ event: "phase_begin", round, phase: p, budgetSec: Math.round(budget / 1000), best: bestFinish });
        await fn(budget);
        logJSON({ event: "phase_end", round, phase: p, best: bestFinish, savedMs: before - bestFinish, evals: totalEvals, rate: +ratePerSec.toFixed(1) });
        if (timeLeft() <= 0) break;
      }
    }

    const seedFF = v.result.finishFrames;
    logJSON({
      event: "done", seedFinishFrames: seedFF, bestFinishFrames: bestFinish,
      savedMs: seedFF - bestFinish,
      finishSec: +(bestFinish / 1000).toFixed(3),
      totalEvals, elapsedSec: Math.round((Date.now() - tStart) / 1000),
      out: path.relative(REPO, OUT_DIR),
    });
    writeResult({ note: "final" });
    for (const w of workers) w.send({ type: "exit" });
    setTimeout(() => process.exit(0), 500);
  })().catch(async (err) => {
    logJSON({ event: "fatal", error: String((err && err.stack) || err) });
    try { for (const w of workers) w.send({ type: "exit" }); } catch {}
    process.exit(1);
  });
}