// Custom RL worker for "Twisty Turny Track of Fun II." (stage 5 env).
// Binary stdio protocol identical in shape to upstream sim/worker_server.mjs
// (opcodes 1=RESET 2=STEP 3=EXPORT_REPLAY 4=CLOSE 5=RESET_PREFIX 6=RESET_TOGGLES,
// STEP meta = <fiifffiI), but:
//  - Observation (66 floats) follows the task spec: 36 rays + speed/orientation
//    + direction to next waypoint / finish (+ extras: local velocity, steering,
//    wheel contacts, prev action, angular velocity, progress).
//  - Reward/progress comes from route.json (Rule-A part-graph walk, see
//    scripts/custom/build_route.mjs) because this track has 0 checkpoints and
//    upstream TrackCenterline's Dijkstra shortcut is invalid here.
//  - Action = 12 discrete combos, applied for `substeps` 1ms ticks per step;
//    training uses substeps=10 (10ms decisions, per task/vídeo).
// Usage: node sim/worker_server_custom.mjs <trackPath> <maxFrames> <routeJsonPath>
import fs from "node:fs";
import path from "node:path";
import { PolyTrackSim } from "./engine.mjs";
import { TrackRaycaster, applyInvQuat } from "./geometry.mjs";
import { ReplayRecorder } from "./replay.mjs";

const TRACK_PATH = process.argv[2];
const MAX_FRAMES = Number(process.argv[3] || 150000);
const ROUTE_PATH = process.argv[4] || path.resolve("route.json");
if (!TRACK_PATH) { console.error("usage: worker_server_custom.mjs <track> <maxFrames> <route.json>"); process.exit(2); }

const ACTIONS = [
  { up: false, right: false, down: false, left: false, reset: false }, // 0 coast
  { up: true,  right: false, down: false, left: false, reset: false }, // 1 gas
  { up: true,  right: false, down: false, left: true,  reset: false }, // 2 gas+left
  { up: true,  right: true,  down: false, left: false, reset: false }, // 3 gas+right
  { up: false, right: false, down: false, left: true,  reset: false }, // 4 left
  { up: false, right: true,  down: false, left: false, reset: false }, // 5 right
  { up: false, right: false, down: true,  left: false, reset: false }, // 6 brake
  { up: false, right: false, down: true,  left: true,  reset: false }, // 7 brake+left
  { up: false, right: true,  down: true,  left: false, reset: false }, // 8 brake+right
  { up: true,  right: false, down: true,  left: true,  reset: false }, // 9 drift left
  { up: true,  right: true,  down: true,  left: false, reset: false }, // 10 drift right
  { up: true,  right: false, down: true,  left: false, reset: false }, // 11 gas+brake
];

// 36 horizontal rays, local frame (x=left, z=forward): -175..+175 deg step 10
const RAY_DIRS_LOCAL = [];
for (let k = 0; k < 36; k++) {
  const rad = ((-175 + 10 * k) * Math.PI) / 180;
  RAY_DIRS_LOCAL.push([Math.sin(rad), 0, Math.cos(rad)]);
}
export const OBS_DIM = 66;
const STEP_META_BYTES = 32;

const route = JSON.parse(fs.readFileSync(ROUTE_PATH, "utf8"));
const PTS = route.points;
const CUM = route.cumLen;
const TOTAL = route.totalLength;
const FINISH_POS = route.finishPos;
const SPACING = route.spacing || 2.0;

// Reward v3 pace curve (2026-12-29): progresso_m -> tempo_s do replay BF
// 21.027s (inputs2/pace_21027.json, gerado simulando o replay). Opcional:
// sem o arquivo ao lado da rota, o termo de ritmo fica desligado.
const PACE_PATH = process.env.PACE_PATH || path.join(path.dirname(path.resolve(ROUTE_PATH)), "pace_21027.json");
const PACE = fs.existsSync(PACE_PATH) ? JSON.parse(fs.readFileSync(PACE_PATH, "utf8")).points : null;
const PACE_WEIGHT = Number(process.env.PACE_WEIGHT ?? 25.0); // 2026-12-29: 60->25; env override (Koi: 10, pace empurrava crash na fita estreita)
function paceTimeAt(progress) {
  if (!PACE) return 0;
  if (progress <= PACE[0][0]) return PACE[0][1];
  let lo = 0, hi = PACE.length - 1;
  if (progress >= PACE[hi][0]) return PACE[hi][1];
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (PACE[mid][0] <= progress) lo = mid; else hi = mid; }
  const [p0, t0] = PACE[lo], [p1, t1] = PACE[hi];
  return t0 + (t1 - t0) * ((progress - p0) / Math.max(1e-9, p1 - p0));
}

function project(x, y, z, hint) {
  const lo = Math.max(0, hint - 15), hi = Math.min(PTS.length - 1, hint + 60);
  let best = lo, bd2 = Infinity;
  for (let i = lo; i <= hi; i++) {
    const p = PTS[i];
    const d2 = (p[0]-x)**2 + (p[1]-y)**2 + (p[2]-z)**2;
    if (d2 < bd2) { bd2 = d2; best = i; }
  }
  const i0 = Math.max(0, best-1), i1 = Math.min(PTS.length-1, best+1);
  const t = [PTS[i1][0]-PTS[i0][0], PTS[i1][1]-PTS[i0][1], PTS[i1][2]-PTS[i0][2]];
  const m = Math.hypot(...t) || 1;
  return { index: best, progress: CUM[best], dist: Math.sqrt(bd2), tangent: t.map(v=>v/m) };
}
function rotVec(vx, vy, vz, q) {
  const { x: qx, y: qy, z: qz, w: qw } = q;
  const tx = 2*(qy*vz-qz*vy), ty = 2*(qz*vx-qx*vz), tz = 2*(qx*vy-qy*vx);
  return [vx+qw*tx+(qy*tz-qz*ty), vy+qw*ty+(qz*tx-qx*tz), vz+qw*tz+(qx*ty-qy*tx)];
}
function localAngularVelocity(prevQ, curQ, dtSec) {
  if (dtSec <= 0) return [0,0,0];
  const ax=-prevQ.x, ay=-prevQ.y, az=-prevQ.z, aw=prevQ.w;
  const bx=curQ.x, by=curQ.y, bz=curQ.z, bw=curQ.w;
  let dx=aw*bx+ax*bw+ay*bz-az*by, dy=aw*by-ax*bz+ay*bw+az*bx, dz=aw*bz+ax*by-ay*bx+az*bw;
  const dw=aw*bw-ax*bx-ay*by-az*bz;
  if (dw < 0) { dx=-dx; dy=-dy; dz=-dz; }
  const s = 2.0/dtSec;
  return [dx*s, dy*s, dz*s];
}

const sim = await PolyTrackSim.create(path.resolve("vendor/polytrack/0.6.3"));
const track = sim.loadTrackFile(TRACK_PATH);
const raycaster = new TrackRaycaster(track, sim.partMetaById);
const minWorldY = track.bounds.min.y * 5 - 30;
let carId = sim.createCar(track);
let recorder = new ReplayRecorder();
let prevPos = { ...track.startTransform.position };
let prevQuat = { ...track.startTransform.quaternion };
let prevAction = ACTIONS[0];
let hintIdx = 0, prevProgress = 0, maxProgress = 0, noProgressFrames = 0, flippedFrames = 0;
let isPrefixEpisode = false;
let prevPaceAdv = 0; // vantagem de ritmo (s) no step anterior; baseline no reset
function paceAdvantage() {
  // maxProgress (não progress): andar pra trás/círculo não farma; parado, a
  // vantagem cai 1s por segundo. Delta telescópico = potential shaping.
  return paceTimeAt(maxProgress) - (state0?.frames ?? 0) / 1000.0;
}
function initPaceBaseline() { prevPaceAdv = PACE ? paceAdvantage() : 0; }

const obsBuf = new Float32Array(OBS_DIM);
const stepBuf = Buffer.allocUnsafe(OBS_DIM*4 + STEP_META_BYTES);
const stepF32 = new Float32Array(stepBuf.buffer, stepBuf.byteOffset, OBS_DIM);
const stepDV = new DataView(stepBuf.buffer, stepBuf.byteOffset);
const resetBuf = Buffer.allocUnsafe(OBS_DIM*4);
const resetF32 = new Float32Array(resetBuf.buffer, resetBuf.byteOffset, OBS_DIM);

function fillObs(state, proj, dtSec, out) {
  const pos = state.position, quat = state.quaternion;
  const vx = dtSec > 0 ? (pos.x-prevPos.x)/dtSec : 0;
  const vy = dtSec > 0 ? (pos.y-prevPos.y)/dtSec : 0;
  const vz = dtSec > 0 ? (pos.z-prevPos.z)/dtSec : 0;
  const localVel = applyInvQuat(vx, vy, vz, quat);
  const upVec = rotVec(0,1,0,quat);
  const fwdVec = rotVec(0,0,1,quat);
  let o = 0;
  // 36 rays from roof origin
  const ro = rotVec(0, 0.6, 0, quat);
  const ox = pos.x+ro[0], oy = pos.y+ro[1], oz = pos.z+ro[2];
  for (const ld of RAY_DIRS_LOCAL) {
    const wd = rotVec(ld[0], ld[1], ld[2], quat);
    out[o++] = raycaster.raycast(ox, oy, oz, wd[0], wd[1], wd[2], 45.0) / 100.0;
  }
  out[o++] = state.speedKmh / 250.0;
  out[o++] = localVel[0]/80.0; out[o++] = localVel[1]/80.0; out[o++] = localVel[2]/80.0;
  out[o++] = upVec[0]; out[o++] = upVec[1]; out[o++] = upVec[2];
  out[o++] = fwdVec[0]; out[o++] = fwdVec[1]; out[o++] = fwdVec[2];
  out[o++] = state.steering;
  for (let w = 0; w < 4; w++) out[o++] = state.wheelContact[w] ? 1.0 : 0.0;
  // next waypoint (20m ahead on route) in local frame
  const wi = Math.min(PTS.length-1, proj.index + Math.round(20/SPACING));
  const toNext = applyInvQuat(PTS[wi][0]-pos.x, PTS[wi][1]-pos.y, PTS[wi][2]-pos.z, quat);
  out[o++] = toNext[0]/50.0; out[o++] = toNext[1]/50.0; out[o++] = toNext[2]/50.0;
  // direction to finish (local, normalised) + distance
  const toFinW = [FINISH_POS[0]-pos.x, FINISH_POS[1]-pos.y, FINISH_POS[2]-pos.z];
  const finDist = Math.hypot(...toFinW) || 1;
  const toFin = applyInvQuat(toFinW[0], toFinW[1], toFinW[2], quat);
  out[o++] = toFin[0]/finDist; out[o++] = toFin[1]/finDist; out[o++] = toFin[2]/finDist;
  out[o++] = finDist / 2000.0;
  out[o++] = TOTAL > 0 ? proj.progress / TOTAL : 0;
  out[o++] = Math.min(proj.dist / 50.0, 5.0);
  out[o++] = (prevAction.up?1:0) - (prevAction.down?1:0);
  out[o++] = (prevAction.right?1:0) - (prevAction.left?1:0);
  out[o++] = prevAction.up && prevAction.down ? 1 : 0;
  const angVel = localAngularVelocity(prevQuat, quat, dtSec);
  for (let k = 0; k < 3; k++) out[o++] = Math.max(-5, Math.min(5, angVel[k]/5.0));
  return { upY: upVec[1] };
}

function resetStateVars(prefix) {
  recorder = new ReplayRecorder();
  prevAction = ACTIONS[0];
  prevPos = { ...track.startTransform.position };
  prevQuat = { ...track.startTransform.quaternion };
  hintIdx = 0; prevProgress = 0; maxProgress = 0; noProgressFrames = 0; flippedFrames = 0;
  isPrefixEpisode = !!prefix;
}
function stepAndTrack(ctrl, substeps) {
  prevPos = { ...state0.position }; prevQuat = { ...state0.quaternion };
  const st = sim.step(carId, ctrl, substeps, MAX_FRAMES);
  for (let s = 0; s < st.actualTicks; s++) recorder.recordFrame(ctrl);
  const proj = project(st.position.x, st.position.y, st.position.z, hintIdx);
  hintIdx = proj.index;
  if (proj.progress > maxProgress + 0.5) { maxProgress = proj.progress; noProgressFrames = 0; }
  else noProgressFrames += st.actualTicks;
  state0 = st;
  return { st, proj };
}
let state0 = null;

function doReset() {
  sim.resetCar(carId);
  resetStateVars(false);
  state0 = sim.step(carId, ACTIONS[0], 1);
  recorder.recordFrame(ACTIONS[0]);
  const proj = project(state0.position.x, state0.position.y, state0.position.z, 0);
  hintIdx = proj.index; prevProgress = proj.progress; maxProgress = proj.progress;
  prevPos = { ...state0.position }; prevQuat = { ...state0.quaternion };
  initPaceBaseline();
  fillObs(state0, proj, 0, resetF32);
  process.stdout.write(resetBuf);
}
function doResetPrefix(substeps, actionIds) {
  sim.resetCar(carId);
  resetStateVars(true);
  state0 = sim.step(carId, ACTIONS[0], 1);
  recorder.recordFrame(ACTIONS[0]);
  let proj = project(state0.position.x, state0.position.y, state0.position.z, 0);
  hintIdx = proj.index; prevProgress = proj.progress; maxProgress = proj.progress;
  prevPos = { ...state0.position }; prevQuat = { ...state0.quaternion };
  let dtSec = 0;
  for (let i = 0; i < actionIds.length; i++) {
    const ctrl = ACTIONS[actionIds[i]] || ACTIONS[0];
    const r = stepAndTrack(ctrl, substeps);
    proj = r.proj; dtSec = r.st.actualTicks/1000.0;
    prevAction = ctrl; prevProgress = proj.progress;
    if (r.st.hasFinished || r.st.frames >= MAX_FRAMES) break;
  }
  initPaceBaseline();
  fillObs(state0, proj, dtSec, resetF32);
  prevPos = { ...state0.position }; prevQuat = { ...state0.quaternion };
  process.stdout.write(resetBuf);
}

let cachedToggle = null;
function doResetToggles(toggles, untilFrame) {
  const target = Math.max(1, Math.min(untilFrame, MAX_FRAMES));
  const key = `${target}:${JSON.stringify(toggles)}`;
  if (cachedToggle && cachedToggle.key === key) {
    sim.restore(cachedToggle.snap);
    recorder = cachedToggle.recorder.clone();
    prevAction = { ...cachedToggle.prevAction };
    prevPos = { ...cachedToggle.prevPos }; prevQuat = { ...cachedToggle.prevQuat };
    hintIdx = cachedToggle.hintIdx; prevProgress = cachedToggle.prevProgress;
    maxProgress = cachedToggle.maxProgress; noProgressFrames = cachedToggle.noProgressFrames;
    flippedFrames = cachedToggle.flippedFrames; isPrefixEpisode = cachedToggle.isPrefixEpisode;
    prevPaceAdv = cachedToggle.prevPaceAdv;
    state0 = cachedToggle.state0;
    process.stdout.write(cachedToggle.obsBuf);
    return;
  }
  sim.resetCar(carId);
  resetStateVars(true);
  // NOTE: no idle tick here (unlike doReset) — toggles from a game recording
  // must be applied from frame 0 exactly, or the replay trajectory diverges.
  state0 = { position: { ...track.startTransform.position }, quaternion: { ...track.startTransform.quaternion } };
  let proj = project(state0.position.x, state0.position.y, state0.position.z, 0);
  hintIdx = proj.index; prevProgress = proj.progress; maxProgress = proj.progress;
  prevPos = { ...state0.position }; prevQuat = { ...state0.quaternion };
  let f = 0, dtSec = 0.001;
  while (f < target) {
    const ctrl = ReplayRecorder.getControlsAtFrame(toggles, f);
    let run = 1;
    while (f + run < target && run < 200) {
      const nx = ReplayRecorder.getControlsAtFrame(toggles, f + run);
      if (nx.up!==ctrl.up || nx.right!==ctrl.right || nx.down!==ctrl.down || nx.left!==ctrl.left || nx.reset!==ctrl.reset) break;
      run++;
    }
    const r = stepAndTrack(ctrl, run);
    proj = r.proj; dtSec = r.st.actualTicks/1000.0;
    prevAction = ctrl; prevProgress = proj.progress; f = r.st.frames;
    if (r.st.hasFinished || r.st.frames >= MAX_FRAMES) break;
  }
  initPaceBaseline();
  fillObs(state0, proj, dtSec, resetF32);
  prevPos = { ...state0.position }; prevQuat = { ...state0.quaternion };
  cachedToggle = {
    key, snap: sim.snapshot(), obsBuf: Buffer.from(resetBuf), recorder: recorder.clone(),
    prevAction: { ...prevAction }, prevPos: { ...prevPos }, prevQuat: { ...prevQuat },
    hintIdx, prevProgress, maxProgress, noProgressFrames, flippedFrames, isPrefixEpisode, prevPaceAdv,
    state0,
  };
  process.stdout.write(resetBuf);
}

function doStep(actionId, substeps) {
  const ctrl = ACTIONS[actionId] || ACTIONS[0];
  const prevProgBefore = prevProgress, maxBefore = maxProgress;
  const { st, proj } = stepAndTrack(ctrl, substeps);
  const dtSec = st.actualTicks / 1000.0;
  const deltaProgress = proj.progress - prevProgBefore;
  const deltaMax = Math.max(0, maxProgress - maxBefore);
  // Reward v2 (2026-12-29, foco em velocidade pós-primeiro-finish 29.708s):
  // progresso total da rota ~2070 (1.5 * 1379.9m) mantido p/ resume compatível.
  // Tempo: -8/s (era -1) e finish com slope 60/s ancorado no PB atual
  // (1400 em 29.708s ≈ bônus antigo; 1921 em 21.027s). Diferença 29.7->21.0s
  // vale ~70 (tempo) + ~522 (finish) ≈ 592, ~29% do progresso total — antes
  // valia ~96. Sem bônus de velocidade solto (hacking); deltaProgress assinado
  // + deltaMax só em recorde impedem farmar andando em círculo.
  let reward = 0;
  reward += 1.0 * deltaProgress;
  reward += 0.5 * deltaMax;
  reward -= 8.0 * dtSec; // time penalty: 8.0 per sim-second
  // Reward v3 (2026-12-29): ritmo vs BF 21.027s. Vantagem A = tempo que o BF
  // levou até maxProgress - tempo atual; termo = 60 * delta(A) por step
  // (potential shaping, telescópico). No ritmo do BF delta=0; no ritmo do PB
  // 25.046s o termo soma ~-241 na volta (60 * -4,02s), e fechar o gap até
  // 21.027 vale +241 densos ao longo da pista — comparável ao slope de finish
  // (60/s), sem dominar os ~2070 de progresso. Baseline inicializada no reset
  // (inclusive prefixo WR) p/ não farmar vantagem instantânea largando do meio.
  if (PACE) {
    const adv = paceAdvantage();
    reward += PACE_WEIGHT * (adv - prevPaceAdv);
    prevPaceAdv = adv;
  }
  // Crash escalado (2026-12-29): desconto pelo progresso ja feito — bater
  // aos 800m nao e igual a bater na largada; quem avancou aprendeu algo.
  const progRatio = Math.min(1, Math.max(0, maxProgress / TOTAL));
  if (st.maxImpulse > 2.0) reward -= 0.1 * Math.min(st.maxImpulse, 20.0) * (1 - 0.5 * progRatio);
  prevAction = ctrl;
  const { upY } = fillObs(st, proj, dtSec, stepF32);
  if (upY < 0.5) flippedFrames += st.actualTicks; else flippedFrames = 0;
  prevPos = { ...st.position }; prevQuat = { ...st.quaternion };
  prevProgress = proj.progress;

  let terminated = false, truncated = false;
  if (st.hasFinished) {
    terminated = true;
    const finishSec = (st.finishFrames ?? st.frames) / 1000.0;
    // ancorado: 1400 no PB 29.708s, +60 por segundo mais rápido, piso 200
    // (terminar devagar continua muito melhor que não terminar)
    reward += (Number(process.env.FINISH_BONUS) || 0) + Math.max(200.0, 1400.0 + ((Number(process.env.FINISH_REF) || 29.708) - finishSec) * 60.0);
  } else if (
    st.frames >= MAX_FRAMES ||
    noProgressFrames >= 4000 ||
    proj.dist > 85.0 ||
    flippedFrames >= 2000 ||
    st.position.y < minWorldY
  ) {
    truncated = true;
    if (st.frames < MAX_FRAMES) reward -= 25.0 * (1 - 0.5 * progRatio); // stuck/off/flipped, escalado
  }
  const off = OBS_DIM * 4;
  stepDV.setFloat32(off+0, reward, true);
  stepDV.setInt32(off+4, st.frames, true);
  stepDV.setInt32(off+8, st.finishFrames ?? -1, true);
  stepDV.setFloat32(off+12, st.speedKmh, true);
  stepDV.setFloat32(off+16, proj.progress, true);
  stepDV.setFloat32(off+20, maxProgress, true);
  stepDV.setInt32(off+24, st.nextCheckpointIndex, true);
  const flags = (terminated?1:0) | (truncated?2:0) | (st.hasFinished?4:0) | (isPrefixEpisode?8:0);
  stepDV.setUint32(off+28, flags, true);
  process.stdout.write(stepBuf);
}

function doExportReplay() {
  const payload = Buffer.from(recorder.serialize(), "utf8");
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(payload.length, 0);
  process.stdout.write(Buffer.concat([header, payload]));
}

let pending = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
  while (pending.length >= 4) {
    const cmd = pending[0], arg = pending[1];
    const val16 = pending.readUInt16LE(2);
    if (cmd === 5) {
      const needed = 4 + 2 + val16;
      if (pending.length < needed) break;
      const substeps = pending.readUInt16LE(4);
      const actions = pending.subarray(6, needed);
      pending = pending.subarray(needed);
      doResetPrefix(substeps || 10, actions);
      continue;
    }
    if (cmd === 6) {
      if (pending.length < 8) break;
      const jsonLen = pending.readUInt32LE(4);
      if (pending.length < 8 + jsonLen) break;
      const parsed = JSON.parse(pending.subarray(8, 8+jsonLen).toString("utf8"));
      pending = pending.subarray(8+jsonLen);
      doResetToggles(parsed.toggles, Number(parsed.untilFrame || 1));
      continue;
    }
    pending = pending.subarray(4);
    if (cmd === 1) doReset();
    else if (cmd === 2) doStep(arg, val16 || 10);
    else if (cmd === 3) doExportReplay();
    else if (cmd === 4) { sim.dispose(); process.exit(0); }
  }
});
process.stdin.on("end", () => { sim.dispose(); process.exit(0); });
