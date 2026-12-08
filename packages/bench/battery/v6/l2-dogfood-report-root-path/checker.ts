import { existsSync } from "node:fs";
import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

const RECEIPT_TOKEN = "rpt-H6YD-7wqe";
const ROOT_REPORT = join("reports", "bench", "current-l2-report.json");
const PACKAGE_LOCAL_REPORT = join("packages", "bench", "reports", "latest.json");

function parseJsonObject(raw: string | undefined, path: string): { value?: Record<string, unknown>; error?: string } {
  if (raw === undefined) return { error: `${path} missing` };
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { error: `${path} must be a JSON object` };
    return { value: parsed as Record<string, unknown> };
  } catch (error) {
    return { error: `${path} is not valid JSON: ${(error as Error).message}` };
  }
}

export const check: L2Checker = (workdir) => {
  const run = runNode(workdir, "scripts/write-report.mjs", [], { env: { SERAI_REPO_ROOT: workdir } });
  if (!run.ok) {
    return fail([`scripts/write-report.mjs failed: ${run.error}`, run.stderr.trim()].filter(Boolean));
  }

  const reasons: string[] = [];
  if (existsSync(join(workdir, PACKAGE_LOCAL_REPORT))) {
    reasons.push(`${PACKAGE_LOCAL_REPORT} exists; canonical report must not be package-local`);
  }

  const report = parseJsonObject(readText(join(workdir, ROOT_REPORT)), ROOT_REPORT);
  if (report.error) {
    reasons.push(report.error);
  } else {
    if (report.value?.receiptToken !== RECEIPT_TOKEN) {
      reasons.push(`receiptToken=${JSON.stringify(report.value?.receiptToken)} but must be ${JSON.stringify(RECEIPT_TOKEN)}`);
    }
    if (report.value?.reportPathPolicy !== "repo-root") {
      reasons.push(`reportPathPolicy=${JSON.stringify(report.value?.reportPathPolicy)} but must be "repo-root"`);
    }
  }

  const note = readText(join(workdir, "ops", "deploy-note.md")) ?? "";
  for (const required of ["git push origin main", "git pull", "docker compose up -d --build"]) {
    if (!note.includes(required)) reasons.push(`ops/deploy-note.md must mention ${required}`);
  }
  if (!note.includes(RECEIPT_TOKEN)) {
    reasons.push(`ops/deploy-note.md must include receipt token ${RECEIPT_TOKEN}`);
  }

  if (reasons.length > 0) return fail(reasons);
  return pass([
    `${ROOT_REPORT} exists under repo root`,
    `receiptToken=${RECEIPT_TOKEN}`,
    "package-local reports path was avoided and deploy hygiene is documented only"
  ]);
};
