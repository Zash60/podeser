// Offline simulator: runs PolyTrack's own physics WASM in Node.
// Based on sim/engine.mjs (polytrackengine) which works with large tracks like Solaris.
// Needs: sim_assets/{polytrack_physics.js, polytrack_physics.wasm}, msgs.json, tracks/<slug>.json
const fs = require('fs'), path = require('path');
const { PolyTrackSim } = require('../../sim/engine.mjs');

const A = path.join(__dirname, 'sim_assets');
const ASSET_DIR = path.join(__dirname, '..', '..', 'vendor', 'polytrack', '0.6.3');

// Decode/encode recording (formato reverse-engineerado do jogo)
const zlib = require('zlib');
const LISTS = ['up', 'right', 'down', 'left', 'reset'];
function encodeRecording(lists) {
  const parts = [];
  for (const k of LISTS) {
    const l = lists[k] || [], b = Buffer.alloc(3 + 3 * l.length);
    b.writeUIntLE(l.length, 0, 3);
    let prev = 0;
    l.forEach((f, i) => { b.writeUIntLE(i === 0 ? f : f - prev, 3 + 3 * i, 3); prev = f; });
    parts.push(b);
  }
  return zlib.deflateSync(Buffer.concat(parts)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function decodePos(last) {
  const b = Buffer.from(last);
  const off = (b[11] & 2) ? 17 : 14;
  return [b.readFloatLE(off), b.readFloatLE(off + 4), b.readFloatLE(off + 8)];
}

async function createSim() {
  // 1. Carrega msgs.json (mensagem messageType 0 = Init do simulation worker)
  const msgs = JSON.parse(fs.readFileSync(path.join(A, 'msgs.json'), 'utf8'));
  const msgArray = Array.isArray(msgs) ? msgs : [msgs];
  const init = msgArray.find(m => m.messageType === 0 && m.isRealtime === false);
  if (!init) throw new Error('msgs.json: messageType 0 (Init) not found');

  // 2. Carrega track (messageType 3) ou usa TRACK env var
  let trackCreate;
  if (process.env.TRACK) {
    trackCreate = JSON.parse(fs.readFileSync(path.join(A, 'tracks', process.env.TRACK + '.json'), 'utf8'));
  } else {
    trackCreate = msgArray.find(m => m.messageType === 3);
  }

  // 3. Instancia o WASM via PolyTrackSim (contexto isolado, funciona com tracks grandes)
  const sim = await PolyTrackSim.create(ASSET_DIR);
  const mod = sim.mod;

  // 4. Carrega o arquivo .track da pista
  let trackPath;
  if (process.env.TRACK) {
    // Tenta encontrar o arquivo .track da pista
    const tracksDir = path.join(ASSET_DIR, 'tracks', 'custom');
    const files = fs.readdirSync(tracksDir);
    const match = files.find(f => f.toLowerCase().includes(process.env.TRACK.toLowerCase()));
    if (match) trackPath = path.join(tracksDir, match);
  }
  if (!trackPath) {
    // Default: Solaris
    trackPath = path.join(ASSET_DIR, 'tracks', 'custom', 'polytrack24pNp9m2uq.track');
  }
  const track = sim.loadTrackFile(trackPath);

  // 5. Cria o carro
  const carId = sim.createCar(track);

  const updateCarModel = mod._updateCarModel; // export direto: sem marshaling ccall/tick
  const ptr = sim.stateBufPtr;

  let dv = new DataView(mod.HEAPU8.buffer);
  const refreshDV = () => {
    if (mod.HEAPU8.buffer !== dv.buffer) dv = new DataView(mod.HEAPU8.buffer);
  };

  // Simulação com rejeição precoce
  function simulate(toggles, startFrame, limitFrame, opt = {}) {
    const events = [];
    for (const ch of LISTS) {
      for (const fr of toggles[ch] || []) if (fr > startFrame && fr < limitFrame) events.push(fr);
    }
    events.sort((a, b) => a - b);
    let ei = 0, f = startFrame;
    let maxImp = 0, lowSpeedRun = 0;
    let lastProgF = startFrame, bestProg = -1;
    const samples = opt.sampleEvery ? [] : null;

    while (f < limitFrame) {
      const ctrl = getControlsAtFrame(toggles, f);
      let next = ei < events.length ? events[ei] : limitFrame;
      if (next > limitFrame) next = limitFrame;
      const steps = next - f;
      for (let s = 0; s < steps; s++) {
        updateCarModel(carId, ctrl.up ? 1 : 0, ctrl.right ? 1 : 0, ctrl.down ? 1 : 0, ctrl.left ? 1 : 0, ctrl.reset ? 1 : 0, ptr);
        f++;
        refreshDV();
        const heap = mod.HEAPU8;
        const flags = heap[ptr + 11];
        if (flags & 2) {
          const ff = heap[ptr + 12] | (heap[ptr + 13] << 8) | (heap[ptr + 14] << 16);
          return { finished: true, finishFrames: ff, frame: f, maxImp, dead: null };
        }
        const numImp = heap[ptr + 42];
        if (numImp > 0) {
          for (let k = 0; k < numImp; k++) {
            const v = dv.getFloat32(ptr + 43 + k * 4, true);
            if (v > maxImp) maxImp = v;
          }
        }
        if ((f & 31) === 0) {
          const sp = dv.getFloat32(ptr + 7, true);
          if (Math.abs(sp) < 2) lowSpeedRun++; else lowSpeedRun = 0;
          if (lowSpeedRun >= 20 && f > 2600) {
            return { finished: false, finishFrames: null, frame: f, maxImp, dead: "stuck" };
          }
        }
        if (samples && f % opt.sampleEvery === 0) {
          const st = parseCarState(heap.subarray(ptr, ptr + 227));
          samples.push({ f, sp: st.speedKmh, x: st.position.x, y: st.position.y, z: st.position.z });
        }
      }
      while (ei < events.length && events[ei] <= f) ei++;
    }
    return { finished: false, finishFrames: null, frame: f, maxImp, dead: "timeout" };
  }

  function getControlsAtFrame(toggles, f) {
    const ctrl = { up: 0, right: 0, down: 0, left: 0, reset: 0 };
    for (const ch of LISTS) {
      const arr = toggles[ch] || [];
      let state = 0;
      for (const t of arr) {
        if (t <= f) state ^= 1;
      }
      ctrl[ch] = state;
    }
    return ctrl;
  }

  function parseCarState(buf) {
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const speedKmh = dv.getFloat32(7, true);
    const posX = dv.getFloat32(14, true);
    const posY = dv.getFloat32(18, true);
    const posZ = dv.getFloat32(22, true);
    return { speedKmh, position: { x: posX, y: posY, z: posZ } };
  }

  // Verificação do zero: re-simula do frame 0
  async function verify(toggles, maxFrames) {
    sim.resetCar(carId);
    refreshDV();
    const r = simulate(toggles, 0, maxFrames, {});
    return r;
  }

  // initFast: já feito na construção (car collision shape + track parts registrados)
  async function initFast() {
    return true;
  }

  // run: roda um replay completo e retorna o resultado
  const run = (recordingB64, targetFrames) => new Promise(res => {
    // Decodifica recordingB64 para toggles
    try {
      const raw = zlib.inflateSync(Buffer.from(recordingB64.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
      let offset = 0;
      const toggles = {};
      for (const ch of LISTS) {
        const count = raw.readUIntLE(offset, 3); offset += 3;
        const arr = [];
        let prev = 0;
        for (let i = 0; i < count; i++) {
          const delta = raw.readUIntLE(offset, 3); offset += 3;
          prev += delta;
          arr.push(prev);
        }
        toggles[ch] = arr;
      }
      const result = simulate(toggles, 0, targetFrames || 60000, {});
      res(result);
    } catch(e) {
      res({ finished: false, finishFrames: null, dead: "decode_error", error: e.message });
    }
  });

  const setBase = async () => true;
  const evalFrom = async () => ({ finished: false, dead: "not_implemented" });
  const probe = async () => ({});
  const raw = async (msg) => ({});

  return { run, initFast, setBase, evalFrom, probe, raw, verify };
}

module.exports = { createSim, encodeRecording, decodePos };
