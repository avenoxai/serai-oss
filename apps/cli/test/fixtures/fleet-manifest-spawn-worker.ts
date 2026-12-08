import { existsSync, writeFileSync } from "node:fs";

import { spawnFleetLanesInManifest } from "../../src/fleet-supervisor.js";

const [manifestPath, laneId, readyPath, barrierPath] = process.argv.slice(2);
if (!manifestPath || !laneId || !readyPath || !barrierPath) {
  throw new Error("fleet manifest spawn worker requires manifest, lane, ready, and barrier paths");
}

writeFileSync(readyPath, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
while (!existsSync(barrierPath)) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
}

const manifest = spawnFleetLanesInManifest(manifestPath, {
  onlyLaneId: laneId,
  darwin: false,
  readinessMs: 500
});
const lane = manifest.lanes.find((candidate) => candidate.laneId === laneId);
process.stdout.write(`${JSON.stringify({
  laneId,
  pid: lane?.pid,
  status: lane?.status
})}\n`);
