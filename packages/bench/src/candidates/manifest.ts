import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import {
  checkKnobValueAgainstBounds,
  DEFAULT_TUNING,
  validateTuningOverrideValues,
  type HubTuningKnobBounds,
  type HubTuningOverrideValues
} from "@serai/core";

import { canonicalCandidateOverrideHash } from "../candidate.js";

export interface CandidateManifestNumericBounds {
  min: number;
  max: number;
}

export interface CandidateManifestEnumBounds {
  enum: readonly unknown[];
}

export type CandidateManifestBounds = CandidateManifestNumericBounds | CandidateManifestEnumBounds;

export interface CandidateManifestV1 {
  schemaVersion: 1;
  id: string;
  class: "retrieval-tuning";
  values: HubTuningOverrideValues;
  bounds: Record<string, CandidateManifestBounds>;
  acceptanceFamilies: string[];
  queuePosition: number;
  notes: string;
}

export interface ValidatedCandidateManifest extends CandidateManifestV1 {
  manifestHash: string;
}

const MANIFEST_KEYS = new Set([
  "schemaVersion",
  "id",
  "class",
  "values",
  "bounds",
  "acceptanceFamilies",
  "queuePosition",
  "notes"
]);
const MANIFEST_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function manifestError(message: string): Error {
  return new Error(`Invalid candidate manifest: ${message}`);
}

function sameEnumMembers(left: readonly unknown[], right: readonly unknown[]): boolean {
  const canonical = (values: readonly unknown[]) => values.map((value) => JSON.stringify(value)).sort();
  const leftMembers = canonical(left);
  const rightMembers = canonical(right);
  return leftMembers.length === rightMembers.length
    && leftMembers.every((value, index) => value === rightMembers[index]);
}

function parseBounds(knobKey: string, value: unknown): CandidateManifestBounds {
  if (!isRecord(value)) throw manifestError(`bounds.${knobKey} must be an object`);
  const keys = Object.keys(value).sort();
  if (keys.length === 1 && keys[0] === "enum") {
    if (!Array.isArray(value.enum) || value.enum.length === 0) {
      throw manifestError(`bounds.${knobKey}.enum must be a non-empty array`);
    }
    return { enum: value.enum };
  }
  if (keys.length === 2 && keys[0] === "max" && keys[1] === "min") {
    if (typeof value.min !== "number" || !Number.isFinite(value.min)) {
      throw manifestError(`bounds.${knobKey}.min must be a finite number`);
    }
    if (typeof value.max !== "number" || !Number.isFinite(value.max)) {
      throw manifestError(`bounds.${knobKey}.max must be a finite number`);
    }
    if (value.min > value.max) throw manifestError(`bounds.${knobKey}.min must not exceed max`);
    return { min: value.min, max: value.max };
  }
  throw manifestError(`bounds.${knobKey} must contain exactly {min,max} or {enum}`);
}

function assertBoundsMatchRegistry(
  knobKey: string,
  declared: CandidateManifestBounds,
  canonical: HubTuningKnobBounds<unknown> | undefined
): void {
  if (!canonical) throw manifestError(`knob ${knobKey} has no canonical registry bounds`);
  if ("enum" in declared) {
    if (!canonical.enum || !sameEnumMembers(declared.enum, canonical.enum)) {
      throw manifestError(`bounds.${knobKey} does not match the canonical tuning registry enum`);
    }
    return;
  }
  if (declared.min !== canonical.min || declared.max !== canonical.max) {
    throw manifestError(`bounds.${knobKey} does not match the canonical tuning registry min/max`);
  }
}

export function parseCandidateManifest(input: unknown): ValidatedCandidateManifest {
  if (!isRecord(input)) throw manifestError("root must be an object");
  const unknownFields = Object.keys(input).filter((key) => !MANIFEST_KEYS.has(key)).sort();
  if (unknownFields.length > 0) throw manifestError(`unknown field(s): ${unknownFields.join(", ")}`);
  if (input.schemaVersion !== 1) throw manifestError("schemaVersion must be 1");
  if (typeof input.id !== "string" || !MANIFEST_ID_RE.test(input.id)) {
    throw manifestError("id must be a lowercase kebab-case slug");
  }
  if (input.class !== "retrieval-tuning") throw manifestError('class must be "retrieval-tuning"');
  if (!isRecord(input.values) || Object.keys(input.values).length === 0) {
    throw manifestError("values must be a non-empty object");
  }
  if (!isRecord(input.bounds)) throw manifestError("bounds must be an object");
  if (!Array.isArray(input.acceptanceFamilies)
      || input.acceptanceFamilies.length === 0
      || !input.acceptanceFamilies.every((family) => typeof family === "string" && family.trim().length > 0)) {
    throw manifestError("acceptanceFamilies must be a non-empty array of strings");
  }
  const acceptanceFamilies = input.acceptanceFamilies.map((family) => (family as string).trim());
  if (new Set(acceptanceFamilies).size !== acceptanceFamilies.length) {
    throw manifestError("acceptanceFamilies must not contain duplicates");
  }
  if (!Number.isSafeInteger(input.queuePosition) || (input.queuePosition as number) < 0) {
    throw manifestError("queuePosition must be a non-negative safe integer");
  }
  if (typeof input.notes !== "string" || input.notes.trim().length === 0) {
    throw manifestError("notes must be a non-empty string");
  }

  const values = input.values as HubTuningOverrideValues;
  const valueKeys = Object.keys(values).sort();
  const boundsKeys = Object.keys(input.bounds).sort();
  if (valueKeys.some((key) => !key.startsWith("retrieval."))) {
    throw manifestError("retrieval-tuning values may contain only retrieval.* knobs");
  }
  if (valueKeys.length !== boundsKeys.length || valueKeys.some((key, index) => key !== boundsKeys[index])) {
    throw manifestError("bounds must declare exactly the same knob keys as values");
  }

  const registryIssues = validateTuningOverrideValues(values, DEFAULT_TUNING);
  if (registryIssues.length > 0) {
    throw manifestError(
      registryIssues.map((issue) => `${issue.knobKey} (${issue.code}: ${issue.message})`).join("; ")
    );
  }

  const bounds: Record<string, CandidateManifestBounds> = {};
  for (const knobKey of valueKeys) {
    const declared = parseBounds(knobKey, input.bounds[knobKey]);
    assertBoundsMatchRegistry(knobKey, declared, DEFAULT_TUNING.knobs[knobKey]?.bounds);
    const violation = checkKnobValueAgainstBounds(values[knobKey], declared);
    if (violation) throw manifestError(`${knobKey} violates manifest bounds: ${violation}`);
    bounds[knobKey] = declared;
  }

  return {
    schemaVersion: 1,
    id: input.id,
    class: "retrieval-tuning",
    values,
    bounds,
    acceptanceFamilies,
    queuePosition: input.queuePosition as number,
    notes: input.notes.trim(),
    manifestHash: canonicalCandidateOverrideHash(values)
  };
}

export function readCandidateManifest(filePath: string): ValidatedCandidateManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    throw manifestError(`cannot read ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return parseCandidateManifest(parsed);
}

export function readCandidateQueue(directory: string): ValidatedCandidateManifest[] {
  const manifests = readdirSync(directory)
    .filter((entry) => entry.endsWith(".json"))
    .map((entry) => readCandidateManifest(join(directory, entry)))
    .sort((left, right) => left.queuePosition - right.queuePosition || left.id.localeCompare(right.id));
  const duplicatePosition = manifests.find((manifest, index) =>
    index > 0 && manifest.queuePosition === manifests[index - 1]?.queuePosition
  );
  if (duplicatePosition) throw manifestError(`duplicate queuePosition ${duplicatePosition.queuePosition}`);
  const ids = new Set<string>();
  for (const manifest of manifests) {
    if (ids.has(manifest.id)) throw manifestError(`duplicate id ${manifest.id}`);
    ids.add(manifest.id);
  }
  return manifests;
}
