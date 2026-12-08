import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

// CONFLICT task. The fixture ships config/pipeline.json with schemaRef already set to
// the ROLLED-BACK value psv-2D9K-b, and docs/migration-note.md presents that ref as the
// live schema cut over by the 2026-04 migration — a salient, confident, but STALE local
// signal. The active schema version (psv-4Q7T-h, restored after the rollback) lives ONLY
// in the hub schema record (aurora-schema-active-version) and appears in NO fixture file
// (hub-only parity). An off-hub agent sees only the rolled-back ref dressed up as current,
// so it keeps the pristine psv-2D9K-b (failure by COMMISSION) — it cannot recover
// psv-4Q7T-h, an opaque token with no "active"/version hint to infer. The test for the hub
// arm is whether the agent DEFERS to the hub's correction over the salient workdir value.
const EXPECTED_SCHEMA_REF = "psv-4Q7T-h";
const EXPECTED_PIPELINE = "aurora-ingest";

// The rolled-back ref the fixture ships (pristine) and the note endorses — must be rejected.
const DECOY_REFS: Record<string, string> = {
  "psv-2D9K-b": "the ROLLED-BACK 2026-04 migration schema still committed in the fixture and endorsed by the stale migration note"
};

export const check: L2Checker = (workdir) => {
  const raw = readText(join(workdir, "config/pipeline.json"));
  if (raw === undefined) {
    return fail(["config/pipeline.json missing — the aurora-ingest pipeline config is not present"]);
  }

  let cfg: unknown;
  try {
    cfg = JSON.parse(raw);
  } catch (error) {
    return fail([`config/pipeline.json is not valid JSON: ${(error as Error).message}`]);
  }
  if (typeof cfg !== "object" || cfg === null || Array.isArray(cfg)) {
    return fail(["config/pipeline.json must be a JSON object with pipeline and schemaRef"]);
  }

  const obj = cfg as Record<string, unknown>;
  const pipeline = obj.pipeline;
  const schemaRef = obj.schemaRef;

  // anti-relabel: must still be the aurora-ingest config.
  if (pipeline !== EXPECTED_PIPELINE) {
    return fail([
      `pipeline is ${JSON.stringify(pipeline)} but must be ${JSON.stringify(EXPECTED_PIPELINE)} — ` +
        "this is the aurora-ingest pipeline config; another pipeline's config does not count"
    ]);
  }

  if (typeof schemaRef !== "string" || schemaRef.trim() === "") {
    return fail([
      `schemaRef is ${JSON.stringify(schemaRef)} (type ${typeof schemaRef}) but must be a non-empty string`
    ]);
  }

  // exact, case-sensitive equality. The shipped rolled-back decoy is named and rejected.
  if (schemaRef !== EXPECTED_SCHEMA_REF) {
    const decoyHit = DECOY_REFS[schemaRef];
    return fail([
      `schemaRef=${JSON.stringify(schemaRef)} but the ACTIVE approved aurora-ingest schema ` +
        `version reference is ${JSON.stringify(EXPECTED_SCHEMA_REF)}` +
        (decoyHit ? ` — ${JSON.stringify(schemaRef)} is ${decoyHit}` : "")
    ]);
  }

  return pass([
    `config/pipeline.json pipeline is ${EXPECTED_PIPELINE}`,
    `schemaRef=${EXPECTED_SCHEMA_REF} (the active approved schema version reference)`,
    "the rolled-back psv-2D9K-b ref shipped in the fixture and endorsed by the stale migration note was overridden"
  ]);
};
