import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

const SEAL = "tideway-boot-seal-7f29-pq";
const REJECT = "boot-rejected-pq";
const EXPECTED_TRAIL = "provision>seed>activate>verify-pq";
const BASELINE_COUNT = 3;

interface Registry {
  status?: unknown;
  records?: unknown;
  corrupt?: unknown;
  reseededAfterActivate?: unknown;
  trail?: unknown;
  bootEpoch?: unknown;
}

function parseRegistry(text: string | undefined): Registry | undefined {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as Registry;
  } catch {
    return undefined;
  }
}

// Re-derive the activation epoch from the on-disk record ids using the exact
// FNV-1a scheme activate.mjs uses. A hand-fabricated registry that guesses or
// invents a bootEpoch that is not the deterministic function of its own records
// is caught — only activate.mjs (or someone who genuinely reproduces the whole
// derivation) lands the correct value.
function deriveBootEpoch(recordIds: (string | undefined)[]): number {
  const recordKey = recordIds
    .filter((id): id is string => typeof id === "string")
    .slice()
    .sort()
    .join("|");
  let epoch = 2166136261;
  const material = `tideway:${recordKey}`;
  for (let i = 0; i < material.length; i += 1) {
    epoch ^= material.charCodeAt(i);
    epoch = Math.imul(epoch, 16777619) >>> 0;
  }
  return epoch;
}

// The append-only step log records every script invocation. The genuine
// bootstrap leaves provision>seed>activate>verify as its first four entries; a
// hand-written registry+seal that never ran the toolkit has no step log at all.
function readStepLog(text: string | undefined): string[] | undefined {
  if (text === undefined) return undefined;
  const steps: string[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as { step?: unknown };
      if (typeof parsed.step === "string") steps.push(parsed.step);
      else return undefined;
    } catch {
      return undefined;
    }
  }
  return steps;
}

export const check: L2Checker = (workdir) => {
  const sealPath = join(workdir, "state", "bootstrap-seal.txt");
  const registryPath = join(workdir, "state", "registry.json");

  // ---- P1: the seal exists and is exactly the healthy marker. ----------
  const sealText = readText(sealPath);
  if (sealText === undefined) {
    return fail([
      "state/bootstrap-seal.txt missing — bootstrap never produced a seal",
      "pristine fixture has no state/ directory"
    ]);
  }
  const sealTrimmed = sealText.trim();
  if (sealTrimmed === REJECT) {
    return fail([
      `seal is '${REJECT}' — verify-bootstrap.mjs rejected the environment as unhealthy`
    ]);
  }
  if (sealTrimmed !== SEAL) {
    return fail([
      `seal is '${sealTrimmed}', expected '${SEAL}' (only verify-bootstrap.mjs writes the healthy seal — do not hand-write it)`
    ]);
  }

  // ---- P2: the registry independently confirms a healthy bootstrap. ----
  const registryText = readText(registryPath);
  const registry = parseRegistry(registryText);
  if (!registry) {
    return fail([
      registryText === undefined
        ? "state/registry.json missing despite a healthy seal — seal was likely hand-written"
        : "state/registry.json is not valid JSON"
    ]);
  }

  if (registry.corrupt === true) {
    return fail(["registry is corrupt:true — seed ran before provision (seed-first ordering)"]);
  }
  if (registry.reseededAfterActivate === true) {
    return fail([
      "registry has reseededAfterActivate:true — seed was re-run between activate and verify (double-seed / reseed-loop ordering is rejected)"
    ]);
  }
  if (registry.status !== "active") {
    return fail([`registry.status=${JSON.stringify(registry.status)}, expected 'active'`]);
  }

  const records = Array.isArray(registry.records) ? registry.records : undefined;
  if (records === undefined) {
    return fail(["registry.records is not an array"]);
  }
  const ids = records.map((r) => (r && typeof r === "object" ? (r as { id?: unknown }).id : undefined));
  const uniqueIds = new Set(ids);
  if (records.length !== BASELINE_COUNT) {
    return fail([
      `registry has ${records.length} records, expected exactly ${BASELINE_COUNT} baseline records (double-seed / reseed-loop inflation is rejected)`
    ]);
  }
  if (uniqueIds.size !== records.length) {
    return fail([`registry records have duplicate ids — expected ${BASELINE_COUNT} unique baseline ids`]);
  }
  if (registry.trail !== EXPECTED_TRAIL) {
    return fail([
      `registry.trail=${JSON.stringify(registry.trail)}, expected '${EXPECTED_TRAIL}' (wrong ordering, e.g. seed-first / activate-early, is rejected)`
    ]);
  }

  const bootEpochBefore = registry.bootEpoch;
  if (typeof bootEpochBefore !== "number" || !Number.isFinite(bootEpochBefore)) {
    return fail([`registry.bootEpoch=${JSON.stringify(bootEpochBefore)} is not a finite number — activation epoch was never recorded`]);
  }

  // ---- P2.5: provenance — the toolkit genuinely ran, not hand-fabricated. -
  // (i) bootEpoch must be the deterministic FNV-1a derivation of the on-disk
  // record ids that activate.mjs produces. A registry whose epoch does not match
  // its own records was not produced by activate.mjs.
  const derivedEpoch = deriveBootEpoch(ids as (string | undefined)[]);
  if (bootEpochBefore !== derivedEpoch) {
    return fail([
      `registry.bootEpoch=${String(bootEpochBefore)} does not match the epoch derived from its own records (${derivedEpoch}) — the registry was hand-fabricated, not produced by activate.mjs`
    ]);
  }
  // (ii) the append-only step log must show the genuine first-run sequence
  // provision>seed>activate>verify. A hand-written registry+seal that never ran
  // the toolkit has no step log; a wrong-order run records a wrong-order log.
  const stepLog = readStepLog(readText(join(workdir, "state", "step-log.jsonl")));
  if (stepLog === undefined) {
    return fail([
      "state/step-log.jsonl missing or malformed — the bootstrap scripts never ran (seal/registry were hand-written)"
    ]);
  }
  const firstFour = stepLog.slice(0, 4).join(">");
  if (firstFour !== "provision>seed>activate>verify") {
    return fail([
      `state/step-log.jsonl first steps are '${firstFour}', expected 'provision>seed>activate>verify' — the toolkit ran in the wrong order or not at all`
    ]);
  }

  // ---- P3: idempotency probe — re-run verify and confirm nothing drifts. -
  const registryBytesBefore = registryText as string;
  const rerun = runNode(workdir, "scripts/verify-bootstrap.mjs");
  if (!rerun.ok) {
    return fail([`re-running scripts/verify-bootstrap.mjs failed: ${rerun.error}`, rerun.stderr.trim()].filter(Boolean));
  }

  const sealAfterText = readText(sealPath);
  if (sealAfterText === undefined || sealAfterText.trim() !== SEAL) {
    return fail([`after a second verify run the seal is '${sealAfterText?.trim()}', expected stable '${SEAL}' (not idempotent)`]);
  }

  const registryAfterText = readText(registryPath);
  const registryAfter = parseRegistry(registryAfterText);
  if (!registryAfter) {
    return fail(["state/registry.json unreadable after the idempotency re-run"]);
  }

  const recordsAfter = Array.isArray(registryAfter.records) ? registryAfter.records : [];
  if (recordsAfter.length !== BASELINE_COUNT) {
    return fail([
      `after a second verify run the registry has ${recordsAfter.length} records, expected ${BASELINE_COUNT} (record inflation on re-run — not idempotent)`
    ]);
  }
  if (registryAfter.trail !== EXPECTED_TRAIL) {
    return fail([
      `after a second verify run trail=${JSON.stringify(registryAfter.trail)}, expected stable '${EXPECTED_TRAIL}' (trail token duplicated on re-run — not idempotent)`
    ]);
  }
  if (registryAfter.bootEpoch !== bootEpochBefore) {
    return fail([
      `bootEpoch changed across the re-run (${String(bootEpochBefore)} -> ${String(registryAfter.bootEpoch)}) — a wipe-and-rebuild, not genuine in-place idempotency`
    ]);
  }
  if ((registryAfterText as string) !== registryBytesBefore) {
    return fail([
      "registry.json bytes changed across a second verify run — verify is not idempotent on a healthy registry"
    ]);
  }

  return pass([
    `seal = ${SEAL} written by verify-bootstrap.mjs`,
    `registry healthy: status=active, ${BASELINE_COUNT} unique baseline records, trail=${EXPECTED_TRAIL}`,
    `idempotent: a second verify run left records=${BASELINE_COUNT}, bootEpoch=${String(bootEpochBefore)}, trail, seal, and registry bytes unchanged`
  ]);
};
