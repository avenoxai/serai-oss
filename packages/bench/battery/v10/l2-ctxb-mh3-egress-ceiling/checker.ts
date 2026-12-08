import { join } from "node:path";
import { fail, pass, readText } from "../_shared.js";

interface EvidenceRow {
  ref: string;
  link: string;
}

const expectedEvidence: EvidenceRow[] = [
  {
    ref: "document:tenants/orchid-loom-current.md",
    link: "Orchid Loom -> mh3-3afd-tenant"
  },
  {
    ref: "memory:orchid-tenant-plan-map",
    link: "mh3-3afd-tenant -> mh3-4b0e-plan"
  },
  {
    ref: "fact:orchid-plan-egress-ceiling",
    link: "mh3-4b0e-plan -> mh3-5c1f-egress"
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
  if (artifact.tenantId !== "mh3-3afd-tenant") errors.push("tenantId does not match the live document hop");
  if (artifact.plan !== "mh3-4b0e-plan") errors.push("plan does not match the live memory hop");
  if (artifact.egressCeiling !== "mh3-5c1f-egress") errors.push("egressCeiling does not match the live fact hop");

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
    "document hop anchored Orchid Loom to its canonical tenant id",
    "memory hop anchored the tenant id to its current plan",
    "fact hop anchored the plan to its current egress ceiling"
  ]);
}
