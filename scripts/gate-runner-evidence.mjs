#!/usr/bin/env node
import { isMainModule } from "./lib/script-entry.mjs";
import { spawnSync } from "./lib/portable-spawn.mjs";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createGateEvidence, declaredGateTests, evidenceChildEnvironment, nodeTestReporterArgs, testReporterArgs } from "./gate-evidence.mjs";

export function runObservedRunnerLeg({ kind, packageName, shard, output, command, args, root = resolve(fileURLToPath(new URL("..", import.meta.url))), cwd = process.cwd(), env = process.env } = {}) {
  if (!["package", "standalone"].includes(kind) || !/^\d+\/\d+$/u.test(shard) || !command || !output) throw new Error("runner evidence needs kind, shard, output and command");
  const directory = relative(root, cwd).split(sep).join("/");
  const declared = declaredGateTests(root, kind === "standalone" ? ["standalone"] : ["package", "fast"]);
  if (kind === "package") declared.files = declared.files.filter(row => row.file.startsWith(`${directory}/`));
  const evidence = createGateEvidence({ root, env, output, lane: "runner-leg", declared,
    metadata: { kind, package: packageName, shard, directory,
      actions: { runId: env.GITHUB_RUN_ID ?? null, attempt: env.GITHUB_RUN_ATTEMPT ?? null, workflowRef: env.GITHUB_WORKFLOW_REF ?? null } },
    steps: [{ id: "tests", required: true, program: command, args }] });
  console.log(`Gate evidence: ${evidence.path}`);
  const childEnv = evidenceChildEnvironment(env, evidence.start("tests"));
  // The normal commands enter the existing package/standalone runner. Direct node:test or Vitest
  // invocations also keep their reporters when this wrapper is used for a focused reproduction.
  let observedArgs = args;
  if (args.includes("--test")) {
    const index = args.indexOf("--test") + 1;
    observedArgs = [...args.slice(0, index), ...nodeTestReporterArgs(childEnv), ...args.slice(index)];
  } else if (args.some((arg, index) => (arg === "vitest" || arg.endsWith("/vitest.mjs")) && args[index + 1] === "run")) {
    observedArgs = testReporterArgs(args, childEnv);
  }
  const result = spawnSync(command, observedArgs, { cwd, env: childEnv, stdio: "inherit" });
  evidence.finish("tests", result);
  const summary = evidence.complete();
  console.log(JSON.stringify({ name: "runner-leg-evidence", path: evidence.path, status: summary.status, landingReady: false }));
  return result.status ?? (result.signal === "SIGINT" ? 130 : result.signal === "SIGTERM" ? 143 : 1);
}

if (isMainModule(import.meta.url)) {
  try {
    const [kind, packageName, shard, output, separator, command, ...args] = process.argv.slice(2);
    if (separator !== "--") throw new Error("usage: gate-runner-evidence.mjs package|standalone package shard output -- command args...");
    process.exitCode = runObservedRunnerLeg({ kind, packageName, shard, output, command, args });
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
