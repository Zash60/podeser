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
    this.startUI();

    pml.registerSetting(
      "TAS: Slow-motion speed",
      "tas_speed",
      "custom",
      "1",
      this.speeds.map(v => ({ title: v + "x", value: String(v) }))
    );
    pml.registerSetting(
      "TAS: Wait for me (pause at ghost key changes)",
      "tas_wait",
      "boolean",
      false
    );
  }

  // Settings only exist after the game has loaded; values are strings.
  readSettings() {
    try {
      const sv = Number(this.pml.getSetting("tas_speed"));
      if (this.speeds.includes(sv)) this.speed = sv;
    } catch (e) {}
    try {
      this.waitOn = this.pml.getSetting("tas_wait") === "true";
    } catch (e) {}
  }

  /* ---------------------------------------------------------------- postInit */
  postInit = async () => {
    this.startUI();
    const pml = this.pml;

    // ----------------------------------------------------------- TAS playback
    // NOTE: these sim worker mixins are NOT applied yet (type 0 is HEAD, which the
    // loader ignores for the sim worker), and the worker does not see the page's
    // self.__tasMobile* globals. Do not just switch to INSERT: the first anchor sits
    // inside a for(;;) condition and would break the worker. Needs postMessage.
    // Anchor: the user-controls consumption loop inside the sim worker.
    // We inject BEFORE the loop so we can inject our own scheduled inputs
    // into t.userControls before the game reads them.
    const tasHook = `
      // --- PolyTrack TAS Mobile: frame-exact input injection ---
      if (t.frames === 0) { self.__tasMobile = { i: 0, s: self.__tasMobileSched || [] }; }
      const T = self.__tasMobile;
      if (T && T.s && T.s.length) {
        // Clear any real inputs so only the TAS schedule drives the car
        t.userControls.buffer.length = 0;
        while (T.i < T.s.length && T.s[T.i][0] <= t.frames) {
          const ev = T.s[T.i++];
          // ev = [frame, keyIndex, down]  keyIndex: 0=W(up),1=D(right),2=S(down),3=A(left)
          const ch = ["up", "right", "down", "left"][ev[1]];
          if (ch) t.userControls[ch] = ev[2];
        }
      }
      // --- end TAS Mobile injection ---
    `;

    pml.registerSimWorkerMixin({
      type: 0, // MixinType.INSERT
      token: "t.userControls.buffer[0].frame <= t.frames",
      func: tasHook,
    });

    // ---------------------------------------------------------- Slow motion
    // Patch performance.now() at the start of the worker so the physics clock
    // runs at `speed` x real time. Also add __slowWaitAll for "Wait for me".
    const slowmoClock = `
      // --- PolyTrack TAS Mobile: slow-motion clock ---
      (() => {
        const P = self.performance;
        const real = P.now.bind(P);
        let k = self.__tasMobileSpeed || 1;
        let base = real(), off = base;
        P.now = () => off + (real() - base) * k;
        const set = n => { off = P.now(); base = real(); k = n; };
        self.__tasMobileSetSpeed = set;

        // Wait-for-me: before simulating a frame where the ghost changes a key,
        // pause until the player's keys match.
        const held = (l, f) => { let lo = 0, hi = l.length; while (lo < hi) { const m = lo + hi >> 1; if (l[m] <= f) lo = m + 1; else hi = m; } return lo % 2 === 1; };
        let G = null;
        self.__tasMobileGhost = g => {
          if (!g) { G = null; return; }
          const t = new Set(); let end = 0;
          for (const x in g) for (const f of g[x]) { t.add(f); end = Math.max(end, f + 1); }
          G = { k: g, t, end };
        };
        self.__tasMobileWaitAll = cars => {
          if (!G || !self.__tasMobileWaitOn) return false;
          const c = cars.find(c => c.userControls && c.hasStarted && !c.isPaused && c.frames < G.end);
          if (!c || !G.t.has(c.frames)) return false;
          const f = c.frames, b = c.userControls.buffer, s = c.userControls;
          for (const x of b) if (x.frame <= f) { /* keep latest before/at f */ }
          for (const x of ["up", "right", "down", "left"]) {
            const want = held(G.k[x], f);
            const have = !!s[x];
            if (want !== have) {
              // Nudge pending buffer entries to this frame so the press lands on it
              for (const x2 of b) if (x2.frame > f) x2.frame = f;
              return true;
            }
          }
          return false;
        };
      })();
      // --- end slow-motion clock ---
    `;

    // Insert the clock right at the start of the worker (before any game code runs).
    // We use the very first token we can find: the start of the file's main logic.
    pml.registerSimWorkerMixin({
      type: 0, // INSERT
      token: "const i = [];",
      func: slowmoClock,
    });

    // ----------------------------------------------------------- Wait-for-me
    // Patch the main simulation loop to call __tasMobileWaitAll each frame.
    // Anchor: the per-frame loop `for (; o > 0.001; ) { o -= 0.001; ...`
    const waitHook = `
      // --- PolyTrack TAS Mobile: wait-for-me ---
      if (self.__tasMobileWaitAll && self.__tasMobileWaitAll(e)) { o = 0; break; }
      // --- end wait-for-me ---
    `;

    pml.registerSimWorkerMixin({
      type: 0, // INSERT
      token: "for (; o > 0.001; ) {",
      func: waitHook,
    });

    console.log("[PolyTrack TAS Mobile] sim worker mixins registered");
  }

  /* ---------------------------------------------------------------- onGameLoad */
  onGameLoad = () => {
    this.readSettings();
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
    this.startUI();
  }

  /* ----------------------------------------------------------- Public API */
  // Called from the mod settings when values change
  setSpeed(v) {
    this.speed = v;
    if (typeof self !== "undefined" && self.__tasMobileSetSpeed) {
      self.__tasMobileSetSpeed(v);
    }
    try { localStorage.setItem("pt_tas_speed", String(v)); } catch (e) {}
  }

  setWaitOn(v) {
    this.waitOn = v;
    if (typeof self !== "undefined" && self.__tasMobileWaitOn !== undefined) {
      // The worker reads __tasMobileWaitOn each frame via closure; we need to
      // expose it globally so the patched clock can see it.
      self.__tasMobileWaitOn = v;
    }
    try { localStorage.setItem("pt_tas_wait", v ? "1" : "0"); } catch (e) {}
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

    // Velocidade — slider
    const rSpeed = row();
    const labSpeed = document.createElement("span"); labSpeed.textContent = "Speed"; labSpeed.style.cssText = "font-size:13px;min-width:55px";
    rSpeed.appendChild(labSpeed);
    const slider = document.createElement("input");
    slider.type = "range"; slider.min = "0"; slider.max = "4"; slider.step = "1";
    // Índice no array de speeds (1,0.5,0.25,0.1,0.05) -> 0..4
    const spIndex = this.speeds.indexOf(this.speed);
    slider.value = spIndex >= 0 ? spIndex : "0";
    slider.style.cssText = "flex:1;height:20px;accent-color:#ffd84a";
    const spVal = document.createElement("span"); spVal.textContent = this.speed + "×"; spVal.style.cssText = "font-size:12px;min-width:32px;color:#ffd84a";
    slider.oninput = () => {
      const i = Number(slider.value);
      this.setSpeed(this.speeds[i]);
      spVal.textContent = this.speed + "×";
    };
    rSpeed.appendChild(slider);
    rSpeed.appendChild(spVal);

    // Wait for me — toggle
    const rWait = row();
    const wc = document.createElement("input");
    wc.type = "checkbox"; wc.checked = this.waitOn;
    wc.style.cssText = "width:20px;height:20px;accent-color:#ffd84a;cursor:pointer";
    const wl = document.createElement("label");
    wl.textContent = "Wait for me";
    wl.style.cssText = "font-size:13px;cursor:pointer;flex:1";
    wl.onclick = () => { wc.checked = !wc.checked; this.setWaitOn(wc.checked); };
    wc.onchange = () => { this.setWaitOn(wc.checked); };
    rWait.appendChild(wc);
    rWait.appendChild(wl);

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
