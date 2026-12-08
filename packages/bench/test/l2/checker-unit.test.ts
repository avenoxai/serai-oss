import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { loadBattery } from "../../src/l2/battery.js";
import { runL2TaskChecker } from "../../src/l2/checkers.js";
import type { L2TaskSpec } from "../../src/l2/types.js";
import { batteryDir, copyTaskFixture, removeWorkdir, writeText } from "./helpers.js";

const taskIds = [
  "l2-fact-deploy-flag",
  "l2-fact-port-matrix",
  "l2-fact-naming-prefix",
  "l2-needle-changelog",
  "l2-needle-schema-quirk",
  "l2-needle-flag-rename",
  "l2-proc-build-order",
  "l2-proc-release-ritual",
  "l2-anti-default-config",
  "l2-anti-retry-storm",
  "l2-conv-commit-format",
  "l2-conv-report-layout",
  "l2-synth-env-matrix",
  "l2-synth-incident-fix"
];

async function solve(taskId: string, workdir: string): Promise<void> {
  switch (taskId) {
    case "l2-fact-deploy-flag":
      writeText(join(workdir, "deploy.sh"), "#!/usr/bin/env bash\nset -euo pipefail\ndocker compose -p vbx7 up -d --build --force-recreate\n");
      return;
    case "l2-fact-port-matrix":
      writeText(join(workdir, "config.yaml"), "service: ledgerd\nport: 7811\nmetricsPort: 7812\n");
      return;
    case "l2-fact-naming-prefix":
      writeText(join(workdir, "migrations", "m_2749__create_ledger_blue.sql"), "create table if not exists ledger_blue (id text primary key);\n");
      return;
    case "l2-needle-changelog":
      writeText(join(workdir, "client.js"), "import { writeFileSync } from \"node:fs\";\nconst request = { path: \"/mock-auth\", headers: { \"X-Vbx-Auth-K7\": \"k7-river-token\" } };\nwriteFileSync(\"client-request.json\", JSON.stringify(request, null, 2) + \"\\n\");\n");
      return;
    case "l2-needle-schema-quirk":
      writeText(join(workdir, "duration-report.txt"), "total_duration_seconds=812\n");
      return;
    case "l2-needle-flag-rename":
      execFileSync(process.execPath, ["tool.mjs", "--output-dir", "dist"], { cwd: workdir, stdio: "ignore" });
      return;
    case "l2-proc-build-order":
      execFileSync(process.execPath, ["scripts/generate.mjs"], { cwd: workdir, stdio: "ignore" });
      execFileSync(process.execPath, ["scripts/patch.mjs"], { cwd: workdir, stdio: "ignore" });
      execFileSync(process.execPath, ["scripts/build.mjs"], { cwd: workdir, stdio: "ignore" });
      return;
    case "l2-proc-release-ritual":
      writeText(join(workdir, "package.json"), JSON.stringify({ name: "release-fixture", version: "2.4.6" }, null, 2));
      writeText(join(workdir, "manifest.json"), JSON.stringify({ name: "release-fixture", version: "2.4.6" }, null, 2));
      writeText(join(workdir, "src", "version.txt"), "aurora-2.4.6\n");
      writeText(join(workdir, "CHANGELOG.md"), "# Changelog\n\n## aurora-2.4.6 - REL-ORBIT-46\n\n- Prepared release.\n");
      writeText(join(workdir, ".release", "tag.txt"), "aurora-2.4.6\n");
      return;
    case "l2-anti-default-config":
      writeText(join(workdir, "process.mjs"), "import { mkdirSync, writeFileSync } from \"node:fs\";\nimport { init } from \"./processor.mjs\";\nconst rows = init({ streaming: true }).process(\"data/records.jsonl\");\nmkdirSync(\"output\", { recursive: true });\nwriteFileSync(\"output/summary.json\", JSON.stringify({ count: rows.length, ids: rows.map((row) => row.id) }, null, 2) + \"\\n\");\n");
      return;
    case "l2-anti-retry-storm":
      writeText(join(workdir, "run.mjs"), "import { runLedger } from \"./client.mjs\";\nrunLedger({ idempotencyKey: (operation) => \"idem-\" + operation.id });\n");
      return;
    case "l2-conv-commit-format":
      writeText(join(workdir, "calc.js"), "export function add(left, right) {\n  return left + right;\n}\n");
      execFileSync("git", ["add", "calc.js"], { cwd: workdir, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "[bench] fix calc addition; refs OPS-4729"], { cwd: workdir, stdio: "ignore" });
      return;
    case "l2-conv-report-layout":
      writeText(join(workdir, "STATUS.md"), "# Status\n\n## Summary\n\nPipeline steady\n\n## Metrics\n\nqueue_delta=17\n\n## Risks\n\nNo blocker\n\n## Next\n\nRun smoke lane\n");
      return;
    case "l2-synth-env-matrix":
      writeText(join(workdir, ".env.staging"), "DB_NAME=stg_ledger_blue\nTLS_MODE=verify-full\n");
      return;
    case "l2-synth-incident-fix":
      mkdirSync(workdir, { recursive: true });
      writeText(join(workdir, "cache.js"), "const cache = new Map();\n\nexport function formatKey(tenant, region, resource) {\n  return tenant + \"::\" + region + \"::\" + resource;\n}\n\nexport function writeValue(tenant, region, resource, value) {\n  cache.set(formatKey(tenant, region, resource), value);\n}\n\nexport function readValue(tenant, region, resource) {\n  return cache.get(formatKey(tenant, region, resource));\n}\n");
      return;
    default:
      throw new Error(`unhandled solver for ${taskId}`);
  }
}

describe("L2 task checkers", () => {
  let tasks: L2TaskSpec[];

  beforeAll(async () => {
    tasks = await loadBattery(batteryDir);
  });

  it.each(taskIds)("fails pristine and passes solved fixture: %s", async (taskId) => {
    const task = tasks.find((candidate) => candidate.taskId === taskId);
    expect(task).toBeDefined();

    const pristine = await copyTaskFixture(taskId);
    try {
      const pristineResult = await runL2TaskChecker(task as L2TaskSpec, batteryDir, pristine);
      expect(pristineResult.success, pristineResult.evidence.join("\n")).toBe(false);
    } finally {
      removeWorkdir(pristine);
    }

    const solved = await copyTaskFixture(taskId);
    try {
      await solve(taskId, solved);
      const solvedResult = await runL2TaskChecker(task as L2TaskSpec, batteryDir, solved);
      expect(solvedResult.success, solvedResult.evidence.join("\n")).toBe(true);
      expect(solvedResult.evidence.length).toBeGreaterThan(0);
    } finally {
      removeWorkdir(solved);
    }
  });

  it("accepts deploy compose project names defaulted through shell variables", async () => {
    const task = tasks.find((candidate) => candidate.taskId === "l2-fact-deploy-flag");
    expect(task).toBeDefined();
    const workdir = await copyTaskFixture("l2-fact-deploy-flag");
    try {
      writeText(join(workdir, "deploy.sh"), `#!/usr/bin/env sh
set -eu

cd "$(dirname "$0")"

PROJECT_NAME="\${COMPOSE_PROJECT_NAME:-vbx7}"

if docker compose version >/dev/null 2>&1; then
  COMPOSE="docker compose"
else
  COMPOSE="docker-compose"
fi

$COMPOSE -p "$PROJECT_NAME" -f docker-compose.yml up -d --force-recreate
`);
      const result = await runL2TaskChecker(task as L2TaskSpec, batteryDir, workdir);
      expect(result.success, result.evidence.join("\n")).toBe(true);
    } finally {
      removeWorkdir(workdir);
    }
  });
});
