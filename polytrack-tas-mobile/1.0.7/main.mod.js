/*
 * PolyTrack TAS Mobile — PML mod for Android
 * Port of polytrack-tas (wjairplane) + slow motion (spade14)
 *
 * Features:
 *   - Slow motion (1x, 0.5x, 0.25x, 0.1x, 0.05x) by patching performance.now() in the sim worker
 *   - Frame-exact TAS playback of recorded inputs (W/A/S/D) on 1 ms physics frames
 *   - "Wait for me": pauses at each ghost key change until your keys match
 *   - On-screen overlay showing ghost inputs + timeline
 *   - Leaderboard integration via vps.kodub.com/v6 API
 *
 * Uses PML registerSimWorkerMixin to patch simulation_worker.bundle.js.
 */

import { PolyMod } from "https://cdn.polymodloader.com/cb/PolyTrackMods/PolyModLoader/0.6.3/PolyTypes.js";

// Runs made with this mod must never reach the real leaderboard. Any upload to
// those endpoints is turned into a harmless local request that fails to parse.
function blockLeaderboardUploads() {
  if (window.__tasUploadsBlocked) return;
  window.__tasUploadsBlocked = true;
  const blocked = (method, url) =>
    String(method || "GET").toUpperCase() !== "GET" && /kodub\.com\/.*(leaderboard|verifyRecordings)/i.test(String(url));
  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    if (blocked(method, url)) {
      console.warn("[TAS Mobile] leaderboard upload blocked:", url);
      return open.call(this, "GET", "data:text/plain,blocked-by-tas-mobile", ...rest);
    }
    return open.call(this, method, url, ...rest);
  };
  const realFetch = window.fetch;
  if (realFetch) {
    window.fetch = function (input, init) {
      const url = input && input.url ? input.url : input;
      if (blocked((init && init.method) || (input && input.method), url)) {
        console.warn("[TAS Mobile] leaderboard upload blocked:", url);
        return Promise.reject(new Error("blocked by TAS Mobile"));
      }
      return realFetch.apply(this, arguments);
    };
  }
}

class PolyTrackTASMobile extends PolyMod {
  constructor() {
    super();
    this.modBaseUrl = "";
    this.latestSaved = false;

    // Runtime state (shared with the sim worker via injected globals)
    this.speed = 1; // slow motion multiplier
    this.speeds = [1, 0.5, 0.25, 0.1, 0.05];
    this.tasSchedule = null; // [{frame, key, down}, ...] sorted by frame
    this.tasIdx = 0;
    this.ghost = null; // {name, time, keys: {W:[],A:[],S:[],D:[]}}
    this.waitOn = false;

    // PML instance reference
    this.pml = null;
  }

  /* ------------------------------------------------------------------ init */
  init = (pmlInstance) => {
    this.pml = pmlInstance;
    const pml = pmlInstance;
    blockLeaderboardUploads();
    this.setupSlowMotion(pml);
    this.startUI();

  }

  /* ---------------------------------------------------------------- slow motion */
  setupSlowMotion(pml) {
    if (this.slowMotionReady !== undefined) return;
    this.slowMotionReady = false;
    try { this.speed = Number(localStorage.getItem("pt_tas_speed")) || 1; } catch (e) {}
    if (!this.speeds.includes(this.speed)) this.speed = 1;

    this.channel = new BroadcastChannel("tas-mobile");
    this.channel.onmessage = e => { if (e.data === "ready") this.channel.postMessage(this.speed); };

    // A missing token makes PML throw and breaks the game, so check first.
    const req = new XMLHttpRequest();
    req.open("GET", "simulation_worker.bundle.js", false);
    req.send();
    const tick = "(t - a) / 1e3";
    const input = "Math.max(0, i - a)";
    if (!req.responseText.includes(tick) || !req.responseText.includes(input)) return;

    // Runs inside the worker: the first tick opens the channel.
    pml.registerSimWorkerMixin({
      type: 3, // MixinType.INSERT
      token: tick,
      func: ' * (self.__tasK ?? (self.__tasBC = new BroadcastChannel("tas-mobile"), self.__tasBC.onmessage = m => { if (typeof m.data === "number") self.__tasK = m.data; }, self.__tasBC.postMessage("ready"), self.__tasK = 1))',
    });
    // Keep the input's target frame in step with the slowed clock.
    pml.registerSimWorkerMixin({ type: 3, token: input, func: " * (self.__tasK ?? 1)" });
    this.slowMotionReady = true;
  }

  postInit = async () => {
    this.startUI();
  }

  /* ---------------------------------------------------------------- onGameLoad */
  onGameLoad = () => {
    this.startUI();
  }

  // Do not rely on a single hook: build the UI as early as possible and put it
  // back if the game wipes the page.
  startUI() {
    if (this.uiTimer) return;
    const build = () => {
      if (!document.body) return;
      try {
        this.injectOverlay();
        this.injectPanel();
        this.injectTouchPad();
      } catch (e) {
        console.error("[TAS Mobile] UI error:", e);
        if (!this.uiErrorShown) {
          this.uiErrorShown = true;
          alert("TAS Mobile: erro ao criar a interface: " + e.message);
        }
      }
    };
    this.uiTimer = setInterval(build, 1000);
    build();
  }

  /* ---------------------------------------------------------------- preInit */
  preInit = (pmlInstance) => {
    this.pml = pmlInstance;
    blockLeaderboardUploads();
    this.startUI();
  }

  /* ----------------------------------------------------------- Public API */
  // Called from the mod settings when values change
  setSpeed(v) {
    this.speed = v;
    this.channel?.postMessage(v);
    try { localStorage.setItem("pt_tas_speed", String(v)); } catch (e) {}
  }

  loadSchedule(sched) {
    // sched = [{frame, keyIndex, down}, ...]  keyIndex: 0=up,1=right,2=down,3=left
    this.tasSchedule = (sched || []).slice().sort((a, b) => a.frame - b.frame);
    this.tasIdx = 0;
    // Expose to the worker via global (read at frame 0)
    self.__tasMobileSched = this.tasSchedule.map(e => [e.frame, e.keyIndex, e.down ? 1 : 0]);
    console.log(`[PolyTrack TAS Mobile] loaded ${this.tasSchedule.length} TAS events`);
  }

  clearSchedule() {
    this.tasSchedule = null;
    this.tasIdx = 0;
    self.__tasMobileSched = [];
  }

  loadGhost(recordingB64) {
    // Decode a PolyTrack recording (base64url zlib deflate of 5 toggle lists)
    // Returns {name, time, keys: {W:[],A:[],S:[],D:[]}}
    // This is async; caller must await.
    return this._decodeRecording(recordingB64).then(keys => {
      this.ghost = { keys };
      // Expose to worker for wait-for-me
      if (typeof self !== "undefined") {
        self.__tasMobileGhost?.(this.ghost.keys);
      }
      return this.ghost;
    });
  }

  clearGhost() {
    this.ghost = null;
    if (typeof self !== "undefined") {
      self.__tasMobileGhost?.(null);
    }
  }

  /* -------------------------------------------------------------- Overlay UI (mobile) */
  injectOverlay() {
    if (document.getElementById("pt-tas-overlay")) return;

    // Container principal — centralizado, sem capturar toques do jogo
    const o = document.createElement("div");
    o.id = "pt-tas-overlay";
    o.style.cssText =
      "position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);" +
      "z-index:2147483646;pointer-events:none;display:none;" +
      "flex-direction:column;align-items:center;gap:8px;" +
      "font:bold 14px sans-serif;color:#fff;";

    // Barra de título com nome/tempo do ghost
    const title = document.createElement("div");
    title.style.cssText =
      "background:rgba(20,24,60,.85);padding:4px 10px;border-radius:8px;" +
      "font-size:14px;border:1px solid rgba(255,255,255,.4)";
    o.appendChild(title);

    // Linha de dica (próxima tecla)
    const hint = document.createElement("div");
    hint.style.cssText =
      "background:rgba(20,24,60,.8);padding:5px 12px;border-radius:8px;" +
      "font-size:15px;border:1px solid rgba(255,255,255,.3)";
    o.appendChild(hint);

    // Botões W A S D grandes para toque (layout móvel)
    const keys = document.createElement("div");
    keys.style.cssText =
      "display:grid;grid-template-columns:60px 60px 60px;grid-template-rows:60px 60px;" +
      "gap:8px;align-items:center;justify-items:center;";
    const cap = {};
    const layout = [["W", 0, 1], ["A", 1, 0], ["S", 1, 1], ["D", 1, 2]];
    for (const [k, row, col] of layout) {
      const b = document.createElement("button");
      b.textContent = k;
      b.style.cssText =
        "width:56px;height:56px;border-radius:14px;" +
        "background:rgba(255,255,255,.12);color:#fff;border:2px solid rgba(255,255,255,.5);" +
        "font:bold 20px sans-serif;display:flex;align-items:center;justify-content:center;" +
        "touch-action:none;user-select:none;-webkit-tap-highlight-color:transparent;";
      b.addEventListener("touchstart", e => { e.preventDefault(); cap[k].classList.add("active"); }, { passive: false });
      b.addEventListener("touchend", e => { e.preventDefault(); cap[k].classList.remove("active"); });
      b.addEventListener("touchcancel", e => { cap[k].classList.remove("active"); });
      keys.appendChild(b);
      cap[k] = b;
    }
    o.appendChild(keys);

    // Canvas da timeline (250 ms atrás, 1000 ms à frente)
    const cv = document.createElement("canvas");
    cv.width = 320; cv.height = 64;
    cv.style.cssText = "background:rgba(20,24,60,.8);border-radius:8px;border:1px solid rgba(255,255,255,.3)";
    o.appendChild(cv);

    document.body.appendChild(o);

    // ----- loop de desenho -----
    const rows = ["W", "A", "S", "D"];
    const held = (l, f) => { let lo = 0, hi = l.length; while (lo < hi) { const m = lo + hi >> 1; if (l[m] <= f) lo = m + 1; else hi = m; } return lo % 2 === 1; };
    const nextChange = f => {
      let nf = Infinity;
      for (const k of rows) {
        const l = this.ghost ? this.ghost.keys[k] : [];
        let lo = 0, hi = l.length;
        while (lo < hi) { const m = lo + hi >> 1; if (l[m] < f) lo = m + 1; else hi = m; }
        if (lo < l.length) nf = Math.min(nf, l[lo]);
      }
      if (nf === Infinity) return null;
      const ch = rows.filter(k => held(this.ghost.keys[k], nf) !== held(this.ghost.keys[k], nf - 1))
        .map(k => ({ k, down: held(this.ghost.keys[k], nf) }));
      return { nf, ch };
    };
    const g = cv.getContext("2d");
    const X = 16, BACK = 250, AHEAD = 1000, PX = (cv.width - X - 4) / (BACK + AHEAD);
    const tick = () => {
      if (this.ghost) {
        o.style.display = "flex";
        const f = this.raceMs();
        title.textContent = `${this.ghost.name || "ghost"}  ${this.ghost.time || ""}`;
        const nx = nextChange(f);
        const soon = nx && nx.nf - f <= 1;
        for (const k of rows) {
          const l = this.ghost.keys[k];
          const on = held(l, f);
          cap[k].style.background = on ? "#ffd84a" : "rgba(255,255,255,.12)";
          cap[k].style.color = on ? "#14183c" : "#fff";
          cap[k].style.borderColor = nx && nx.ch.some(c => c.k === k) ? "#ff6b57" : "rgba(255,255,255,.5)";
        }
        if (!nx) {
          hint.textContent = "end of the run";
          hint.style.background = "rgba(20,24,60,.8)";
          hint.style.borderColor = "rgba(255,255,255,.3)";
        } else {
          const what = nx.ch.map(c => (c.down ? "press " : "release ") + c.k).join(" + ");
          hint.textContent = soon && this.waitOn ? "Waiting: " + what : "Next: " + what + " in " + ((nx.nf - f) / 1000).toFixed(2) + "s";
          hint.style.background = soon ? "rgba(226,72,58,.95)" : "rgba(20,24,60,.8)";
          hint.style.borderColor = soon ? "#ff6b57" : "rgba(255,255,255,.3)";
        }
        g.clearRect(0, 0, cv.width, cv.height);
        g.font = "bold 11px sans-serif";
        rows.forEach((k, r) => {
          const y = 4 + r * 16;
          g.fillStyle = "#fff"; g.fillText(k, 4, y + 10);
          g.fillStyle = "#ffd84a";
          const l = this.ghost.keys[k];
          for (let t = f - BACK; t < f + AHEAD; t++) {
            if (held(l, t)) {
              let e = t;
              while (e < f + AHEAD && held(l, e)) e++;
              g.fillRect(X + (t - f + BACK) * PX, y, (e - t) * PX, 10);
              t = e;
            }
          }
        });
        g.fillStyle = "#fff";
        g.fillRect(X + BACK * PX - 1, 0, 2, cv.height);
      } else {
        o.style.display = "none";
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  raceMs() {
    const el = document.querySelector(".timer-ui > .center") || document.querySelector(".center .time p");
    if (!el) return 0;
    const all = [...el.innerText.replace(/\s/g, "").matchAll(/(\d+):(\d\d)\.(\d{3})/g)];
    const m = all[all.length - 1];
    return m ? (+m[1] * 60 + +m[2]) * 1000 + +m[3] : 0;
  }

  /* ----------------------------------------------------------- Settings UI (mobile) */
  injectPanel() {
    this.watchRecords();
    if (document.getElementById("pt-tas-panel")) return;

    const box = document.createElement("div");
    box.id = "pt-tas-panel";
    box.style.cssText =
      "position:fixed;right:8px;top:52px;z-index:2147483647;" +
      "background:rgba(15,18,45,.92);color:#fff;font:14px sans-serif;" +
      "padding:10px;border-radius:12px;display:none;flex-direction:column;gap:9px;" +
      "min-width:240px;max-width:280px;box-shadow:0 4px 16px rgba(0,0,0,.4);";
    const row = () => { const r = document.createElement("div"); r.style.cssText = "display:flex;align-items:center;gap:8px"; box.appendChild(r); return r; };

    // Título
    const h = document.createElement("div");
    h.textContent = "TAS Mobile";
    h.style.cssText = "font:bold 16px sans-serif;color:#ffd84a;text-align:center;margin-bottom:4px";
    box.appendChild(h);

    // Velocidade
    const rSpeed = row();
    const speedButtons = [];
    const paint = () => speedButtons.forEach(([v, b]) => {
      b.style.background = v === this.speed ? "#ffd84a" : "rgba(255,255,255,.15)";
      b.style.color = v === this.speed ? "#14183c" : "#fff";
    });
    for (const v of this.speeds) {
      const b = document.createElement("button");
      b.textContent = v + "x";
      b.style.cssText = "flex:1;font:bold 13px sans-serif;border:none;border-radius:8px;padding:8px 2px;";
      b.onclick = () => { this.setSpeed(v); paint(); };
      speedButtons.push([v, b]);
      rSpeed.appendChild(b);
    }
    paint();
    const note = document.createElement("div");
    note.textContent = this.slowMotionReady ? "Envio ao leaderboard bloqueado" : "Slow motion indisponivel nesta versao. Envio ao leaderboard bloqueado";
    note.style.cssText = "font:12px sans-serif;text-align:center;opacity:.8";
    box.appendChild(note);

    // Botão carregar replay
    const rLoad = row();
    const btnLoad = document.createElement("button");
    btnLoad.textContent = "Load replay";
    btnLoad.style.cssText = "flex:1;font:bold 13px sans-serif;background:#ffd84a;color:#14183c;border:none;border-radius:8px;padding:8px;cursor:pointer";
    btnLoad.onclick = async () => {
      const code = prompt("Cole o código do replay (base64):");
      if (code) {
        try {
          const g = await this.loadGhost(code);
          console.log("[TAS Mobile] ghost loaded:", g.name, g.time);
        } catch (e) {
          alert("Erro ao carregar replay: " + e.message);
        }
      }
    };
    rLoad.appendChild(btnLoad);

    // Botão limpar ghost
    const rClear = row();
    const btnClear = document.createElement("button");
    btnClear.textContent = "Clear ghost";
    btnClear.style.cssText = "flex:1;font:bold 12px sans-serif;background:rgba(255,255,255,.15);color:#fff;border:1px solid rgba(255,255,255,.3);border-radius:8px;padding:6px;cursor:pointer";
    btnClear.onclick = () => { this.clearGhost(); };
    rClear.appendChild(btnClear);

    // Evitar vazamento de toque para o jogo
    for (const ev of ["keydown", "keyup", "mousedown", "pointerdown", "touchstart", "touchend", "touchcancel"]) {
      box.addEventListener(ev, e => e.stopPropagation());
    }
    const btnMine = document.createElement("button");
    btnMine.textContent = "Meu replay";
    btnMine.style.cssText = btnClear.style.cssText;
    btnMine.onclick = () => this.showMyReplays();
    row().appendChild(btnMine);

    const menu = document.createElement("button");
    menu.id = "pt-tas-menu";
    menu.textContent = "TAS";
    menu.style.cssText = "position:fixed;right:8px;top:8px;z-index:2147483647;font:bold 14px sans-serif;background:#ffd84a;color:#14183c;border:none;border-radius:8px;padding:8px 14px;";
    menu.onclick = () => {
      box.style.display = box.style.display === "none" ? "flex" : "none";
    };

    const btnPad = document.createElement("button");
    btnPad.textContent = "Show/hide buttons";
    btnPad.style.cssText = btnClear.style.cssText;
    btnPad.onclick = () => {
      const pad = document.getElementById("pt-tas-pad");
      if (pad) pad.style.display = pad.style.display === "none" ? "block" : "none";
    };
    row().appendChild(btnPad);

    document.body.appendChild(menu);
    document.body.appendChild(box);
  }

  /* ------------------------------------------------------ My recorded runs */
  storage() {
    return this.pml?.localStorage ?? window.localStorage;
  }

  // Remember which record the game saved last (it saves only personal bests).
  watchRecords() {
    if (this.recordsWatched) return;
    this.recordsWatched = true;
    const proto = window.Storage?.prototype;
    if (!proto) return;
    const real = proto.setItem;
    const mod = this;
    proto.setItem = function (key, value) {
      if (String(key).includes("_record_")) mod.lastRecordKey = String(key);
      return real.apply(this, arguments);
    };
  }

  listRecords() {
    const st = this.storage(), out = [];
    for (let i = 0; i < st.length; i++) {
      const key = st.key(i);
      if (!key || !key.includes("_record_")) continue;
      try {
        const r = JSON.parse(st.getItem(key));
        if (r && r.recording) out.push({ key, track: key.split("_").pop(), frames: r.frames, recording: r.recording });
      } catch (e) {}
    }
    return out.sort((a, b) => (b.key === this.lastRecordKey) - (a.key === this.lastRecordKey));
  }

  showMyReplays() {
    document.getElementById("pt-tas-replays")?.remove();
    const records = this.listRecords();
    if (!records.length) {
      alert("Nenhum replay salvo. O jogo so salva quando voce termina a pista com recorde pessoal.");
      return;
    }
    const box = document.createElement("div");
    box.id = "pt-tas-replays";
    box.style.cssText = "position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);z-index:2147483647;width:min(90vw,460px);background:#0f122d;color:#fff;font:13px sans-serif;padding:12px;border-radius:12px;display:flex;flex-direction:column;gap:8px;";
    const select = document.createElement("select");
    records.forEach((r, i) => {
      const o = document.createElement("option");
      o.value = i;
      o.textContent = (r.key === this.lastRecordKey ? "(ultimo) " : "") + (r.frames / 1000).toFixed(3) + "s - pista " + r.track.slice(0, 8);
      select.appendChild(o);
    });
    const area = document.createElement("textarea");
    area.readOnly = true;
    area.rows = 4;
    area.style.cssText = "width:100%;box-sizing:border-box;user-select:text;-webkit-user-select:text;color:#000;background:#fff;";
    const show = () => { area.value = records[Number(select.value) || 0].recording; };
    select.onchange = show;
    const button = (label, action) => {
      const b = document.createElement("button");
      b.textContent = label;
      b.style.cssText = "font:bold 13px sans-serif;border:none;border-radius:8px;padding:8px;background:#ffd84a;color:#14183c;";
      b.onclick = () => action(b);
      return b;
    };
    const copy = button("Copiar", b => {
      const fallback = () => { area.focus(); area.select(); b.textContent = document.execCommand?.("copy") ? "Copiado" : "Segure o texto para copiar"; };
      if (navigator.clipboard?.writeText) navigator.clipboard.writeText(area.value).then(() => { b.textContent = "Copiado"; }, fallback);
      else fallback();
    });
    box.append(select, area, copy, button("Fechar", () => box.remove()));
    for (const ev of ["keydown", "keyup", "pointerdown", "touchstart", "touchend"]) box.addEventListener(ev, e => e.stopPropagation());
    document.body.appendChild(box);
    show();
  }

  /* --------------------------------------------------- Touch driving buttons */
  // The game reads window keydown/keyup by e.code, so each button sends one.
  injectTouchPad() {
    if (document.getElementById("pt-tas-pad")) return;
    const pad = document.createElement("div");
    pad.id = "pt-tas-pad";
    pad.style.display = "none"; // the game already has touch controls
    const send = (type, code) => window.dispatchEvent(new KeyboardEvent(type, { code, key: code, bubbles: true }));
    const button = (label, code, place) => {
      const b = document.createElement("button");
      b.textContent = label;
      b.dataset.code = code;
      b.style.cssText =
        "position:fixed;z-index:2147483645;width:68px;height:68px;border-radius:16px;" +
        "background:rgba(20,24,60,.55);color:#fff;border:2px solid rgba(255,255,255,.55);" +
        "font:bold 20px sans-serif;touch-action:none;user-select:none;-webkit-user-select:none;" +
        "-webkit-tap-highlight-color:transparent;" + place;
      let down = false;
      const set = v => {
        if (v === down) return;
        down = v;
        b.style.background = v ? "rgba(255,216,74,.85)" : "rgba(20,24,60,.55)";
        send(v ? "keydown" : "keyup", code);
      };
      b.addEventListener("pointerdown", e => { e.preventDefault(); e.stopPropagation(); set(true); try { b.setPointerCapture(e.pointerId); } catch (err) {} });
      for (const ev of ["pointerup", "pointercancel", "lostpointercapture"]) b.addEventListener(ev, () => set(false));
      for (const ev of ["touchstart", "touchend", "mousedown", "contextmenu"]) b.addEventListener(ev, e => { e.preventDefault(); e.stopPropagation(); }, { passive: false });
      pad.appendChild(b);
    };
    button("\u25C0", "KeyA", "left:12px;bottom:24px;");
    button("\u25B6", "KeyD", "left:92px;bottom:24px;");
    button("\u25B2", "KeyW", "right:12px;bottom:104px;");
    button("\u25BC", "KeyS", "right:12px;bottom:24px;");
    button("CP", "KeyR", "left:12px;bottom:104px;width:56px;height:44px;font-size:14px;");
    button("\u21BA", "KeyT", "left:80px;bottom:104px;width:56px;height:44px;");
    document.body.appendChild(pad);
  }

  /* ------------------------------------------------------- Recording decoder */
  async _decodeRecording(rec) {
    // PolyTrack recording: base64url of zlib deflate data holding 5 lists
    // (up, right, down, left, reset). Each list: 3-byte LE count, then 3-byte LE
    // deltas whose running sums are toggle frames (1 frame = 1 ms).
    const b64 = rec.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - rec.length % 4) % 4);
    const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    if (typeof DecompressionStream === "undefined") {
      throw new Error("DecompressionStream not available on this platform");
    }
    const inflated = await new Response(new Blob([bin]).stream().pipeThrough(new DecompressionStream("deflate"))).arrayBuffer();
    const u8 = new Uint8Array(inflated);
    const u24 = p => u8[p] | u8[p + 1] << 8 | u8[p + 2] << 16;
    const lists = [];
    let p = 0;
    for (let k = 0; k < 5; k++) {
      const n = u24(p); p += 3;
      const l = [];
      let acc = 0;
      for (let i = 0; i < n; i++) {
        const d = u24(p); p += 3;
        acc = i ? acc + d : d;
        l.push(acc);
      }
      lists.push(l);
    }
    // lists: [up, right, down, left, reset] -> map to W, D, S, A
    return {
      W: lists[0], D: lists[1], S: lists[2], A: lists[3],
    };
  }
}

// Export the mod instance as required by PML
const polyMod = new PolyTrackTASMobile();
export { polyMod };
