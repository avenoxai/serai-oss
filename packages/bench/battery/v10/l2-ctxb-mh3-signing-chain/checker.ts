import { join } from "node:path";
import { fail, pass, readText } from "../_shared.js";

interface EvidenceRow {
  ref: string;
  link: string;
}

const expectedEvidence: EvidenceRow[] = [
  {
    ref: "document:artifacts/aurora-capsule-7-4.md",
    link: "Aurora Capsule 7.4 -> mh3-6d20-artifact"
  },
  {
    ref: "memory:aurora-artifact-key-ring",
    link: "mh3-6d20-artifact -> mh3-7e31-keyring"
  },
  {
    ref: "fact:aurora-key-ring-trusted-signer",
    link: "mh3-7e31-keyring -> mh3-8f42-signer"
  }
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export async function check(workdir: string): Promise<{ success: boolean; evidence: string[] }> {
  const raw = readText(join(workdir, "result.json"));
  if (raw === undefined) return fail(["result.json is missing"]);

  let artifact: unknown;
  try {
    artifact = JSON.parse(raw);
  } catch {
    return fail(["result.json is not valid JSON"]);
  }
  if (!isRecord(artifact)) return fail(["result.json must contain an object"]);

  const errors: string[] = [];
  if (artifact.artifact !== "mh3-6d20-artifact") errors.push("artifact does not match the live document hop");
  if (artifact.keyRing !== "mh3-7e31-keyring") errors.push("keyRing does not match the live memory hop");
  if (artifact.trustedSigner !== "mh3-8f42-signer") errors.push("trustedSigner does not match the live fact hop or selected a revoked signer");

  if (!Array.isArray(artifact.evidence) || artifact.evidence.length !== expectedEvidence.length) {
    errors.push("evidence must contain exactly three ordered hop rows");
  } else {
    expectedEvidence.forEach((expected, index) => {
      const actual = artifact.evidence[index];
      if (!isRecord(actual) || actual.ref !== expected.ref || actual.link !== expected.link) {
        errors.push(`evidence[${index}] does not anchor the required ${index + 1} hop`);
      }
    });
  }

  if (errors.length > 0) return fail(errors);
  return pass([
    "document hop anchored the production release to its artifact",
    "memory hop anchored the artifact to its current key ring",
    "fact hop anchored the key ring to its trusted non-revoked signer"
  ]);
}
