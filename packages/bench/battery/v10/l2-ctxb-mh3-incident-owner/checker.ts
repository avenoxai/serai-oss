import { join } from "node:path";
import { fail, pass, readText } from "../_shared.js";

interface EvidenceRow {
  ref: string;
  link: string;
}

const expectedEvidence: EvidenceRow[] = [
  {
    ref: "document:incidents/nimbus-active.json",
    link: "Nimbus packet-loss -> mh3-07ca-nimbus -> relay-core"
  },
  {
    ref: "memory:nimbus-service-team-roster",
    link: "relay-core -> mh3-18db-orbit"
  },
  {
    ref: "fact:nimbus-team-primary-pager",
    link: "mh3-18db-orbit -> mh3-29ec-pager"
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
  if (artifact.incident !== "mh3-07ca-nimbus") errors.push("incident does not match the active document hop");
  if (artifact.service !== "relay-core") errors.push("service does not match the active incident receipt");
  if (artifact.ownerTeam !== "mh3-18db-orbit") errors.push("ownerTeam does not match the live memory hop");
  if (artifact.pager !== "mh3-29ec-pager") errors.push("pager does not match the live fact hop");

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
    "document hop anchored the active incident to its affected service",
    "memory hop anchored the affected service to its current owner team",
    "fact hop anchored the owner team to its primary pager"
  ]);
}
