/**
 * Self-test harness for v3 battery authoring. NOT a task (loadBattery ignores
 * non-"l2-" entries). Materializes a task's fixture into a temp workdir, runs
 * setup.ts if present, then runs the checker and prints the verdict.
 *
 *   tsx _verify.ts <taskId>             -> fresh pristine workdir, expect success:false
 *   tsx _verify.ts <taskId> <workdir>   -> run checker over an existing (e.g. solved) workdir
 *
 * Run from anywhere via the CLI's tsx:
 *   apps/cli/node_modules/.bin/tsx packages/bench/battery/v3/_verify.ts <taskId>
 */
import { cpSync, existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const taskId = process.argv[2];
const reuseWorkdir = process.argv[3];

if (!taskId) {
  console.error("usage: tsx _verify.ts <taskId> [existingWorkdir]");
  process.exit(2);
}

const taskDir = join(here, taskId);
if (!existsSync(taskDir)) {
  console.error(`task dir not found: ${taskDir}`);
  process.exit(2);
}

let workdir = reuseWorkdir;
if (!workdir) {
  workdir = mkdtempSync(join(tmpdir(), `v3-${taskId}-`));
  cpSync(join(taskDir, "fixture"), workdir, { recursive: true });
  const setupPath = join(taskDir, "setup.ts");
  if (existsSync(setupPath)) {
    const setupModule = (await import(pathToFileURL(setupPath).href)) as { setup?: (dir: string) => unknown };
    if (typeof setupModule.setup !== "function") {
      console.error(`${taskId}: setup.ts must export setup(workdir)`);
      process.exit(2);
    }
    await setupModule.setup(workdir);
  }
}

const checkerModule = (await import(pathToFileURL(join(taskDir, "checker.ts")).href)) as {
  check?: (dir: string) => Promise<{ success: boolean; evidence: string[] }> | { success: boolean; evidence: string[] };
};
if (typeof checkerModule.check !== "function") {
  console.error(`${taskId}: checker.ts must export const check`);
  process.exit(2);
}

const result = await checkerModule.check(workdir);
console.log(JSON.stringify({ taskId, workdir, success: result.success, evidence: result.evidence }, null, 2));
