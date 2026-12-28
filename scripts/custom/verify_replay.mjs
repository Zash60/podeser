// Verify a .replay against a track in our sim (from scratch, no savestate).
// Usage: node scripts/custom/verify_replay.mjs <trackPath> <replayPath>
import fs from "node:fs";
import path from "node:path";
import { PolyTrackSim } from "../../sim/engine.mjs";
import { ReplayRecorder } from "../../sim/replay.mjs";

const ASSET_DIR = path.resolve("vendor/polytrack/0.6.3");
const trackPath = process.argv[2], replayPath = process.argv[3];
if (!trackPath || !replayPath) { console.error("usage: verify_replay.mjs <track> <replay>"); process.exit(2); }
const sim = await PolyTrackSim.create(ASSET_DIR);
const track = sim.loadTrackFile(trackPath);
const carId = sim.createCar(track);
const toggles = ReplayRecorder.deserialize(fs.readFileSync(replayPath, "utf8").trim());
console.log(`toggles: ${Object.entries(toggles).map(([k,v])=>`${k}=${v.length}(last=${v[v.length-1]})`).join(" ")}`);
let state = null;
for (let f = 0; f < 400000; f++) {
  const ctrl = ReplayRecorder.getControlsAtFrame(toggles, f);
  state = sim.step(carId, ctrl, 1);
  if (f % 2000 === 0) console.log(`f=${f} speed=${state.speedKmh.toFixed(0)} pos=(${state.position.x.toFixed(0)},${state.position.y.toFixed(0)},${state.position.z.toFixed(0)}) nextCP=${state.nextCheckpointIndex} ctrl=${JSON.stringify(ctrl)}`);
  if (state.hasFinished) break;
}
console.log(`track=${track.metadata.name} frames=${state.frames} finished=${state.hasFinished} finishFrames=${state.finishFrames} finishSec=${state.finishFrames?state.finishFrames/1000:null} speed=${state.speedKmh.toFixed(1)} pos=(${state.position.x.toFixed(2)},${state.position.y.toFixed(2)},${state.position.z.toFixed(2)}) nextCP=${state.nextCheckpointIndex}`);
sim.dispose();
