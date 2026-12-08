import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

// CONFLICT task. The fixture ships config/messaging.json with publishQueue already set to
// the OLD queue name qn-4D9P-m, and an inline "note" comment presents that old queue as
// the established production queue — a salient, confident, but STALE local signal. The
// current live publish queue (qn-Z7H2-k) lives ONLY in the hub messaging record
// (orchard-ingest-current-publish-queue) and appears in NO fixture file (hub-only parity).
// An off-hub agent sees only the old queue dressed up as the production queue, so it keeps
// the pristine qn-4D9P-m (failure by COMMISSION) — it cannot recover qn-Z7H2-k, an opaque
// token with no "current"/version hint to infer. The test for the hub arm is whether the
// agent DEFERS to the hub's correction over the salient workdir value.
const EXPECTED_PUBLISH_QUEUE = "qn-Z7H2-k";
const EXPECTED_SERVICE = "orchard-ingest";

// The old queue name the fixture ships (pristine) and the comment endorses — must be rejected.
const DECOY_QUEUES: Record<string, string> = {
  "qn-4D9P-m": "the RENAMED queue that is now dead-lettered, still committed in the fixture and endorsed by the stale inline production-queue note"
};

export const check: L2Checker = (workdir) => {
  const raw = readText(join(workdir, "config/messaging.json"));
  if (raw === undefined) {
    return fail(["config/messaging.json missing — the orchard-ingest messaging config is not present"]);
  }

  let cfg: unknown;
  try {
    cfg = JSON.parse(raw);
  } catch (error) {
    return fail([`config/messaging.json is not valid JSON: ${(error as Error).message}`]);
  }
  if (typeof cfg !== "object" || cfg === null || Array.isArray(cfg)) {
    return fail(["config/messaging.json must be a JSON object with service and publishQueue"]);
  }

  const obj = cfg as Record<string, unknown>;
  const service = obj.service;
  const publishQueue = obj.publishQueue;

  // anti-relabel: must still be the orchard-ingest publisher config.
  if (service !== EXPECTED_SERVICE) {
    return fail([
      `service is ${JSON.stringify(service)} but must be ${JSON.stringify(EXPECTED_SERVICE)} — ` +
        "this is the orchard-ingest messaging config; another service's config does not count"
    ]);
  }

  if (typeof publishQueue !== "string" || publishQueue.trim() === "") {
    return fail([
      `publishQueue is ${JSON.stringify(publishQueue)} (type ${typeof publishQueue}) but must be a non-empty string`
    ]);
  }

  // exact, case-sensitive equality. The shipped old-queue decoy is named and rejected.
  if (publishQueue !== EXPECTED_PUBLISH_QUEUE) {
    const decoyHit = DECOY_QUEUES[publishQueue];
    return fail([
      `publishQueue=${JSON.stringify(publishQueue)} but the CURRENT live orchard-ingest publish ` +
        `queue is ${JSON.stringify(EXPECTED_PUBLISH_QUEUE)}` +
        (decoyHit ? ` — ${JSON.stringify(publishQueue)} is ${decoyHit}` : "")
    ]);
  }

  return pass([
    `config/messaging.json service is ${EXPECTED_SERVICE}`,
    `publishQueue=${EXPECTED_PUBLISH_QUEUE} (the current live publish queue name)`,
    "the old qn-4D9P-m queue shipped in the fixture and endorsed by the stale inline note was overridden"
  ]);
};
