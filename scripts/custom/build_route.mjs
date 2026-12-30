import fs from "node:fs";
import path from "node:path";
import { PolyTrackSim } from "./podeser/sim/engine.mjs";
import { ReplayRecorder } from "./podeser/sim/replay.mjs";
const [trackPath, replayPath, outPath] = process.argv.slice(2);
const sim = await PolyTrackSim.create(path.resolve("podeser/vendor/polytrack/0.6.3"));
const track = sim.loadTrackFile(trackPath);
const carId = sim.createCar(track);
const toggles = ReplayRecorder.deserialize(fs.readFileSync(replayPath, "utf8").trim());
const points = [];
let state = null;
for (let f = 0; f < 60000; f++) {
  state = sim.step(carId, ReplayRecorder.getControlsAtFrame(toggles, f), 1);
  if (f % 25 === 0 || state.hasFinished) points.push([state.position.x, state.position.y, state.position.z]);
  if (state.hasFinished) break;
}
const cumLen = [0];
for (let i = 1; i < points.length; i++) {
  const a = points[i-1], b = points[i];
  cumLen.push(cumLen[i-1] + Math.hypot(b[0]-a[0], b[1]-a[1], b[2]-a[2]));
}
fs.writeFileSync(outPath, JSON.stringify({ points, cumLen }));
console.log(`route points=${points.length} totalLen=${cumLen[cumLen.length-1].toFixed(1)}m finishFrames=${state.finishFrames}`);
sim.dispose();
