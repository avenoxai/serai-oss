import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runBoundedChild } from "./lib/run-bounded-child.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

export function assertFirstRunOutput(root, output) {
  const rel = relative(root, output);
  if (rel === "" || (!rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && rel !== ".." && !isAbsolute(rel))) {
    const ignored = spawnSync("git", ["check-ignore", "--quiet", "--no-index", "--", join(rel, ".first-run-evidence")], { cwd: root });
    if (ignored.status !== 0) throw new Error("First-run output inside the repository must be gitignored; use reports/first-run or an external directory.");
  }
}

export function validateFirstRunReport(report, requiredFiles) {
  if (!requiredFiles.length || new Set(requiredFiles.map(file => resolve(file))).size !== requiredFiles.length) throw new Error("First-run requires a nonempty unique suite list.");
  if (report?.success !== true || report.numFailedTests !== 0 || report.numFailedTestSuites !== 0 ||
      (report.numPendingTests ?? 0) !== 0 || (report.numTodoTests ?? 0) !== 0) {
    throw new Error("First-run evidence contains failed, skipped, pending or todo tests.");
  }
  const suites = Array.isArray(report.testResults) ? report.testResults : [];
  let assertions = 0;
  for (const file of requiredFiles) {
    const matches = suites.filter(suite => resolve(suite.name) === resolve(file));
    if (matches.length !== 1) throw new Error(`Missing or duplicate first-run suite: ${file}`);
    const suite = matches[0];
    const results = suite.assertionResults;
    if (suite.status !== "passed" || !Array.isArray(results) || results.length === 0 || results.some(test => test.status !== "passed")) {
      throw new Error(`First-run suite did not execute every required assertion: ${file}`);
    }
    assertions += results.length;
  }
  if (suites.length !== requiredFiles.length || assertions !== report.numTotalTests || assertions !== report.numPassedTests) {
    throw new Error("First-run evidence totals do not match the selected suites.");
  }
  return assertions;
}

async function main(argv) {
  let profile, output;
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i + 1] || !["--profile", "--output"].includes(argv[i])) throw new Error("Usage: verify-first-run.mjs --profile local-sqlite [--output <directory>]");
    if (argv[i] === "--profile") profile = argv[i + 1];
    else output = argv[i + 1];
  }
  if (profile !== "local-sqlite") throw new Error("Only the explicit local-sqlite first-run profile is supported.");
  const inputs = ["apps/cli/test/first-run-clean-home.test.ts", "apps/mcp-server/test/native-memory-journey.test.ts",
    "apps/mcp-server/test/approval-resume-local-sqlite.test.ts"];
  const inputHashes = inputs.map(file => ({ file, sha256: sha256(readFileSync(join(repoRoot, file))) }));
  function sourceIdentity() {
    const changed = execFileSync("git", ["ls-files", "--modified", "--others", "--exclude-standard", "-z"], { cwd: repoRoot, encoding: "utf8" }).split("\0").filter(Boolean);
    return {
      sourceSha: execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim(),
      sourceDiffHash: sha256(execFileSync("git", ["diff", "HEAD", "--binary"], { cwd: repoRoot })),
      changedInputs: [...new Set(changed)].sort().map(file => {
        const path = join(repoRoot, file);
        try {
          const stat = lstatSync(path);
          return { file, sha256: sha256(stat.isSymbolicLink() ? readlinkSync(path) : readFileSync(path)) };
        } catch (error) {
          if (error.code === "ENOENT") return { file, deleted: true };
          throw error;
        }
      })
    };
  }
  const identity = sourceIdentity();
  const evidenceRoot = resolve(output ?? join(repoRoot, "reports", "first-run"));
  assertFirstRunOutput(repoRoot, evidenceRoot);
  mkdirSync(evidenceRoot, { recursive: true });
  const evidenceDir = mkdtempSync(join(evidenceRoot, "run-"));
  const home = mkdtempSync(join(tmpdir(), "serai-first-run-gate-"));
  const environment = { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, TMPDIR: home,
    CI: "true", NO_COLOR: "1", NEXT_TELEMETRY_DISABLED: "1" };
  const manifest = { version: "serai.first-run-evidence.v1", profile, scope: "local-first-run-only", ...identity,
    startedAt: new Date().toISOString(), verdict: "running", inputs: inputHashes, steps: [] };
  const manifestPath = join(evidenceDir, "manifest.json");
  const persist = () => writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const controller = new AbortController();
  const onInterrupt = () => controller.abort("SIGINT");
  const onTerminate = () => controller.abort("SIGTERM");
  process.once("SIGINT", onInterrupt); process.once("SIGTERM", onTerminate);
  persist();
  async function run(label, args, required = []) {
    const logPath = join(evidenceDir, `${label}.log`), resultPath = join(evidenceDir, `${label}.json`);
    const command = [...args, ...(required.length ? ["--reporter=json", `--outputFile=${resultPath}`] : [])];
    const step = { label, command: ["pnpm", ...command], cwd: repoRoot, logPath, startedAt: new Date().toISOString(), state: "running" };
    manifest.steps.push(step); persist();
    const log = openSync(logPath, "wx", 0o600);
    try {
      const outcome = await runBoundedChild("pnpm", command, { cwd: repoRoot, env: environment, logFd: log,
        timeoutMs: 20 * 60_000, signal: controller.signal, onSpawn: pid => { step.pid = pid; persist(); } });
      Object.assign(step, { state: "complete", exitCode: outcome.code, signal: outcome.signal, termination: outcome.termination, endedAt: new Date().toISOString() });
      if (outcome.code !== 0 || outcome.signal || outcome.termination) throw new Error(`${label} failed${outcome.termination ? ` (${outcome.termination})` : ""}; inspect ${logPath}`);
      if (required.length) step.passedTests = validateFirstRunReport(JSON.parse(readFileSync(resultPath, "utf8")), required.map(file => join(repoRoot, file)));
    } catch (error) {
      Object.assign(step, { state: "failed", error: error.message, endedAt: new Date().toISOString() });
      throw error;
    } finally {
      closeSync(log);
      step.logSha256 = sha256(readFileSync(logPath)); persist();
    }
  }
  try {
    // Build the real CLI and MCP dependency chain so stale dist cannot certify a new source tree.
    for (const name of ["core", "bench", "mcp-server", "cli"]) await run(`build-${name}`, ["--filter", `@serai/${name}`, "build"]);
    await run("cli", ["--filter", "@serai/cli", "exec", "vitest", "run", "test/first-run-clean-home.test.ts"], [inputs[0]]);
    await run("mcp", ["--filter", "@serai/mcp-server", "exec", "vitest", "run", "test/native-memory-journey.test.ts", "test/approval-resume-local-sqlite.test.ts"], inputs.slice(1));
    if (JSON.stringify(sourceIdentity()) !== JSON.stringify(identity)) throw new Error("Source inputs changed during first-run verification; evidence is not eligible.");
    manifest.verdict = "passed";
  } catch (error) {
    manifest.verdict = "failed"; manifest.error = error instanceof Error ? error.message : String(error); throw error;
  } finally {
    process.removeListener("SIGINT", onInterrupt); process.removeListener("SIGTERM", onTerminate);
    manifest.endedAt = new Date().toISOString(); persist();
    rmSync(home, { recursive: true, force: true });
    process.stdout.write(`${JSON.stringify({ verdict: manifest.verdict, scope: manifest.scope, manifest: manifestPath })}\n`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
