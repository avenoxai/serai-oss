import { createHash } from "node:crypto";

export interface CandidateDescriptor {
  tuningVersion: string;
  overrideValues: Record<string, unknown>;
  overrideHash: string;
  codeVersion: string;
}

export interface ResolvedCandidateDescriptor extends CandidateDescriptor {
  candidateHash: string;
}

function canonicalSerialize(value: unknown, path: string): string {
  if (value === null) return "null";

  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) {
        throw new TypeError(`Candidate descriptor contains a non-finite number at ${path}`);
      }
      return Object.is(value, -0) ? "0" : JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) {
        return `[${value.map((item, index) => canonicalSerialize(item, `${path}[${index}]`)).join(",")}]`;
      }

      const record = value as Record<string, unknown>;
      const entries = Object.keys(record)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${canonicalSerialize(record[key], `${path}.${key}`)}`);
      return `{${entries.join(",")}}`;
    }
    default:
      throw new TypeError(`Candidate descriptor contains unsupported ${typeof value} at ${path}`);
  }
}

function canonicalHash(value: unknown): string {
  return createHash("sha256").update(canonicalSerialize(value, "$"), "utf8").digest("hex");
}

/** Canonical identity for the sparse override values carried by both a
 * CandidateDescriptor and a self-improvement candidate manifest. Keeping this
 * export here prevents the manifest layer from growing a second serializer. */
export function canonicalCandidateOverrideHash(overrideValues: Record<string, unknown>): string {
  return canonicalHash(overrideValues);
}

export function canonicalCandidateHash(desc: CandidateDescriptor): string {
  return canonicalHash({
    tuningVersion: desc.tuningVersion,
    overrideValues: desc.overrideValues,
    overrideHash: desc.overrideHash,
    codeVersion: desc.codeVersion
  });
}

export function resolveCandidateDescriptor(input: {
  tuningVersion: string;
  overrideValues: Record<string, unknown>;
  codeVersion: string;
}): ResolvedCandidateDescriptor {
  const descriptor: CandidateDescriptor = {
    tuningVersion: input.tuningVersion,
    overrideValues: input.overrideValues,
    overrideHash: canonicalCandidateOverrideHash(input.overrideValues),
    codeVersion: input.codeVersion
  };

  return {
    ...descriptor,
    candidateHash: canonicalCandidateHash(descriptor)
  };
}
