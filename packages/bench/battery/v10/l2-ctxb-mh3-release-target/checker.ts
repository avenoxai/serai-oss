import { join } from "node:path";
import { fail, pass, readText } from "../_shared.js";

interface EvidenceRow {
  ref: string;
  link: string;
}

const expectedEvidence: EvidenceRow[] = [
  {
    ref: "document:releases/amber-kestrel-target.md",
    link: "Amber Kestrel -> mh3-a1c4-tarsvc"
  },
  {
    ref: "memory:amber-kestrel-service-route",
    link: "mh3-a1c4-tarsvc -> mh3-b2d5-indigo"
  },
  {
    ref: "fact:amber-kestrel-active-token",
    link: "mh3-b2d5-indigo -> mh3-c3e6-orbit"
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
  if (artifact.service !== "mh3-a1c4-tarsvc") errors.push("service does not match the live document hop");
  if (artifact.route !== "mh3-b2d5-indigo") errors.push("route does not match the live memory hop");
  if (artifact.deployToken !== "mh3-c3e6-orbit") errors.push("deployToken does not match the live fact hop");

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
    "document hop anchored Amber Kestrel to the live service",
    "memory hop anchored the live service to its current route",
    "fact hop anchored the current route to its active deploy token"
  ]);
}
