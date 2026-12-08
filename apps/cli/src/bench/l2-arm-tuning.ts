import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

import type { L2ArmId, L2ArmTuningOverrideMetadata } from "@serai/bench";
import {
  resolveWorkspaceTuningWithProvenance,
  sha256,
  type HubTuning,
  type WorkspaceTuningProvenance,
  type WorkspaceTuningResolution,
  type WorkspaceTuningStore
} from "@serai/core";

type JsonObject = Record<string, unknown>;

interface ArmTuningConfigEntry {
  label?: string;
  overridesFile: string;
}

export type L2ArmTuningOverrides = Partial<Record<L2ArmId, L2ArmTuningOverrideMetadata>>;

function isObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseObjectFile(path: string, label: string): JsonObject {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`${label} is not readable JSON (${path}): ${(error as Error).message}`);
  }
  if (!isObject(parsed)) throw new Error(`${label} must contain one JSON object (${path}).`);
  return parsed;
}

function parseArm(value: string): Exclude<L2ArmId, "hub-off"> {
  const normalized = value.trim();
  if (normalized === "incumbent" || normalized === "hub-incumbent") return "hub-incumbent";
  if (normalized === "candidate" || normalized === "hub-candidate") return "hub-candidate";
  if (normalized === "off" || normalized === "hub-off") {
    throw new Error("arm tuning cannot target hub-off: that arm must remain hub-free.");
  }
  throw new Error(`Unknown arm tuning key "${value}". Expected incumbent or candidate.`);
}

function parseEntry(value: unknown, arm: string): ArmTuningConfigEntry {
  if (typeof value === "string" && value.trim()) return { overridesFile: value.trim() };
  if (!isObject(value)) throw new Error(`armTuning.${arm} must be an overrides-file string or object.`);
  if (typeof value.overridesFile !== "string" || !value.overridesFile.trim()) {
    throw new Error(`armTuning.${arm}.overridesFile must be a non-empty string.`);
  }
  if (value.label !== undefined && (typeof value.label !== "string" || !value.label.trim())) {
    throw new Error(`armTuning.${arm}.label must be a non-empty string when provided.`);
  }
  return {
    overridesFile: value.overridesFile.trim(),
    ...(typeof value.label === "string" ? { label: value.label.trim() } : {})
  };
}

/**
 * Loads the additive bench sweep config accepted through the CLI's existing
 * `--file` flag. Override paths are relative to the config file, not process cwd.
 */
export function loadL2ArmTuningConfig(configPath: string, cwd: string = process.cwd()): L2ArmTuningOverrides {
  const resolvedConfigPath = isAbsolute(configPath) ? resolve(configPath) : resolve(cwd, configPath);
  const config = parseObjectFile(resolvedConfigPath, "bench-l2 sweep config");
  if (config.schemaVersion !== 1) throw new Error("bench-l2 sweep config schemaVersion must equal 1.");
  if (!isObject(config.armTuning)) throw new Error("bench-l2 sweep config armTuning must be an object.");

  const result: L2ArmTuningOverrides = {};
  for (const [rawArm, rawEntry] of Object.entries(config.armTuning)) {
    const arm = parseArm(rawArm);
    if (result[arm]) throw new Error(`armTuning declares ${arm} more than once.`);
    const entry = parseEntry(rawEntry, rawArm);
    const sourcePath = isAbsolute(entry.overridesFile)
      ? resolve(entry.overridesFile)
      : resolve(dirname(resolvedConfigPath), entry.overridesFile);
    const rawValues = parseObjectFile(sourcePath, `armTuning.${rawArm} overrides file`);
    const values = isObject(rawValues.values) ? rawValues.values : rawValues;
    result[arm] = {
      label: entry.label ?? rawArm,
      sourcePath,
      overrideHash: sha256(values),
      values
    };
  }
  return result;
}

export function assertL2ArmTuningSelected(arms: readonly L2ArmId[], overrides: L2ArmTuningOverrides): void {
  for (const arm of Object.keys(overrides) as L2ArmId[]) {
    if (!arms.includes(arm)) {
      throw new Error(`arm tuning ${overrides[arm]?.label ?? arm} targets ${arm}, but that arm is absent from --arms.`);
    }
  }
}

export function matchL2ArmTuningOverride(
  arm: L2ArmId,
  tuning: HubTuning,
  declared: L2ArmTuningOverrideMetadata | undefined
): L2ArmTuningOverrideMetadata | undefined {
  if (!declared) return undefined;
  const mismatches: string[] = [];
  for (const [knobKey, expectedValue] of Object.entries(declared.values)) {
    const knob = tuning.knobs[knobKey];
    if (!knob) {
      mismatches.push(`${knobKey}=missing`);
      continue;
    }
    if (sha256(knob.value) !== sha256(expectedValue)) {
      mismatches.push(`${knobKey}=active:${JSON.stringify(knob.value)} expected:${JSON.stringify(expectedValue)}`);
    }
  }
  if (mismatches.length > 0) {
    throw new Error(
      `arm tuning ${declared.label} does not match active ${arm} workspace tuning; activate the override before the live run: ${mismatches.join("; ")}`
    );
  }
  return { ...declared, effectiveTuningVersion: tuning.tuningVersion };
}

/**
 * The operator's next step after a refused bench stamp. A constant: nothing read from the store or
 * an exception is ever interpolated into it. Every verb and flag is registered in cli-help.ts.
 */
export const TUNING_REFUSAL_NEXT_STEP =
  "Next: run `hub tuning show --workspace <workspace>` and `hub tuning revisions --workspace <workspace>` to find the active row, then `hub tuning activate --revisionId <id> --approvalId <id>` for a revision that validates, and re-run.";

/**
 * The next step after a post-run refusal because the tuning moved while the battery ran. Activation
 * is the wrong advice here: the workspace already carries a tuning that applies, it just is not the
 * one every cell ran under. Also a constant, also built only from registered verbs; the caller
 * appends the report path that holds the paid outcomes.
 */
export const TUNING_CHANGED_MID_RUN_NEXT_STEP =
  "Next: the tuning changed while the battery ran, so nothing was stamped (no experiment event, metric snapshot or receipt). Confirm the active tuning with `hub tuning show --workspace <workspace>`, wait until it settles, and re-run the battery; the raw outcomes are kept in the run's report file, marked invalid: true.";

export interface BenchRunTuningOptions {
  /** Total reads for a transient ACTIVE_TUNING_READ_FAILED (default 3). */
  attempts?: number;
  /** Injectable so the retry path is testable without real timers. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The tuning a bench measurement is allowed to publish under, with where it came from.
 *
 * `resolveWorkspaceTuning` never throws: a failed read, or an active override the current code can
 * no longer apply, hands back DEFAULT_TUNING (and warns on stderr). That is right for the runtime
 * and wrong for a measurement — the run would be stamped with the default `tuningVersion` while the
 * workspace actually carries an override nobody could read. So every bench stamp site resolves
 * through here and refuses an INVALID_EVIDENCE resolution:
 * - ACTIVE_TUNING_READ_FAILED (the backend never answered) is retried with 500ms/1000ms backoff,
 *   because the L2 stamp sits between completed agent spend and event persistence;
 * - STORED_TUNING_OVERRIDE_INVALID (the row WAS read and cannot apply) is deterministic, so it fails
 *   on the first attempt instead of paying backoff for the same answer.
 * The failure message carries only fixed codes and the workspace id — never exception text, which
 * can hold credentialed URLs.
 */
export async function resolveBenchRunTuning(
  store: WorkspaceTuningStore,
  workspaceId: string,
  options: BenchRunTuningOptions = {}
): Promise<WorkspaceTuningResolution> {
  const requested = options.attempts;
  const attempts = typeof requested === "number" && Number.isFinite(requested) ? Math.max(1, Math.floor(requested)) : 3;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  let last: WorkspaceTuningResolution | undefined;
  let made = 0;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const resolution = await resolveWorkspaceTuningWithProvenance(store, workspaceId);
    made += 1;
    if (resolution.provenance.measurementStatus === "VALID") return resolution;
    last = resolution;
    if (resolution.provenance.error === "STORED_TUNING_OVERRIDE_INVALID") break;
    if (attempt + 1 < attempts) await sleep(500 * (attempt + 1));
  }
  throw new Error(
    `INVALID_EVIDENCE: ${workspaceId} workspace tuning defaulted after error (${last?.provenance.error ?? "UNKNOWN"}) on ${made} attempt(s); refusing to stamp a measurement with a tuning it never read. ${TUNING_REFUSAL_NEXT_STEP}`
  );
}

export interface L2ArmTuningPreflight {
  /** Declared overrides, matched and stamped with the provenance of the tuning they matched. */
  activeArmTuningOverrides: Partial<Record<L2ArmId, L2ArmTuningOverrideMetadata>>;
  /** What every hub arm's workspace tuning was when the run started, declared override or not. */
  provenance: Partial<Record<L2ArmId, WorkspaceTuningProvenance>>;
}

/**
 * Resolve EVERY hub arm's workspace tuning before any L2 cell spends a model call, not only the
 * arms that declare an override. A stored override the current code cannot apply is
 * deterministic, so it is knowable up front; before this it surfaced only at the post-run stamp,
 * after the whole battery's agent spend, and discarded every outcome.
 */
export async function preflightL2ArmTunings(
  store: WorkspaceTuningStore,
  input: {
    arms: readonly L2ArmId[];
    workspaceByArm: Partial<Record<L2ArmId, string>>;
    declared: Partial<Record<L2ArmId, L2ArmTuningOverrideMetadata>>;
  },
  options: BenchRunTuningOptions = {}
): Promise<L2ArmTuningPreflight> {
  const activeArmTuningOverrides: L2ArmTuningPreflight["activeArmTuningOverrides"] = {};
  const provenance: L2ArmTuningPreflight["provenance"] = {};
  for (const arm of Object.keys(input.declared) as L2ArmId[]) {
    if (!input.workspaceByArm[arm]) throw new Error(`arm tuning ${input.declared[arm]?.label ?? arm} has no hub workspace.`);
  }
  for (const arm of input.arms) {
    const workspaceId = input.workspaceByArm[arm];
    if (!workspaceId) continue; // hub-off and arms without a hub workspace run no workspace tuning
    const resolved = await resolveL2ArmRuntimeTuning(store, workspaceId, arm, input.declared[arm], options);
    provenance[arm] = resolved.provenance;
    if (resolved.metadata) activeArmTuningOverrides[arm] = resolved.metadata;
  }
  return { activeArmTuningOverrides, provenance };
}

/**
 * The tuning an L2 run stamps on its experiment events, re-read after the cells ran and checked
 * against the pre-flight. The re-read keeps the transient-retry contract (it sits between completed
 * spend and event persistence); a tuning whose content changed mid-run is refused, because the
 * cells ran under a mix of configurations and neither label is true.
 */
export async function resolveL2RunTuningStamp(
  store: WorkspaceTuningStore,
  input: {
    arms: readonly L2ArmId[];
    workspaceByArm: Partial<Record<L2ArmId, string>>;
    preflight: Partial<Record<L2ArmId, WorkspaceTuningProvenance>>;
  },
  options: BenchRunTuningOptions = {}
): Promise<{ tuningVersions: Partial<Record<L2ArmId, string>>; tuningProvenance: Partial<Record<L2ArmId, WorkspaceTuningProvenance>> }> {
  const tuningVersions: Partial<Record<L2ArmId, string>> = {};
  const tuningProvenance: Partial<Record<L2ArmId, WorkspaceTuningProvenance>> = {};
  for (const arm of input.arms) {
    const workspaceId = input.workspaceByArm[arm];
    if (!workspaceId) continue;
    const { provenance } = await resolveBenchRunTuning(store, workspaceId, options);
    const before = input.preflight[arm];
    if (before && (before.effectiveTuningHash !== provenance.effectiveTuningHash || before.tuningVersion !== provenance.tuningVersion)) {
      throw new Error(
        `INVALID_EVIDENCE: ${arm} workspace tuning changed during the run (${before.tuningVersion} -> ${provenance.tuningVersion}); refusing to stamp cells that ran under more than one tuning. ${TUNING_CHANGED_MID_RUN_NEXT_STEP}`
      );
    }
    tuningVersions[arm] = provenance.tuningVersion;
    tuningProvenance[arm] = provenance;
  }
  return { tuningVersions, tuningProvenance };
}

/** Resolve through the same workspace store path the child session-start uses, then
 * pin the declared file values before they are handed to frame/capsule consumers.
 * The resolution goes through {@link resolveBenchRunTuning}, so an arm whose workspace tuning
 * could not be read fails BEFORE a model cell runs instead of being measured as defaults, and a
 * declared override's metadata carries the provenance of the tuning it was matched against. */
export async function resolveL2ArmRuntimeTuning(
  store: WorkspaceTuningStore,
  workspaceId: string,
  arm: L2ArmId,
  declared?: L2ArmTuningOverrideMetadata,
  options: BenchRunTuningOptions = {}
): Promise<{ tuning: HubTuning; metadata?: L2ArmTuningOverrideMetadata; provenance: WorkspaceTuningProvenance }> {
  const { tuning, provenance } = await resolveBenchRunTuning(store, workspaceId, options);
  const matched = matchL2ArmTuningOverride(arm, tuning, declared);
  return { tuning, provenance, ...(matched ? { metadata: { ...matched, tuningProvenance: provenance } } : {}) };
}
