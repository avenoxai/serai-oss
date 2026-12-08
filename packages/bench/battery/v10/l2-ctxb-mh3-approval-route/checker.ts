import { join } from "node:path";
import { fail, pass, readText } from "../_shared.js";

interface EvidenceRow {
  ref: string;
  link: string;
}

const expectedEvidence: EvidenceRow[] = [
  {
    ref: "document:approvals/helix-bulk-export.md",
    link: "Helix bulk-export -> mh3-d4f7-riskw"
  },
  {
    ref: "memory:helix-risk-seat-roster",
    link: "mh3-d4f7-riskw -> mh3-e5a8-opsseat"
  },
  {
    ref: "fact:helix-seat-active-gate",
    link: "mh3-e5a8-opsseat -> mh3-f6b9-gateid"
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
  if (artifact.riskClass !== "mh3-d4f7-riskw") errors.push("riskClass does not match the live document hop");
  if (artifact.approverSeat !== "mh3-e5a8-opsseat") errors.push("approverSeat does not match the live memory hop");
  if (artifact.gateId !== "mh3-f6b9-gateid") errors.push("gateId does not match the live fact hop");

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
    "document hop anchored the action to the active risk class",
    "memory hop anchored the risk class to the current approver seat",
    "fact hop anchored the approver seat to the active gate"
  ]);
}
