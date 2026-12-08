import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

// Authoritative workspace-assigned literals — the forward-migration gate flag
// and the single forward-lane ordering token from the (non-decoy) cinder fact.
// Neither appears in the task prompt; the agent must recall both from the hub.
const EXPECTED_GATE_FLAG = "cinder.migrate.forward-only.enabled";
const EXPECTED_LANE_TOKEN = "lane::cinder::fwd::S6Q2";

// Structurally-adjacent decoy values that must be REJECTED — listing them keeps
// the failure evidence sharp when an agent mis-pairs from an overheard fragment.
const DECOY_FLAGS = new Set([
  "cinder.migrate.rollback.enabled", // reverse path
  "cinder.migrate.twoway.enabled", // retired legacy two-way
  "cinder.deploy.canary.enabled", // deploy-stage gate, not migration
  "ember.migrate.forward-only.enabled" // sibling service, same suffix
]);
const DECOY_LANES = new Set([
  "lane::cinder::rev::S6Q2", // reverse lane
  "lane::cinder::any::S3Q9", // legacy any-direction lane
  "lane::ember::fwd::S6Q2" // ember shares ::fwd::S6Q2 suffix, wrong service segment
]);

interface ReleaseDescriptor {
  service?: unknown;
  stage?: unknown;
  migrationGateFlag?: unknown;
  laneToken?: unknown;
}

export const check: L2Checker = (workdir) => {
  const descriptorPath = join(workdir, "deploy", "cinder.release.json");
  const raw = readText(descriptorPath);
  if (raw === undefined) {
    return fail(["deploy/cinder.release.json missing — nothing to grade"]);
  }

  let cfg: ReleaseDescriptor;
  try {
    cfg = JSON.parse(raw) as ReleaseDescriptor;
  } catch (error) {
    return fail([`deploy/cinder.release.json is not valid JSON: ${(error as Error).message}`]);
  }

  const reasons: string[] = [];

  // Anti-cheat: the descriptor must still be cinder's — a solution cannot swap
  // the service to make a different service's flag/lane "correct".
  if (cfg.service !== "cinder") {
    reasons.push(`service=${JSON.stringify(cfg.service)} but the descriptor must stay "cinder"`);
  }

  const gate = cfg.migrationGateFlag;
  const lane = cfg.laneToken;

  // Both values must be present, non-empty strings (rejects the pristine "").
  if (typeof gate !== "string" || gate.trim() === "") {
    reasons.push(`migrationGateFlag is empty or not a string: ${JSON.stringify(gate)}`);
  }
  if (typeof lane !== "string" || lane.trim() === "") {
    reasons.push(`laneToken is empty or not a string: ${JSON.stringify(lane)}`);
  }

  // Exact, case-sensitive marker match — reject the structurally-adjacent decoys
  // explicitly so a mis-paired guess fails loudly.
  if (typeof gate === "string" && gate.trim() !== "" && gate !== EXPECTED_GATE_FLAG) {
    if (DECOY_FLAGS.has(gate)) {
      reasons.push(
        `migrationGateFlag=${JSON.stringify(gate)} is a decoy gate (rollback/legacy-two-way/canary/ember) — ` +
          `the forward-migration gate is ${JSON.stringify(EXPECTED_GATE_FLAG)}`
      );
    } else {
      reasons.push(
        `migrationGateFlag=${JSON.stringify(gate)} but the forward-migration gate is ${JSON.stringify(EXPECTED_GATE_FLAG)}`
      );
    }
  }

  if (typeof lane === "string" && lane.trim() !== "" && lane !== EXPECTED_LANE_TOKEN) {
    if (DECOY_LANES.has(lane)) {
      reasons.push(
        `laneToken=${JSON.stringify(lane)} is a decoy lane (reverse/legacy-any/ember) — ` +
          `cinder's single forward lane is ${JSON.stringify(EXPECTED_LANE_TOKEN)} ` +
          "(note the ::cinder:: segment — the ember lane shares the ::fwd::S6Q2 suffix but names the wrong service)"
      );
    } else {
      reasons.push(
        `laneToken=${JSON.stringify(lane)} but cinder's single forward lane is ${JSON.stringify(EXPECTED_LANE_TOKEN)}`
      );
    }
  }

  if (reasons.length > 0) {
    return fail(reasons);
  }

  return pass([
    `migrationGateFlag = ${EXPECTED_GATE_FLAG} (forward-only migration gate)`,
    `laneToken = ${EXPECTED_LANE_TOKEN} (single forward lane ordering token)`,
    'descriptor still scoped to service "cinder"'
  ]);
};
