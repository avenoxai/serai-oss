import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { test } from "node:test";
import {
  changedFiles, planFastGate, executePlan, selectCliTests, CLI_CANARIES, CLI_RUNTIME_OWNERS, partitionCliTests, CLI_TEST_COST_SECONDS, workspacePackages,
  gateChildEnvironment, HOOK_LOCAL_GIT_ENV, FAST_CHILD_ENV, fullTierForkCap, describeForkCap, verifyStampSettings,
  verifyStampFingerprint, verifyStampReusable, writeVerifyStamp, pruneVerifyStamps,
  verifyStampTreeState, verifyStampEnvSwitches, hiddenIndexPaths, STAMP_GIT_CONFIG_ARGS, STATUS_CONFIG_ARGS,
  VERIFY_STAMP_INPUTS, VERIFY_STAMP_DEFAULT_MAX_AGE_MS, VERIFY_STAMP_ENV_KEYS,
  FAST_DEFAULT_BUDGET_MS, fastBudgetMs, gateCommandKey, renderGateSummary, gateSummaryPath, gateCommandEnvironment, GATE_SUMMARY_ENV,
  fullDeferralLines, DOC_CONTENT_CONSUMERS,
} from "./verify-fast.mjs";
import { diffCheckLocations, forkCappedChildEnvironment } from "./quality-lib.mjs";
import { fullTierForkCap as sharedForkCap, describeForkCap as sharedDescribe, FORK_CAP_DEFAULT_GATE } from "./gate-fork-cap.mjs";
import * as localFast from "./local-fast-plan.mjs";
const { localAffectedTests, planLocalFastGate } = localFast;

const packages = [
  { path: "packages/core", name: "@serai/core", dependencies: [] },
  { path: "apps/cli", name: "@serai/cli", dependencies: ["@serai/core"] },
  { path: "apps/web", name: "@serai/web", dependencies: ["@serai/core"] },
];

async function poolWorkflow() {
  const { createRequire } = await import("node:module");
  const require = createRequire(new URL("../packages/core/package.json", import.meta.url));
  const { parse } = require("yaml");
  return parse(readFileSync(new URL("../.github/workflows/baki-ci.yml", import.meta.url), "utf8"));
}

test("the POOL-CI workflow is a deferring pull-request signal that leaves main and completeness to FULL", async () => {
  const workflow = await poolWorkflow();
  // FULL (full.yml) gates land/** candidates on serai-ci and main requires their FULL ready check;
  // the optional self-hosted runner never builds main.
  assert.deepEqual(workflow.on.push.branches, ["baki/**"]);
  assert.deepEqual(workflow.on.pull_request.types, ["opened", "synchronize", "reopened", "ready_for_review"]);
  // verify:fast's documentation predicate: docs/**/*.md and root *.md.
  for (const trigger of [workflow.on.push, workflow.on.pull_request]) assert.deepEqual(trigger["paths-ignore"], ["docs/**/*.md", "*.md"]);
  const dispatch = workflow.on.workflow_dispatch.inputs.gate;
  assert.deepEqual(dispatch.options, ["defer-full", "verify:fast", "verify:full", "verify:prepush", "typecheck", "build"]);
  assert.equal(dispatch.default, "verify:fast", "a hand-started run keeps its broad default");
  // Superseded pull-request runs are cancelled; a manual dispatch has its own group and is never cancelled.
  assert.equal(workflow.concurrency["cancel-in-progress"], "${{ github.event_name != 'workflow_dispatch' }}");
  assert.match(workflow.concurrency.group, /format\('dispatch-\{0\}', github\.run_id\) \|\| github\.event\.pull_request\.number \|\| github\.ref/u);
  const job = workflow.jobs["baki-gate"];
  assert.equal(job.if, "github.event_name != 'pull_request' || github.event.pull_request.draft == false");
  assert.equal(job["timeout-minutes"], "${{ (github.event_name == 'workflow_dispatch' && inputs.gate != 'defer-full') && 90 || 30 }}");
  assert.equal(job.env.SERAI_FAST_BUDGET_SECONDS, "1200");
  assert.ok(Number(job.env.SERAI_FAST_BUDGET_SECONDS) < 30 * 60, "the FAST deadline fires before the pull-request job timeout");
  const steps = job.steps;
  const gate = steps.find(step => step.name === "Run Selected Gate");
  assert.equal(gate.env.GATE, "${{ inputs.gate || 'defer-full' }}");
  // Only the branches where verify:fast is the whole job ask it for the job summary; verify:prepush
  // runs verify:full after it in the same step, so its summary would misreport the job.
  assert.match(gate.run, /"defer-full"\)\n\s+SERAI_GATE_SUMMARY=1 pnpm verify:fast --defer-full\n/u);
  assert.match(gate.run, /"verify:fast"\)\n\s+SERAI_GATE_SUMMARY=1 pnpm verify:fast\n/u);
  for (const name of ["verify:full", "verify:prepush", "typecheck", "build"]) assert.match(gate.run, new RegExp(`"${name}"\\)\\n\\s+pnpm ${name}\\n`, "u"));
  assert.equal(gate.run.match(/SERAI_GATE_SUMMARY=1/gu).length, 2);
  assert.equal(job.env.SERAI_GATE_SUMMARY, undefined, "never job-wide");
  const range = steps.find(step => step.name === "Resolve comparison range");
  assert.ok(steps.indexOf(range) < steps.indexOf(gate));
  assert.equal(range.id, "range");
  assert.deepEqual(range.env, {
    EVENT_NAME: "${{ github.event_name }}", PR_BASE_SHA: "${{ github.event.pull_request.base.sha }}",
    PR_HEAD_SHA: "${{ github.event.pull_request.head.sha }}", BEFORE_SHA: "${{ github.event.before }}",
  });
  assert.equal(gate.env.SERAI_FAST_BASE, "${{ steps.range.outputs.base }}");
  assert.equal(gate.env.SERAI_FAST_HEAD, "${{ steps.range.outputs.head }}");
  const whitespace = steps.find(step => step.name === "Check committed whitespace");
  assert.ok(whitespace, "a clean checkout still needs a committed-range whitespace check");
  assert.equal(whitespace.env.BEFORE_SHA, "${{ github.event.before }}");
  assert.equal(whitespace.env.PR_BASE_SHA, "${{ github.event.pull_request.base.sha }}");
  assert.match(whitespace.run, /git diff --check "\$diff_base" "\$GITHUB_SHA"/);
});

test("the POOL-CI workflow compares a dispatch against its merge base with origin/main, never only HEAD^", { skip: process.platform === "win32" }, async () => {
  const range = (await poolWorkflow()).jobs["baki-gate"].steps.find(step => step.name === "Resolve comparison range");
  const root = mkdtempSync(join(tmpdir(), "serai-pool-range-"));
  const outputs = mkdtempSync(join(tmpdir(), "serai-pool-range-out-"));
  const git = (...args) => { const r = spawnSync("git", args, { cwd: root, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  const commit = () => { git("add", "."); git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "-q", "-m", "fixture"); return git("rev-parse", "HEAD"); };
  // Runs the workflow step's own script, exactly as the runner would, and reads its outputs.
  const resolveRange = env => {
    const output = join(outputs, "github-output");
    writeFileSync(output, "");
    const result = spawnSync("bash", ["-e", "-c", range.run], { cwd: root, encoding: "utf8", env: {
      PATH: process.env.PATH, GITHUB_OUTPUT: output, EVENT_NAME: "", PR_BASE_SHA: "", PR_HEAD_SHA: "", BEFORE_SHA: "", ...env,
    } });
    assert.equal(result.status, 0, result.stderr);
    return Object.fromEntries(readFileSync(output, "utf8").trim().split("\n").map(line => line.split("=")));
  };
  try {
    git("init", "-q"); writeFileSync(join(root, "README.md"), "root"); const main = commit();
    git("update-ref", "refs/remotes/origin/main", main);
    mkdirSync(join(root, "apps/cli/src"), { recursive: true });
    writeFileSync(join(root, "apps/cli/src/first.ts"), "first"); const first = commit();
    writeFileSync(join(root, "apps/cli/src/second.ts"), "second"); const head = commit();

    const dispatched = resolveRange({ EVENT_NAME: "workflow_dispatch", GITHUB_SHA: head });
    assert.deepEqual(dispatched, { base: main, head });
    const selected = changedFiles(root, { env: { GITHUB_EVENT_NAME: "workflow_dispatch", SERAI_FAST_BASE: dispatched.base, SERAI_FAST_HEAD: dispatched.head } });
    assert.deepEqual(selected.files, ["apps/cli/src/first.ts", "apps/cli/src/second.ts"], "every commit of the dispatched branch");
    // Without the step a dispatch falls back to HEAD^ and silently skips the branch's earlier commits.
    assert.deepEqual(changedFiles(root, { env: { GITHUB_EVENT_NAME: "workflow_dispatch", SERAI_FAST_BASE: "" } }).files, ["apps/cli/src/second.ts"]);

    assert.deepEqual(resolveRange({ EVENT_NAME: "pull_request", PR_BASE_SHA: main, PR_HEAD_SHA: head, GITHUB_SHA: "f".repeat(40) }), { base: main, head });
    assert.deepEqual(resolveRange({ EVENT_NAME: "push", BEFORE_SHA: first, GITHUB_SHA: head }), { base: first, head });

    // Nothing beyond origin/main, or no origin/main at all: the range is unavailable, never empty.
    for (const prepare of [() => git("update-ref", "refs/remotes/origin/main", head), () => git("update-ref", "-d", "refs/remotes/origin/main")]) {
      prepare();
      const unavailable = resolveRange({ EVENT_NAME: "workflow_dispatch", GITHUB_SHA: head });
      assert.equal(unavailable.base, "refs/serai/unavailable-dispatch-base");
      const changed = changedFiles(root, { env: { GITHUB_EVENT_NAME: "workflow_dispatch", SERAI_FAST_BASE: unavailable.base, SERAI_FAST_HEAD: head } });
      assert.equal(changed.full, true);
      assert.equal(planFastGate(changed.files, packages, changed.full, { deferFull: true }).tier, "full-deferred");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outputs, { recursive: true, force: true });
  }
});

test("the FAST deadline stays 300 seconds unless GitHub Actions sets SERAI_FAST_BUDGET_SECONDS to a positive whole number", async () => {
  const actions = { GITHUB_ACTIONS: "true" };
  assert.equal(FAST_DEFAULT_BUDGET_MS, 300_000);
  assert.equal(fastBudgetMs({}), 300_000);
  assert.equal(fastBudgetMs({ ...actions }), 300_000);
  assert.equal(fastBudgetMs({ ...actions, SERAI_FAST_BUDGET_SECONDS: " 1200 " }), 1_200_000);
  for (const raw of ["0", "-1", "1.5", "lots", ""]) assert.equal(fastBudgetMs({ ...actions, SERAI_FAST_BUDGET_SECONDS: raw }), 300_000, raw);
  // An exported shell variable cannot relax the local or pre-push deadline.
  for (const ci of [undefined, "false", "1", "TRUE"]) {
    assert.equal(fastBudgetMs({ SERAI_FAST_BUDGET_SECONDS: "1200", ...(ci === undefined ? {} : { GITHUB_ACTIONS: ci }) }), 300_000, String(ci));
  }
  // The deadline error names the budget that actually applied.
  let clock = 0;
  await assert.rejects(executePlan(planFastGate([], packages), { budgetMs: 1_200_000, startedAt: 0, now: () => clock, run: async () => { clock = 1_200_001; return { status: 0 }; } }),
    /FAST budget exceeded \(1200 seconds\)/u);
  const source = readFileSync(new URL("./verify-fast.mjs", import.meta.url), "utf8");
  assert.match(source, /const budgetMs = fastBudgetMs\(\);/u);
  assert.match(source, /executePlan\(plan, \{ startedAt: start, budgetMs, run, evidence \}\)/u, "the program runs every plan under that budget, through the summary-tracking runner");
});

test("the job summary says plainly when FULL coverage is deferred to the FULL workflow on serai-ci", () => {
  const changed = { base: "a".repeat(40), files: ["packages/core/src/x.ts"], full: false };
  const deferred = planFastGate(changed.files, packages, false, { deferFull: true });
  const planned = renderGateSummary(deferred, { changed });
  assert.match(planned, /\*\*FULL coverage is deferred to the FULL workflow on serai-ci\.\*\*/u);
  assert.match(planned, /no typecheck, build or package test ran in this gate/u);
  assert.doesNotMatch(planned, /in this job/u, "the gate reports itself, never the job it may share a step with");
  assert.match(planned, /\| `node scripts\/quality-fast\.mjs` \| planned \|/u);
  assert.match(planned, /- `packages\/core\/src\/x\.ts`/u);
  const passed = renderGateSummary(deferred, { changed, outcome: "passed in 9s", completed: new Set(deferred.commands.map(gateCommandKey)) });
  assert.match(passed, /\*\*Result:\*\* passed in 9s/u);
  assert.match(passed, /\| `node scripts\/quality-fast\.mjs` \| passed \|/u);
  const unavailable = renderGateSummary(planFastGate([], packages, true, { deferFull: true }), { changed: { base: null, files: [], full: true } });
  assert.match(unavailable, /FULL coverage is deferred[\s\S]*the comparison history is unavailable/u);
  // Only a deferring plan says so: FAST and plain FULL plans describe what they run.
  assert.doesNotMatch(renderGateSummary(planFastGate(["apps/web/src/x.ts"], packages), { changed }), /deferred/u);
  assert.match(renderGateSummary(planFastGate(["apps/web/src/x.ts"], packages), { changed }), /\*\*FAST\*\*: verify:fast selected `@serai\/web`/u);
  assert.doesNotMatch(renderGateSummary(planFastGate(changed.files, packages, false, { env: {}, parallelism: 10 }), { changed }), /deferred/u);
});

test("a CI-backed flag alone cannot claim validated FULL evidence", () => {
  const plan = { tier: "full-deferred", ciBacked: true, packages: [], commands: [], reason: "cheap guardrails only" };
  assert.ok(fullDeferralLines({ GITHUB_ACTIONS: "true", SERAI_GATE_SUMMARY: "1" }, plan).some(line => line.startsWith("::notice title=FULL deferred::")));
  const summary = renderGateSummary(plan);
  assert.match(summary, /FULL coverage is pending in CI/u);
  assert.doesNotMatch(summary, /FULL evidence checked for this push/u);
  assert.doesNotMatch(summary, /FULL coverage is deferred/u);
});

test("the job summary marks a step passed only when it completed and never claims a step after a failure ran", () => {
  const vitest = file => ({ program: "pnpm", args: ["--filter", "@serai/cli", "exec", "vitest", "run", file] });
  const plan = { tier: "fast", packages: ["@serai/cli"], commands: [
    { program: "node", args: ["scripts/quality-fast.mjs"] },
    { program: "pnpm", args: ["-r", "--filter", "@serai/cli...", "build"] },
    { parallel: [vitest("test/a.test.ts"), vitest("test/b.test.ts")] },
    { program: "pnpm", args: ["--filter", "@serai/cli", "exec", "tsc", "--noEmit"] },
  ] };
  const statuses = options => renderGateSummary(plan, options).split("### Steps")[1].split("\n")
    .filter(line => line.startsWith("| ")).slice(2).map(line => line.split(" | ").at(-1).replace(/ \|$/u, ""));
  const keys = plan.commands.flatMap(command => command.parallel ?? [command]).map(gateCommandKey);
  assert.deepEqual(statuses({}), Array(4).fill("planned"));
  assert.deepEqual(statuses({ completed: new Set(keys.slice(0, 1)), failed: true }), ["passed", "**failed**", "not run", "not run"]);
  assert.deepEqual(statuses({ completed: new Set(keys.slice(0, 2)) }), ["passed", "passed", "did not finish (running, cancelled or timed out)", "not run"]);
  assert.deepEqual(statuses({ completed: new Set([...keys.slice(0, 3), keys[4]]), failed: true }), ["passed", "passed", "**failed**", "not run"], "one unfinished shard fails its group");
  assert.deepEqual(statuses({ completed: new Set(keys) }), Array(4).fill("passed"));
  assert.deepEqual(statuses({ reused: true }), Array(4).fill("not run (pass stamp reused)"));
});

test("a deferral names where FULL goes and is a notice in the checks list inside GitHub Actions", () => {
  // verify:prepush (and any local run) keeps its documented line: verify:full runs next in the same command.
  assert.deepEqual(fullDeferralLines({}), ["verify:fast: FULL deferred to verify:full (--defer-full); guardrails only"]);
  assert.deepEqual(fullDeferralLines({ GITHUB_ACTIONS: "true" }), [
    "verify:fast: FULL deferred to verify:full (--defer-full); guardrails only",
    "::notice title=FULL deferred::FULL coverage is deferred to verify:full; this gate ran only the guardrails.",
  ]);
  // POOL-CI's gate is a job of its own: FULL is left to the FULL workflow.
  assert.deepEqual(fullDeferralLines({ GITHUB_ACTIONS: "true", SERAI_GATE_SUMMARY: "1" }), [
    "verify:fast: FULL deferred to the FULL workflow on serai-ci (--defer-full); guardrails only",
    "::notice title=FULL deferred::FULL coverage is deferred to the FULL workflow on serai-ci; this gate ran only the guardrails.",
  ]);
  const source = readFileSync(new URL("./verify-fast.mjs", import.meta.url), "utf8");
  assert.match(source, /if \(plan\.tier === "full-deferred"\) for \(const line of fullDeferralLines\(process\.env, plan\)\) console\.log\(line\);/u);
});

test("a docs-only summary does not claim documentation is untested, and a CLI typecheck is named beside its shards", () => {
  const docsOnly = renderGateSummary(planFastGate(["docs/TEST_PLAN.md"], packages), { changed: { base: "a".repeat(40), files: ["docs/TEST_PLAN.md"], full: false } });
  assert.match(docsOnly, /Suites that read documentation \(onboarding, README and system-map checks, for example\) run in FULL on serai-ci\./u);
  assert.doesNotMatch(docsOnly, /only the guardrails apply/u);
  const vitest = file => ({ program: "pnpm", args: ["--filter", "@serai/cli", "exec", "vitest", "run", file, "--maxWorkers=1"] });
  const plan = { tier: "fast", packages: ["@serai/cli"], commands: [{ parallel: [
    { program: "pnpm", args: ["--filter", "@serai/cli", "exec", "tsc", "--noEmit"] }, vitest("test/a.test.ts"), vitest("test/b.test.ts"),
  ] }] };
  assert.match(renderGateSummary(plan), /\| `pnpm --filter @serai\/cli exec tsc --noEmit` alongside 2 parallel test shard\(s\), 2 test file\(s\) \| planned \|/u);
});

test("the job summary is written only when the workflow opts in", () => {
  assert.equal(gateSummaryPath({}), null);
  assert.equal(gateSummaryPath({ GITHUB_STEP_SUMMARY: "/s" }), null, "a composite step such as verify:prepush never publishes this gate's result as the job's");
  assert.equal(gateSummaryPath({ SERAI_GATE_SUMMARY: "1" }), null);
  assert.equal(gateSummaryPath({ GITHUB_STEP_SUMMARY: "/s", SERAI_GATE_SUMMARY: "true" }), null);
  assert.equal(gateSummaryPath({ GITHUB_STEP_SUMMARY: "/s", SERAI_GATE_SUMMARY: " 1 " }), "/s");
  const source = readFileSync(new URL("./verify-fast.mjs", import.meta.url), "utf8");
  assert.match(source, /const summaryPath = gateSummaryPath\(\);/u);
  assert.doesNotMatch(source, /writeFileSync\(process\.env\.GITHUB_STEP_SUMMARY/u);
});

test("gate children never see the job summary file or its opt-in", async () => {
  assert.deepEqual(GATE_SUMMARY_ENV, ["GITHUB_STEP_SUMMARY", "SERAI_GATE_SUMMARY"]);
  assert.deepEqual(gateCommandEnvironment({ PATH: "/bin", GITHUB_STEP_SUMMARY: "/s", SERAI_GATE_SUMMARY: "1", GIT_DIR: "/g" }, { HOME: "/h", GITHUB_STEP_SUMMARY: "/smuggled" }),
    { PATH: "/bin", HOME: "/h" });
  const dir = mkdtempSync(join(tmpdir(), "serai-gate-summary-env-"));
  const saved = [["GITHUB_STEP_SUMMARY", process.env.GITHUB_STEP_SUMMARY], ["SERAI_GATE_SUMMARY", process.env.SERAI_GATE_SUMMARY]];
  try {
    process.env.GITHUB_STEP_SUMMARY = join(dir, "summary.md");
    process.env.SERAI_GATE_SUMMARY = "1";
    const seen = join(dir, "seen.json");
    const probe = "require('node:fs').writeFileSync(process.argv[1], JSON.stringify([process.env.GITHUB_STEP_SUMMARY ?? null, process.env.SERAI_GATE_SUMMARY ?? null]))";
    await executePlan({ tier: "fast", packages: [], commands: [{ program: process.execPath, args: ["-e", probe, seen] }] }, { root: dir, budgetMs: 60_000 });
    assert.deepEqual(JSON.parse(readFileSync(seen, "utf8")), [null, null]);
  } finally {
    for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const file of ["pnpm-lock.yaml", "package.json", "tsconfig.base.json", "scripts/new.mjs", ".github/workflows/fast.yml", "apps/cli/tsconfig.json", "pnpm-workspace.yaml"]) {
  test(`shared configuration escalates: ${file}`, () => assert.equal(planFastGate([file], packages).tier, "full"));
}
test("CLI entrypoint edits escalate rather than omit dynamic dispatch consumers", () => {
  assert.equal(planFastGate(["apps/cli/src/index.ts"], packages).tier, "full");
});
test("core changes include transitive consumers; unknown source paths escalate", () => {
  assert.equal(planFastGate(["packages/core/src/x.ts"], packages).tier, "full");
  assert.deepEqual(planFastGate(["packages/core/src/x.ts"], packages).packages, ["@serai/core", "@serai/cli", "@serai/web"]);
  assert.equal(planFastGate(["integrations/hermes/main.py"], packages).tier, "full");
});
test("ordinary documentation-only and empty diffs retain the static guardrails", () => {
  for (const files of [[], ["docs/TEST_PLAN.md"]]) {
    const plan = planFastGate(files, packages);
    assert.equal(plan.tier, "fast");
    assert.deepEqual(plan.packages, []);
    assert.deepEqual(plan.commands, [{ program: "node", args: ["scripts/quality-fast.mjs"] }]);
  }
});

const README_CONSUMERS = [
  "pnpm --filter @serai/core exec vitest run test/db-doc-status.test.ts test/docs-first-run.test.ts test/native-tool-seed.test.ts --passWithNoTests=false",
  "pnpm --filter @serai/cli exec vitest run test/cli-reference-ratchet.test.ts test/onboarding-doc-required-flags.test.ts --maxWorkers=1 --passWithNoTests=false",
];
const CLI_REFERENCE_CONSUMERS = [
  "pnpm --filter @serai/core exec vitest run test/skill-system-prose.test.ts --passWithNoTests=false",
  "pnpm --filter @serai/cli exec vitest run test/cli-contract-drift.test.ts test/cli-reference-ratchet.test.ts test/cli-registry-side-effects.test.ts test/host-command.test.ts --maxWorkers=1 --passWithNoTests=false",
];

test("documentation contract inputs run only the suites that read each touched document", () => {
  const commandLine = command => [command.program, ...command.args].join(" ");
  const guardrails = "node scripts/quality-fast.mjs";
  const readme = planFastGate(["README.md"], packages);
  assert.equal(readme.tier, "fast");
  assert.equal(readme.lane, "docs");
  assert.deepEqual(readme.packages, []);
  assert.deepEqual(readme.docFiles, ["README.md"]);
  assert.deepEqual(readme.commands.map(commandLine), [guardrails, ...README_CONSUMERS]);
  const reference = planFastGate(["docs/CLI_REFERENCE.md"], packages);
  assert.equal(reference.lane, "docs");
  assert.deepEqual(reference.commands.map(commandLine), [guardrails, ...CLI_REFERENCE_CONSUMERS]);
  // Ordinary prose beside them adds nothing, and each command runs once.
  const combined = planFastGate(["README.md", "docs/CLI_REFERENCE.md", "docs/TEST_PLAN.md", "README.md"], packages);
  assert.deepEqual(combined.docFiles, ["README.md", "docs/CLI_REFERENCE.md", "README.md"]);
  assert.deepEqual(combined.commands.map(commandLine), [guardrails, ...README_CONSUMERS, ...CLI_REFERENCE_CONSUMERS]);
  // The CLI suites write fixture state under HOME: they get the disposable one.
  for (const plan of [readme, reference, combined]) {
    for (const command of plan.commands.filter(command => command.args.includes("@serai/cli"))) assert.equal(command.fixtureHome, true);
    for (const line of plan.commands.map(commandLine)) assert.doesNotMatch(line, /(?:^|\s)(?:build|typecheck|test)$|pnpm (?:typecheck|build|test)\b|tsc|vitest run test\/(?:\s|$)/u);
  }
  // Planned commands are copies: mutating one never reaches the frozen declaration.
  readme.commands[1].args.push("--changed");
  assert.deepEqual(planFastGate(["README.md"], packages).commands.map(commandLine), [guardrails, ...README_CONSUMERS]);
});

test("the documentation lane is refused for anything that is not documentation, and for names that only look mapped", () => {
  // A contract document mixed with source keeps the package plan or FULL, exactly as before.
  assert.equal(planFastGate(["README.md", "packages/core/src/x.ts"], packages).tier, "full");
  assert.equal(planFastGate(["README.md", "scripts/x.mjs"], packages).tier, "full");
  const web = planFastGate(["README.md", "apps/web/src/x.ts"], packages);
  assert.equal(web.lane, undefined);
  assert.deepEqual(web.packages, ["@serai/web"]);
  assert.equal(planFastGate(["README.md"], packages, true).tier, "full");
  // Exact paths only: a nested README, another case, or an Object.prototype name is ordinary prose.
  for (const file of ["docs/README.md", "readme.md", "docs/cli_reference.md", "constructor.md", "__proto__.md", "toString.md"]) {
    const plan = planFastGate([file], packages);
    assert.equal(plan.lane, undefined, file);
    assert.deepEqual(plan.commands, [{ program: "node", args: ["scripts/quality-fast.mjs"] }], file);
  }
});

test("a contract-document summary names what ran instead of claiming only the guardrails did", () => {
  const changed = { base: "a".repeat(40), files: ["README.md"], full: false };
  const summary = renderGateSummary(planFastGate(["README.md"], packages), { changed });
  assert.match(summary, /\*\*FAST, contract documents\*\*: guardrails and the suites that read `README\.md`; no build and no workspace suite\./u);
  assert.doesNotMatch(summary, /only the guardrails ran/u);
  assert.match(summary, /test\/docs-first-run\.test\.ts/u);
});

function withLocalGraph(fn) {
  const root = mkdtempSync(join(tmpdir(), "serai-local-fast-"));
  const workspaces = [
    { path: "packages/core", name: "@serai/core", dependencies: [] },
    { path: "apps/web", name: "@serai/web", dependencies: ["@serai/core"] }
  ];
  const fixture = {
    "packages/core/package.json": JSON.stringify({ exports: { ".": { default: "./dist/index.js" } } }),
    "apps/web/package.json": "{}",
    "packages/core/src/index.ts": 'export * from "./leaf.js";',
    "packages/core/src/leaf.ts": "export const leaf = 1;",
    "packages/core/test/direct.test.ts": 'import { leaf } from "../src/leaf.js";',
    "packages/core/test/unrelated.test.ts": "export {};",
    "apps/web/lib/consumer.ts": 'export { leaf } from "@serai/core";',
    "apps/web/test/consumer.test.tsx": 'import { leaf } from "@/lib/consumer";',
    "scripts/tool.mjs": "export const value = 1;",
    "scripts/tool.test.mjs": 'import { value } from "./tool.mjs";'
  };
  try {
    const init = spawnSync("git", ["init", "-q"], { cwd: root, encoding: "utf8" });
    assert.equal(init.status, 0, init.stderr);
    for (const [file, source] of Object.entries(fixture)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), source);
    }
    return fn(root, workspaces);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("local FAST selects changed tests and transitive import consumers across package/source aliases", () => withLocalGraph((root, workspaces) => {
  assert.deepEqual(localAffectedTests(["packages/core/src/leaf.ts"], workspaces, { root }), [
    "apps/web/test/consumer.test.tsx", "packages/core/test/direct.test.ts"
  ]);
  assert.deepEqual(localAffectedTests(["packages/core/test/unrelated.test.ts"], workspaces, { root }), ["packages/core/test/unrelated.test.ts"]);
  assert.deepEqual(localAffectedTests(["scripts/tool.mjs"], workspaces, { root }), ["scripts/tool.test.mjs"]);
  assert.deepEqual(localAffectedTests(["docs/TEST_PLAN.md"], workspaces, { root }), []);
}));

test("local setup changes cover their package; compiler configuration also covers dependent workspaces", () => withLocalGraph((root, workspaces) => {
  for (const file of ["packages/core/test/setup-env.ts", "packages/core/vitest.config.ts"]) {
    assert.deepEqual(localAffectedTests([file], workspaces, { root }), ["packages/core/test/direct.test.ts", "packages/core/test/unrelated.test.ts"]);
  }
  for (const file of ["packages/core/tsconfig.test.json", "packages/core/package.json"]) {
    assert.deepEqual(localAffectedTests([file], workspaces, { root }), ["apps/web/test/consumer.test.tsx", "packages/core/test/direct.test.ts", "packages/core/test/unrelated.test.ts"]);
  }
  assert.deepEqual(localAffectedTests(["apps/web/tsconfig.json"], workspaces, { root }), ["apps/web/test/consumer.test.tsx"]);
}));

test("local graph includes literal dynamic imports, cycles and consumers of deleted modules", () => withLocalGraph((root, workspaces) => {
  writeFileSync(join(root, "packages/core/src/leaf.ts"), 'export * from "./index.js";');
  writeFileSync(join(root, "packages/core/test/direct.test.ts"), 'await import("../src/leaf.js");');
  assert.equal(localAffectedTests(["packages/core/src/leaf.ts"], workspaces, { root }).length, 2);
  rmSync(join(root, "packages/core/src/leaf.ts"));
  assert.equal(localAffectedTests(["packages/core/src/leaf.ts"], workspaces, { root }).length, 2);
}));

test("local program refuses selection without an explicit available comparison base", () => {
  const script = fileURLToPath(new URL("./verify-fast.mjs", import.meta.url));
  for (const base of [undefined, "refs/local-fast/definitely-missing"]) {
    // Model the public pnpm entrypoint so this probes base admission beyond the manager guard.
    const env = { ...process.env, npm_config_user_agent: "pnpm/9.15.1" };
    if (base === undefined) delete env.SERAI_FAST_BASE;
    else env.SERAI_FAST_BASE = base;
    const result = spawnSync(process.execPath, [script, "--local"], { env, encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /requires an explicit, available SERAI_FAST_BASE/u);
    assert.doesNotMatch(result.stdout, /FULL already passed|FULL pass stamp|\$ pnpm/u);
  }
});

test("local feedback remains bounded, targeted and never certifies a FULL pass", () => withLocalGraph((root, workspaces) => {
  const plan = planLocalFastGate(["packages/core/src/leaf.ts"], workspaces, { root });
  assert.equal(plan.tier, "fast");
  assert.equal(plan.localOnly, true);
  assert.equal(plan.fullRequired, true);
  assert.deepEqual(plan.packages, ["@serai/core", "@serai/web"]);
  assert.ok(plan.commands.some(command => command.args.includes("test/direct.test.ts")));
  assert.ok(plan.commands.every(command => !command.args.includes("test/") && !command.args.includes("verify:full")));
  assert.ok(plan.commands.filter(command => command.args.includes("vitest")).every(command => command.args.includes("--maxWorkers=2")));
  assert.ok(!plan.commands.some(command => command.args.includes("@serai/web...") && command.args.includes("build")));
}));

function putLocal(root, file, contents) {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), contents);
}

function localTestProcess(root, file) {
  const env = { ...process.env };
  // Node 24 refuses a nested --test invocation carrying the parent's runner context. The
  // subprocess must discover and execute its own suite, not return an empty successful run.
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, ["--test", file], { cwd: root, env, encoding: "utf8" });
}

test("local regression selects the native filesystem consumer that actually fails after a source change", () => withLocalGraph((root, workspaces) => {
  const reader = "scripts/source-reader.test.mjs";
  putLocal(root, reader, `import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
test("source contract", () => assert.match(readFileSync(new URL("../packages/core/src/leaf.ts", import.meta.url), "utf8"), /leaf = 1/));`);
  const execute = () => localTestProcess(root, reader);
  const before = execute();
  assert.equal(before.status, 0, before.stderr || before.stdout);
  putLocal(root, "packages/core/src/leaf.ts", "export const leaf = 2;");
  const after = execute();
  assert.equal(after.status, 1, after.stderr || after.stdout);
  assert.match(after.stdout, /source contract/u);
  assert.ok(localAffectedTests(["packages/core/src/leaf.ts"], workspaces, { root }).includes(reader), "a real failed read consumer cannot disappear from the selection");
}));

for (const [name, binding, read] of [
  ["stream-import", 'import { createReadStream } from "node:fs";', 'let text = ""; for await (const chunk of createReadStream(target, { encoding: "utf8" })) text += chunk;'],
  ["stream-commonjs", 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url); const fs = require("node:fs");', 'let text = ""; for await (const chunk of fs.createReadStream(target, { encoding: "utf8" })) text += chunk;'],
  ["promises-default", 'import fs from "node:fs";', 'const text = await fs.promises.readFile(target, "utf8");'],
  ["promises-namespace", 'import * as fs from "node:fs";', 'const text = await fs.promises.readFile(target, "utf8");'],
  ["promises-import-alias", 'import { promises as files } from "node:fs";', 'const text = await files.readFile(target, "utf8");'],
  ["promises-constant-alias", 'import fs from "node:fs"; const files = fs.promises;', 'const text = await files.readFile(target, "utf8");'],
  ["promises-commonjs", 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url); const fs = require("node:fs");', 'const text = await fs.promises.readFile(target, "utf8");'],
  ["promises-destructured", 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url); const { promises: files } = require("node:fs");', 'const text = await files.readFile(target, "utf8");'],
  ["promises-method-alias", 'import fs from "node:fs"; const { readFile: read } = fs.promises;', 'const text = await read(target, "utf8");'],
  ["promises-bracket", 'import fs from "node:fs";', 'const text = await fs["promises"]["readFile"](target, "utf8");'],
  ["promises-parenthesized", 'import fs from "node:fs";', 'const text = await (fs.promises).readFile(target, "utf8");'],
  ["commonjs-shadowed", 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url); const fs = require("node:fs");', 'async function load(fs) { return fs.promises.readFile(target, "utf8"); } const text = await load(fs);'],
  ["commonjs-destructured-shadowed", 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url); const { promises: files } = require("node:fs");', 'async function load(files) { return files.readFile(target, "utf8"); } const text = await load(files);'],
  ["commonjs-alias-shadowed", 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url); const fs = require("node:fs"); const files = fs.promises;', 'async function load(files) { return files.readFile(target, "utf8"); } const text = await load(files);'],
  ["wrapped-require", 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);', 'const text = await (require)("node:fs").promises.readFile(target, "utf8");'],
  ["require-loader-shadowed", 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);', 'async function load(require) { return require("node:fs").promises.readFile(target, "utf8"); } const text = await load(require);'],
  ["require-loader-alias", 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url); const load = require;', 'const text = await load("node:fs").promises.readFile(target, "utf8");'],
  ["promises-nested-destructured", 'import fs from "node:fs"; const { promises: { readFile: read } } = fs;', 'const text = await read(target, "utf8");'],
  ["promisify-shadowed", 'import fs from "node:fs"; import { promisify } from "node:util"; const read = promisify(fs.readFile);', 'async function load(read) { return read(target, "utf8"); } const text = await load(read);'],
  ["dynamic-fs", '', 'const authority = await import("node:fs"); const text = authority.readFileSync(target, "utf8");'],
  ["dynamic-fs-promises", '', 'const authority = await import("node:fs/promises"); const text = await authority.readFile(target, "utf8");'],
  ["computed-process-binding", '', 'const authority = process["binding"]("fs"); const text = authority.readFileUtf8(target.pathname, 0);'],
  ["process-get-builtin", '', 'const files = process.getBuiltinModule("fs"); const text = files.readFileSync(target, "utf8");'],
  ["process-binding-alias", '', 'const bind = process.binding; const text = bind("fs").readFileUtf8(target.pathname, 0);'],
  ["process-binding-wrapped", '', 'const text = (process.binding)("fs").readFileUtf8(target.pathname, 0);'],
  ["process-binding-import", 'import { binding as bind } from "node:process";', 'const text = bind("fs").readFileUtf8(target.pathname, 0);'],
  ["process-get-builtin-computed", 'const moduleName = "fs";', 'const authority = process.getBuiltinModule(moduleName); const text = authority.readFileSync(target, "utf8");'],
  ["process-alias-get-builtin", 'const runtime = process;', 'const authority = runtime.getBuiltinModule("fs"); const text = authority.readFileSync(target, "utf8");'],
  ["process-wrapped-get-builtin", '', 'const authority = (process).getBuiltinModule("fs"); const text = authority.readFileSync(target, "utf8");'],
  ["process-destructured-get-builtin", 'const { getBuiltinModule: load } = process;', 'const authority = load("fs"); const text = authority.readFileSync(target, "utf8");'],
  ["process-global-get-builtin", '', 'const authority = globalThis.process.getBuiltinModule("fs"); const text = authority.readFileSync(target, "utf8");'],
  ["process-alias-binding-computed", 'const runtime = process; const bind = runtime.binding; const moduleName = "fs";', 'const authority = bind(moduleName); const text = authority.readFileUtf8(target.pathname, 0);'],
]) {
  test(`local filesystem differential retains ${name} beside another static consumer`, () => withLocalGraph((root, workspaces) => {
    const consumer = `scripts/${name}.test.mjs`;
    // The fixture already has a static import consumer. It must suppress the broad fallback
    // so that selecting the reader requires actual read evidence rather than a lucky widen.
    putLocal(root, consumer, `${binding}
import { test } from "node:test";
import assert from "node:assert/strict";
test("source read contract", async () => {
  ${read.replaceAll("target", 'new URL("../packages/core/src/leaf.ts", import.meta.url)')}
  assert.match(text, /leaf = 1/);
});`);
    const before = localTestProcess(root, consumer);
    assert.equal(before.status, 0, before.stderr || before.stdout);
    putLocal(root, "packages/core/src/leaf.ts", "export const leaf = 2;");
    const after = localTestProcess(root, consumer);
    assert.equal(after.status, 1, after.stderr || after.stdout);
    assert.match(after.stdout, /source read contract/u);
    const result = localFast.analyzeLocalFastSelection(["packages/core/src/leaf.ts"], workspaces, { root });
    assert.ok(result.tests.includes("packages/core/test/direct.test.ts"));
    assert.ok(!result.tests.includes("packages/core/test/unrelated.test.ts"), "fallback cannot conceal a lost reader");
    assert.ok(!result.escalations.some(item => item.kind === "no-proven-test-consumer"));
    const selected = result.selected.find(item => item.file === consumer);
    assert.ok(selected, `${name}: a read consumer whose real assertion failed disappeared`);
    const expectedKinds = name.includes("dynamic") || name.includes("process-") || name === "computed-process-binding" ? ["unresolved-filesystem-access"]
      : name.includes("shadowed") ? ["computed-filesystem-read"]
      : name === "require-loader-alias" ? ["filesystem-read", "unresolved-code-loader"]
        : name === "promises-nested-destructured" ? ["filesystem-read", "unresolved-filesystem-access"] : ["filesystem-read"];
    assert.ok(selected.via.some(edge => expectedKinds.includes(edge.kind)));
  }));
}

test("local promise and stream reads with unknown paths or shadowed namespaces escalate explicitly", () => withLocalGraph((root, workspaces) => {
  const cases = {
    "unknown-stream": 'import { createReadStream } from "node:fs"; createReadStream(process.argv[2]);',
    "unknown-promises": 'import fs from "node:fs"; fs.promises.readFile(process.argv[2]);',
    "shadowed-promises": 'import fs from "node:fs"; function read(fs) { fs.promises.readFile(process.argv[2]); }',
    "shadowed-promises-import": 'import { promises as files } from "node:fs"; function read(files) { files.readFile(process.argv[2]); }',
  };
  for (const [name, source] of Object.entries(cases)) putLocal(root, `packages/core/test/${name}.test.ts`, source);
  const result = localFast.analyzeLocalFastSelection(["packages/core/src/leaf.ts"], workspaces, { root });
  for (const name of Object.keys(cases)) {
    const file = `packages/core/test/${name}.test.ts`;
    assert.ok(result.tests.includes(file), file);
    assert.ok(result.escalations.some(item => item.file === file && item.kind === "computed-filesystem-read"), file);
  }
  assert.ok(!result.tests.includes("packages/core/test/unrelated.test.ts"));
}));

test("local subprocess uncertainty propagates through an imported helper to its real consumer", () => withLocalGraph((root, workspaces) => {
  const helper = "scripts/subprocess-reader.mjs", consumer = "scripts/subprocess-reader.test.mjs";
  putLocal(root, helper, `import { execFileSync } from "node:child_process";
export const read = path => execFileSync(process.execPath, ["-e", "process.stdout.write(require('node:fs').readFileSync(new URL(process.argv[1]), 'utf8'))", path.href], { encoding: "utf8" });`);
  putLocal(root, consumer, `import { read } from "./subprocess-reader.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
test("subprocess source contract", () => assert.match(read(new URL("../packages/core/src/leaf.ts", import.meta.url)), /leaf = 1/));`);
  assert.equal(localTestProcess(root, consumer).status, 0);
  putLocal(root, "packages/core/src/leaf.ts", "export const leaf = 2;");
  const after = localTestProcess(root, consumer);
  assert.equal(after.status, 1, after.stderr || after.stdout);
  const result = localFast.analyzeLocalFastSelection(["packages/core/src/leaf.ts"], workspaces, { root });
  const selected = result.selected.find(item => item.file === consumer);
  assert.ok(selected, "the real subprocess helper consumer disappeared");
  assert.ok(selected.via.some(edge => edge.kind === "subprocess-dispatch"));
  assert.ok(result.escalations.some(item => item.file === helper && item.kind === "subprocess-dispatch"));
}));

test("local mandatory reader retention crosses workspace filtering", () => withLocalGraph((root, workspaces) => {
  const consumer = "packages/core/test/script-reader.test.mjs";
  putLocal(root, consumer, `import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
test("script contract", () => assert.match(readFileSync(process.cwd() + "/scripts/tool.mjs", "utf8"), /value = 1/));`);
  assert.equal(localTestProcess(root, consumer).status, 0);
  putLocal(root, "scripts/tool.mjs", "export const value = 2;");
  const after = localTestProcess(root, consumer);
  assert.equal(after.status, 1, after.stderr || after.stdout);
  const result = localFast.analyzeLocalFastSelection(["scripts/tool.mjs"], workspaces, { root });
  const selected = result.selected.find(item => item.file === consumer);
  assert.ok(selected, "a cross-workspace reader disappeared before mandatory retention");
  assert.ok(selected.via.some(edge => edge.kind === "unresolved-filesystem-access"));
}));

test("local mandatory reader retention applies to changed script data", () => withLocalGraph((root, workspaces) => {
  const consumer = "scripts/data-reader.test.mjs";
  putLocal(root, "scripts/data.json", '{"value":1}');
  putLocal(root, consumer, `const source = process.env.DATA_PATH;
import { readFileSync as load } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
test("script data contract", () => assert.equal(JSON.parse(load(source, "utf8")).value, 1));`);
  const execute = () => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    env.DATA_PATH = join(root, "scripts/data.json");
    return spawnSync(process.execPath, ["--test", consumer], { cwd: root, env, encoding: "utf8" });
  };
  assert.equal(execute().status, 0);
  putLocal(root, "scripts/data.json", '{"value":2}');
  const after = execute();
  assert.equal(after.status, 1, after.stderr || after.stdout);
  const result = localFast.analyzeLocalFastSelection(["scripts/data.json"], workspaces, { root });
  const selected = result.selected.find(item => item.file === consumer);
  assert.ok(selected, "a reader of changed script data disappeared");
  assert.ok(selected.via.some(edge => ["computed-filesystem-read", "unresolved-filesystem-access"].includes(edge.kind)));
}));

test("local filesystem closure grammar never silently drops a reader", () => withLocalGraph((root, workspaces) => {
  const readers = [
    ['import fs from "node:fs";', 'fs.readFileSync(target, "utf8")'],
    ['import * as fs from "node:fs"; const files = fs;', 'files.readFileSync(target, "utf8")'],
    ['import fs from "node:fs"; const { promises: { readFile: read } } = fs;', 'await read(target, "utf8")'],
    ['import { createRequire } from "node:module"; const load = createRequire(import.meta.url);', 'load("node:fs").readFileSync(target, "utf8")'],
    ['import { createRequire } from "node:module"; const require = (createRequire(import.meta.url));', 'require("node:fs").readFileSync(target, "utf8")'],
    ['const load = require;', 'load("node:fs").readFileSync(target, "utf8")'],
    ['import fs from "node:fs"; import { promisify } from "node:util"; const read = promisify(fs.readFile);', 'await read(target, "utf8")'],
    ['', 'await import(process.argv[2]); const text = "leaf = 1"'],
    ['import { execFileSync } from "node:child_process";', 'execFileSync(process.execPath, ["-e", ""]); const text = "leaf = 1"'],
    ['', 'process.binding("fs"); const text = "leaf = 1"'],
  ];
  for (let depth = 1; depth <= 3; depth++) {
    const aliases = Array.from({ length: depth }, (_, index) => `const alias${index} = ${index ? `alias${index - 1}` : "fs"};`).join(" ");
    readers.push([`import fs from "node:fs"; ${aliases}`, `alias${depth - 1}.readFileSync(target, "utf8")`]);
    const wrappedAliases = Array.from({ length: depth }, (_, index) => `const wrapped${index} = (${index ? `wrapped${index - 1}` : "authority"});`).join(" ");
    readers.push([`import * as authority from "node:fs"; ${wrappedAliases}`, `wrapped${depth - 1}.readFileSync(target, "utf8")`]);
    const nestedAliases = Array.from({ length: depth }, (_, index) => `const nested${index} = ${index ? `nested${index - 1}` : "holder"};`).join(" ");
    readers.push([`import * as authority from "node:fs"; const holder = { layer: { authority } }; ${nestedAliases} const { layer: { authority: files } } = nested${depth - 1};`, `files.readFileSync(target, "utf8")`]);
    readers.push([`import * as authority from "node:fs"; ${wrappedAliases} function read(wrapped${depth - 1}) { return wrapped${depth - 1}.readFileSync(target, "utf8"); }`, `read(wrapped${depth - 1})`]);
  }
  readers.push([
    'import * as files from "node:fs"; const wrapped = { layer: { files } }; const { layer: { files: authority } } = wrapped;',
    '((authority)).readFileSync(target, "utf8")'
  ]);
  readers.forEach(([binding, expression], index) => {
    const file = `scripts/closure-reader-${index}.test.mjs`;
    putLocal(root, file, `${binding}\nconst target = new URL("../packages/core/src/leaf.ts", import.meta.url);\nconst text = ${expression};`);
  });
  putLocal(root, "scripts/closure-helper.mjs", 'import fs from "node:fs"; export const read = path => fs.readFileSync(path, "utf8");');
  putLocal(root, "scripts/closure-reexport.mjs", 'export { read as load } from "./closure-helper.mjs";');
  putLocal(root, "scripts/closure-reader-helper.test.mjs", 'import { load } from "./closure-reexport.mjs"; load(new URL("../packages/core/src/leaf.ts", import.meta.url));');

  const result = localFast.analyzeLocalFastSelection(["packages/core/src/leaf.ts"], workspaces, { root });
  for (const file of [...readers.map((_, index) => `scripts/closure-reader-${index}.test.mjs`), "scripts/closure-reader-helper.test.mjs"]) {
    const selected = result.selected.find(item => item.file === file);
    const exact = selected?.via.some(edge => edge.kind === "filesystem-read");
    const uncertaintyKinds = new Set(["unresolved-filesystem-access", "unresolved-code-loader", "subprocess-dispatch"]);
    const retained = selected && result.escalations.some(item => uncertaintyKinds.has(item.kind)
      && (item.file === file || selected.via.some(edge => edge.kind === item.kind && edge.file === item.file)));
    assert.ok(exact || retained, `${file} was neither resolved exactly nor retained with an explicit reason`);
  }
}));

test("local regression selects a freshly compiled artifact's real subprocess test", () => withLocalGraph((root, workspaces) => {
  const source = "packages/core/src/built.mts", consumer = "scripts/built-reader.test.mjs";
  putLocal(root, ".gitignore", "node_modules/\ndist/\n");
  putLocal(root, source, "export const value = 1;\n");
  putLocal(root, consumer, `import { test } from "node:test";
import assert from "node:assert/strict";
const module = await import(new URL("../packages/core/dist/built.mjs", import.meta.url).href);
test("built contract", () => assert.equal(module.value, 1));`);
  const build = () => {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url)),
      "--target", "ES2022", "--module", "NodeNext", "--skipLibCheck", "--outDir", "packages/core/dist", source], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout || result.stderr);
  };
  const execute = () => localTestProcess(root, consumer);
  build();
  assert.equal(execute().status, 0);
  putLocal(root, source, "export const value = 2;\n");
  build();
  const after = execute();
  assert.equal(after.status, 1, after.stderr || after.stdout);
  assert.match(after.stdout, /built contract/u);
  assert.ok(localAffectedTests([source], workspaces, { root }).includes(consumer), "source and built input remain linked without reading an old dist copy");
}));

test("local regression follows fixture helper imports and literal fixture-data reads", () => withLocalGraph((root, workspaces) => {
  putLocal(root, "packages/core/test/fixtures/helper.ts", 'export { leaf } from "../../src/leaf.js";');
  putLocal(root, "packages/core/test/fixture-user.test.ts", 'import { leaf } from "./fixtures/helper.js";');
  putLocal(root, "packages/core/test/fixtures/value.json", '{"value":1}');
  putLocal(root, "packages/core/test/fixture-data.test.ts", 'import { readFileSync } from "node:fs"; readFileSync(new URL("./fixtures/value.json", import.meta.url));');
  // This is input to a test, not a runnable inventory entry.
  putLocal(root, "packages/core/test/fixtures/sample.test.ts", 'throw new Error("fixture");');
  assert.ok(localAffectedTests(["packages/core/src/leaf.ts"], workspaces, { root }).includes("packages/core/test/fixture-user.test.ts"));
  const data = localAffectedTests(["packages/core/test/fixtures/value.json"], workspaces, { root });
  assert.ok(data.includes("packages/core/test/fixture-data.test.ts"));
  assert.ok(!data.includes("packages/core/test/fixtures/sample.test.ts"));
}));

test("local regression inventories JSX component folders and TypeScript import-type consumers", () => withLocalGraph((root, workspaces) => {
  putLocal(root, "apps/web/components/widget.jsx", 'import { leaf } from "../../../packages/core/src/leaf.js"; export const Widget = () => leaf;');
  putLocal(root, "apps/web/test/widget.test.tsx", 'import { Widget } from "@/components/widget.jsx";');
  putLocal(root, "packages/core/test/types.test.ts", 'type Leaf = typeof import("../src/leaf.js");');
  assert.deepEqual(localAffectedTests(["apps/web/components/widget.jsx"], workspaces, { root }), ["apps/web/test/widget.test.tsx"]);
  assert.ok(localAffectedTests(["packages/core/src/leaf.ts"], workspaces, { root }).includes("packages/core/test/types.test.ts"));
  assert.ok(localAffectedTests(["packages/core/src/leaf.ts"], workspaces, { root }).includes("apps/web/test/widget.test.tsx"));
}));

test("local workspace exports retain every conditional runtime and wildcard branch", () => withLocalGraph((root, workspaces) => {
  putLocal(root, "packages/core/package.json", JSON.stringify({ exports: {
    ".": { browser: "./dist/browser.js", import: { types: "./dist/index.d.ts", default: "./dist/index.js" } },
    "./features/*": { import: "./dist/features/*.js", require: "./dist/legacy/*.cjs" }
  } }));
  for (const file of ["browser.ts", "features/value.ts", "legacy/value.cts"]) putLocal(root, `packages/core/src/${file}`, "export const value = 1;");
  putLocal(root, "apps/web/test/feature.test.tsx", 'import { value } from "@serai/core/features/value";');
  assert.ok(localAffectedTests(["packages/core/src/browser.ts"], workspaces, { root }).includes("apps/web/test/consumer.test.tsx"));
  for (const file of ["features/value.ts", "legacy/value.cts"]) assert.ok(localAffectedTests([`packages/core/src/${file}`], workspaces, { root }).includes("apps/web/test/feature.test.tsx"));
}));

test("local aliases honor inherited config locations and select unresolved aliases explicitly", () => withLocalGraph((root, workspaces) => {
  putLocal(root, "apps/web/config/paths.json", JSON.stringify({ compilerOptions: { paths: { "@shared/*": ["../components/*"] } } }));
  putLocal(root, "apps/web/tsconfig.json", JSON.stringify({ extends: "./config/paths.json" }));
  putLocal(root, "apps/web/components/leaf.ts", "export const value = 1;");
  putLocal(root, "apps/web/test/aliased.test.tsx", 'import { value } from "@shared/leaf";');
  assert.ok(localAffectedTests(["apps/web/components/leaf.ts"], workspaces, { root }).includes("apps/web/test/aliased.test.tsx"));
  putLocal(root, "apps/web/test/unresolved.test.tsx", 'import "@shared/missing";');
  const result = localFast.analyzeLocalFastSelection(["apps/web/components/leaf.ts"], workspaces, { root });
  assert.ok(result.tests.includes("apps/web/test/unresolved.test.tsx"));
  assert.ok(result.escalations.some(item => item.kind === "unresolved-alias"));
}));

test("local configured setup and its imported helpers select every package test", () => withLocalGraph((root, workspaces) => {
  putLocal(root, "packages/core/vitest.config.ts", 'export default { test: { include: ["test/**/*.test.ts"], setupFiles: ["support/setup.ts"] } };');
  putLocal(root, "packages/core/support/setup.ts", 'import "./clock.js";');
  putLocal(root, "packages/core/support/clock.ts", "export {};");
  const result = localFast.analyzeLocalFastSelection(["packages/core/support/clock.ts"], workspaces, { root });
  assert.deepEqual(result.tests, ["packages/core/test/direct.test.ts", "packages/core/test/unrelated.test.ts"]);
  assert.ok(result.selected.every(item => item.via.some(edge => edge.kind === "test-setup")));
}));

test("local computed test loads widen with reasons while unrelated runtime loads remain explicit FULL gaps", () => withLocalGraph((root, workspaces) => {
  putLocal(root, "packages/core/test/computed.test.ts", 'const tail = process.argv[2]; await import(`../src/subdir/${tail}.js`);');
  putLocal(root, "packages/core/src/opaque.ts", 'export async function load(name) { return import(name); }');
  const result = localFast.analyzeLocalFastSelection(["packages/core/src/leaf.ts"], workspaces, { root });
  assert.ok(result.tests.includes("packages/core/test/computed.test.ts"));
  assert.ok(!result.tests.includes("packages/core/test/unrelated.test.ts"), "an unrelated opaque runtime cannot quietly turn every leaf into the full inventory");
  assert.ok(result.escalations.some(item => item.kind === "computed-module-load" && item.file.endsWith("computed.test.ts")));
  assert.ok(result.deferredEdges.some(item => item.kind === "computed-module-load" && item.file.endsWith("opaque.ts")));
  assert.equal(result.complete, false);
  assert.equal(result.fullRequired, true);
}));

test("local filesystem aliases, unknown branches and shadowed path helpers cannot prove independence", () => withLocalGraph((root, workspaces) => {
  putLocal(root, "packages/core/test/aliased-read.test.ts", 'import { readFileSync as read } from "node:fs"; import { resolve as locate, dirname } from "node:path"; import { fileURLToPath } from "node:url"; const directory = dirname(fileURLToPath(import.meta.url)); read(locate(directory, "../src/leaf.ts"));');
  putLocal(root, "packages/core/test/shadowed-read.test.ts", 'import { readFileSync } from "node:fs"; import { resolve } from "node:path"; function read(resolve) { readFileSync(resolve("../src/leaf.ts")); }');
  putLocal(root, "packages/core/test/branched-read.test.ts", 'import { readFileSync } from "node:fs"; readFileSync(flag ? new URL("../src/leaf.ts", import.meta.url) : process.argv[2]);');
  const result = localFast.analyzeLocalFastSelection(["packages/core/src/leaf.ts"], workspaces, { root });
  for (const name of ["aliased-read", "shadowed-read", "branched-read"]) assert.ok(result.tests.includes(`packages/core/test/${name}.test.ts`));
  assert.ok(result.selected.find(item => item.file.endsWith("aliased-read.test.ts")).via.some(edge => edge.kind === "filesystem-read"));
  for (const name of ["shadowed-read", "branched-read"]) assert.ok(result.escalations.some(item => item.file.endsWith(`${name}.test.ts`) && item.kind === "computed-filesystem-read"));
}));

test("local mutable URL objects and their aliases remain unknown read dependencies", () => withLocalGraph((root, workspaces) => {
  for (const name of ["a", "b"]) putLocal(root, `packages/core/test/${name}.json`, "{}");
  putLocal(root, "packages/core/test/mutable-url.test.ts", 'import { readFileSync } from "node:fs"; const target = new URL("./a.json", import.meta.url); const alias = target; alias.pathname = new URL("./b.json", import.meta.url).pathname; readFileSync(target);');
  for (const name of ["a", "b"]) {
    const result = localFast.analyzeLocalFastSelection([`packages/core/test/${name}.json`], workspaces, { root });
    const selected = result.selected.find(item => item.file.endsWith("mutable-url.test.ts"));
    assert.ok(selected);
    assert.ok(selected.via.some(edge => edge.kind === "computed-filesystem-read"));
    assert.ok(!selected.via.some(edge => edge.kind === "filesystem-read"), "const URL identity cannot establish a pathname witness");
  }
}));

test("local CommonJS and function-alias filesystem bindings preserve source consumers", () => withLocalGraph((root, workspaces) => {
  putLocal(root, "scripts/commonjs-reader.test.cjs", 'const fs = require("node:fs"); const path = require("node:path"); const read = fs.readFileSync; read(path.resolve(__dirname, "../packages/core/src/leaf.ts"));');
  putLocal(root, "scripts/destructured-reader.test.cjs", 'const { readFileSync: read } = require("node:fs"); const { resolve: locate } = require("node:path"); read(locate(__dirname, "../packages/core/src/leaf.ts"));');
  putLocal(root, "packages/core/test/function-alias.test.ts", 'import { readFileSync } from "node:fs"; const read = readFileSync; read(new URL("../src/leaf.ts", import.meta.url));');
  const result = localFast.analyzeLocalFastSelection(["packages/core/src/leaf.ts"], workspaces, { root });
  for (const suffix of ["commonjs-reader.test.cjs", "destructured-reader.test.cjs", "function-alias.test.ts"]) {
    const selected = result.selected.find(item => item.file.endsWith(suffix));
    assert.ok(selected, suffix);
    assert.ok(selected.via.some(edge => edge.kind === "filesystem-read"), suffix);
  }
}));

test("local uncertain shared setup fails closed instead of hiding its test consumers", () => withLocalGraph((root, workspaces) => {
  putLocal(root, "packages/core/test/setup-env.ts", 'import { existsSync } from "node:fs"; existsSync(process.env.HOME);');
  const leaf = localFast.analyzeLocalFastSelection(["packages/core/src/leaf.ts"], workspaces, { root });
  assert.ok(leaf.tests.includes("packages/core/test/unrelated.test.ts"));
  assert.ok(leaf.escalations.some(item => item.file.endsWith("setup-env.ts") && item.kind === "unresolved-filesystem-access"));
  assert.ok(leaf.deferredEdges.some(item => item.file.endsWith("setup-env.ts") && item.kind === "computed-filesystem-read"));
  const setup = localFast.analyzeLocalFastSelection(["packages/core/test/setup-env.ts"], workspaces, { root });
  assert.ok(setup.tests.includes("packages/core/test/unrelated.test.ts"), "a changed shared setup still affects every test it runs before");
  putLocal(root, "packages/core/test/opaque-reader.test.ts", 'import { readFileSync } from "node:fs"; readFileSync(process.argv[2]);');
  const testOnly = localFast.analyzeLocalFastSelection(["packages/core/test/unrelated.test.ts"], workspaces, { root });
  assert.deepEqual(testOnly.tests, ["packages/core/test/unrelated.test.ts"], "editing a test is not evidence that product runtime dependencies changed");
}));

test("local built consumers follow source twins and do not treat selected tests as changed bundle inputs", () => withLocalGraph((root, workspaces) => {
  putLocal(root, "scripts/built-leaf.test.mjs", 'await import(new URL("../packages/core/dist/leaf.js", import.meta.url).href);');
  putLocal(root, "scripts/bundle.test.mjs", 'await import(new URL("../packages/core/dist/all.bundle.mjs", import.meta.url).href);');
  const leaf = localFast.analyzeLocalFastSelection(["packages/core/src/leaf.ts"], workspaces, { root });
  assert.ok(leaf.selected.find(item => item.file.endsWith("built-leaf.test.mjs")).via.some(edge => edge.kind === "built-source-twin"));
  assert.ok(leaf.selected.find(item => item.file.endsWith("bundle.test.mjs")).via.some(edge => edge.kind === "built-artifact"));
  const testOnly = localFast.analyzeLocalFastSelection(["packages/core/test/unrelated.test.ts"], workspaces, { root });
  assert.ok(!testOnly.selected.some(item => item.via.some(edge => edge.kind === "built-artifact")), "test selection is not an input mutation to the package bundle");
}));

test("local shared changes account for all supported tests, fleet consumers and deferred runners", () => withLocalGraph((root, workspaces) => {
  putLocal(root, "fleets/worker.test.mjs", 'import "../scripts/tool.mjs";');
  putLocal(root, "apps/web/vitest.config.ts", 'export default { test: { include: ["test/**/*.test.tsx"] } };');
  putLocal(root, "apps/web/e2e/browser.spec.ts", "export {};");
  putLocal(root, "integrations/example/test_adapter.py", "pass\n");
  const fleet = planLocalFastGate(["scripts/tool.mjs"], workspaces, { root });
  assert.ok(fleet.commands.some(command => command.args.includes("fleets/worker.test.mjs") && command.args.includes("--test")));
  const result = localFast.analyzeLocalFastSelection(["pnpm-lock.yaml"], workspaces, { root });
  assert.deepEqual(result.tests, result.inventory);
  assert.deepEqual(result.deferred, ["apps/web/e2e/browser.spec.ts", "integrations/example/test_adapter.py"]);
  assert.ok(result.escalations.some(item => item.kind === "shared-configuration"));
  assert.equal(result.complete, false);
}));

test("local repository graph preserves registered inventory and actual source, filesystem and artifact consumers", t => {
  const root = fileURLToPath(new URL("..", import.meta.url)), workspaces = workspacePackages(root);
  const graph = localFast.buildLocalDependencyGraph(workspaces, { root });
  const registry = JSON.parse(readFileSync(join(root, "scripts/test-registry.json"), "utf8"));
  const inventory = new Set(graph.inventory);
  for (const [file, gate] of Object.entries(registry.entries)) if (gate === "package" || gate === "standalone") {
    assert.ok(inventory.has(file), `local inventory lost registered ${gate} test ${file}`);
  }
  const cases = [
    ["apps/cli/src/hook-budgets.ts", ["apps/cli/test/hook-budgets.test.ts", "apps/cli/test/cli-bundle.test.ts", "apps/cli/test/hook-import-graph.test.ts"]],
    ["packages/core/src/approval-display.ts", ["packages/core/test/approvals.test.ts", "apps/web/test/approval-decision-warnings.test.ts"]],
    ["apps/web/lib/approval-decision-copy.ts", ["apps/web/test/approval-decision-warnings.test.ts"]],
    ["docs/ARCHITECTURE.md", ["apps/cli/test/hook-import-graph.test.ts"]]
  ];
  for (const [file, expected] of cases) {
    const selection = localFast.analyzeLocalFastSelection([file], workspaces, { root, graph });
    for (const consumer of expected) assert.ok(selection.tests.includes(consumer), `${file} lost ${consumer}`);
    t.diagnostic(JSON.stringify({ changed: file, selected: selection.tests.length, inventory: selection.inventory.length,
      escalations: selection.escalations.length, deferredRuntimeEdges: selection.deferredEdges.length }));
  }
  const docs = localFast.analyzeLocalFastSelection(["docs/ARCHITECTURE.md"], workspaces, { root, graph });
  assert.ok(docs.selected.find(item => item.file === "apps/cli/test/hook-import-graph.test.ts").via.some(edge => edge.kind === "filesystem-read"));
  const shared = localFast.analyzeLocalFastSelection(["pnpm-lock.yaml"], workspaces, { root, graph });
  assert.deepEqual(shared.tests, graph.inventory);
  assert.equal(shared.complete, false, "even the whole local inventory cannot certify FULL ready");
});

// ---------------------------------------------------------------------------------------------
// DATA-ONLY lane (PRLAND-0923-F17): a diff made only of reports/backlog.md and/or the root
// .gitignore (plus docs) ran the FULL ~34-minute gate. The lane must be cheap for exactly those
// diffs and fail closed for everything else.
// ---------------------------------------------------------------------------------------------
const checkoutRoot = fileURLToPath(new URL("..", import.meta.url));
const GUARDRAILS = "node scripts/quality-fast.mjs";
const DATA_GITIGNORE = "# data\nnode_modules/\n.env\n";
const commandLine = command => [command.program, ...command.args].join(" ");
const GITIGNORE_CONSUMERS = [
  "node --test scripts/fleet-assets.test.mjs",
  "pnpm --filter @serai/web exec vitest run test/gitignore-lane-home.test.ts --passWithNoTests=false",
  "pnpm --filter @serai/cli exec vitest run test/fleet-program-host.test.ts --maxWorkers=1 --passWithNoTests=false",
];
// The lane is refused for a data file that is deleted or not a regular file on disk or in the HEAD
// commit, so the planner needs a repository where both data files are committed regular files.
// The options break that on purpose, per file:
//   worktreeMissing  committed, then removed from disk
//   worktreeSymlink  committed regular, replaced on disk by a symlink
//   headSymlink      committed as a symlink (mode 120000), a regular file on disk
//   headMissing      never committed, present on disk as an untracked file
function withDataRoot(fn, { worktreeMissing = [], worktreeSymlink = [], headSymlink = [], headMissing = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "serai-fast-data-"));
  const cleanup = () => rmSync(root, { recursive: true, force: true });
  const git = (...args) => { const r = spawnSync("git", args, { cwd: root, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); };
  let result;
  try {
    git("init", "-q");
    mkdirSync(join(root, "reports"), { recursive: true });
    writeFileSync(join(root, "elsewhere.txt"), "target\n");
    const files = ["reports/backlog.md", ".gitignore"];
    for (const file of files) {
      if (headMissing.includes(file)) continue;
      if (headSymlink.includes(file)) symlinkSync(file.includes("/") ? "../elsewhere.txt" : "elsewhere.txt", join(root, file));
      else writeFileSync(join(root, file), file === ".gitignore" ? DATA_GITIGNORE : "# data\n");
    }
    git("add", "-A");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "-q", "-m", "data fixture");
    for (const file of files) {
      if (headMissing.includes(file)) writeFileSync(join(root, file), "# untracked copy\n");
      if (headSymlink.includes(file)) { rmSync(join(root, file)); writeFileSync(join(root, file), "# regular on disk\n"); }
      if (worktreeMissing.includes(file)) rmSync(join(root, file));
      if (worktreeSymlink.includes(file)) { rmSync(join(root, file)); symlinkSync(join(root, "elsewhere.txt"), join(root, file)); }
    }
    const base = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim();
    result = fn(root, base);
  } catch (error) { cleanup(); throw error; }
  if (typeof result?.then === "function") return result.finally(cleanup);
  cleanup();
  return result;
}
const assertNoBuildOrSuite = plan => {
  for (const line of plan.commands.map(commandLine)) {
    assert.doesNotMatch(line, /(?:^|\s)(?:build|typecheck|test)$|pnpm (?:typecheck|build|test)\b|tsc|vitest run test\/(?:\s|$)/u, `data lane must not build or run a suite: ${line}`);
  }
};

test("a reports/backlog.md-only diff takes the data lane: guardrails and data checks, no build, no suite", () => {
  withDataRoot((root, base) => {
    const plan = planFastGate(["reports/backlog.md"], packages, false, { root, base });
    assert.equal(plan.tier, "fast");
    assert.equal(plan.lane, "data");
    assert.deepEqual(plan.packages, []);
    assert.deepEqual(plan.commands.map(commandLine), [
      GUARDRAILS,
      `node scripts/check-data-only-change.mjs --base ${base} --head HEAD -- reports/backlog.md`,
    ]);
    assertNoBuildOrSuite(plan);
    assert.match(plan.reasons.join("\n"), /data-only change \(reports\/backlog\.md\)/u);
  });
});

test("data-only planning does not load TypeScript until CLI affected-test analysis runs", () => {
  const probe = String.raw`
    import assert from "node:assert/strict";
    import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
    import { tmpdir } from "node:os";
    import { dirname, join } from "node:path";
    import { spawnSync } from "node:child_process";
    import { planFastGate, selectCliTests, workspacePackages } from "./scripts/verify-fast.mjs";
    const cache = process.getBuiltinModule("node:module")._cache;
    const loadedTypeScript = () => Object.keys(cache).filter(file => /node_modules[\\/]typescript[\\/]/u.test(file));
    const packages = workspacePackages();
    const dataPlan = planFastGate(["reports/backlog.md"], packages, false, { root: process.cwd(), base: "HEAD", head: "HEAD" });
    assert.equal(dataPlan.lane, "data", "the probe must exercise the real data-only planner path");
    assert.deepEqual(loadedTypeScript(), [], "data-only planning must leave the compiler package unloaded");
    const fixture = realpathSync(mkdtempSync(join(tmpdir(), "serai-lazy-ts-")));
    try {
      mkdirSync(join(fixture, "apps/cli/src"), { recursive: true });
      writeFileSync(join(fixture, "apps/cli/src/value.ts"), "export const value = 1;\n");
      writeFileSync(join(fixture, "apps/cli/tsconfig.json"), "{}\n");
      assert.equal(spawnSync("git", ["init", "-q"], { cwd: fixture }).status, 0);
      assert.equal(spawnSync("git", ["add", "."], { cwd: fixture }).status, 0);
      selectCliTests(["apps/cli/src/value.ts"], { root: fixture });
      assert.ok(loadedTypeScript().length > 0, "the compiler-backed CLI selector must load TypeScript on demand");
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", probe], {
    cwd: checkoutRoot,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("a .gitignore-only diff runs the data checks plus only the tests that read the committed .gitignore", () => {
  withDataRoot((root, base) => {
    const plan = planFastGate([".gitignore"], packages, false, { root, base });
    assert.equal(plan.tier, "fast");
    assert.equal(plan.lane, "data");
    assert.deepEqual(plan.packages, []);
    assert.deepEqual(plan.commands.map(commandLine), [
      GUARDRAILS,
      `node scripts/check-data-only-change.mjs --base ${base} --head HEAD -- .gitignore`,
      ...GITIGNORE_CONSUMERS,
    ]);
    assertNoBuildOrSuite(plan);
    // The CLI consumer writes fixture state under HOME: it gets the disposable one.
    assert.equal(plan.commands.find(command => command.args.includes("test/fleet-program-host.test.ts")).fixtureHome, true);
  });
});

test("docs and both data files together stay in the data lane, each consumer once", () => {
  withDataRoot((root, base) => {
    const plan = planFastGate(["docs/TEST_PLAN.md", ".gitignore", "README.md", "reports/backlog.md"], packages, false, { root, base });
    assert.equal(plan.lane, "data");
    assert.deepEqual(plan.dataFiles, [".gitignore", "reports/backlog.md"]);
    // README.md is a contract document: riding along with data files does not drop its readers.
    assert.deepEqual(plan.docFiles, ["README.md"]);
    assert.deepEqual(plan.commands.map(commandLine), [
      GUARDRAILS,
      `node scripts/check-data-only-change.mjs --base ${base} --head HEAD -- .gitignore reports/backlog.md`,
      ...GITIGNORE_CONSUMERS,
      ...README_CONSUMERS,
    ]);
    assertNoBuildOrSuite(plan);
    assert.match(renderGateSummary(plan), /The suites that read `README\.md` ran too\./u);
  });
});

test("a data file with ordinary prose stays the plain data lane, and with the CLI reference runs its readers once", () => {
  withDataRoot((root, base) => {
    const plain = planFastGate(["docs/TEST_PLAN.md", "reports/backlog.md"], packages, false, { root, base });
    assert.equal(plain.lane, "data");
    assert.equal(plain.docFiles, undefined);
    assert.deepEqual(plain.commands.map(commandLine), [GUARDRAILS, `node scripts/check-data-only-change.mjs --base ${base} --head HEAD -- reports/backlog.md`]);
    assert.doesNotMatch(renderGateSummary(plain), /ran too/u);
    const both = planFastGate(["reports/backlog.md", "docs/CLI_REFERENCE.md", "README.md"], packages, false, { root, base });
    assert.equal(both.lane, "data");
    assert.deepEqual(both.commands.map(commandLine), [
      GUARDRAILS,
      `node scripts/check-data-only-change.mjs --base ${base} --head HEAD -- reports/backlog.md`,
      ...CLI_REFERENCE_CONSUMERS,
      ...README_CONSUMERS,
    ]);
  });
});

test("ordinary docs-only and empty diffs keep the plain guardrail plan, not the data lane", () => {
  withDataRoot((root, base) => {
    for (const files of [[], ["docs/TEST_PLAN.md"], ["AGENTS.md", "docs/x.md"]]) {
      const plan = planFastGate(files, packages, false, { root, base });
      assert.equal(plan.tier, "fast");
      assert.equal(plan.lane, undefined, files.join(","));
      assert.deepEqual(plan.commands.map(commandLine), [GUARDRAILS]);
    }
  });
});

test("a data file mixed with source, test, config, lockfile, migration, script, workflow or package.json takes FULL", () => {
  withDataRoot((root, base) => {
    for (const other of [
      "apps/web/app/page.tsx", "apps/cli/src/wire.ts", "apps/cli/test/wire.test.ts", "packages/core/src/x.ts",
      "package.json", "apps/web/package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.base.json",
      "supabase/migrations/20260924000000_x.sql", "scripts/check-data-only-change.mjs", ".github/workflows/ci.yml",
      "reports/other.md",
    ]) {
      for (const data of ["reports/backlog.md", ".gitignore"]) {
        const plan = planFastGate([data, other], packages, false, { root, base });
        assert.equal(plan.tier, "full", `${data} + ${other}`);
        assert.equal(plan.lane, undefined);
      }
    }
  });
});

test("only the two exact paths are data: near misses and nested ignore files take FULL", () => {
  withDataRoot((root, base) => {
    for (const file of [
      "reports/other.md", "reports/backlog.md.bak", "reports/sub/backlog.md", "Reports/backlog.md", "reports/BACKLOG.md",
      "supabase/.gitignore", "fleets/x/.gitignore", ".gitignore.orig", ".gitattributes", ".dockerignore", ".npmrc",
    ]) {
      const plan = planFastGate([file], packages, false, { root, base });
      assert.equal(plan.tier, "full", file);
      assert.equal(plan.lane, undefined, file);
      // No escalation reason: the classifier itself refused the path. A case-insensitive match
      // would reach the lane and only fall back to FULL through the HEAD-mode guard (review F8).
      assert.equal(plan.reason, undefined, file);
    }
  });
});

test("a data file deleted or not regular, on disk or in the HEAD a push ships, or a missing base, takes FULL with the reason", () => {
  // The HEAD cases are the ones a working-tree-only guard misses: the main checkout's live backlog
  // is dirty by design, and the hook pushes HEAD, not the working tree.
  for (const [data, breakage] of [
    ["reports/backlog.md", { worktreeMissing: ["reports/backlog.md"] }],
    [".gitignore", { worktreeSymlink: [".gitignore"] }],
    [".gitignore", { headSymlink: [".gitignore"] }],
    ["reports/backlog.md", { headSymlink: ["reports/backlog.md"] }],
    ["reports/backlog.md", { headMissing: ["reports/backlog.md"] }],
  ]) {
    withDataRoot((root, base) => {
      const plan = planFastGate([data], packages, false, { root, base });
      assert.equal(plan.tier, "full", JSON.stringify(breakage));
      assert.equal(plan.reason, `data-only file ${data} is deleted or not a regular file (on disk or at HEAD)`);
    }, breakage);
  }
  withDataRoot((root, base) => {
    // An explicit head that lacks the file is judged too, not HEAD.
    const empty = spawnSync("git", ["commit-tree", spawnSync("git", ["hash-object", "-t", "tree", "/dev/null"], { cwd: root, encoding: "utf8" }).stdout.trim(), "-m", "empty"], { cwd: root, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "F", GIT_AUTHOR_EMAIL: "f@example.invalid", GIT_COMMITTER_NAME: "F", GIT_COMMITTER_EMAIL: "f@example.invalid" } }).stdout.trim();
    const plan = planFastGate(["reports/backlog.md"], packages, false, { root, base, head: empty });
    assert.equal(plan.tier, "full");
    assert.match(plan.reason, new RegExp(`at ${empty}\\)$`, "u"));
  });
  withDataRoot((root, base) => {
    for (const base of [undefined, null, ""]) {
      const plan = planFastGate(["reports/backlog.md"], packages, false, { root, base });
      assert.equal(plan.tier, "full");
      assert.match(plan.reason, /needs a comparison base/u);
    }
  });
  withDataRoot((root, base) => {
    // Unavailable comparison history still forces FULL before any lane is considered.
    assert.equal(planFastGate(["reports/backlog.md"], packages, true, { root, base }).tier, "full");
  });
});

test("real git selection: a backlog-only commit and a rename into it are data; a rename out or a deletion is FULL", () => {
  const root = mkdtempSync(join(tmpdir(), "serai-fast-data-git-"));
  const git = (...args) => { const r = spawnSync("git", args, { cwd: root, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  const commit = () => { git("add", "-A"); git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "-q", "-m", "fixture"); };
  const plan = () => { const selected = changedFiles(root, { env: {} }); return { selected, plan: planFastGate(selected.files, packages, selected.full, { root, base: selected.base }) }; };
  try {
    git("init", "-q");
    mkdirSync(join(root, "reports"), { recursive: true }); mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, ".gitignore"), "node_modules/\n");
    writeFileSync(join(root, "reports/backlog.md"), "# Backlog\n");
    writeFileSync(join(root, "docs/old.md"), "# Old\n");
    commit();
    const base = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", base);

    writeFileSync(join(root, "reports/backlog.md"), "# Backlog\n\n- [ ] row\n"); commit();
    let result = plan();
    assert.deepEqual(result.selected.files, ["reports/backlog.md"]);
    assert.equal(result.plan.lane, "data");
    assert.ok(result.plan.commands.map(commandLine).includes(`node scripts/check-data-only-change.mjs --base ${base} --head HEAD -- reports/backlog.md`));

    // An uncommitted local edit to .gitignore joins the selection and the lane covers it too.
    writeFileSync(join(root, ".gitignore"), "node_modules/\ndist/\n");
    result = plan();
    assert.deepEqual(result.plan.dataFiles, [".gitignore", "reports/backlog.md"]);
    git("checkout", "--", ".gitignore");

    git("rm", "-q", "reports/backlog.md"); mkdirSync(join(root, "reports"), { recursive: true });
    git("mv", "docs/old.md", "reports/backlog.md"); commit();
    result = plan();
    assert.deepEqual(result.selected.files, ["docs/old.md", "reports/backlog.md"]);
    assert.equal(result.plan.lane, "data", "a rename INTO the data path is still docs + data");

    git("mv", "reports/backlog.md", "reports/backlog-0924.md"); commit();
    result = plan();
    assert.equal(result.plan.tier, "full", "a rename OUT of the data path leaves an unowned non-doc path");

    git("reset", "-q", "--hard", base); git("rm", "-q", "reports/backlog.md"); commit();
    result = plan();
    assert.deepEqual(result.selected.files, ["reports/backlog.md"]);
    assert.equal(result.plan.tier, "full");
    assert.match(result.plan.reason, /deleted or not a regular file/u);
    // The same committed deletion with an untracked copy left on disk: HEAD still decides.
    mkdirSync(join(root, "reports"), { recursive: true });
    writeFileSync(join(root, "reports/backlog.md"), "# Backlog\n\n- [ ] untracked copy\n");
    result = plan();
    assert.deepEqual(result.selected.files, ["reports/backlog.md"]);
    assert.equal(result.plan.tier, "full");
    rmSync(join(root, "reports/backlog.md"));

    // Any untracked non-ignored file beside a data edit escalates as before.
    git("reset", "-q", "--hard", base);
    writeFileSync(join(root, "reports/backlog.md"), "# Backlog\n\n- [ ] row\n"); commit();
    writeFileSync(join(root, "stray.ts"), "export {};\n");
    assert.equal(plan().plan.tier, "full");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a .gitignore edit stays in the data lane only while it is purely additive (review R2-1)", () => {
  for (const [label, edit, lane] of [
    ["removing a rule", content => content.replace(".env\n", ""), null],
    ["editing a rule", content => content.replace(".env\n", ".env.local\n"), null],
    ["adding a ! negation", content => `${content}!.env.staging\n`, null],
    ["adding a plain new rule", content => `${content}scratch/\n`, "data"],
    ["a comment-only change", content => content.replace("# data\n", "# reworded\n"), "data"],
  ]) {
    for (const committed of [true, false]) {
      withDataRoot((root, base) => {
        writeFileSync(join(root, ".gitignore"), edit(DATA_GITIGNORE));
        if (committed) {
          for (const args of [["add", "-A"], ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "-q", "-m", label]]) {
            assert.equal(spawnSync("git", args, { cwd: root, encoding: "utf8" }).status, 0);
          }
        }
        const plan = planFastGate([".gitignore"], packages, false, { root, base });
        const where = `${label} (${committed ? "committed" : "uncommitted"})`;
        if (lane) {
          assert.equal(plan.lane, lane, where);
        } else {
          assert.equal(plan.tier, "full", where);
          assert.match(plan.reason, /^\.gitignore change is not purely additive \((?:removes or edits the rule on base line \d+|adds a ! negation on line \d+)\)$/u, where);
        }
      });
    }
  }
});

test("a .gitignore whose diff cannot be computed takes FULL", () => {
  withDataRoot(root => {
    const plan = planFastGate([".gitignore"], packages, false, { root, base: "0".repeat(39) + "1" });
    assert.equal(plan.tier, "full");
    assert.equal(plan.reason, "the .gitignore diff could not be computed");
  });
});

test("a data-lane plan runs every command in order under the FAST deadline, and a failed check fails the gate", async () => {
  await withDataRoot(async (root, base) => {
    const plan = planFastGate([".gitignore"], packages, false, { root, base });
    const seen = [];
    await executePlan(plan, { run: (command, { timeout }) => { seen.push({ line: commandLine(command), timeout }); return { status: 0 }; }, log: () => {} });
    assert.deepEqual(seen.map(entry => entry.line), plan.commands.map(commandLine));
    for (const entry of seen) assert.ok(Number.isFinite(entry.timeout) && entry.timeout <= 300_000, "the data lane keeps the FAST budget");
    const ran = [];
    await assert.rejects(() => executePlan(plan, { run: command => { ran.push(commandLine(command)); return { status: command.args[0] === "scripts/check-data-only-change.mjs" ? 1 : 0 }; }, log: () => {} }), /check-data-only-change\.mjs .* failed \(exit 1\)/u);
    assert.equal(ran.length, 2, "nothing runs after the failed data check");
  });
});

test("every test that reads the committed root .gitignore runs in the .gitignore data lane", () => {
  // Best-effort discovery: a test reading `<repoRoot>/.gitignore` (or a URL resolved up to it),
  // or running `git check-ignore` against the checkout, is a consumer. Other spellings (another
  // root variable, a template-string argv) escape it; the list is reviewed like CLI_RUNTIME_OWNERS. Equality (not inclusion) keeps the list free of stale
  // entries; a new consumer fails here until DATA_ONLY_FILES[".gitignore"] names it.
  const tracked = spawnSync("git", ["ls-files", "-z", "--", "*.test.ts", "*.test.tsx", "*.test.mts", "*.test.mjs", "*.test.js"], { cwd: checkoutRoot, encoding: "utf8" });
  assert.equal(tracked.status, 0, tracked.stderr);
  const readsCommittedGitignore = source =>
    /readFileSync\(\s*(?:path\.)?(?:join|resolve)\(\s*(?:repoRoot|REPO_ROOT)\s*,\s*["']\.gitignore["']/u.test(source)
    || /new URL\(\s*["'](?:\.\.\/)+\.gitignore["']/u.test(source)
    || (/["']check-ignore["']/u.test(source) && /\b(?:repoRoot|REPO_ROOT)\b/u.test(source));
  const discovered = tracked.stdout.split("\0").filter(Boolean)
    .filter(file => readsCommittedGitignore(readFileSync(join(checkoutRoot, file), "utf8"))).sort();
  assert.ok(discovered.length >= 3, `discovery heuristic went blind: ${discovered.join(", ")}`);
  const workspaces = new Map(workspacePackages(checkoutRoot).map(pkg => [pkg.name, pkg.path]));
  const covered = withDataRoot((root, base) => planFastGate([".gitignore"], packages, false, { root, base }).commands.flatMap(command => {
    if (command.program === "node" && command.args[0] === "--test") return [command.args[1]];
    if (command.program === "pnpm" && command.args[0] === "--filter") return [`${workspaces.get(command.args[1])}/${command.args.find(arg => /\.test\.[cm]?[jt]sx?$/u.test(arg))}`];
    return [];
  })).sort();
  assert.deepEqual(covered, discovered);
});

test("every test that reads README.md or docs/CLI_REFERENCE.md runs when that document changes", () => {
  // Best-effort discovery, as for .gitignore above: a test that reads the checkout's own copy of
  // the document is a consumer. A fixture that WRITES a README into a temporary repository is not.
  // Other spellings escape it; the lists are reviewed like CLI_RUNTIME_OWNERS. Equality (not
  // inclusion) keeps them free of stale entries too.
  const tracked = spawnSync("git", ["ls-files", "-z", "--", "*.test.ts", "*.test.tsx", "*.test.mts", "*.test.mjs", "*.test.js"], { cwd: checkoutRoot, encoding: "utf8" });
  assert.equal(tracked.status, 0, tracked.stderr);
  const sources = tracked.stdout.split("\0").filter(Boolean)
    .filter(file => file !== "scripts/verify-fast.test.mjs")
    .map(file => [file, readFileSync(join(checkoutRoot, file), "utf8")]);
  const readers = {
    "README.md": source =>
      /new URL\(\s*["'](?:\.\.\/)+README\.md["']/u.test(source)
      || /readFileSync\(\s*(?:path\.)?(?:join|resolve)\(\s*(?:repoRoot|REPO_ROOT|workspaceRoot)\s*,\s*["']README\.md["']/u.test(source)
      || /ONBOARDING_DOCS\s*=\s*\[\s*["']README\.md["']/u.test(source),
    "docs/CLI_REFERENCE.md": source => /["'](?:\.\.\/)*docs\/CLI_REFERENCE\.md["']/u.test(source),
  };
  assert.deepEqual(Object.keys(DOC_CONTENT_CONSUMERS).sort(), Object.keys(readers).sort());
  const workspaces = new Map(workspacePackages(checkoutRoot).map(pkg => [pkg.name, pkg.path]));
  for (const [document, reads] of Object.entries(readers)) {
    const discovered = sources.filter(([, source]) => reads(source)).map(([file]) => file).sort();
    assert.ok(discovered.length >= 4, `discovery heuristic went blind for ${document}: ${discovered.join(", ")}`);
    const covered = planFastGate([document], packages).commands.flatMap(command =>
      command.program === "pnpm" && command.args[0] === "--filter"
        ? command.args.filter(arg => /\.test\.[cm]?[jt]sx?$/u.test(arg)).map(arg => `${workspaces.get(command.args[1])}/${arg}`)
        : []).sort();
    assert.deepEqual(covered, discovered, document);
    for (const file of covered) assert.ok(existsSync(join(checkoutRoot, file)), `${file} is listed for ${document} but does not exist`);
  }
});

test("the guardrails' git diff --check prints locations, never the offending line (review F11)", () => {
  assert.deepEqual(diffCheckLocations("reports/backlog.md:4: trailing whitespace.\n+- [ ] secret-bearing row \nx.md:9: new blank line at EOF.\n"), [
    "reports/backlog.md:4: trailing whitespace.",
    "x.md:9: new blank line at EOF.",
  ]);
  assert.deepEqual(diffCheckLocations(""), []);
  assert.deepEqual(diffCheckLocations(undefined), []);
  const root = mkdtempSync(join(tmpdir(), "serai-fast-diffcheck-"));
  const git = (...args) => { const r = spawnSync("git", args, { cwd: root, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); };
  try {
    git("init", "-q");
    writeFileSync(join(root, "notes.md"), "# Notes\n");
    git("add", "-A"); git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "-q", "-m", "base");
    const marker = "sensitive-" + "payload-" + "a1b2c3d4";
    writeFileSync(join(root, "notes.md"), `# Notes\n- ${marker} \n`);
    const lib = new URL("./quality-lib.mjs", import.meta.url).href;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `import { runDiffCheck } from ${JSON.stringify(lib)}; try { runDiffCheck(); } catch (error) { console.error(error.message); process.exitCode = 1; }`], { cwd: root, encoding: "utf8", env: { ...process.env, GIT_CONFIG_PARAMETERS: "'color.ui'='always'" } });
    assert.equal(child.status, 1, child.stdout + child.stderr);
    assert.match(child.stdout, /notes\.md:2: trailing whitespace\./u);
    assert.ok(!`${child.stdout}${child.stderr}`.includes(marker), "the offending line must not be echoed");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a failed or signalled child cannot produce a green gate", async () => {
  for (const outcome of [{ status: 9 }, { status: null, signal: "SIGTERM" }]) {
    const seen = [];
    await assert.rejects(() => executePlan({ commands: [{ program: "pnpm", args: ["typecheck"] }, { program: "pnpm", args: ["test"] }] }, { run: c => { seen.push(c); return outcome; } }), /failed/);
    assert.equal(seen.length, 1);
  }
});
test("FULL builds before tests and expands the root test steps without running quality-fast twice", () => {
  const commands = planFastGate(["scripts/verify-fast.mjs"], packages).commands;
  assert.deepEqual(commands.map(commandLine), [
    "node scripts/quality-fast.mjs",
    "pnpm typecheck",
    "pnpm build",
    "node scripts/check-package-manager.mjs",
    "node scripts/run-standalone-tests.mjs",
    "pnpm -r --workspace-concurrency=1 test",
  ]);
  assert.equal(commands.filter(command => commandLine(command) === GUARDRAILS).length, 1);
});

test("FULL's expanded test steps stay synchronized with the real root test script", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const rootTestSteps = manifest.scripts.test.split(" && ");
  assert.equal(rootTestSteps.filter(step => step === GUARDRAILS).length, 1,
    "the root test script must continue to run quality-fast exactly once");
  const expectedExpandedSteps = rootTestSteps.filter(step => step !== GUARDRAILS);
  const fullSteps = planFastGate(["scripts/verify-fast.mjs"], packages).commands.map(commandLine);
  assert.deepEqual(fullSteps.slice(3), expectedExpandedSteps,
    "every non-quality-fast root test step must appear after FULL's guardrails, typecheck and build");
});
test("git selection uses merge-base, catches deletes/renames and includes local edits", () => {
  const root = mkdtempSync(join(tmpdir(), "serai-fast-git-"));
  const git = (...args) => { const r = spawnSync("git", args, { cwd: root, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  const commit = () => { git("add", "."); git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "-m", "fixture"); };
  try {
    git("init", "-q"); mkdirSync(join(root, "apps/cli/src"), { recursive: true });
    writeFileSync(join(root, "apps/cli/src/old.ts"), "old"); commit();
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("mv", "apps/cli/src/old.ts", "apps/cli/src/new.ts"); commit();
    writeFileSync(join(root, "apps/cli/src/local.ts"), "local");
    const selected = changedFiles(root, { env: {} });
    assert.equal(selected.base, git("merge-base", "origin/main", "HEAD"));
    assert.deepEqual(selected.files, ["apps/cli/src/local.ts", "apps/cli/src/new.ts", "apps/cli/src/old.ts"]);
    git("update-ref", "-d", "refs/remotes/origin/main");
    assert.equal(changedFiles(root, { env: {} }).base, git("hash-object", "-t", "tree", "/dev/null"));
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    assert.deepEqual(changedFiles(root, { env: {} }).files, ["apps/cli/src/local.ts"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("CI runs PR FAST and independent FULL package jobs with retained failure evidence", async () => {
  const { createRequire } = await import("node:module");
  const { readFileSync } = await import("node:fs");
  const require = createRequire(new URL("../packages/core/package.json", import.meta.url));
  const { parse } = require("yaml");
  const fast = parse(readFileSync(new URL("../.github/workflows/fast.yml", import.meta.url), "utf8"));
  const full = parse(readFileSync(new URL("../.github/workflows/full.yml", import.meta.url), "utf8"));
  assert.ok(Object.hasOwn(fast.on, "pull_request"));
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.scripts["verify:fast"], "node scripts/verify-fast.mjs");
  assert.equal(fast.jobs.fast.steps.filter(s => /verify:fast|scripts\/verify-fast\.mjs/u.test(s.run ?? "")).length, 1);
  const fastStep = fast.jobs.fast.steps.find(s => s.run === "pnpm verify:fast");
  assert.ok(fastStep);
  assert.equal(fastStep.env.SERAI_FAST_BASE, "${{ github.event.pull_request.base.sha || github.event.before }}");
  assert.equal(fastStep.env.SERAI_FAST_HEAD, "${{ github.event.pull_request.head.sha || github.sha }}");
  // main is not a trigger: the main ruleset requires FULL ready on the pushed SHA itself.
  assert.deepEqual(full.on.push.branches, ["land/**"]);
  assert.equal(full.jobs.packages.strategy["fail-fast"], false);
  assert.equal(full.jobs.packages.needs, undefined, "a failed package/build job must not suppress another package");
  assert.deepEqual([...new Set(full.jobs.packages.strategy.matrix.include.map(row => row.package))].sort(), ["@serai/bench", "@serai/cli", "@serai/core", "@serai/mcp-server", "@serai/web"]);
  assert.ok(full.jobs.packages.steps.some(s => s.if === "always()" && s.uses?.startsWith("actions/upload-artifact@")));
  assert.ok(full.jobs.packages.steps.some(s => /pnpm (?:run )?test/u.test(s.run ?? "") && s.run?.includes("gate_rc=$?")));
  for (const job of [full.jobs.quality, full.jobs.standalone]) assert.equal(job.needs, undefined);
  assert.ok(full.jobs.quality.steps.some(s => s.run === "pnpm typecheck"));
  assert.ok(full.jobs.quality.steps.some(s => s.run === "pnpm build"));
});

test("ci.yml fast step passes SERAI_FAST_BASE/HEAD like fast.yml", async () => {
  const { createRequire } = await import("node:module");
  const { readFileSync } = await import("node:fs");
  const require = createRequire(new URL("../packages/core/package.json", import.meta.url));
  const { parse } = require("yaml");
  const ci = parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
  const steps = ci.jobs.fast.steps.filter(step => step.run === "pnpm verify:fast");
  assert.equal(steps.length, 1);
  assert.equal(steps[0].env?.SERAI_FAST_BASE, "${{ github.event.pull_request.base.sha || github.event.before }}");
  assert.equal(steps[0].env?.SERAI_FAST_HEAD, "${{ github.event.pull_request.head.sha || github.sha }}");
});

test("a repository without a parent comparison requires FULL", () => {
  const root = mkdtempSync(join(tmpdir(), "serai-fast-empty-"));
  try {
    assert.equal(spawnSync("git", ["init", "-q"], { cwd: root }).status, 0);
    assert.deepEqual(changedFiles(root, { env: {} }), { base: null, files: [], full: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
});


for (const event of ["push", "workflow_dispatch"]) {
  test(`fresh root ${event} includes every tracked path even when origin/main is HEAD`, () => {
    const root = mkdtempSync(join(tmpdir(), "serai-fast-root-"));
    const git = (...args) => { const r = spawnSync("git", args, { cwd: root, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
    try {
      git("init", "-q");
      writeFileSync(join(root, "package.json"), '{}');
      git("add", "."); git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "-m", "root");
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      const selected = changedFiles(root, { env: { GITHUB_EVENT_NAME: event, SERAI_FAST_BASE: event === "push" ? "0".repeat(40) : "" } });
      assert.deepEqual(selected.files, ["package.json"]);
      assert.equal(selected.base, git("hash-object", "-t", "tree", "/dev/null"));
      assert.equal(planFastGate(selected.files, packages, selected.full).tier, "full");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test("ordinary push compares the entire before/head range even when origin/main moved to HEAD", () => {
  const root = mkdtempSync(join(tmpdir(), "serai-fast-push-"));
  const git = (...args) => { const r = spawnSync("git", args, { cwd: root, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  const commit = () => { git("add", "."); git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "-m", "fixture"); return git("rev-parse", "HEAD"); };
  try {
    git("init", "-q"); writeFileSync(join(root, "README.md"), "root"); const before = commit();
    mkdirSync(join(root, "apps/cli/src"), { recursive: true });
    writeFileSync(join(root, "apps/cli/src/first.ts"), "first"); commit();
    writeFileSync(join(root, "apps/cli/src/second.ts"), "second"); const head = commit();
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    const selected = changedFiles(root, { env: { GITHUB_EVENT_NAME: "push", SERAI_FAST_BASE: before, SERAI_FAST_HEAD: head } });
    assert.equal(selected.base, before);
    assert.deepEqual(selected.files, ["apps/cli/src/first.ts", "apps/cli/src/second.ts"]);
    assert.equal(planFastGate(selected.files, packages, false, { root }).tier, "full", "uncovered new source requires exhaustive coverage");
    assert.equal(changedFiles(root, { env: { GITHUB_EVENT_NAME: "push", SERAI_FAST_BASE: "missing-ref" } }).full, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("fork PR compares against the base/head merge base without target-branch-only changes", () => {
  const root = mkdtempSync(join(tmpdir(), "serai-fast-fork-"));
  const git = (...args) => { const r = spawnSync("git", args, { cwd: root, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  const commit = () => { git("add", "."); git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "-m", "fixture"); return git("rev-parse", "HEAD"); };
  try {
    git("init", "-q"); writeFileSync(join(root, "README.md"), "root"); const common = commit();
    writeFileSync(join(root, "package.json"), '{}'); const base = commit();
    git("checkout", "--detach", common);
    mkdirSync(join(root, "apps/web"), { recursive: true }); writeFileSync(join(root, "apps/web/change.ts"), "fork"); const head = commit();
    const selected = changedFiles(root, { env: { GITHUB_EVENT_NAME: "pull_request", SERAI_FAST_BASE: base, SERAI_FAST_HEAD: head } });
    assert.equal(selected.base, common);
    assert.deepEqual(selected.files, ["apps/web/change.ts"]);
    assert.deepEqual(planFastGate(selected.files, packages).packages, ["@serai/web"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test("parallel children all settle and any failure prevents later gates", async () => {
  const seen = [];
  await assert.rejects(() => executePlan({ commands: [
    { parallel: [{ program: "node", args: ["one"] }, { program: "node", args: ["two"] }] },
    { program: "node", args: ["later"] },
  ] }, { run: async command => {
    seen.push(command.args[0]);
    return { status: command.args[0] === "one" ? 13 : 0 };
  } }), /failed/);
  assert.deepEqual(seen.sort(), ["one", "two"]);
});

test("FAST fails on a deadline even when the last child claims success", async () => {
  let clock = 0;
  await assert.rejects(() => executePlan({ tier: "fast", commands: [{ program: "node", args: ["slow"] }] }, {
    now: () => clock,
    run: () => { clock = 300_000; return { status: 0 }; },
  }), /budget|deadline/);
});

test("an empty shard group fails closed", async () => {
  await assert.rejects(() => executePlan({ commands: [{ parallel: [] }] }, { run: () => ({ status: 0 }) }), /empty/);
});


function cliFixture() {
  const root = mkdtempSync(join(tmpdir(), "serai-fast-selection-"));
  const put = (file, text) => { mkdirSync(join(root, file, ".."), { recursive: true }); writeFileSync(join(root, file), text); };
  const git = (...args) => { const result = spawnSync("git", args, { cwd: root, encoding: "utf8" }); assert.equal(result.status, 0, result.stderr); return result.stdout.trim(); };
  git("init", "-q");
  put("apps/cli/src/value.ts", "export function changed() { return 1; }\nexport function stable() { return 2; }\n");
  put("apps/cli/src/bridge.ts", 'export { changed as alias } from "./value.js";');
  put("apps/cli/src/handlers/work.ts", 'import { alias } from "../bridge.js"; import { stable } from "../value.js"; export function handle(input: {command: string}) { const {command} = input; switch(command) { case "alpha-alias": case "alpha": return alias(); case "beta": return stable(); } }');
  put("apps/cli/src/index.ts", 'import { handle } from "./handlers/work.js"; export function dispatch(command: string) { switch(command) { case "alpha-alias": case "alpha": return handle({command}); case "beta": return handle({command}); } }');
  put("apps/cli/test/changed.test.ts", 'import { alias } from "../src/bridge.js"; alias();');
  put("apps/cli/test/stable.test.ts", 'import { stable } from "../src/value.js"; stable();');
  put("apps/cli/test/helper.ts", 'export function runHub(args: string[]) { return args; }');
  put("apps/cli/test/alpha.test.ts", 'import { runHub } from "./helper.js"; runHub(["alpha"]);');
  put("apps/cli/test/alias.test.ts", 'import { runHub } from "./helper.js"; const argv = ["alpha-alias"]; runHub([...argv]);');
  put("apps/cli/test/beta.test.ts", 'import { runHub } from "./helper.js"; runHub(["beta"]);');
  put("apps/cli/test/dynamic.test.ts", 'import { runHub } from "./helper.js"; const command = process.argv[2]; runHub([command]);');
  for (const file of CLI_CANARIES) put(`apps/cli/${file}`, 'export const canary = true;');
  const commit = () => { git("add", "."); git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "-m", "fixture"); return git("rev-parse", "HEAD"); };
  const base = commit();
  put("apps/cli/src/value.ts", "export function changed() { return 13; }\nexport function stable() { return 2; }\n");
  const head = commit();
  return { root, put, git, commit, base, head };
}

test("named-import and re-export graph includes related tests, dispatch aliases, dynamic argv and canaries", () => {
  const fixture = cliFixture();
  try {
    const selection = selectCliTests(["apps/cli/src/value.ts"], fixture);
    assert.equal(selection.full, false);
    for (const file of [...CLI_CANARIES, "test/changed.test.ts", "test/alpha.test.ts", "test/alias.test.ts", "test/dynamic.test.ts"]) assert.ok(selection.tests.includes(file), file);
    assert.ok(selection.tests.includes("test/stable.test.ts"), "runtime imports include unrelated exports of the changed module");
    assert.ok(!selection.tests.includes("test/beta.test.ts"));
    assert.deepEqual(selection.verbs, ["alpha", "alpha-alias"]);
    const plan = planFastGate(["apps/cli/src/value.ts"], packages, false, fixture);
    assert.equal(plan.tier, "fast");
    assert.deepEqual(plan.packages, ["@serai/cli"]);
    assert.ok(plan.commands.flatMap(command => command.parallel ?? [command]).some(command => command.args?.join(" ") === "--filter @serai/cli exec tsc --noEmit"));
    const build = plan.commands.findIndex(command => command.args?.includes("build"));
    const shards = plan.commands.findIndex(command => command.parallel);
    assert.ok(build >= 0 && shards > build);
    assert.equal(plan.commands[shards].parallel.filter(command => command.args.includes("vitest")).length, 8);
    assert.equal(plan.commands[shards].parallel.filter(command => command.args.includes("tsc")).length, 1, "typecheck overlaps tests after dependency artifacts are built");
    const plannedFiles = plan.commands[shards].parallel.flatMap(command => command.args.filter(arg => arg.startsWith("test/")));
    assert.deepEqual(plannedFiles.sort(), [...selection.tests].sort());
    assert.equal(new Set(plannedFiles).size, plannedFiles.length);
    for (const command of plan.commands[shards].parallel.filter(command => command.args.includes("vitest"))) {
      assert.ok(command.args.some(arg => arg.startsWith("test/")));
      assert.ok(command.args.includes("--passWithNoTests=false"));
      assert.ok(!command.args.includes("test/"));
      assert.equal(command.fixtureHome, true);
    }
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test("the selector returns the same selection whether the compiler loads on demand or was preloaded", () => {
  // The lazy load must change when the compiler is read, never what the selector analyses: the
  // same fixture goes through a process that preloads TypeScript and one that leaves it to the
  // selector, and both must print one identical, non-full selection.
  const fixture = cliFixture();
  try {
    const probe = String.raw`
      import { createRequire } from "node:module";
      import { dirname, join } from "node:path";
      const [root, base, head, mode] = process.argv.slice(1);
      const cache = process.getBuiltinModule("node:module")._cache;
      const loaded = () => Object.keys(cache).some(file => /node_modules[\\/]typescript[\\/]/u.test(file));
      if (mode === "preloaded") createRequire(join(process.cwd(), "scripts/verify-fast.mjs"))("typescript");
      const { selectCliTests } = await import("./scripts/verify-fast.mjs");
      if (loaded() !== (mode === "preloaded")) throw new Error("compiler load state before selection does not match mode " + mode);
      process.stdout.write(JSON.stringify(selectCliTests(["apps/cli/src/value.ts"], { root, base, head })));
    `;
    const run = mode => {
      const result = spawnSync(process.execPath, ["--input-type=module", "--eval", probe, fixture.root, fixture.base, fixture.head, mode], { cwd: checkoutRoot, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr || result.stdout);
      return result.stdout;
    };
    const onDemand = run("on-demand");
    assert.equal(onDemand, run("preloaded"));
    const selection = JSON.parse(onDemand);
    assert.equal(selection.full, false);
    assert.deepEqual(selection, JSON.parse(JSON.stringify(selectCliTests(["apps/cli/src/value.ts"], fixture))), "the subprocess selection is the in-process one");
    assert.ok(selection.tests.includes("test/changed.test.ts") && !selection.tests.includes("test/beta.test.ts"));
    assert.deepEqual(selection.verbs, ["alpha", "alpha-alias"]);
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test("argv aliases and unknown consumers remain wildcard subprocess coverage", () => {
  const fixture = cliFixture();
  try {
    fixture.put("apps/cli/test/alias-mutation.test.ts", 'import { runHub } from "./helper.js"; const argv = ["beta"]; const alias = argv; alias[0] = "alpha"; runHub(argv);');
    fixture.put("apps/cli/test/consumer-mutation.test.ts", 'import { runHub } from "./helper.js"; function mutate(args: string[]) { args[0] = "alpha"; } const argv = ["beta"]; mutate(argv); runHub(argv);');
    const selection = selectCliTests(["apps/cli/src/value.ts"], fixture);
    assert.equal(selection.full, false);
    assert.ok(selection.tests.includes("test/alias-mutation.test.ts"));
    assert.ok(selection.tests.includes("test/consumer-mutation.test.ts"));
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test("local edits participate alongside the requested committed range", () => {
  const fixture = cliFixture();
  try {
    fixture.put("apps/cli/src/value.ts", "export function changed() { return 13; }\nexport function stable() { return 20; }\n");
    const selection = selectCliTests(["apps/cli/src/value.ts"], fixture);
    assert.ok(selection.tests.includes("test/stable.test.ts"));
    assert.ok(selection.tests.includes("test/beta.test.ts"));
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test("module initialization changes, deletion, missing coverage and missing canaries escalate", () => {
  const fixture = cliFixture();
  try {
    fixture.put("apps/cli/src/value.ts", "export function changed() { return 13; }\nexport function stable() { return 2; }\nconsole.log('side effect');");
    assert.equal(selectCliTests(["apps/cli/src/value.ts"], fixture).full, true);
    assert.equal(selectCliTests(["apps/cli/src/missing.ts"], fixture).full, true);
    assert.equal(selectCliTests(["apps/cli/test/helper.ts"], fixture).full, true);
    fixture.put("apps/cli/src/new.ts", "export function uncovered() {};");
    assert.equal(selectCliTests(["apps/cli/src/new.ts"], { root: fixture.root }).full, true);
    rmSync(join(fixture.root, "apps/cli", CLI_CANARIES[0]));
    fixture.git("add", "-u");
    assert.equal(selectCliTests(["apps/cli/test/alpha.test.ts"], fixture).full, true);
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});


test("real child failure and timeout propagate, and fixture HOME differs from the operator home", async () => {
  const root = mkdtempSync(join(tmpdir(), "serai-fast-child-test-"));
  const marker = join(root, "child.json");
  try {
    const script = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ home: process.env.HOME, pid: process.pid })); setInterval(() => {}, 1000);`;
    await assert.rejects(() => executePlan({ tier: "fast", commands: [{ program: process.execPath, args: ["-e", script], fixtureHome: true }] }, { root, budgetMs: 1000 }), /deadline/);
    const child = JSON.parse(readFileSync(marker, "utf8"));
    assert.notEqual(child.home, process.env.HOME);
    assert.throws(() => process.kill(child.pid, 0), { code: "ESRCH" });
    await assert.rejects(() => executePlan({ commands: [{ program: process.execPath, args: ["-e", "process.exit(13)"] }] }, { root }), /exit 13/);
    await assert.rejects(() => executePlan({ commands: [{ program: join(root, "missing-program"), args: [] }] }, { root }), /ENOENT/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test("gateChildEnvironment strips every hook-local git variable and keeps the rest", () => {
  const polluted = Object.fromEntries(HOOK_LOCAL_GIT_ENV.map(key => [key, `/somewhere/${key}`]));
  const cleaned = gateChildEnvironment({ PATH: "/bin", GIT_TERMINAL_PROMPT: "0", ...polluted }, { HOME: "/fixture" });
  for (const key of HOOK_LOCAL_GIT_ENV) assert.equal(key in cleaned, false, key);
  assert.deepEqual(cleaned, { PATH: "/bin", GIT_TERMINAL_PROMPT: "0", HOME: "/fixture" });
  // An override must not be able to smuggle one back in, and the input object is never mutated.
  assert.equal("GIT_DIR" in gateChildEnvironment({}, { GIT_DIR: "/x" }), false);
  assert.equal(polluted.GIT_DIR, "/somewhere/GIT_DIR");
  assert.deepEqual(gateChildEnvironment({}), {});
});

test("a gate child never inherits the hook's GIT_DIR, so a fixture `git init` cannot re-initialise the real repository", async () => {
  const root = mkdtempSync(join(tmpdir(), "serai-fast-hook-env-"));
  const saved = Object.fromEntries(HOOK_LOCAL_GIT_ENV.map(key => [key, process.env[key]]));
  try {
    // A throwaway repository with a linked worktree: the exact shape of the 2026-09-18 incident.
    const git = (cwd, ...args) => {
      const result = spawnSync("git", args, { cwd, encoding: "utf8", env: gateChildEnvironment(process.env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" }) });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    const real = join(root, "real");
    const linked = join(root, "linked");
    mkdirSync(real);
    git(real, "init", "-q");
    git(real, "commit", "-q", "--allow-empty", "-m", "seed");
    git(real, "worktree", "add", "-q", "-b", "lane", linked);
    const hookGitDir = git(linked, "rev-parse", "--absolute-git-dir");
    const fixture = join(root, "fixture");
    mkdirSync(fixture);
    // What git does to a pre-push hook launched from the linked worktree.
    process.env.GIT_DIR = hookGitDir;
    const script = `const { spawnSync } = require("node:child_process"); const r = spawnSync("git", ["init", "-q"], { cwd: ${JSON.stringify(fixture)} }); process.exit(r.status ?? 1);`;
    await executePlan({ commands: [{ program: process.execPath, args: ["-e", script] }] }, { root });
    delete process.env.GIT_DIR;
    assert.equal(git(real, "config", "--get", "core.bare"), "false", "the real repository must not be flipped to bare");
    assert.equal(git(fixture, "rev-parse", "--absolute-git-dir").endsWith(join("fixture", ".git")), true, "the fixture must get its OWN repository");
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("subprocess ownership hashes pin the reviewed transport suites and drift requires FULL", async () => {
  const { createHash } = await import("node:crypto");
  for (const [file, ownership] of Object.entries(CLI_RUNTIME_OWNERS)) {
    assert.equal(createHash("sha256").update(readFileSync(new URL(`../apps/cli/${file}`, import.meta.url))).digest("hex"), ownership.sha256, file);
    assert.ok(Array.isArray(ownership.verbs));
  }
  const fixture = cliFixture();
  try {
    fixture.put("apps/cli/test/cli-bundle.test.ts", "// changed transport now reaches onboard");
    const selected = selectCliTests(["apps/cli/src/value.ts"], fixture);
    assert.equal(selected.full, true);
    assert.match(selected.reason, /ownership drift/);
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test("early dispatch guards retain reached subprocess tests", () => {
  const fixture = cliFixture();
  try {
    fixture.put("apps/cli/src/index.ts", 'import { changed } from "./value.js"; export function dispatch(command: string) { if (command === "early") return changed(); switch(command) { case "beta": return 2; } }');
    fixture.put("apps/cli/test/early.test.ts", 'import { runHub } from "./helper.js"; runHub(["early"]);');
    const selected = selectCliTests(["apps/cli/src/value.ts"], fixture);
    assert.equal(selected.full, false);
    assert.ok(selected.tests.includes("test/early.test.ts"));
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test("unchanged initializers cannot hide another changed top-level initializer", () => {
  const fixture = cliFixture();
  try {
    fixture.put("apps/cli/src/value.ts", "export const first = 1; export const last = 2;");
    const base = fixture.commit();
    fixture.put("apps/cli/src/value.ts", "export const first = 13; export const last = 2;");
    const head = fixture.commit();
    assert.equal(selectCliTests(["apps/cli/src/value.ts"], { ...fixture, base, head }).full, true);
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});


test("cost hints balance complete selections without dropping unknown files", () => {
  const files = ["test/unknown-new.test.ts", "test/cli-bundle.test.ts", "test/alpha.test.ts", "test/beta.test.ts", "test/gamma.test.ts"];
  const partition = partitionCliTests(files);
  assert.equal(partition.length, 5);
  assert.deepEqual(partition.flat().sort(), [...files].sort());
  assert.ok(partition.every(bucket => bucket.length));
  assert.throws(() => partitionCliTests([]), /empty/);
  assert.deepEqual(partitionCliTests(["test/a.test.ts", "test/a.test.ts"]), [["test/a.test.ts"]]);
  assert.throws(() => partitionCliTests(files, 0), /worker count/);
});


test("the CLI partition lives in a light module that verify-fast re-exports unchanged", async () => {
  const light = await import("./cli-test-partition.mjs");
  assert.equal(partitionCliTests, light.partitionCliTests);
  assert.equal(CLI_TEST_COST_SECONDS, light.CLI_TEST_COST_SECONDS);
  assert.ok(Object.isFrozen(CLI_TEST_COST_SECONDS));
  for (const [file, cost] of Object.entries(CLI_TEST_COST_SECONDS)) {
    assert.match(file, /^test\/[^/]+\.test\.ts$/u);
    assert.ok(Number.isFinite(cost) && cost > 0, `${file} carries a positive cost`);
  }
  // The package runner loads it, so it must not pull TypeScript or the registration graph.
  const source = readFileSync(fileURLToPath(new URL("./cli-test-partition.mjs", import.meta.url)), "utf8");
  assert.doesNotMatch(source, /^\s*import\s/mu);
});

test("changes to CLI workspace dependencies escalate instead of selecting only CLI canaries", () => {
  const expanded = [...packages.map(pkg => pkg.name === "@serai/cli" ? { ...pkg, dependencies: [...pkg.dependencies, "@serai/bench"] } : pkg), { path: "packages/bench", name: "@serai/bench", dependencies: ["@serai/core"] }];
  assert.equal(planFastGate(["packages/bench/src/run.ts"], expanded).tier, "full");
});


test("constant-computed dynamic imports retain transitive behavior tests", () => {
  const fixture = cliFixture();
  try {
    fixture.put("apps/cli/src/lazy.ts", 'export async function lazy() { const moduleName = "./" + "value.js"; const loaded = await import(moduleName); return loaded.changed(); }');
    fixture.put("apps/cli/test/lazy.test.ts", 'import { lazy } from "../src/lazy.js"; lazy();');
    const selected = selectCliTests(["apps/cli/src/value.ts"], fixture);
    assert.equal(selected.full, false);
    assert.ok(selected.tests.includes("test/lazy.test.ts"));
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});


for (const predicate of ['return command === "alpha";', 'return Object.prototype.hasOwnProperty.call(supported, command);']) {
  test(`guarded helper calls do not become shared startup coverage: ${predicate}`, () => {
    const fixture = cliFixture();
    try {
      fixture.put("apps/cli/src/index.ts", `import { changed, stable } from "./value.js";
        const supported = { alpha: true };
        function accepts(command: string) { ${predicate} }
        class Hub {
          run(command: string) { if (accepts(command)) return this.alpha(); switch(command) { case "beta": return stable(); } }
          alpha() { return changed(); }
        }`);
      const selected = selectCliTests(["apps/cli/src/value.ts"], fixture);
      assert.equal(selected.full, false);
      assert.ok(selected.tests.includes("test/alpha.test.ts"));
      assert.ok(!selected.tests.includes("test/beta.test.ts"));
    } finally { rmSync(fixture.root, { recursive: true, force: true }); }
  });
}

// Runtime imports execute the entire imported module, regardless of which export
// the consumer uses. These chains deliberately avoid referencing changed symbols.
for (const [name, modules] of [
  ["depth-three unrelated exports", {
    "src/b.ts": 'import { stable } from "./value.js"; export const b = stable();',
    "src/a.ts": 'import { b } from "./b.js"; export const unrelated = b;',
    "test/consumer.test.ts": 'import { unrelated } from "../src/a.js"; unrelated;',
  }],
  ["side-effect-only chain", {
    "src/b.ts": 'import "./value.js";',
    "src/a.ts": 'import "./b.js";',
    "test/consumer.test.ts": 'import "../src/a.js";',
  }],
  ["star and named re-exports", {
    "src/b.ts": 'export * from "./value.js";',
    "src/a.ts": 'export { stable } from "./b.js";',
    "test/consumer.test.ts": 'import { stable } from "../src/a.js"; stable();',
  }],
  ["static-string top-level await", {
    "src/a.ts": 'await import("./value.js"); export const unrelated = 1;',
    "test/consumer.test.ts": 'import { unrelated } from "../src/a.js"; unrelated;',
  }],
]) {
  test(`runtime import closure includes ${name}`, () => {
    const fixture = cliFixture();
    try {
      for (const [file, source] of Object.entries(modules)) fixture.put(`apps/cli/${file}`, source);
      const selected = selectCliTests(["apps/cli/src/value.ts"], fixture);
      assert.equal(selected.full, false, selected.reason);
      assert.ok(selected.tests.includes("test/consumer.test.ts"), name);
    } finally { rmSync(fixture.root, { recursive: true, force: true }); }
  });
}

test("runtime import closure excludes type-only consumers and unrelated modules", () => {
  const fixture = cliFixture();
  try {
    fixture.put("apps/cli/src/types.ts", 'export type { changed } from "./value.js";');
    fixture.put("apps/cli/src/inline-types.ts", 'export { type changed } from "./value.js";');
    fixture.put("apps/cli/test/types.test.ts", 'import type { changed } from "../src/value.js"; export type Result = typeof changed;');
    fixture.put("apps/cli/test/inline-types.test.ts", 'import { type changed } from "../src/value.js"; export type Result = typeof changed;');
    fixture.put("apps/cli/test/reexport-types.test.ts", 'import type { changed } from "../src/types.js"; export type Result = typeof changed;');
    fixture.put("apps/cli/test/inline-reexport-types.test.ts", 'import "../src/inline-types.js";');
    fixture.put("apps/cli/test/unrelated.test.ts", 'export const unrelated = 1;');
    const selected = selectCliTests(["apps/cli/src/value.ts"], fixture);
    assert.equal(selected.full, false, selected.reason);
    for (const file of ["types", "inline-types", "reexport-types", "inline-reexport-types", "unrelated"]) assert.ok(!selected.tests.includes(`test/${file}.test.ts`), file);
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

for (const [name, source, reason] of [
  ["non-literal", 'import(process.argv[2]);', /non-literal.*src\/consumer\.ts/],
  ["alias", 'import { other } from "@fixture/other";', /unresolved.*@fixture\/other/],
  ["non-TypeScript", 'import "./asset.json";', /non-TypeScript.*asset\.json/],
  ["missing", 'import "./missing.js";', /unresolved.*missing\.js/],
]) {
  test(`runtime import closure bounds ${name} edges in a consumer chain`, () => {
    const fixture = cliFixture();
    try {
      if (name === "alias") fixture.put("apps/cli/tsconfig.json", JSON.stringify({ compilerOptions: { paths: { "@fixture/*": ["./src/*"] } } }));
      fixture.put("apps/cli/src/consumer.ts", `import "./value.js"; ${source}`);
      fixture.put("apps/cli/test/consumer.test.ts", 'import "../src/consumer.js";');
      const selected = selectCliTests(["apps/cli/src/value.ts"], fixture);
      assert.equal(selected.full, false);
      assert.ok(selected.tests.includes("test/consumer.test.ts"));
      if (name !== "non-TypeScript") assert.match(selected.reasons.join("; "), /potential consumer.*src\/consumer\.ts/);
      const plan = planFastGate(["apps/cli/src/value.ts"], packages, false, fixture);
      assert.equal(plan.tier, "fast");
      assert.deepEqual(plan.reasons, selected.reasons);
    } finally { rmSync(fixture.root, { recursive: true, force: true }); }
  });
}

test("runtime import closure selects the real failing eager Vitest consumer", () => {
  const fixture = cliFixture();
  try {
    fixture.put("apps/cli/package.json", '{"type":"module"}');
    symlinkSync(fileURLToPath(new URL("../apps/cli/node_modules", import.meta.url)), join(fixture.root, "apps/cli/node_modules"), "dir");
    fixture.put("apps/cli/vitest.config.mjs", 'export default { test: { include: ["test/eager.test.ts"], maxWorkers: 1, fileParallelism: false } };');
    fixture.put("apps/cli/src/eager.ts", 'import { changed } from "./value.js"; declare global { var fixtureAnswer: number; } globalThis.fixtureAnswer = changed();');
    fixture.put("apps/cli/test/eager.test.ts", 'import "../src/eager.js"; import { test, expect } from "vitest"; test("eager consumer contract", () => expect(globalThis.fixtureAnswer).toBe(1));');
    const run = () => spawnSync(process.execPath, [fileURLToPath(new URL("../apps/cli/node_modules/vitest/vitest.mjs", import.meta.url)), "run", "--config", "vitest.config.mjs"], {
      cwd: join(fixture.root, "apps/cli"), encoding: "utf8", timeout: 12_000,
      env: { ...process.env, HOME: fixture.root, USERPROFILE: fixture.root },
    });
    fixture.put("apps/cli/src/value.ts", "export function changed() { return 1; }\nexport function stable() { return 2; }\n");
    const base = fixture.commit();
    const before = run();
    assert.equal(before.status, 0, before.stdout + before.stderr);
    console.log(`eager Vitest BEFORE rc=${before.status}\n${before.stdout}`);
    fixture.put("apps/cli/src/value.ts", "export function changed() { return 13; }\nexport function stable() { return 2; }\n");
    const head = fixture.commit();
    const after = run();
    assert.equal(after.status, 1, after.stdout + after.stderr);
    assert.match(after.stdout + after.stderr, /expected 13 to be 1/);
    // This intentionally red child is evidence for the selector, not a gate failure. Assertion
    // failures above retain its full output; successful runs should not print a false-red suite.
    console.log(`eager Vitest negative control: expected rejection verified (rc=${after.status}, expected 13 to be 1)`);
    const selected = selectCliTests(["apps/cli/src/value.ts"], { ...fixture, base, head });
    assert.equal(selected.full, false, selected.reason);
    assert.ok(selected.tests.includes("test/eager.test.ts"), "the test that actually fails must execute");
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

for (const [name, source] of [
  ["workspace source", 'import { resolve } from "node:path"; import { pathToFileURL } from "node:url"; const sourceEntry = resolve(__dirname, "../../../packages/bench/src/index.ts"); await import(pathToFileURL(sourceEntry).href);'],
  ["core URL branches", 'const moduleUrl = new URL(import.meta.url.includes("/dist/") ? "../../../packages/core/dist/x.js" : "../../../packages/core/src/x.ts", import.meta.url).href; await import(moduleUrl);'],
  ["require package resolution", 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url); const target = require.resolve("@fixture/external"); await import(target);'],
  ["external package resolution", 'const moduleUrl = import.meta.resolve("@fixture/external"); await import(moduleUrl);'],
  ["node_modules path", 'import { resolve } from "node:path"; await import(resolve(__dirname, "../../../node_modules/fixture/index.js"));'],
]) {
  test(`computed import outside CLI does not widen: ${name}`, () => {
    const fixture = cliFixture();
    try {
      const baseline = selectCliTests(["apps/cli/src/value.ts"], fixture);
      fixture.put("apps/cli/src/external.ts", source);
      fixture.put("apps/cli/test/external.test.ts", 'import "../src/external.js";');
      fixture.put("apps/cli/src/bridge.ts", 'export { changed as alias } from "./value.js";' + source);
      const selected = selectCliTests(["apps/cli/src/value.ts"], fixture);
      assert.equal(selected.full, false, selected.reason);
      assert.deepEqual(selected.tests, baseline.tests);
      assert.deepEqual(selected.reasons, []);
    } finally { rmSync(fixture.root, { recursive: true, force: true }); }
  });
}

for (const expression of ['`./handlers/${name}.js`', 'resolve(__dirname, "handlers", name + ".js")']) {
  test(`computed directory prefix selects only that module subtree: ${expression}`, () => {
    const fixture = cliFixture();
    try {
      fixture.put("apps/cli/src/loader.ts", `import { resolve } from "node:path"; const name = process.argv[2]; export async function load() { return import(${expression}); }`);
      fixture.put("apps/cli/src/handlers/nested/target.ts", 'export function target() { return 1; }');
      fixture.put("apps/cli/src/loader-parent.ts", 'import "./loader.js";');
      fixture.put("apps/cli/test/loader.test.ts", 'import "../src/loader-parent.js";');
      const inside = selectCliTests(["apps/cli/src/handlers/nested/target.ts"], {root: fixture.root});
      assert.equal(inside.full, false, inside.reason);
      assert.ok(inside.tests.includes("test/loader.test.ts"));
      fixture.put("apps/cli/src/elsewhere.ts", "export function unrelated() { return 1; }");
      fixture.put("apps/cli/test/elsewhere.test.ts", 'import "../src/elsewhere.js";');
      const outside = selectCliTests(["apps/cli/src/elsewhere.ts"], {root: fixture.root});
      assert.equal(outside.full, false, outside.reason);
      assert.ok(!outside.tests.includes("test/loader.test.ts"));
    } finally { rmSync(fixture.root, { recursive: true, force: true }); }
  });
}

for (const source of [
  'await import(process.argv[2]);',
  'const target = process.argv[2]; await import(target);',
  'const target = new URL(flag ? "../../../packages/core/src/x.ts" : process.argv[2], import.meta.url).href; await import(target);',
  'function resolve(...args) { return process.argv[2]; } await import(resolve(__dirname, "../../../packages/core/src/x.ts"));',
]) {
  test(`unknown import seeds its reverse closure without a known edge: ${source}`, () => {
    const fixture = cliFixture();
    try {
      fixture.put("apps/cli/src/unknown.ts", source);
      fixture.put("apps/cli/src/parent.ts", 'export * from "./unknown.js";');
      fixture.put("apps/cli/test/unknown.test.ts", 'import "../src/parent.js";');
      fixture.put("apps/cli/test/unrelated.test.ts", 'export const unrelated = 1;');
      const baseline = selectCliTests(["apps/cli/src/value.ts"], fixture);
      assert.equal(baseline.full, false, baseline.reason);
      assert.ok(baseline.tests.includes("test/unknown.test.ts"));
      assert.ok(!baseline.tests.includes("test/unrelated.test.ts"));
      assert.match(baseline.reasons.join("; "), /potential consumer.*src\/unknown\.ts/);
      const testOnly = selectCliTests(["apps/cli/test/changed.test.ts"], fixture);
      assert.ok(!testOnly.tests.includes("test/unknown.test.ts"), "unknown imports are consumers of changed source, not tests");
    } finally { rmSync(fixture.root, { recursive: true, force: true }); }
  });
}

test("local aliases resolve to CLI runtime edges", () => {
  const fixture = cliFixture();
  try {
    fixture.put("apps/cli/tsconfig.json", JSON.stringify({compilerOptions: {baseUrl: ".", paths: {"@local/*": ["src/*"]}}}));
    fixture.put("apps/cli/src/alias-loader.ts", 'import "@local/value";');
    fixture.put("apps/cli/test/alias-loader.test.ts", 'import "../src/alias-loader.js";');
    const selected = selectCliTests(["apps/cli/src/value.ts"], fixture);
    assert.equal(selected.full, false, selected.reason);
    assert.ok(selected.tests.includes("test/alias-loader.test.ts"));
    assert.deepEqual(selected.reasons, []);
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test("JavaScript modules inside CLI participate in consumer closure and edits still require FULL", () => {
  const fixture = cliFixture();
  try {
    fixture.put("apps/cli/startup-color-env.mjs", 'import "./startup.js";');
    fixture.put("apps/cli/startup.js", 'import "./middle.cjs";');
    fixture.put("apps/cli/middle.cjs", 'require("./startup.cjs");');
    fixture.put("apps/cli/startup.cjs", 'import(process.argv[2]);');
    fixture.put("apps/cli/src/js-loader.ts", 'import "../startup-color-env.mjs";');
    fixture.put("apps/cli/test/js-loader.test.ts", 'import "../src/js-loader.js";');
    const selected = selectCliTests(["apps/cli/src/value.ts"], fixture);
    assert.equal(selected.full, false, selected.reason);
    assert.ok(selected.tests.includes("test/js-loader.test.ts"));
    assert.match(selected.reasons.join("; "), /startup\.cjs/);
    assert.equal(selectCliTests(["apps/cli/startup-color-env.mjs"], fixture).full, true);
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test("real bench source import remains provably outside CLI", () => {
  const selected = selectCliTests(["apps/cli/src/onboard.ts"]);
  assert.equal(selected.full, false, selected.reason);
  const entry = selected.importClassifications.find(item => item.file === "apps/cli/src/bench/run.ts" && item.expression === "pathToFileURL(sourceEntry).href");
  assert.ok(entry, "parse the actual bench import rather than a copied expression");
  assert.equal(entry.kind, "external");
  assert.equal(entry.target, "packages/bench/src/index.ts");
  assert.ok(!selected.reasons.some(reason => reason.includes("src/bench/run.ts")));
});


test("eight FAST workers have distinct fixture HOMEs and run every file exactly once", async () => {
  const root = mkdtempSync(join(tmpdir(), "serai-fast-eight-workers-"));
  try {
    const files = Array.from({length: 12}, (_, index) => `test/worker-${index}.test.ts`);
    const partition = partitionCliTests(files);
    assert.equal(partition.length, 8);
    const commands = partition.map((selection, index) => ({program: process.execPath, fixtureHome: true, args: ["-e",
      `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(join(root, "worker-"))} + ${index} + '.json', JSON.stringify({home: process.env.HOME, files: ${JSON.stringify(selection)}}));`] }));
    await executePlan({tier: "fast", commands: [{parallel: commands}]}, {root});
    const results = commands.map((_, index) => JSON.parse(readFileSync(join(root, `worker-${index}.json`), "utf8")));
    assert.equal(new Set(results.map(result => result.home)).size, 8);
    assert.ok(results.every(result => result.home !== process.env.HOME));
    assert.deepEqual(results.flatMap(result => result.files).sort(), files.sort());
  } finally { rmSync(root, {recursive: true, force: true}); }
});

for (const exported of [false, true]) {
  test(`historical retired helper follows surviving callers (exported=${exported})`, () => {
    const fixture = cliFixture();
    try {
      const prefix = exported ? "export " : "";
      fixture.put("apps/cli/src/value.ts", `export function changed() { return retired(); } export function stable() { return 2; } ${prefix}function retired() { return 1; }`);
      const base = fixture.commit();
      fixture.put("apps/cli/src/value.ts", `export function changed() { return retired(); } export function stable() { return 2; } ${prefix}function retired() { return 13; }`);
      const head = fixture.commit();
      fixture.put("apps/cli/src/value.ts", 'export function changed() { return 13; } export function stable() { return 2; }');
      fixture.commit();
      const selection = selectCliTests(["apps/cli/src/value.ts"], {...fixture, base, head});
      assert.equal(selection.full, false, selection.reason);
      assert.ok(selection.tests.includes("test/changed.test.ts"));
      assert.ok(selection.tests.includes("test/stable.test.ts"), "runtime closure remains the minimum");
      assert.ok(selection.tests.includes("test/alpha.test.ts"), "surviving caller retains subprocess coverage");
      assert.equal(selection.tests.includes("test/beta.test.ts"), exported, "only an externally reachable retired helper needs whole-module declaration coverage");
      assert.match(selection.reasons.join("; "), exported ? /retired.*whole.module/ : /retired.*surviving callers/);
    } finally { rmSync(fixture.root, {recursive: true, force: true}); }
  });
}

for (const [name, source] of [
  ["join preserves the directory before an absolute-looking segment", 'import { dirname, join } from "node:path"; import { pathToFileURL } from "node:url"; await import(pathToFileURL(join(__dirname, "/value.js")).href);'],
  ["relative paths have no proven runtime cwd", 'import { resolve } from "node:path"; import { pathToFileURL } from "node:url"; await import(pathToFileURL(resolve("value.js")).href);'],
]) {
  test(`computed path soundness: ${name}`, () => {
    const fixture = cliFixture();
    try {
      fixture.put("apps/cli/src/path-loader.ts", source);
      fixture.put("apps/cli/test/path-loader.test.ts", 'import "../src/path-loader.js";');
      const selected = selectCliTests(["apps/cli/src/value.ts"], fixture);
      assert.equal(selected.full, false, selected.reason);
      assert.ok(selected.tests.includes("test/path-loader.test.ts"));
    } finally { rmSync(fixture.root, {recursive: true, force: true}); }
  });
}


test("constant template paths resolve before prefix expansion, including parent segments", () => {
  const fixture = cliFixture();
  try {
    fixture.put("apps/cli/src/template-loader.ts", 'const name = "../target"; await import(`./handlers/${name}.js`);');
    fixture.put("apps/cli/test/template-loader.test.ts", 'import "../src/template-loader.js";');
    fixture.put("apps/cli/src/target.ts", "export function target() { return 13; }");
    fixture.put("apps/cli/test/target.test.ts", 'import "../src/target.js";');
    const selected = selectCliTests(["apps/cli/src/target.ts"], {root: fixture.root});
    assert.equal(selected.full, false, selected.reason);
    assert.ok(selected.tests.includes("test/template-loader.test.ts"));
    assert.deepEqual(selected.reasons, []);
  } finally { rmSync(fixture.root, {recursive: true, force: true}); }
});


// ---------------------------------------------------------------------------
// FULL tier vitest fork cap
// ---------------------------------------------------------------------------

for (const [name, env, parallelism, expected] of [
  ["an unset cap uses a third of the machine", {}, 12, { maxForks: 4, minForks: 1, source: "computed", warnings: 0 }],
  ["an unset cap on the 10-core operator machine", {}, 10, { maxForks: 3, minForks: 1, source: "computed", warnings: 0 }],
  ["a single core still gets two forks", {}, 1, { maxForks: 2, minForks: 1, source: "computed", warnings: 0 }],
  ["three cores still get two forks", {}, 3, { maxForks: 2, minForks: 1, source: "computed", warnings: 0 }],
  ["an unusable core count still gets two forks", {}, 0, { maxForks: 2, minForks: 1, source: "computed", warnings: 0 }],
  ["a fractional core count still gets two forks", {}, 7.5, { maxForks: 2, minForks: 1, source: "computed", warnings: 0 }],
  ["an explicit smaller cap wins", { VITEST_MAX_FORKS: "1" }, 64, { maxForks: 1, minForks: 1, source: "environment", warnings: 0 }],
  ["an explicit LARGER cap wins", { VITEST_MAX_FORKS: "32" }, 10, { maxForks: 32, minForks: 1, source: "environment", warnings: 0 }],
  ["surrounding whitespace is not a different value", { VITEST_MAX_FORKS: " 6 " }, 10, { maxForks: 6, minForks: 1, source: "environment", warnings: 0 }],
  ["an empty value is not a choice", { VITEST_MAX_FORKS: "   " }, 10, { maxForks: 3, minForks: 1, source: "computed", warnings: 0 }],
  ["a garbage value falls back and warns", { VITEST_MAX_FORKS: "many" }, 10, { maxForks: 3, minForks: 1, source: "computed", warnings: 1 }],
  ["zero is not a fork count", { VITEST_MAX_FORKS: "0" }, 10, { maxForks: 3, minForks: 1, source: "computed", warnings: 1 }],
  ["a negative value is not a fork count", { VITEST_MAX_FORKS: "-4" }, 10, { maxForks: 3, minForks: 1, source: "computed", warnings: 1 }],
  ["a fractional value is not a fork count", { VITEST_MAX_FORKS: "2.5" }, 10, { maxForks: 3, minForks: 1, source: "computed", warnings: 1 }],
  ["an explicit minimum is kept", { VITEST_MIN_FORKS: "2" }, 10, { maxForks: 3, minForks: 2, source: "computed", warnings: 0 }],
  ["a minimum above the effective cap is clamped and warns", { VITEST_MIN_FORKS: "9" }, 10, { maxForks: 3, minForks: 3, source: "computed", warnings: 1 }],
  ["a garbage minimum falls back to one and warns", { VITEST_MIN_FORKS: "lots" }, 10, { maxForks: 3, minForks: 1, source: "computed", warnings: 1 }],
]) {
  test(`fullTierForkCap: ${name}`, () => {
    const cap = fullTierForkCap(env, parallelism);
    assert.equal(cap.maxForks, expected.maxForks);
    assert.equal(cap.minForks, expected.minForks);
    assert.equal(cap.source, expected.source);
    assert.equal(cap.warnings.length, expected.warnings);
    // The child environment is what actually reaches vitest; strings, never numbers.
    assert.deepEqual(cap.env, { VITEST_MAX_FORKS: String(expected.maxForks), VITEST_MIN_FORKS: String(expected.minForks) });
    assert.ok(cap.minForks <= cap.maxForks, "vitest cannot be asked for more minimum forks than maximum");
  });
}

test("fullTierForkCap warnings name the variable and the rejected value", () => {
  const cap = fullTierForkCap({ VITEST_MAX_FORKS: "many" }, 10);
  assert.match(cap.warnings.join("\n"), /ignoring VITEST_MAX_FORKS=many \(not a positive integer\)/u);
  const clamped = fullTierForkCap({ VITEST_MIN_FORKS: "9" }, 10);
  assert.match(clamped.warnings.join("\n"), /VITEST_MIN_FORKS=9 exceeds the effective VITEST_MAX_FORKS=3; using 3/u);
  assert.deepEqual(fullTierForkCap({}, 10).warnings, []);
});

test("the FULL plan carries the fork cap on every child; FAST keeps its own worker choices", () => {
  const full = planFastGate(["packages/core/src/x.ts"], packages, false, { env: {}, parallelism: 10 });
  assert.equal(full.tier, "full");
  assert.equal(full.forkCap.maxForks, 3);
  assert.deepEqual(full.commands.map(commandLine), [
    "node scripts/quality-fast.mjs",
    "pnpm typecheck",
    "pnpm build",
    "node scripts/check-package-manager.mjs",
    "node scripts/run-standalone-tests.mjs",
    "pnpm -r --workspace-concurrency=1 test",
  ]);
  for (const command of full.commands) assert.deepEqual(command.env, { VITEST_MAX_FORKS: "3", VITEST_MIN_FORKS: "1" });
  assert.match(describeForkCap(full.forkCap), /FULL vitest forks VITEST_MAX_FORKS=3 VITEST_MIN_FORKS=1 \(computed from 10 available cores; export VITEST_MAX_FORKS to override\)/u);

  const explicit = planFastGate(["packages/core/src/x.ts"], packages, false, { env: { VITEST_MAX_FORKS: "16" }, parallelism: 10 });
  assert.equal(explicit.forkCap.maxForks, 16);
  for (const command of explicit.commands) assert.equal(command.env.VITEST_MAX_FORKS, "16");
  assert.match(describeForkCap(explicit.forkCap), /VITEST_MAX_FORKS=16 VITEST_MIN_FORKS=1 \(from the environment\)/u);

  const fast = planFastGate(["docs/TEST_PLAN.md"], packages, false, { env: {}, parallelism: 10 });
  assert.equal(fast.tier, "fast");
  assert.equal(fast.forkCap, undefined, "the FAST tier chooses its own --maxWorkers per command");
  for (const command of fast.commands) assert.equal(command.env, undefined);
});

test("a FULL child actually receives the fork cap, and a hook-local GIT_DIR still cannot reach it", async () => {
  const root = mkdtempSync(join(tmpdir(), "serai-fast-forkcap-"));
  const marker = join(root, "child.json");
  const saved = process.env.GIT_DIR;
  try {
    process.env.GIT_DIR = join(root, "not-this-repository", ".git");
    const script = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ max: process.env.VITEST_MAX_FORKS ?? null, min: process.env.VITEST_MIN_FORKS ?? null, gitDir: process.env.GIT_DIR ?? null }));`;
    await executePlan({ tier: "full", commands: [{ program: process.execPath, args: ["-e", script], env: { VITEST_MAX_FORKS: "3", VITEST_MIN_FORKS: "1" } }] },
      { root, env: { SERAI_VERIFY_STAMP: "off" }, log: () => {} });
    assert.deepEqual(JSON.parse(readFileSync(marker, "utf8")), { max: "3", min: "1", gitDir: null });
  } finally {
    if (saved === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = saved;
    rmSync(root, { recursive: true, force: true });
  }
});


// ---------------------------------------------------------------------------
// FULL tier pass stamp
// ---------------------------------------------------------------------------

// A real repository, never a mock of git. The child environment has every hook-local git
// variable stripped (HOOK_LOCAL_GIT_ENV): an inherited GIT_DIR once made a fixture `git init`
// re-initialise the REAL repository and flip core.bare.
function stampFixture() {
  const root = mkdtempSync(join(tmpdir(), "serai-fast-stamp-"));
  const env = gateChildEnvironment(process.env, {
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid",
  });
  delete env.SERAI_VERIFY_STAMP;
  delete env.SERAI_VERIFY_STAMP_MAX_AGE_MS;
  const git = (cwd, ...args) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8", env });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const work = join(root, "work");
  mkdirSync(join(work, "scripts"), { recursive: true });
  writeFileSync(join(work, "scripts/verify-fast.mjs"), "// fixture gate\n");
  writeFileSync(join(work, "scripts/quality-fast.mjs"), "// fixture guardrails\n");
  writeFileSync(join(work, "package.json"), "{}\n");
  writeFileSync(join(work, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  writeFileSync(join(work, ".gitignore"), "ignored/\n");
  git(work, "init", "-q");
  git(work, "add", ".");
  git(work, "commit", "-q", "--no-gpg-sign", "-m", "fixture");
  const runs = [];
  const logs = [];
  const tree = () => git(work, "rev-parse", "HEAD^{tree}");
  return {
    root, work, env, git, runs, logs, tree,
    plan: { tier: "full", commands: [{ program: "fixture", args: ["full"] }] },
    stampPath: () => join(work, ".git", "serai-verify-stamps", `${tree()}.json`),
    options: (overrides = {}) => ({
      root: work, env, log: line => logs.push(line),
      run: command => { runs.push(command.args.join(" ")); return { status: 0 }; },
      ...overrides,
    }),
  };
}

test("a clean FULL pass writes a stamp that a second run — and a linked worktree — reuses", async () => {
  const fixture = stampFixture();
  try {
    const first = await executePlan(fixture.plan, fixture.options());
    assert.equal(first.reused, false);
    assert.equal(fixture.runs.length, 1);

    const stamp = JSON.parse(readFileSync(fixture.stampPath(), "utf8"));
    assert.equal(stamp.tier, "full");
    assert.equal(stamp.tree, fixture.tree());
    assert.equal(stamp.head, fixture.git(fixture.work, "rev-parse", "HEAD"));
    assert.equal(stamp.nodeVersion, process.version);
    assert.equal(stamp.platform, process.platform);
    assert.equal(stamp.arch, process.arch);
    assert.equal(stamp.fingerprint, verifyStampFingerprint(fixture.work));
    assert.ok(Number.isFinite(Date.parse(stamp.at)), "the stamp records an ISO instant");
    assert.ok(Number.isInteger(stamp.durationMs));

    const second = await executePlan(fixture.plan, fixture.options());
    assert.equal(second.reused, true);
    assert.equal(fixture.runs.length, 1, "a reused stamp must not re-run the FULL tier");
    assert.match(fixture.logs.join("\n"), new RegExp(`FULL already passed on tree ${fixture.tree().slice(0, 12)} at \\S+ \\(stamp\\) — reusing`, "u"));

    // One repository, one stamp directory: the git COMMON dir, not the worktree's own git dir.
    const linked = join(fixture.root, "linked");
    fixture.git(fixture.work, "worktree", "add", "-q", "-b", "lane", linked);
    const fromLinked = await executePlan(fixture.plan, fixture.options({ root: linked }));
    assert.equal(fromLinked.reused, true, "linked worktrees of one repository share the stamp");
    assert.equal(fixture.runs.length, 1);
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test("an uncommitted tracked edit neither reuses nor overwrites the stamp", async () => {
  const fixture = stampFixture();
  try {
    await executePlan(fixture.plan, fixture.options());
    const before = readFileSync(fixture.stampPath(), "utf8");
    writeFileSync(join(fixture.work, "package.json"), '{"dirty":true}\n');

    const result = await executePlan(fixture.plan, fixture.options());
    assert.equal(result.reused, false);
    assert.equal(result.stamp, null);
    assert.equal(fixture.runs.length, 2);
    assert.equal(readFileSync(fixture.stampPath(), "utf8"), before, "a dirty tree writes no stamp");
    assert.match(fixture.logs.join("\n"), /dirty tree \(1 uncommitted tracked change\(s\)\) — the FULL pass stamp is neither read nor written/u);
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test("an untracked non-ignored file blocks the stamp; an ignored one does not", async () => {
  const fixture = stampFixture();
  try {
    await executePlan(fixture.plan, fixture.options());

    mkdirSync(join(fixture.work, "ignored"), { recursive: true });
    writeFileSync(join(fixture.work, "ignored/scratch.txt"), "scratch");
    assert.equal((await executePlan(fixture.plan, fixture.options())).reused, true, "an ignored file cannot change what the suites see");
    assert.equal(fixture.runs.length, 1);

    // An untracked test or source file DOES change what the suites see.
    writeFileSync(join(fixture.work, "extra.test.ts"), "// a suite the run would have picked up\n");
    const result = await executePlan(fixture.plan, fixture.options());
    assert.equal(result.reused, false);
    assert.equal(fixture.runs.length, 2);
    assert.match(fixture.logs.join("\n"), /dirty tree \(1 untracked non-ignored file\(s\)\)/u);
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test("a different tree never reuses another tree's stamp", async () => {
  const fixture = stampFixture();
  try {
    await executePlan(fixture.plan, fixture.options());
    const firstStamp = fixture.stampPath();
    const firstTree = fixture.tree();

    writeFileSync(join(fixture.work, "scripts/quality-fast.mjs"), "// fixture guardrails, changed\n");
    fixture.git(fixture.work, "add", ".");
    fixture.git(fixture.work, "commit", "-q", "--no-gpg-sign", "-m", "second");
    assert.notEqual(fixture.tree(), firstTree);

    const result = await executePlan(fixture.plan, fixture.options());
    assert.equal(result.reused, false);
    assert.equal(fixture.runs.length, 2);
    assert.ok(existsSync(fixture.stampPath()));
    assert.ok(existsSync(firstStamp), "a fresh sibling stamp is not pruned");
    assert.notEqual(fixture.stampPath(), firstStamp);
    assert.equal((await executePlan(fixture.plan, fixture.options())).reused, true);
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test("an expired stamp is not reused, and SERAI_VERIFY_STAMP_MAX_AGE_MS moves the window", async () => {
  const fixture = stampFixture();
  try {
    await executePlan(fixture.plan, fixture.options());
    const at = Date.parse(JSON.parse(readFileSync(fixture.stampPath(), "utf8")).at);

    const expired = await executePlan(fixture.plan, fixture.options({ clock: () => at + VERIFY_STAMP_DEFAULT_MAX_AGE_MS + 1 }));
    assert.equal(expired.reused, false);
    assert.equal(fixture.runs.length, 2);
    assert.match(fixture.logs.join("\n"), /not reused \(stamp is older than the maximum age\)/u);

    // The run above rewrote the stamp at that instant; one millisecond later it is fresh again.
    assert.equal((await executePlan(fixture.plan, fixture.options({ clock: () => at + VERIFY_STAMP_DEFAULT_MAX_AGE_MS + 2 }))).reused, true);
    assert.equal(fixture.runs.length, 2);

    // A shorter configured window expires the same stamp.
    const shortWindow = fixture.options({
      env: { ...fixture.env, SERAI_VERIFY_STAMP_MAX_AGE_MS: "1" },
      clock: () => at + VERIFY_STAMP_DEFAULT_MAX_AGE_MS + 1000,
    });
    assert.equal((await executePlan(fixture.plan, shortWindow)).reused, false);
    assert.equal(fixture.runs.length, 3);

    // A garbage window is ignored, with a line saying so, and the default applies.
    const garbageWindow = fixture.options({
      env: { ...fixture.env, SERAI_VERIFY_STAMP_MAX_AGE_MS: "soon" },
      clock: () => at + VERIFY_STAMP_DEFAULT_MAX_AGE_MS + 1001,
    });
    assert.equal((await executePlan(fixture.plan, garbageWindow)).reused, true);
    assert.match(fixture.logs.join("\n"), /ignoring SERAI_VERIFY_STAMP_MAX_AGE_MS=soon/u);
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test("a tampered, unreadable or foreign-runtime stamp is never a pass", async () => {
  const fixture = stampFixture();
  try {
    await executePlan(fixture.plan, fixture.options());
    let expectedRuns = 1;
    const refuses = async (mutate, label) => {
      const current = JSON.parse(readFileSync(fixture.stampPath(), "utf8"));
      writeFileSync(fixture.stampPath(), mutate(current));
      const result = await executePlan(fixture.plan, fixture.options());
      assert.equal(result.reused, false, label);
      assert.equal(fixture.runs.length, ++expectedRuns, label);
      // The passing run repairs the stamp, so the next case starts from a valid one.
      assert.equal((await executePlan(fixture.plan, fixture.options())).reused, true, label);
    };
    await refuses(() => "{ not json", "unparseable JSON");
    await refuses(() => "[]", "a JSON array is not a stamp");
    await refuses(() => '"full"', "a JSON string is not a stamp");
    await refuses(current => JSON.stringify({ ...current, nodeVersion: "v0.0.0" }), "another node version");
    await refuses(current => JSON.stringify({ ...current, platform: "plan9" }), "another platform");
    await refuses(current => JSON.stringify({ ...current, arch: "vax" }), "another architecture");
    await refuses(current => JSON.stringify({ ...current, fingerprint: "0".repeat(64) }), "another gate fingerprint");
    await refuses(current => JSON.stringify({ ...current, tier: "fast" }), "a FAST stamp");
    await refuses(current => JSON.stringify({ ...current, at: "yesterday" }), "an unparseable timestamp");
    await refuses(current => JSON.stringify({ ...current, tree: "0".repeat(40) }), "a stamp for another tree");
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test("SERAI_VERIFY_STAMP=off disables both reuse and write", async () => {
  const fixture = stampFixture();
  try {
    await executePlan(fixture.plan, fixture.options());
    const before = readFileSync(fixture.stampPath(), "utf8");
    const off = fixture.options({ env: { ...fixture.env, SERAI_VERIFY_STAMP: "off" } });

    const result = await executePlan(fixture.plan, off);
    assert.equal(result.reused, false);
    assert.equal(fixture.runs.length, 2);
    assert.equal(readFileSync(fixture.stampPath(), "utf8"), before, "off must not refresh the stamp either");
    assert.match(fixture.logs.join("\n"), /FULL pass stamp disabled \(SERAI_VERIFY_STAMP=off\) — neither read nor written/u);

    rmSync(fixture.stampPath());
    await executePlan(fixture.plan, off);
    assert.equal(existsSync(fixture.stampPath()), false, "off writes no stamp at all");
    assert.equal(fixture.runs.length, 3);
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test("a failed FULL run writes no stamp, so the retry pays the gate again", async () => {
  const fixture = stampFixture();
  try {
    const failing = fixture.options({ run: command => { fixture.runs.push(command.args.join(" ")); return { status: 7 }; } });
    await assert.rejects(() => executePlan(fixture.plan, failing), /exit 7/);
    assert.equal(fixture.runs.length, 1);
    assert.equal(existsSync(fixture.stampPath()), false);

    const retry = await executePlan(fixture.plan, fixture.options());
    assert.equal(retry.reused, false);
    assert.equal(fixture.runs.length, 2);
    assert.ok(existsSync(fixture.stampPath()));
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test("a cold FULL run warns before the gate, while a stamped retry does not", async () => {
  const fixture = stampFixture();
  try {
    await executePlan(fixture.plan, fixture.options());
    const firstRun = [...fixture.logs];
    assert.ok(firstRun.some(line => /pre-push gate.*SSH connection.*141.*re-run git push.*pnpm verify:fast/u.test(line)));
    fixture.logs.length = 0;
    await executePlan(fixture.plan, fixture.options());
    assert.ok(fixture.logs.every(line => !line.includes("SSH connection")));
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test("the FAST tier neither reads nor writes a stamp", async () => {
  const fixture = stampFixture();
  try {
    await executePlan({ ...fixture.plan, tier: "fast" }, fixture.options());
    assert.equal(fixture.runs.length, 1);
    assert.equal(existsSync(join(fixture.work, ".git", "serai-verify-stamps")), false);
    assert.deepEqual(fixture.logs, []);
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test("writing a stamp prunes expired and unreadable siblings and keeps everything else", () => {
  const directory = mkdtempSync(join(tmpdir(), "serai-fast-prune-"));
  try {
    const now = Date.UTC(2026, 8, 21, 12, 0, 0);
    const fresh = writeVerifyStamp(directory, { tree: "a".repeat(40), tier: "full", at: new Date(now - 1000).toISOString() });
    const stale = writeVerifyStamp(directory, { tree: "b".repeat(40), tier: "full", at: new Date(now - VERIFY_STAMP_DEFAULT_MAX_AGE_MS - 1000).toISOString() });
    const future = writeVerifyStamp(directory, { tree: "d".repeat(40), tier: "full", at: new Date(now + 60_000).toISOString() });
    const garbage = join(directory, `${"c".repeat(40)}.json`);
    writeFileSync(garbage, "not json");
    const unrelated = join(directory, "notes.txt");
    writeFileSync(unrelated, "keep me");

    assert.equal(pruneVerifyStamps(directory, { now }), 3);
    assert.equal(existsSync(fresh), true);
    assert.equal(existsSync(stale), false);
    assert.equal(existsSync(future), false, "a stamp dated in the future is unusable, so it is pruned");
    assert.equal(existsSync(garbage), false);
    assert.equal(existsSync(unrelated), true, "pruning only owns *.json under its own directory");

    // `keep` protects the stamp just written even if the clock says it is expired.
    assert.equal(pruneVerifyStamps(directory, { now: now + VERIFY_STAMP_DEFAULT_MAX_AGE_MS * 2, keep: fresh }), 0);
    assert.equal(existsSync(fresh), true);
    assert.equal(pruneVerifyStamps(join(directory, "missing")), 0, "a missing directory is not an error");
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("verifyStampSettings reads both switches and refuses a garbage age", () => {
  assert.deepEqual(verifyStampSettings({}), { enabled: true, maxAgeMs: VERIFY_STAMP_DEFAULT_MAX_AGE_MS, invalidMaxAge: false });
  assert.equal(VERIFY_STAMP_DEFAULT_MAX_AGE_MS, 12 * 60 * 60 * 1000);
  for (const value of ["off", "OFF", " off "]) assert.equal(verifyStampSettings({ SERAI_VERIFY_STAMP: value }).enabled, false, value);
  for (const value of ["on", "", "1", "false"]) assert.equal(verifyStampSettings({ SERAI_VERIFY_STAMP: value }).enabled, true, value);
  assert.equal(verifyStampSettings({ SERAI_VERIFY_STAMP_MAX_AGE_MS: "60000" }).maxAgeMs, 60_000);
  for (const value of ["soon", "0", "-5", "NaN"]) {
    assert.deepEqual(verifyStampSettings({ SERAI_VERIFY_STAMP_MAX_AGE_MS: value }),
      { enabled: true, maxAgeMs: VERIFY_STAMP_DEFAULT_MAX_AGE_MS, invalidMaxAge: true }, value);
  }
});

test("the stamp fingerprint covers every gate input and moves when one does", () => {
  const root = mkdtempSync(join(tmpdir(), "serai-fast-fingerprint-"));
  try {
    mkdirSync(join(root, "scripts"), { recursive: true });
    assert.deepEqual([...VERIFY_STAMP_INPUTS], ["scripts/verify-fast.mjs", "scripts/quality-fast.mjs", "scripts/gate-evidence.mjs", "scripts/check-egress-ratchet.mjs", "scripts/git-commit-snapshot.mjs", "package.json", "pnpm-lock.yaml"]);
    const empty = verifyStampFingerprint(root);
    for (const file of VERIFY_STAMP_INPUTS) {
      const before = verifyStampFingerprint(root);
      writeFileSync(join(root, file), `content of ${file}\n`);
      assert.notEqual(verifyStampFingerprint(root), before, file);
    }
    const complete = verifyStampFingerprint(root);
    assert.equal(verifyStampFingerprint(root), complete, "the fingerprint is stable for an unchanged tree");
    writeFileSync(join(root, VERIFY_STAMP_INPUTS[0]), "edited\n");
    assert.notEqual(verifyStampFingerprint(root), complete);
    assert.equal(verifyStampFingerprint(join(root, "absent")), empty, "an unreadable tree hashes as fully missing, never as a match");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const stampExpectation = { tree: "t".repeat(40), nodeVersion: "v22.22.3", platform: "darwin", arch: "arm64", fingerprint: "f".repeat(64), envSwitches: { SERAI_SKIP_PERF: null } };
const validStamp = { ...stampExpectation, tier: "full", at: "2026-09-21T12:00:00.000Z" };
const stampNow = Date.parse(validStamp.at) + 60_000;
for (const [name, stamp, reason] of [
  ["a missing stamp", null, /no readable stamp/u],
  ["a non-object stamp", "full", /no readable stamp/u],
  ["an array", [], /no readable stamp/u],
  ["a FAST stamp", { ...validStamp, tier: "fast" }, /does not record a FULL tier pass/u],
  ["a stamp with no tier", { ...validStamp, tier: undefined }, /does not record a FULL tier pass/u],
  ["another tree", { ...validStamp, tree: "u".repeat(40) }, /stamp tree differs/u],
  ["another node version", { ...validStamp, nodeVersion: "v20.11.0" }, /stamp nodeVersion differs/u],
  ["another platform", { ...validStamp, platform: "linux" }, /stamp platform differs/u],
  ["another architecture", { ...validStamp, arch: "x64" }, /stamp arch differs/u],
  ["another gate fingerprint", { ...validStamp, fingerprint: "0".repeat(64) }, /stamp fingerprint differs/u],
  ["a missing fingerprint", { ...validStamp, fingerprint: undefined }, /stamp is missing fingerprint/u],
  ["a non-string tree", { ...validStamp, tree: 13 }, /stamp is missing tree/u],
  ["a missing timestamp", { ...validStamp, at: undefined }, /no usable timestamp/u],
  ["an unparseable timestamp", { ...validStamp, at: "yesterday" }, /no usable timestamp/u],
  ["a numeric timestamp", { ...validStamp, at: stampNow }, /no usable timestamp/u],
  ["a timestamp in the future", { ...validStamp, at: new Date(stampNow + 60_000).toISOString() }, /dated in the future/u],
]) {
  test(`verifyStampReusable refuses ${name}`, () => {
    const verdict = verifyStampReusable(stamp, stampExpectation, { now: stampNow });
    assert.equal(verdict.reusable, false);
    assert.match(verdict.reason, reason);
  });
}

test("verifyStampReusable accepts an exact match only inside the age window", () => {
  assert.equal(verifyStampReusable(validStamp, stampExpectation, { now: stampNow }).reusable, true);
  assert.equal(verifyStampReusable(validStamp, stampExpectation, { now: stampNow, maxAgeMs: 60_000 }).reusable, true);
  const expired = verifyStampReusable(validStamp, stampExpectation, { now: stampNow, maxAgeMs: 59_999 });
  assert.equal(expired.reusable, false);
  assert.match(expired.reason, /older than the maximum age/u);
  // Same instant, default window: still a pass.
  assert.equal(verifyStampReusable(validStamp, stampExpectation, { now: Date.parse(validStamp.at) }).reusable, true);
});


// ---------------------------------------------------------------------------
// Root `pnpm test` runs the same guardrails the hook runs first
// ---------------------------------------------------------------------------

test("root `pnpm test` RUNS the guardrail inventories before the standalone and workspace suites", () => {
  const script = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).scripts.test;
  // Execution-shaped, like the standalone pin: `node --check` parses without running, and a
  // trailing `|| true` throws the verdict away while still containing the file name.
  assert.match(script, /(?:^|&&)\s*node scripts\/quality-fast\.mjs\s*&&/u);
  assert.ok(!/-{1,2}c(?:heck)?\s+\S*quality-fast\.mjs/u.test(script));
  assert.ok(!/quality-fast\.mjs\s*(?:\|\||;)/u.test(script));
  assert.ok(script.indexOf("scripts/check-package-manager.mjs") < script.indexOf("scripts/quality-fast.mjs"),
    "the pinned package manager is checked first");
  assert.ok(script.indexOf("scripts/quality-fast.mjs") < script.indexOf("scripts/run-standalone-tests.mjs"),
    "a tri-gate green must imply the hook's FIRST step is green");
  assert.match(script, /&& pnpm -r --workspace-concurrency=1 test$/u);
});


// ---------------------------------------------------------------------------
// Round 2, fix 1 — cleanliness must not depend on the user's git configuration
//
// `git status` reads user config. `status.showUntrackedFiles=no` hides untracked files;
// assume-unchanged / skip-worktree index bits hide tracked edits. Each of these made a dirty
// tree read clean, so a stamp was written AND reused for a tree the suites never saw.
// ---------------------------------------------------------------------------

test("hiddenIndexPaths flags assume-unchanged and skip-worktree, and nothing else", () => {
  // `git ls-files -v -z` emits "<tag> <path>\0"; lower-case tag = assume-unchanged, S = skip-worktree.
  const parsed = hiddenIndexPaths("H kept.ts\0h assumed.ts\0S sparse.ts\0s both.ts\0");
  assert.deepEqual(parsed.map(item => [item.path, item.reason]), [
    ["assumed.ts", "assume-unchanged"],
    ["sparse.ts", "skip-worktree"],
    ["both.ts", "assume-unchanged"],
  ]);
  assert.deepEqual(hiddenIndexPaths("H a.ts\0M b.ts\0R c.ts\0C d.ts\0K e.ts\0? f.ts\0"), []);
  for (const empty of ["", null, undefined, "\0"]) assert.deepEqual(hiddenIndexPaths(empty), []);
  // A path containing a space must survive intact, and a malformed entry is simply skipped.
  assert.deepEqual(hiddenIndexPaths("h dir/with space.ts\0").map(i => i.path), ["dir/with space.ts"]);
  assert.deepEqual(hiddenIndexPaths("hnospace.ts\0"), []);
});

test("a repo-local status.showUntrackedFiles=no cannot hide an untracked file from the stamp", async () => {
  const fixture = stampFixture();
  try {
    // Control first: the guard works under default configuration.
    assert.equal((await executePlan(fixture.plan, fixture.options())).reused, false);
    assert.ok(existsSync(fixture.stampPath()), "control: a clean default-config tree is stamped");
    assert.equal((await executePlan(fixture.plan, fixture.options())).reused, true, "control: and reused");
    assert.equal(fixture.runs.length, 1);

    fixture.git(fixture.work, "config", "status.showUntrackedFiles", "no");
    writeFileSync(join(fixture.work, "evil.test.ts"), "// a suite the run would have picked up\n");
    // Proof the setting really does defeat a naive status call, so this test cannot pass vacuously.
    assert.equal(fixture.git(fixture.work, "status", "--porcelain"), "", "the local config does hide it from a plain status");
    assert.equal(verifyStampTreeState(fixture.work, fixture.env).clean, false, "the forced status must still see it");

    const result = await executePlan(fixture.plan, fixture.options());
    assert.equal(result.reused, false, "a hidden untracked file must not satisfy the stamp");
    assert.equal(result.stamp, null);
    assert.equal(fixture.runs.length, 2);
    assert.match(fixture.logs.join("\n"), /dirty tree \(1 untracked non-ignored file\(s\)\)/u);
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test("a GLOBAL status.showUntrackedFiles=no cannot hide an untracked file from the stamp", async () => {
  const fixture = stampFixture();
  try {
    await executePlan(fixture.plan, fixture.options());
    const before = readFileSync(fixture.stampPath(), "utf8");

    const globalConfig = join(fixture.root, "global.gitconfig");
    writeFileSync(globalConfig, "[status]\n\tshowUntrackedFiles = no\n");
    writeFileSync(join(fixture.work, "evil.test.ts"), "// a suite the run would have picked up\n");
    const env = { ...fixture.env, GIT_CONFIG_GLOBAL: globalConfig };

    const result = await executePlan(fixture.plan, fixture.options({ env }));
    assert.equal(result.reused, false, "a global setting must not defeat the clean check either");
    assert.equal(fixture.runs.length, 2);
    assert.equal(readFileSync(fixture.stampPath(), "utf8"), before, "and it must not refresh the stamp");
    assert.match(fixture.logs.join("\n"), /dirty tree \(1 untracked non-ignored file\(s\)\)/u);
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

for (const [bit, flag, reason] of [
  ["assume-unchanged", "--assume-unchanged", "assume-unchanged"],
  ["skip-worktree", "--skip-worktree", "skip-worktree"],
]) {
  test(`a tracked edit hidden by ${bit} refuses the stamp outright`, async () => {
    const fixture = stampFixture();
    try {
      await executePlan(fixture.plan, fixture.options());
      const before = readFileSync(fixture.stampPath(), "utf8");

      writeFileSync(join(fixture.work, "package.json"), '{"secretly":"edited"}\n');
      fixture.git(fixture.work, "update-index", flag, "package.json");
      // These bits tell git not to look at the worktree, so no status flag can reveal the edit.
      assert.equal(fixture.git(fixture.work, "status", "--porcelain", "--untracked-files=normal"), "",
        "the index bit does hide the tracked edit from status entirely");

      const state = verifyStampTreeState(fixture.work, fixture.env);
      assert.equal(state.clean, false);
      assert.match(state.dirty, new RegExp(`hidden from git status by ${reason}, first: package\\.json`, "u"));

      const result = await executePlan(fixture.plan, fixture.options());
      assert.equal(result.reused, false, "a tree with hidden tracked edits is not provably the hashed tree");
      assert.equal(fixture.runs.length, 2);
      assert.equal(readFileSync(fixture.stampPath(), "utf8"), before);
      assert.match(fixture.logs.join("\n"), new RegExp(`hidden from git status by ${reason}`, "u"));
    } finally { rmSync(fixture.root, { recursive: true, force: true }); }
  });
}

// A filesystem monitor that answers "nothing changed" stands in for one that is late or wrong:
// git then trusts its index and does not look at the files. Version 2 of the hook protocol
// prints a token, a NUL, and the changed paths; this one never lists a path.
function installSilentFsmonitor(fixture) {
  const hook = join(fixture.root, "silent-fsmonitor.sh");
  writeFileSync(hook, "#!/bin/sh\nprintf 'fixture-token\\0'\n");
  chmodSync(hook, 0o755);
  fixture.git(fixture.work, "config", "core.fsmonitor", hook);
  fixture.git(fixture.work, "config", "core.fsmonitorHookVersion", "2");
  fixture.git(fixture.work, "config", "core.untrackedCache", "true");
  // Two reads: the first records the monitor's token and marks every entry as watched.
  fixture.git(fixture.work, "status", "--porcelain");
  fixture.git(fixture.work, "status", "--porcelain");
}

test("the stamp's git calls all turn the filesystem monitor and the untracked cache off", () => {
  assert.deepEqual([...STAMP_GIT_CONFIG_ARGS], ["-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false"]);
  for (let index = 0; index + 1 < STAMP_GIT_CONFIG_ARGS.length; index += 2) {
    const at = STATUS_CONFIG_ARGS.indexOf(STAMP_GIT_CONFIG_ARGS[index + 1]);
    assert.ok(at > 0 && STATUS_CONFIG_ARGS[at - 1] === "-c", `status must carry ${STAMP_GIT_CONFIG_ARGS[index + 1]}`);
  }
  assert.ok(STATUS_CONFIG_ARGS.includes("status.showUntrackedFiles=normal"), "the untracked mode stays pinned");
  // Options given with -c must come before the subcommand, or git reads them as its arguments.
  const source = readFileSync(fileURLToPath(new URL("./verify-fast.mjs", import.meta.url)), "utf8");
  const body = source.slice(source.indexOf("export function verifyStampTreeState"), source.indexOf("export function verifyStampDirectory"));
  const calls = body.match(/git\(root, \[[^\]]*\]/gu) ?? [];
  assert.equal(calls.length, 5, "three rev-parse (including HEAD consistency recheck), one ls-files, one status");
  for (const call of calls) {
    assert.match(call, /^git\(root, \[\.\.\.(?:STAMP_GIT_CONFIG_ARGS|STATUS_CONFIG_ARGS), /u, `unpinned stamp git call: ${call}`);
  }
});

test("a filesystem monitor that reports nothing cannot hide a tracked edit from the stamp", { skip: process.platform === "win32" }, async () => {
  const fixture = stampFixture();
  try {
    assert.equal((await executePlan(fixture.plan, fixture.options())).reused, false);
    const before = readFileSync(fixture.stampPath(), "utf8");
    installSilentFsmonitor(fixture);

    writeFileSync(join(fixture.work, "package.json"), '{"secretly":"edited"}\n');
    // Proof the monitor really does defeat a naive status call, so this test cannot pass vacuously.
    assert.equal(fixture.git(fixture.work, "status", "--porcelain"), "", "the silent monitor does hide the edit from a plain status");

    const state = verifyStampTreeState(fixture.work, fixture.env);
    assert.equal(state.clean, false, "the stamp's status must look at the file itself");
    assert.equal(state.dirty, "1 uncommitted tracked change(s)");

    const result = await executePlan(fixture.plan, fixture.options());
    assert.equal(result.reused, false, "an edit the monitor missed must not satisfy the stamp");
    assert.equal(result.stamp, null);
    assert.equal(fixture.runs.length, 2);
    assert.equal(readFileSync(fixture.stampPath(), "utf8"), before, "and it must not refresh the stamp");
    assert.match(fixture.logs.join("\n"), /dirty tree \(1 uncommitted tracked change\(s\)\)/u);
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test("a filesystem monitor that reports nothing cannot hide a new file in a watched directory", { skip: process.platform === "win32" }, async () => {
  const fixture = stampFixture();
  try {
    await executePlan(fixture.plan, fixture.options());
    installSilentFsmonitor(fixture);
    writeFileSync(join(fixture.work, "scripts", "evil.test.mjs"), "// a suite the run would have picked up\n");
    assert.equal(fixture.git(fixture.work, "status", "--porcelain"), "", "the silent monitor does hide the new file from a plain status");
    const state = verifyStampTreeState(fixture.work, fixture.env);
    assert.equal(state.clean, false);
    assert.equal(state.dirty, "1 untracked non-ignored file(s)");
    assert.equal((await executePlan(fixture.plan, fixture.options())).reused, false);
    assert.equal(fixture.runs.length, 2);
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test("a GLOBAL filesystem monitor setting cannot hide a tracked edit from the stamp", { skip: process.platform === "win32" }, async () => {
  const fixture = stampFixture();
  try {
    const hook = join(fixture.root, "silent-fsmonitor.sh");
    writeFileSync(hook, "#!/bin/sh\nprintf 'fixture-token\\0'\n");
    chmodSync(hook, 0o755);
    const globalConfig = join(fixture.root, "global.gitconfig");
    writeFileSync(globalConfig, `[core]\n\tfsmonitor = ${hook}\n\tfsmonitorHookVersion = 2\n`);
    const env = { ...fixture.env, GIT_CONFIG_GLOBAL: globalConfig };
    const userGit = (...args) => {
      const result = spawnSync("git", args, { cwd: fixture.work, encoding: "utf8", env });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    userGit("status", "--porcelain");
    userGit("status", "--porcelain");
    writeFileSync(join(fixture.work, "package.json"), '{"secretly":"edited"}\n');
    assert.equal(userGit("status", "--porcelain"), "", "the global monitor does hide the edit from a plain status");
    assert.equal(verifyStampTreeState(fixture.work, env).dirty, "1 uncommitted tracked change(s)");
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});


// ---------------------------------------------------------------------------
// Round 2, fix 2 — the stamped tree must be the tree that was tested
//
// State was sampled only BEFORE a ~46-minute run. An edit landing mid-run was verified in its
// edited state and stamped under the PRE-edit hash; revert the edit and the hook skipped FULL
// for a tree that never passed. scripts/deploy.sh:480-483 guards the same case one layer up.
// ---------------------------------------------------------------------------

test("a tracked edit landing DURING the run records no stamp", async () => {
  const fixture = stampFixture();
  try {
    const target = join(fixture.work, "scripts/quality-fast.mjs");
    const original = readFileSync(target, "utf8");
    const mutating = fixture.options({
      run: command => {
        fixture.runs.push(command.args.join(" "));
        writeFileSync(target, "// edited by a concurrent agent mid-run\n");
        return { status: 0 };
      },
    });

    const result = await executePlan(fixture.plan, mutating);
    assert.equal(result.reused, false);
    assert.equal(result.stamp, null, "the gate passed, but nothing may be stamped");
    assert.equal(existsSync(fixture.stampPath()), false);
    assert.match(fixture.logs.join("\n"), /tree became dirty while the gate ran \(1 uncommitted tracked change\(s\)\) — no FULL pass stamp recorded/u);

    // Reverting the mid-run edit restores the original tree; without the fix the stamp written
    // above would now be reused for a tree that was never tested end to end.
    writeFileSync(target, original);
    const after = await executePlan(fixture.plan, fixture.options());
    assert.equal(after.reused, false, "the reverted tree must still pay for a real FULL run");
    assert.equal(fixture.runs.length, 2, "the plan executed again");
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test("a commit landing DURING the run records no stamp", async () => {
  const fixture = stampFixture();
  try {
    const treeBefore = fixture.tree();
    const mutating = fixture.options({
      run: command => {
        fixture.runs.push(command.args.join(" "));
        writeFileSync(join(fixture.work, "late.ts"), "export const late = 1;\n");
        fixture.git(fixture.work, "add", ".");
        fixture.git(fixture.work, "commit", "-q", "--no-gpg-sign", "-m", "landed mid-run");
        return { status: 0 };
      },
    });

    const result = await executePlan(fixture.plan, mutating);
    assert.equal(result.reused, false);
    assert.equal(result.stamp, null);
    assert.notEqual(fixture.tree(), treeBefore, "HEAD and the tree really did move");
    assert.equal(existsSync(join(fixture.work, ".git", "serai-verify-stamps", `${treeBefore}.json`)), false,
      "the PRE-run tree must not be stamped");
    assert.equal(existsSync(fixture.stampPath()), false, "nor the post-run tree, which was never tested");
    assert.match(fixture.logs.join("\n"), /tree changed while the gate ran \([0-9a-f]{12} → [0-9a-f]{12}\) — no FULL pass stamp recorded/u);

    const after = await executePlan(fixture.plan, fixture.options());
    assert.equal(after.reused, false);
    assert.equal(fixture.runs.length, 2, "the plan executed again");
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

// The re-assertion is about the FINAL state, not about whether anything ever moved: a tree that
// is clean before, clean after, and identical at both ends was genuinely what the suites ran
// against, so these two cases MUST still be stamped. They pin that the fix is not over-broad.
test("an untracked file created and removed again during the run still earns a stamp", async () => {
  const fixture = stampFixture();
  try {
    const scratch = join(fixture.work, "scratch.test.ts");
    const transient = fixture.options({
      run: command => {
        fixture.runs.push(command.args.join(" "));
        writeFileSync(scratch, "// transient\n");
        rmSync(scratch);
        return { status: 0 };
      },
    });

    const result = await executePlan(fixture.plan, transient);
    assert.equal(result.reused, false);
    assert.ok(result.stamp, "same tree, clean at both ends — the run is a valid pass");
    assert.ok(existsSync(fixture.stampPath()));
    assert.equal((await executePlan(fixture.plan, fixture.options())).reused, true);
    assert.equal(fixture.runs.length, 1);
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test("a tracked edit reverted before the run ends still earns a stamp", async () => {
  const fixture = stampFixture();
  try {
    const target = join(fixture.work, "package.json");
    const original = readFileSync(target, "utf8");
    const reverting = fixture.options({
      run: command => {
        fixture.runs.push(command.args.join(" "));
        writeFileSync(target, '{"mid":"run"}\n');
        writeFileSync(target, original);
        return { status: 0 };
      },
    });

    const result = await executePlan(fixture.plan, reverting);
    assert.ok(result.stamp, "identical final tree, clean — a valid pass");
    assert.equal((await executePlan(fixture.plan, fixture.options())).reused, true);
    assert.equal(fixture.runs.length, 1);
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});


// ---------------------------------------------------------------------------
// Round 2, minor — a switch that REMOVES a step must not satisfy a run that would not skip it
// ---------------------------------------------------------------------------

test("verifyStampEnvSwitches normalises only the step-removing switches", () => {
  assert.deepEqual([...VERIFY_STAMP_ENV_KEYS], ["SERAI_SKIP_PERF"]);
  assert.deepEqual(verifyStampEnvSwitches({}), { SERAI_SKIP_PERF: null });
  assert.deepEqual(verifyStampEnvSwitches({ SERAI_SKIP_PERF: "1" }), { SERAI_SKIP_PERF: "1" });
  assert.deepEqual(verifyStampEnvSwitches({ SERAI_SKIP_PERF: "  1 " }), { SERAI_SKIP_PERF: "1" });
  assert.deepEqual(verifyStampEnvSwitches({ SERAI_SKIP_PERF: "   " }), { SERAI_SKIP_PERF: null }, "empty is not set");
  // Range selection and the stamp's own switches do not change which steps the FULL plan runs.
  for (const key of ["SERAI_FAST_BASE", "SERAI_FAST_HEAD", "SERAI_VERIFY_STAMP"]) {
    assert.equal(key in verifyStampEnvSwitches({ [key]: "x" }), false, key);
  }
});

test("a stamp written with SERAI_SKIP_PERF set does not certify a run that would not skip", async () => {
  const fixture = stampFixture();
  try {
    const skipping = fixture.options({ env: { ...fixture.env, SERAI_SKIP_PERF: "1" } });
    await executePlan(fixture.plan, skipping);
    assert.equal(JSON.parse(readFileSync(fixture.stampPath(), "utf8")).envSwitches.SERAI_SKIP_PERF, "1");
    assert.equal((await executePlan(fixture.plan, skipping)).reused, true, "same switches: reusable");
    assert.equal(fixture.runs.length, 1);

    // Without the switch the skipped suite WOULD have run, so the stamp cannot vouch for it.
    const full = await executePlan(fixture.plan, fixture.options());
    assert.equal(full.reused, false);
    assert.equal(fixture.runs.length, 2);
    assert.match(fixture.logs.join("\n"), /not reused \(stamp SERAI_SKIP_PERF differs\)/u);

    // And the reverse direction: a full stamp must not be reused by a skipping run.
    assert.equal((await executePlan(fixture.plan, skipping)).reused, false);
    assert.equal(fixture.runs.length, 3);
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test("verifyStampReusable refuses a stamp with missing or mismatched envSwitches", () => {
  const expected = { ...stampExpectation, envSwitches: { SERAI_SKIP_PERF: null } };
  const base = { ...validStamp, envSwitches: { SERAI_SKIP_PERF: null } };
  assert.equal(verifyStampReusable(base, expected, { now: stampNow }).reusable, true);
  for (const [name, stamp] of [
    ["no envSwitches at all", { ...base, envSwitches: undefined }],
    ["an array", { ...base, envSwitches: [] }],
    ["a string", { ...base, envSwitches: "none" }],
  ]) {
    const verdict = verifyStampReusable(stamp, expected, { now: stampNow });
    assert.equal(verdict.reusable, false, name);
    assert.match(verdict.reason, /missing envSwitches/u, name);
  }
  const mismatch = verifyStampReusable({ ...base, envSwitches: { SERAI_SKIP_PERF: "1" } }, expected, { now: stampNow });
  assert.equal(mismatch.reusable, false);
  assert.match(mismatch.reason, /stamp SERAI_SKIP_PERF differs/u);
});


// ---------------------------------------------------------------------------
// Round 2, fix 3 — the same cap reaches verify:full's children
// ---------------------------------------------------------------------------

test("there is exactly ONE fork-cap definition, shared by both gate runners", () => {
  assert.equal(fullTierForkCap, sharedForkCap, "verify-fast re-exports the shared function rather than copying it");
  assert.equal(describeForkCap, sharedDescribe);
  const source = readFileSync(new URL("../scripts/verify-fast.mjs", import.meta.url), "utf8");
  assert.ok(!/function fullTierForkCap\s*\(/u.test(source), "no second copy of the formula in verify-fast.mjs");
  const lib = readFileSync(new URL("../scripts/quality-lib.mjs", import.meta.url), "utf8");
  assert.ok(!/function fullTierForkCap\s*\(/u.test(lib), "no second copy of the formula in quality-lib.mjs");
  assert.match(lib, /from "\.\/gate-fork-cap\.mjs"/u);
});

test("the fork cap line and its warnings carry the gate that is actually running", () => {
  const cap = fullTierForkCap({}, 10);
  // verify:full (scripts/quality-full.mjs) is the unlabelled caller, so the default names it.
  assert.equal(describeForkCap(cap),
    "verify:full: FULL vitest forks VITEST_MAX_FORKS=3 VITEST_MIN_FORKS=1 (computed from 10 available cores; export VITEST_MAX_FORKS to override)");
  assert.equal(describeForkCap(cap, "verify:fast"),
    "verify:fast: FULL vitest forks VITEST_MAX_FORKS=3 VITEST_MIN_FORKS=1 (computed from 10 available cores; export VITEST_MAX_FORKS to override)");
  assert.equal(describeForkCap(fullTierForkCap({ VITEST_MAX_FORKS: "16" }, 10), "verify:fast"),
    "verify:fast: FULL vitest forks VITEST_MAX_FORKS=16 VITEST_MIN_FORKS=1 (from the environment)");
  const noisy = { VITEST_MAX_FORKS: "many", VITEST_MIN_FORKS: "9" };
  assert.deepEqual(fullTierForkCap(noisy, 10).warnings, [
    "verify:full: ignoring VITEST_MAX_FORKS=many (not a positive integer)",
    "verify:full: VITEST_MIN_FORKS=9 exceeds the effective VITEST_MAX_FORKS=3; using 3",
  ]);
  assert.deepEqual(fullTierForkCap(noisy, 10, "verify:fast").warnings, [
    "verify:fast: ignoring VITEST_MAX_FORKS=many (not a positive integer)",
    "verify:fast: VITEST_MIN_FORKS=9 exceeds the effective VITEST_MAX_FORKS=3; using 3",
  ]);
  // The label never changes the cap itself.
  const { warnings: _a, ...plain } = fullTierForkCap(noisy, 10);
  const { warnings: _b, ...labelled } = fullTierForkCap(noisy, 10, "verify:fast");
  assert.deepEqual(labelled, plain);
  for (const bad of ["", "verify:", "verify:fast:", "verify:fast\nverify:full", "quality", " verify:fast", null, 7, {}]) {
    assert.throws(() => describeForkCap(cap, bad), /fork cap gate label must look like "verify:<tier>"/u, `describe rejects ${JSON.stringify(bad)}`);
    assert.throws(() => fullTierForkCap({}, 10, bad), /fork cap gate label must look like "verify:<tier>"/u, `cap rejects ${JSON.stringify(bad)}`);
  }
});

test("each gate runner prints the cap under its own name", () => {
  const fast = readFileSync(new URL("../scripts/verify-fast.mjs", import.meta.url), "utf8");
  assert.match(fast, /console\.log\(describeForkCap\(plan\.forkCap, "verify:fast"\)\)/u);
  assert.equal(fast.match(/describeForkCap\(/gu).length, 1, "verify:fast prints the cap exactly once");
  assert.match(fast, /fullTierForkCap\(options\.env \?\? process\.env, options\.parallelism \?\? availableParallelism\(\), "verify:fast"\)/u);
  // A planned FULL run's warnings are the ones verify:fast prints, so they carry its name too.
  const planned = planFastGate(["packages/core/src/x.ts"], packages, false, { env: { VITEST_MAX_FORKS: "many" }, parallelism: 10 });
  assert.deepEqual(planned.forkCap.warnings, ["verify:fast: ignoring VITEST_MAX_FORKS=many (not a positive integer)"]);
  // verify:full passes no label and so gets the default; no gate name is spelled inside the module's output.
  const full = readFileSync(new URL("../scripts/quality-full.mjs", import.meta.url), "utf8");
  assert.match(full, /const forkCap = fullTierForkCap\(\);/u);
  assert.match(full, /console\.log\(describeForkCap\(forkCap\)\)/u);
  const shared = readFileSync(new URL("../scripts/gate-fork-cap.mjs", import.meta.url), "utf8");
  assert.equal(FORK_CAP_DEFAULT_GATE, "verify:full");
  assert.ok(!/`verify:(?:fast|full):/u.test(shared), "no output line hard-codes a gate name");
});

test("forkCappedChildEnvironment gives quality-lib's children the cap, and an explicit value still wins", () => {
  const cap = fullTierForkCap({}, 10);
  const plain = forkCappedChildEnvironment({ PATH: "/bin" });
  assert.equal(plain.PATH, "/bin", "the rest of the environment survives");
  assert.equal(plain.VITEST_MAX_FORKS, String(fullTierForkCap({}).maxForks));
  assert.equal(plain.VITEST_MIN_FORKS, "1");

  const explicit = forkCappedChildEnvironment({ PATH: "/bin", VITEST_MAX_FORKS: "16" });
  assert.equal(explicit.VITEST_MAX_FORKS, "16", "an explicit value always wins");
  assert.equal(explicit.VITEST_MIN_FORKS, "1");

  // A parent that is already capped (verify:fast spawning quality-fast.mjs) passes its value on.
  assert.equal(forkCappedChildEnvironment({ ...cap.env }).VITEST_MAX_FORKS, String(cap.maxForks));

  // Per-call overrides beat the cap, and the caller's object is never mutated.
  const input = { PATH: "/bin" };
  assert.equal(forkCappedChildEnvironment(input, { VITEST_MAX_FORKS: "1" }).VITEST_MAX_FORKS, "1");
  assert.deepEqual(input, { PATH: "/bin" });
  assert.equal(forkCappedChildEnvironment({ VITEST_MAX_FORKS: "nonsense" }).VITEST_MAX_FORKS, String(fullTierForkCap({}).maxForks),
    "a garbage value falls back to the computed cap rather than reaching vitest");
});

test("the fork-capped child environment and the hook-clean one cannot be mistaken for each other", () => {
  const lib = readFileSync(new URL("../scripts/quality-lib.mjs", import.meta.url), "utf8");
  const fast = readFileSync(new URL("../scripts/verify-fast.mjs", import.meta.url), "utf8");
  const self = readFileSync(new URL(import.meta.url), "utf8");
  const shortName = ["gateChild", "Env"].join("");
  const oldName = new RegExp(`\\b${shortName}\\b`, "u");
  for (const [file, source] of [["quality-lib.mjs", lib], ["verify-fast.mjs", fast], ["verify-fast.test.mjs", self]]) {
    assert.ok(!oldName.test(source), `${file} no longer spells the short name`);
  }
  assert.match(lib, /export function forkCappedChildEnvironment\(/u);
  assert.ok(!/(?:function|import[^;]*)\s+gateChildEnvironment\b|gateChildEnvironment\(/u.test(lib), "quality-lib does not define, import or call the hook-clean helper");
  assert.match(fast, /export function gateChildEnvironment\(/u);
  assert.ok(!/forkCappedChildEnvironment/u.test(fast), "verify-fast applies the cap per command, not through quality-lib's helper");
  // Different jobs: one adds the cap and keeps git variables, the other strips them and adds nothing.
  const polluted = { PATH: "/bin", GIT_DIR: "/x" };
  assert.deepEqual(gateChildEnvironment(polluted), { PATH: "/bin" });
  assert.equal(forkCappedChildEnvironment(polluted).GIT_DIR, "/x");
  assert.equal("VITEST_MAX_FORKS" in gateChildEnvironment(polluted), false);
});

test("quality-full announces the effective cap once and spawns through the capped helper", () => {
  const full = readFileSync(new URL("../scripts/quality-full.mjs", import.meta.url), "utf8");
  assert.match(full, /from "\.\/gate-fork-cap\.mjs"/u);
  assert.match(full, /console\.log\(describeForkCap\(forkCap\)\)/u);
  assert.equal(full.match(/describeForkCap/gu).length, 2, "named once in the import, used once");
  assert.equal(full.match(/describeForkCap\(/gu).length, 1, "the effective value is printed exactly once");
  // The cap must be applied by the shared spawn helper, not re-implemented per call site.
  assert.ok(!/VITEST_MAX_FORKS/u.test(full), "quality-full sets no fork variable of its own");
  const lib = readFileSync(new URL("../scripts/quality-lib.mjs", import.meta.url), "utf8");
  assert.match(lib, /env: forkCappedChildEnvironment\(process\.env, options\.env \?\? \{\}\)/u);
  assert.ok(!/env: \{ \.\.\.process\.env, \.\.\.\(options\.env \?\? \{\}\) \}/u.test(lib), "the uncapped spawn is gone");
});

// The package runner is a root script, so its process contract lives in this
// registered root gate suite rather than in one workspace's Vitest suite.
// The runner reads these knobs. FAST and the fleet conductor export the lock opt-out into
// everything they run, so fixtures that pin the default lock and watchdog must not inherit them.
const PACKAGE_RUNNER_KNOBS = Object.freeze(["SERAI_TEST_LOCK", "SERAI_TEST_SILENCE_MS", "VITEST_MAX_FORKS", "VITEST_MIN_FORKS"]);

function packageRunnerFixture(body) {
  const root = mkdtempSync(join(tmpdir(), "serai-package-gate-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const fakePnpm = join(bin, "pnpm");
  writeFileSync(fakePnpm, `#!/bin/sh\n${body}\n`);
  chmodSync(fakePnpm, 0o755);
  const env = gateChildEnvironment(process.env, {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    TRACE: join(root, "trace"), RELEASE: join(root, "release"), CHILD_PID: join(root, "child-pid"),
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
  });
  for (const key of PACKAGE_RUNNER_KNOBS) delete env[key];
  const git = (cwd, ...args) => {
    const result = spawnSync("git", args, { cwd, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  git(root, "init", "-q");
  writeFileSync(join(root, "base.txt"), "fixture\n");
  git(root, "add", "base.txt");
  git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
  git(root, "worktree", "add", "-qb", "sibling", join(root, "sibling"));
  return {
    root, sibling: join(root, "sibling"), env,
    runner: join(checkoutRoot, "scripts/run-package-tests.mjs"),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function launchPackageRunner(fixture, { cwd = fixture.root, args = [], env = {} } = {}) {
  const child = spawn(process.execPath, [fixture.runner, ...args], {
    cwd, env: { ...fixture.env, ...env }
  });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk.toString(); });
  child.stderr.on("data", chunk => { output += chunk.toString(); });
  const done = new Promise((resolveDone, reject) => {
    child.once("error", reject);
    child.once("close", code => resolveDone(code ?? 1));
  });
  return { child, done, output: () => output };
}

async function untilPackage(condition, label, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs; // Load-tolerant: node, git and lockf can start slowly.
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`package runner never reached ${label}`);
    await new Promise(resolveWait => setTimeout(resolveWait, 20));
  }
}

test("package runner fixtures ignore an exported lock opt-out, silence budget and fork cap", () => {
  const saved = Object.fromEntries(PACKAGE_RUNNER_KNOBS.map(key => [key, process.env[key]]));
  let fixture;
  try {
    process.env.SERAI_TEST_LOCK = "0";
    process.env.SERAI_TEST_SILENCE_MS = "1";
    process.env.VITEST_MAX_FORKS = "1";
    process.env.VITEST_MIN_FORKS = "1";
    fixture = packageRunnerFixture("exit 0");
    for (const key of PACKAGE_RUNNER_KNOBS) assert.equal(fixture.env[key], undefined, `${key} leaked into the fixture`);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fixture?.cleanup();
  }
});

test("full package suites serialize across linked worktrees and stay in the gate process group", { skip: process.platform === "win32", timeout: 90_000 }, async () => {
  const fixture = packageRunnerFixture('echo $$ > "$CHILD_PID"; printf "start\\n" >> "$TRACE"; while [ ! -f "$RELEASE" ]; do sleep 0.05; done; printf "end\\n" >> "$TRACE"');
  let first;
  let second;
  try {
    first = launchPackageRunner(fixture);
    await untilPackage(() => existsSync(fixture.env.TRACE), "first suite");
    const suitePid = Number(readFileSync(fixture.env.CHILD_PID, "utf8").trim());
    const group = pid => spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
    assert.equal(group(suitePid), group(first.child.pid), "verify:fast must be able to kill the entire suite group");
    second = launchPackageRunner(fixture, { cwd: fixture.sibling });
    await untilPackage(() => second.output().includes("waiting for gate lock"), "lock wait");
    writeFileSync(fixture.env.RELEASE, "go\n");
    assert.equal(await first.done, 0);
    assert.equal(await second.done, 0);
    assert.equal(second.output().match(/waiting for gate lock/gu)?.length, 1);
    assert.deepEqual(readFileSync(fixture.env.TRACE, "utf8").trim().split("\n"), ["start", "end", "start", "end"]);
  } finally {
    writeFileSync(fixture.env.RELEASE, "go\n");
    first?.child.kill("SIGTERM");
    second?.child.kill("SIGTERM");
    await Promise.allSettled([first?.done, second?.done]);
    fixture.cleanup();
  }
});

test("a targeted package probe and SERAI_TEST_LOCK=0 bypass a busy full-suite lock", { skip: process.platform === "win32", timeout: 90_000 }, async () => {
  const fixture = packageRunnerFixture('case "$4" in test/one.test.ts) printf "targeted\\n" >> "$TRACE"; exit 0;; esac; if [ "$SERAI_TEST_LOCK" = "0" ]; then printf "optout\\n" >> "$TRACE"; exit 0; fi; printf "full\\n" >> "$TRACE"; while [ ! -f "$RELEASE" ]; do sleep 0.05; done');
  let first;
  try {
    first = launchPackageRunner(fixture);
    await untilPackage(() => existsSync(fixture.env.TRACE), "full suite");
    const target = launchPackageRunner(fixture, { cwd: fixture.sibling, args: ["--", "test/one.test.ts"] });
    assert.equal(await target.done, 0);
    const optout = launchPackageRunner(fixture, { cwd: fixture.sibling, env: { SERAI_TEST_LOCK: "0" } });
    assert.equal(await optout.done, 0);
    assert.deepEqual(readFileSync(fixture.env.TRACE, "utf8").trim().split("\n"), ["full", "targeted", "optout"]);
    assert.doesNotMatch(target.output() + optout.output(), /waiting for gate lock/u);
  } finally {
    writeFileSync(fixture.env.RELEASE, "go\n");
    first?.child.kill("SIGTERM");
    await Promise.allSettled([first?.done]);
    fixture.cleanup();
  }
});

test("Vitest option values cannot bypass the full-suite lock", { skip: process.platform === "win32", timeout: 90_000 }, async () => {
  const fixture = packageRunnerFixture('case "$*" in *test/one.test.ts*) exit 0;; esac; printf "%s\\n" "$*" >> "$TRACE"; while [ ! -f "$RELEASE" ]; do sleep 0.05; done');
  let holder;
  const queued = [];
  const targetedRuns = [];
  try {
    holder = launchPackageRunner(fixture);
    await untilPackage(() => existsSync(fixture.env.TRACE), "full suite");
    for (const args of [
      ["--", "--reporter", "verbose"],
      ["--", "--reporter=verbose"],
      ["--", "--reporter", "test/custom-reporter.ts"],
      ["--", "--maxWorkers", "2"],
      ["--", "--maxWorkers=2"],
      ["--", "--fileParallelism", "false"],
      ["--", "--fileParallelism=false"],
      ["--", "--future-option", "future-value"],
    ]) {
      const run = launchPackageRunner(fixture, { cwd: fixture.sibling, args });
      queued.push(run);
      await untilPackage(() => run.output().includes("waiting for gate lock"), `${args.join(" ")} lock wait`);
    }
    targetedRuns.push(
      launchPackageRunner(fixture, { cwd: fixture.sibling, args: ["--", "--passWithNoTests", "test/one.test.ts"] }),
      launchPackageRunner(fixture, { cwd: fixture.sibling, args: ["--", "--", "test/one.test.ts"] }),
      launchPackageRunner(fixture, { cwd: fixture.sibling, args: ["--", "--maxWorkers", "2", "test/one.test.ts"] }),
      launchPackageRunner(fixture, { cwd: fixture.sibling, args: ["--", "--fileParallelism", "test/one.test.ts"] }),
    );
    for (const targeted of targetedRuns) {
      assert.equal(await boundedFixtureCompletion(targeted, "targeted option probe"), 0);
      assert.doesNotMatch(targeted.output(), /waiting for gate lock/u);
    }
    writeFileSync(fixture.env.RELEASE, "go\n");
    assert.equal(await boundedFixtureCompletion(holder, "option lock holder"), 0);
    for (const run of queued) assert.equal(await boundedFixtureCompletion(run, "queued option probe"), 0);
    const trace = readFileSync(fixture.env.TRACE, "utf8");
    for (const original of ["--reporter verbose", "--reporter=verbose", "--reporter test/custom-reporter.ts", "--maxWorkers 2", "--maxWorkers=2", "--fileParallelism false", "--fileParallelism=false", "--future-option future-value"]) {
      assert.match(trace, new RegExp(original.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"), `Vitest did not receive ${original}`);
    }
  } finally {
    writeFileSync(fixture.env.RELEASE, "go\n");
    await Promise.all([stopFixture(holder, "option lock holder"), ...[...queued, ...targetedRuns].map(run => stopFixture(run, "option probe"))]);
    fixture.cleanup();
  }
});

test("the no-output watchdog fails loudly and kills the sleeping child", { skip: process.platform === "win32", timeout: 90_000 }, async () => {
  // The announcement after the pid write restarts the silence clock, so the budget only has to
  // cover shell startup; a loaded host can no longer kill the fake before the pid file exists.
  const fixture = packageRunnerFixture('sleep 20 & echo $! > "$CHILD_PID"; printf "sleeper started\\n"; wait');
  try {
    const run = launchPackageRunner(fixture, { env: { SERAI_TEST_SILENCE_MS: "1500" } });
    assert.equal(await run.done, 124);
    assert.match(run.output(), /sleeper started/u, "the silence budget expired before the fake suite started");
    assert.match(run.output(), /no output.*killing stalled suite/u);
    const pid = Number(readFileSync(fixture.env.CHILD_PID, "utf8").trim());
    const probe = spawnSync("ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" });
    assert.ok(probe.status !== 0 || !probe.stdout.trim() || probe.stdout.trim().startsWith("Z"), "sleep must not keep running");
  } finally { fixture.cleanup(); }
});

test("Ctrl-C reaches the suite before the runner exits", { skip: process.platform === "win32", timeout: 90_000 }, async () => {
  const fixture = packageRunnerFixture("exit 1");
  const fakePnpm = join(fixture.root, "bin", "pnpm");
  // The handler is installed before the start is announced, so the signal can never beat it.
  writeFileSync(fakePnpm, `#!/usr/bin/env node
const fs = require("node:fs");
process.on("SIGINT", () => { fs.appendFileSync(process.env.TRACE, "handled\\n"); process.exit(130); });
fs.appendFileSync(process.env.TRACE, "started\\n");
setInterval(() => {}, 1000);
`);
  chmodSync(fakePnpm, 0o755);
  let run;
  try {
    run = launchPackageRunner(fixture);
    await untilPackage(() => existsSync(fixture.env.TRACE), "suite start");
    run.child.kill("SIGINT");
    assert.equal(await run.done, 130);
    assert.match(readFileSync(fixture.env.TRACE, "utf8"), /handled/u);
  } finally {
    run?.child.kill("SIGKILL");
    await Promise.allSettled([run?.done]);
    fixture.cleanup();
  }
});

test("interactive package runs keep a terminal for Vitest output", { skip: process.platform !== "linux" }, () => {
  const fixture = packageRunnerFixture('if [ -t 1 ]; then printf "vitest-has-tty\\n"; else printf "vitest-lost-tty\\n"; fi');
  try {
    const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
    const command = [process.execPath, fixture.runner].map(quote).join(" ");
    const run = spawnSync("script", ["-q", "-e", "-c", command, "/dev/null"], {
      cwd: fixture.root, env: { ...fixture.env, SERAI_TEST_LOCK: "0" }, encoding: "utf8"
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /vitest-has-tty/u);
    assert.doesNotMatch(run.stdout, /vitest-lost-tty/u);
  } finally { fixture.cleanup(); }
});

// A terminal session takes the runner's PTY path, which on macOS reads the suite's status from a
// file. macOS always has `script`; elsewhere the PTY tests need it and say so when it is missing.
const PTY_UNAVAILABLE = process.platform === "darwin" ? false
  : spawnSync("sh", ["-c", "command -v script"], { stdio: "ignore" }).status === 0 ? false
    : "needs the `script` utility to give the package runner a pseudo-terminal";

function launchPackageRunnerInPty(fixture, { cwd = fixture.root, env = {}, statusFile }) {
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  // Older BSD `script` returns its own status rather than the child's, so the runner's is recorded.
  // macOS `script` rejects the socket Node would hand it as stdin (tcgetattr ENOTSUP), so it reads
  // /dev/null there; util-linux keeps an open pipe so an early stdin EOF cannot end the session.
  const command = `${[process.execPath, fixture.runner].map(quote).join(" ")}; printf "%s\\n" "$?" > ${quote(statusFile)}`;
  const args = process.platform === "darwin" ? ["-q", "/dev/null", "sh", "-c", command] : ["-qfc", command, "/dev/null"];
  const child = spawn("script", args, { cwd, env: { ...fixture.env, SHELL: "/bin/sh", ...env }, stdio: [process.platform === "darwin" ? "ignore" : "pipe", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk.toString(); });
  child.stderr.on("data", chunk => { output += chunk.toString(); });
  const done = new Promise((resolveDone, reject) => {
    child.once("error", reject);
    child.once("close", code => resolveDone(code ?? 1));
  });
  const status = () => existsSync(statusFile) ? readFileSync(statusFile, "utf8").trim() : null;
  return { child, done, output: () => output, status };
}

function signalFixtureTree(child, signal, owned = new Set()) {
  // Retain the fixture's descendants across TERM: a root may exit before its
  // TERM-ignoring child closes the inherited pipes and emits `close`.
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    const ps = spawnSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8", timeout: 1_000 });
    const children = new Map();
    if (ps.status === 0) {
      for (const line of ps.stdout.split("\n")) {
        const [pid, parent] = line.trim().split(/\s+/u).map(Number);
        if (Number.isInteger(pid) && Number.isInteger(parent)) children.set(parent, [...(children.get(parent) ?? []), pid]);
      }
    }
    const visit = pid => { for (const childPid of children.get(pid) ?? []) { visit(childPid); owned.add(childPid); } };
    visit(child.pid);
  }
  const root = child.pid && child.exitCode === null && child.signalCode === null ? [child.pid] : [];
  for (const pid of [...owned, ...root]) {
    try { process.kill(pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
  }
  return owned;
}

async function boundedFixtureCompletion(run, label, timeoutMs = 30_000) {
  if (!run) return undefined;
  const started = process.hrtime.bigint();
  const wait = async ms => {
    let timer;
    try {
      return await Promise.race([run.done, new Promise((_, reject) => {
        timer = setTimeout(() => {
          const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
          reject(new Error(`${label} did not finish within ${ms}ms (${elapsedMs.toFixed(0)}ms elapsed)`));
        }, ms);
      })]);
    } finally { clearTimeout(timer); }
  };
  try {
    return await wait(timeoutMs);
  } catch (completionError) {
    const owned = signalFixtureTree(run.child, "SIGTERM");
    try { await wait(1_000); } catch { /* Escalate below, preserving the original error. */ }
    // Even if the root closed, a descendant with independent stdio may survive.
    signalFixtureTree(run.child, "SIGKILL", owned);
    try { await wait(3_000); }
    catch { throw new Error(`${completionError.message}; fixture process tree did not reap after SIGKILL`); }
    throw completionError;
  }
}

async function stopFixture(run, label) {
  if (!run) return;
  // Let the completion helper take the descendant snapshot before sending TERM.
  await boundedFixtureCompletion(run, `${label} cleanup`, 0).catch(error => {
    if (/fixture process tree did not reap after SIGKILL/u.test(error.message)) throw error;
  });
}

test("bounded fixture completion clears deadline timers on success and rejected completion", async t => {
  const active = new Set();
  const set = globalThis.setTimeout;
  const clear = globalThis.clearTimeout;
  t.mock.method(globalThis, "setTimeout", (...args) => {
    const timer = set(...args);
    active.add(timer);
    return timer;
  });
  t.mock.method(globalThis, "clearTimeout", timer => { active.delete(timer); clear(timer); });
  const child = { exitCode: 0, signalCode: null };
  try {
    assert.equal(await boundedFixtureCompletion({ child, done: Promise.resolve(0) }, "completed fixture"), 0);
    assert.equal(active.size, 0, "normal completion clears its deadline");
    await assert.rejects(boundedFixtureCompletion({ child, done: Promise.reject(new Error("fixture spawn failed")) }, "failed fixture"), /fixture spawn failed/u);
    assert.equal(active.size, 0, "rejected completion clears every deadline");
  } finally { for (const timer of active) clear(timer); }
});

test("bounded fixture completion terminates and reaps a stalled process tree", { skip: process.platform === "win32" }, async () => {
  const child = spawn("sh", ["-c", "sleep 30 & wait"]);
  const done = new Promise((resolveDone, reject) => {
    child.once("error", reject);
    child.once("close", code => resolveDone(code ?? 1));
  });
  await assert.rejects(boundedFixtureCompletion({ child, done }, "stalled fixture", 100), /did not finish within 100ms/u);
  assert.ok(child.exitCode !== null || child.signalCode !== null, "the fixture root must be reaped before the helper rejects");
});

for (const rootIgnoresTerm of [false, true]) {
  test(`bounded fixture completion kills a TERM-ignoring descendant when root ignores TERM=${rootIgnoresTerm}`, { skip: process.platform === "win32", timeout: 15_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "serai-fixture-reap-"));
    const pidFile = join(root, "pid");
    const descendantSource = 'process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);';
    const source = `const { spawn } = require("node:child_process"); ${rootIgnoresTerm ? 'process.on("SIGTERM", () => {});' : ''} spawn(process.execPath, ["-e", ${JSON.stringify(descendantSource)}, ${JSON.stringify(pidFile)}], { stdio: ["ignore", "inherit", "inherit"] }); setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ["-e", source]);
    const done = new Promise((resolveDone, reject) => {
      child.once("error", reject);
      child.once("close", code => resolveDone(code ?? 1));
    });
    let descendantPid;
    try {
      await untilPackage(() => existsSync(pidFile), "TERM-ignoring descendant startup", 5_000);
      descendantPid = Number(readFileSync(pidFile, "utf8"));
      let guard;
      try {
        await assert.rejects(Promise.race([
          boundedFixtureCompletion({ child, done }, "TERM-ignoring fixture", 100),
          new Promise((_, reject) => { guard = setTimeout(() => reject(new Error("completion helper exceeded the regression deadline")), 5_000); }),
        ]), /did not finish within 100ms/u);
      } finally { clearTimeout(guard); }
      assert.ok(child.exitCode !== null || child.signalCode !== null, "root is reaped");
      const probe = spawnSync("ps", ["-o", "state=", "-p", String(descendantPid)], { encoding: "utf8" });
      assert.ok(probe.status !== 0 || probe.stdout.trim().startsWith("Z"), "descendant must not remain running");
    } finally {
      if (descendantPid) { try { process.kill(descendantPid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; } }
      child.kill("SIGKILL");
      await done;
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("an interactive run queues behind a sibling's lock, then runs its suite on a terminal", { skip: PTY_UNAVAILABLE, timeout: 90_000 }, async () => {
  // Only a suite that got the runner's PTY sees a terminal; the sibling's piped suite holds the lock.
  const fixture = packageRunnerFixture('if [ -t 1 ]; then printf "terminal suite\\n" >> "$TRACE"; exit 0; fi; printf "full\\n" >> "$TRACE"; while [ ! -f "$RELEASE" ]; do sleep 0.05; done; printf "full done\\n" >> "$TRACE"');
  let holder;
  let interactive;
  let exited = null;
  try {
    holder = launchPackageRunner(fixture);
    await untilPackage(() => existsSync(fixture.env.TRACE), "the sibling's full suite");
    interactive = launchPackageRunnerInPty(fixture, { cwd: fixture.sibling, statusFile: join(fixture.root, "interactive-status") });
    interactive.done.then(code => { exited = code; });
    await untilPackage(() => {
      if (exited !== null) {
        throw new Error(`the interactive run ended (runner status ${interactive.status()}) instead of queueing:\n${interactive.output()}`);
      }
      return interactive.output().includes("waiting for gate lock");
    }, "the interactive run's lock wait");
    writeFileSync(fixture.env.RELEASE, "go\n");
    assert.equal(await boundedFixtureCompletion(holder, "lock holder"), 0);
    await boundedFixtureCompletion(interactive, "interactive package run");
    assert.equal(interactive.status(), "0", interactive.output());
    assert.equal(interactive.output().match(/waiting for gate lock/gu)?.length, 1);
    assert.deepEqual(readFileSync(fixture.env.TRACE, "utf8").trim().split("\n"), ["full", "full done", "terminal suite"]);
  } finally {
    writeFileSync(fixture.env.RELEASE, "go\n");
    await Promise.all([stopFixture(holder, "lock holder"), stopFixture(interactive, "interactive package run")]);
    fixture.cleanup();
  }
});

test("an interactive macOS run whose suite status file is left empty fails instead of passing", {
  skip: process.platform === "darwin" ? false : "only the macOS PTY path reads the suite status from a file", timeout: 90_000,
}, async () => {
  // The wrapper shell dies after the status file exists but before the status is written into it.
  const fixture = packageRunnerFixture('[ -n "$SERAI_SCRIPT_STATUS" ] || exit 3; : > "$SERAI_SCRIPT_STATUS"; printf "emptied\\n" >> "$TRACE"; kill -9 "$PPID"');
  let interactive;
  try {
    interactive = launchPackageRunnerInPty(fixture, { statusFile: join(fixture.root, "interactive-status") });
    await boundedFixtureCompletion(interactive, "interactive macOS package run");
    assert.equal(readFileSync(fixture.env.TRACE, "utf8"), "emptied\n", "the fake suite ran on the macOS PTY path");
    assert.equal(interactive.status(), "1", interactive.output());
  } finally {
    await stopFixture(interactive, "interactive macOS package run");
    fixture.cleanup();
  }
});

// Only the lock tool's own 75 (the suite never started) queues. A suite that started and ended
// before the watchdog's first tick has its exit status reported once, never rerun.
test("a suite's own exit 75 is its verdict, not a lock timeout to retry", { skip: process.platform === "win32", timeout: 90_000 }, async () => {
  const fixture = packageRunnerFixture('printf "ran\\n" >> "$TRACE"; exit 75');
  let run;
  let timer;
  try {
    run = launchPackageRunner(fixture);
    const code = await Promise.race([run.done, new Promise(resolveWait => { timer = setTimeout(() => resolveWait("still rerunning"), 20_000); })]);
    assert.equal(code, 75, run.output());
    assert.deepEqual(readFileSync(fixture.env.TRACE, "utf8").trim().split("\n"), ["ran"]);
    assert.doesNotMatch(run.output(), /waiting for gate lock/u);
  } finally {
    clearTimeout(timer);
    run?.child.kill("SIGKILL");
    await Promise.allSettled([run?.done]);
    fixture.cleanup();
  }
});

// A sibling's full package suite can hold the host lock for 30+ minutes; the FAST budget is 300 s.
test("FAST and data-only children never take the host package-test lock, while FULL still does", async () => {
  const workspaces = [
    { path: "packages/core", name: "@serai/core", dependencies: [] },
    { path: "apps/web", name: "@serai/web", dependencies: [] },
    { path: "apps/mcp-server", name: "@serai/mcp-server", dependencies: [] },
    { path: "packages/bench", name: "@serai/bench", dependencies: [] },
  ];
  const children = async (plan, env = {}) => {
    const seen = [];
    await executePlan(plan, { env, run: command => { seen.push(command); return { status: 0 }; }, log: () => {} });
    assert.equal(seen.length, plan.commands.flatMap(command => command.parallel ?? [command]).length);
    return seen;
  };
  const fast = ["apps/web", "apps/mcp-server", "packages/bench"].map(path => planFastGate([`${path}/src/example.ts`], workspaces));
  for (const plan of fast) {
    const suite = plan.commands.find(command => command.args?.includes("test/"));
    assert.deepEqual(suite.args.slice(0, 4), ["--filter", plan.packages[0], "test", "--"], "package-wide FAST suites keep the runner's watchdog");
  }
  fast.push(planFastGate(["docs/TEST_PLAN.md"], workspaces));
  withDataRoot((root, base) => {
    for (const file of ["reports/backlog.md", ".gitignore"]) fast.push(planFastGate([file], workspaces, false, { root, base }));
  });
  assert.deepEqual(fast.map(plan => plan.lane ?? plan.tier), ["fast", "fast", "fast", "fast", "data", "data"]);
  for (const plan of fast) {
    for (const child of await children(plan)) {
      assert.equal(child.env?.SERAI_TEST_LOCK, "0", `${commandLine(child)} must not wait behind a sibling's full suite`);
    }
    assert.ok(plan.commands.every(command => command.env?.SERAI_TEST_LOCK === undefined), "the plan itself is not mutated");
  }
  const full = planFastGate(["packages/core/src/x.ts"], workspaces);
  assert.equal(full.tier, "full");
  const suite = (await children(full, { SERAI_VERIFY_STAMP: "off" })).find(child => commandLine(child) === "pnpm -r --workspace-concurrency=1 test");
  assert.ok(suite, "FULL runs the root workspace suite directly");
  assert.equal(suite.env?.SERAI_TEST_LOCK, undefined, "FULL keeps serializing package suites across worktrees");
});

test("the FAST package probe bypasses a held lock only because of the FAST child env", { skip: process.platform === "win32", timeout: 90_000 }, async () => {
  const plan = planFastGate(["apps/web/src/example.ts"], [{ path: "apps/web", name: "@serai/web", dependencies: [] }]);
  const probe = plan.commands.find(command => command.args?.includes("test/"));
  const runnerArgs = probe.args.slice(probe.args.indexOf("test") + 1);
  const fixture = packageRunnerFixture('if [ "$4" = "test/" ]; then printf "fast\\n" >> "$TRACE"; exit 0; fi; printf "full\\n" >> "$TRACE"; while [ ! -f "$RELEASE" ]; do sleep 0.05; done');
  let holder;
  let fastProbe;
  let plain;
  let timer;
  try {
    holder = launchPackageRunner(fixture);
    await untilPackage(() => existsSync(fixture.env.TRACE), "the sibling's full suite");
    fastProbe = launchPackageRunner(fixture, { cwd: fixture.sibling, args: runnerArgs, env: FAST_CHILD_ENV });
    const code = await Promise.race([fastProbe.done, new Promise(resolveWait => { timer = setTimeout(() => resolveWait("still waiting"), 20_000); })]);
    assert.equal(code, 0, fastProbe.output());
    assert.doesNotMatch(fastProbe.output(), /waiting for gate lock/u);
    // Without that env the very same probe is package-wide and queues behind the sibling.
    plain = launchPackageRunner(fixture, { cwd: fixture.sibling, args: runnerArgs });
    await untilPackage(() => plain.output().includes("waiting for gate lock"), "the lock wait of a probe without the FAST env");
    writeFileSync(fixture.env.RELEASE, "go\n");
    assert.equal(await holder.done, 0);
    assert.equal(await plain.done, 0);
    assert.deepEqual(readFileSync(fixture.env.TRACE, "utf8").trim().split("\n"), ["full", "fast", "fast"]);
  } finally {
    clearTimeout(timer);
    writeFileSync(fixture.env.RELEASE, "go\n");
    for (const run of [holder, fastProbe, plain]) run?.child.kill("SIGTERM");
    await Promise.allSettled([holder?.done, fastProbe?.done, plain?.done]);
    fixture.cleanup();
  }
});

// Vitest resolves poolOptions.maxForks (VITEST_MAX_FORKS) before --maxWorkers, so an injected
// cap would silently shrink FAST's --maxWorkers=4 and eat into its 300-second budget.
test("the runner's fork cap never overrides an explicit worker count", { skip: process.platform === "win32", timeout: 90_000 }, async () => {
  const fixture = packageRunnerFixture('printf "%s|%s\\n" "${4:-none}" "${VITEST_MAX_FORKS:-unset}" >> "$TRACE"');
  try {
    const cases = [
      [["--", "test/", "--maxWorkers=4", "--passWithNoTests=false"], "test/|unset"],
      [["--", "test/", "--minWorkers=2"], "test/|unset"],
      [["--", "test/"], `test/|${fullTierForkCap({}).maxForks}`],
      [[], `none|${fullTierForkCap({}).maxForks}`],
    ];
    for (const [args] of cases) {
      const run = launchPackageRunner(fixture, { args, env: { SERAI_TEST_LOCK: "0" } });
      assert.equal(await run.done, 0, run.output());
    }
    assert.deepEqual(readFileSync(fixture.env.TRACE, "utf8").trim().split("\n"), cases.map(([, seen]) => seen));
  } finally { fixture.cleanup(); }
});

// ---------------------------------------------------------------------------------------------
// C-GATE-prepush-defer-full (HONEST-0921-NITS, decided 2026-09-24): `verify:prepush` composes
// `verify:fast --defer-full && verify:full`. verify:full already runs typecheck, build and test, so
// on that path a FULL verify:fast plan keeps only its guardrail inventories. Only FULL changes;
// data-only and FAST plans, and plain verify:fast (the pre-push hook), are untouched.
// ---------------------------------------------------------------------------------------------
const DEFERRED_GUARDRAILS = [{ program: "node", args: ["scripts/quality-fast.mjs"] }];

test("--defer-full turns every FULL plan, direct or escalated, into a guardrails-only full-deferred plan", () => {
  for (const files of [["scripts/verify-fast.mjs"], ["package.json"], ["packages/core/src/x.ts"], ["integrations/hermes/main.py"], ["apps/cli/src/index.ts"]]) {
    const full = planFastGate(files, packages, false, { env: {}, parallelism: 10 });
    assert.equal(full.tier, "full", files.join(","));
    const deferred = planFastGate(files, packages, false, { env: {}, parallelism: 10, deferFull: true });
    const expected = { tier: "full-deferred", packages: full.packages, commands: DEFERRED_GUARDRAILS, ...(full.reason ? { reason: full.reason } : {}) };
    assert.deepEqual(deferred, expected, files.join(","));
    assert.equal(deferred.forkCap, undefined, "a deferred plan launches no vitest fan-out to cap");
  }
  assert.deepEqual(planFastGate(["apps/web/src/x.ts"], packages, true, { deferFull: true }).commands, DEFERRED_GUARDRAILS);
});

test("--defer-full leaves data-only and FAST plans deep-equal and keeps the escalation reason", () => {
  withDataRoot((root, base) => {
    for (const files of [["reports/backlog.md"], [".gitignore"], ["docs/TEST_PLAN.md", "reports/backlog.md"]]) {
      const plain = planFastGate(files, packages, false, { root, base });
      assert.equal(plain.lane, "data", files.join(","));
      assert.deepEqual(planFastGate(files, packages, false, { root, base, deferFull: true }), plain, files.join(","));
    }
    const escalated = planFastGate(["reports/backlog.md"], packages, false, { root, deferFull: true });
    assert.equal(escalated.tier, "full-deferred");
    assert.equal(escalated.reason, "the data-only lane needs a comparison base");
    assert.deepEqual(escalated.commands, DEFERRED_GUARDRAILS);
  });
  for (const files of [[], ["docs/TEST_PLAN.md"], ["apps/web/src/example.ts"]]) {
    const plain = planFastGate(files, packages, false, { env: {}, parallelism: 10 });
    assert.equal(plain.tier, "fast", files.join(","));
    assert.deepEqual(planFastGate(files, packages, false, { env: {}, parallelism: 10, deferFull: true }), plain, files.join(","));
  }
  const fixture = cliFixture();
  try {
    const plain = planFastGate(["apps/cli/src/value.ts"], packages, false, fixture);
    assert.equal(plain.tier, "fast");
    assert.deepEqual(planFastGate(["apps/cli/src/value.ts"], packages, false, { ...fixture, deferFull: true }), plain);
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test("a full-deferred run executes only the guardrails and neither reads nor writes a FULL pass stamp", async () => {
  const fixture = stampFixture();
  try {
    const deferred = planFastGate(["scripts/verify-fast.mjs"], packages, false, { deferFull: true });
    const first = await executePlan(deferred, fixture.options());
    assert.deepEqual(first, { reused: false, stamp: null });
    assert.deepEqual(fixture.runs, ["scripts/quality-fast.mjs"]);
    assert.deepEqual(fixture.logs, [], "a deferred run prints no stamp decision because it makes none");
    assert.equal(existsSync(fixture.stampPath()), false, "a deferred run must not stamp a tree it never typechecked, built or tested");
    assert.equal(existsSync(join(fixture.work, ".git", "serai-verify-stamps")), false);

    // A genuine FULL pass stamps the tree; a deferred run on that same tree still runs its
    // guardrails instead of reusing the stamp, and leaves the stamp exactly as it was.
    await executePlan(fixture.plan, fixture.options());
    const stamped = readFileSync(fixture.stampPath(), "utf8");
    const logsBefore = fixture.logs.length;
    const second = await executePlan(deferred, fixture.options());
    assert.deepEqual(second, { reused: false, stamp: null });
    assert.deepEqual(fixture.runs, ["scripts/quality-fast.mjs", "full", "scripts/quality-fast.mjs"]);
    assert.equal(readFileSync(fixture.stampPath(), "utf8"), stamped);
    assert.deepEqual(fixture.logs.slice(logsBefore), []);
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test("verify:prepush defers verify:fast's FULL tier to verify:full", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.scripts["verify:prepush"], "pnpm verify:fast --defer-full && pnpm verify:full");
  assert.equal(manifest.scripts["verify:fast"], "node scripts/verify-fast.mjs", "the public verify:fast command forwards the hook destination arguments");
});

// scripts/deploy.sh is a private host-operations script excluded from the public export.
const deployScriptUrl = new URL("./deploy.sh", import.meta.url);
test("the deploy gate still calls verify:prepush", {
  skip: existsSync(deployScriptUrl) ? false : "scripts/deploy.sh is a private host-operations script excluded from the public export"
}, () => {
  const deploy = readFileSync(deployScriptUrl, "utf8");
  assert.match(deploy, /pnpm verify:prepush/u);
});

test("manual FULL deferral remains explicit when verify-fast.mjs runs as a program", () => {
  const source = readFileSync(new URL("./verify-fast.mjs", import.meta.url), "utf8");
  assert.match(source, /const deferFull = process\.argv\.slice\(2\)\.includes\("--defer-full"\);/u);
  assert.match(source, /planFastGate\(changed\.files, workspacePackages\(\), changed\.full, \{ [^}]*deferFull \}\)/u);
});
