#!/usr/bin/env node

import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(SCRIPT_PATH), "..");
const DEFAULT_ITERATIONS = 20;
const COLD_P95_GATE_MS = 3_000;
const FIXTURE_SECRET = "sk-FAKE_TEST_TOKEN";
const FIXTURE_VAULT_REF = "vault://FAKE";
const FIXTURE_OUTPUT = "HOST_COMMAND_BENCH_OK";
const WORKER_ENV_KEY = "SERAI_BENCH_HOST_COMMAND_WORKER";

const STAGE_ORDER = [
  "bootstrap",
  "request",
  "canonicalizeResolve",
  "policyApprovalFloor",
  "ticketIssue",
  "claim",
  "preSpawn",
  "execute",
  "scrub",
  "finalize",
  "coldStartToHostSpawn",
  "requestToFinalize",
  "coldStartToFinalize"
];

function nowEpochMs() {
  return performance.timeOrigin + performance.now();
}

function parseArgs(argv) {
  let iterations = DEFAULT_ITERATIONS;
  let gateMaxMs = COLD_P95_GATE_MS;
  let json = false;
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--iterations") {
      const value = argv[index + 1];
      if (!value || !/^\d+$/.test(value)) throw new Error("--iterations requires a positive integer.");
      iterations = Number(value);
      index += 1;
      continue;
    }
    if (arg === "--gate-max-ms") {
      const value = argv[index + 1];
      if (!value || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) {
        throw new Error("--gate-max-ms requires a non-negative number.");
      }
      gateMaxMs = Number(value);
      index += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > 10_000) {
    throw new Error("--iterations must be between 1 and 10000.");
  }
  if (!Number.isFinite(gateMaxMs)) {
    throw new Error("--gate-max-ms requires a finite number.");
  }
  return { iterations, gateMaxMs, json, help };
}

function percentile(values, quantile) {
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.max(0, Math.ceil(quantile * sorted.length) - 1);
  return sorted[index];
}

function rounded(value) {
  return Math.round(value * 1_000) / 1_000;
}

function summarize(values) {
  return {
    p50: rounded(percentile(values, 0.5)),
    p95: rounded(percentile(values, 0.95)),
    p99: rounded(percentile(values, 0.99)),
    min: rounded(Math.min(...values)),
    max: rounded(Math.max(...values))
  };
}

function safeError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.split(FIXTURE_SECRET).join("[REDACTED]");
}

function fixedPolicy() {
  const evaluate = () => ({
    decision: "allow",
    reason: "fixture auto-approved benchmark policy",
    bundleId: "bundle_host_command_benchmark",
    bundleVersion: "1",
    executeAllowed: true,
    executeWithoutApprovalAllowed: true,
    matchedPolicyIds: ["fixture.benchmark.allow"],
    slicedPolicyIds: ["fixture.benchmark.allow"],
    evaluationMs: 0
  });
  return {
    evaluate,
    explain: () => "allow",
    validateDraft: () => ({ valid: true, errors: [], warnings: [] }),
    simulate: (cases) => cases.map((testCase) => ({
      name: testCase.name,
      expected: testCase.expected,
      result: evaluate(),
      decision: "allow",
      passed: testCase.expected === undefined ? undefined : testCase.expected === "allow"
    }))
  };
}

async function loadRuntimeModules() {
  const coreUrl = pathToFileURL(join(REPO_ROOT, "packages/core/dist/index.js")).href;
  const tsxApiUrl = pathToFileURL(join(REPO_ROOT, "apps/cli/node_modules/tsx/dist/esm/api/index.mjs")).href;
  const runtimePath = join(REPO_ROOT, "apps/cli/src/host-command-runtime.ts");
  const [{ tsImport }, core] = await Promise.all([import(tsxApiUrl), import(coreUrl)]);
  const cliRuntime = await tsImport(runtimePath, import.meta.url);
  return { core, cliRuntime };
}

async function createFixture(cliRuntime, root) {
  const sha256File = await cliRuntime.sha256HostFile(process.execPath);
  const config = {
    version: 0,
    hostId: "host-command-benchmark-fixture",
    profiles: [{
      resolverId: "gh-v1",
      executablePath: process.execPath,
      executableSha256: sha256File,
      allowedHosts: ["github.com"],
      credentialSlots: [{
        slot: "token",
        targetEnv: "GH_TOKEN",
        allowedSourceKinds: ["vault"],
        allowedVaultRefs: [FIXTURE_VAULT_REF]
      }]
    }]
  };
  const configPath = join(root, "host-command.json");
  await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
  await chmod(configPath, 0o600);
  return configPath;
}

function requiredRecord(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} is unavailable.`);
  }
  return value;
}

/**
 * The governed host-command loader walks the fixture's whole parent chain and refuses any directory
 * that is group- or world-writable, so a fixture created inside the checkout only loads when the
 * checkout happens to sit under private directories. Honor an absolute XDG_CACHE_HOME (relative
 * values are invalid per XDG), falling back to HOME. Either base must satisfy the loader's checks.
 */
async function secureFixtureBase() {
  const cacheHome = process.env.XDG_CACHE_HOME;
  const base = join(
    cacheHome && isAbsolute(cacheHome) ? cacheHome : join(homedir(), ".cache"),
    "serai-host-command-fixtures"
  );
  await mkdir(base, { recursive: true, mode: 0o700 });
  return base;
}

async function runWorker() {
  const workerStartEpochMs = nowEpochMs();
  const root = await mkdtemp(join(await secureFixtureBase(), "bench-"));
  await chmod(root, 0o700);
  try {
    const { core, cliRuntime } = await loadRuntimeModules();
    const configPath = await createFixture(cliRuntime, root);
    const dataset = core.createDemoDataset();
    const workspace = dataset.workspaces.find((candidate) => candidate.id === "ws_demo");
    if (!workspace) throw new Error("Fixture workspace is unavailable.");
    workspace.settings = { ...workspace.settings, allowHostExecution: true };
    const store = new core.InMemoryHubStore(dataset);
    const scope = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    };

    let hostSpawnAt;
    let hostCloseAt;
    const spawnImpl = (_executablePath, _argv, options) => {
      const child = spawn(process.execPath, ["-e", `process.stdout.write(${JSON.stringify(FIXTURE_OUTPUT)})`], options);
      hostSpawnAt = performance.now();
      child.once("close", () => {
        hostCloseAt = performance.now();
      });
      return child;
    };
    const realAdapter = new cliRuntime.CliHostCommandRuntimeAdapter({
      store,
      scope,
      configPath,
      env: { SERAI_HOST_COMMAND_ENABLED: "1" },
      resolveVaultCredential: async (ref) => ref === FIXTURE_VAULT_REF ? FIXTURE_SECRET : undefined,
      spawnImpl,
      diagnosticsRedactor: core.redactDiagnosticsValue
    });
    const normalizeWindows = [];
    const adapter = {
      hostId: realAdapter.hostId.bind(realAdapter),
      executeClaimed: realAdapter.executeClaimed.bind(realAdapter),
      normalize: async (request, requestScope) => {
        const started = performance.now();
        try {
          return await realAdapter.normalize(request, requestScope);
        } finally {
          normalizeWindows.push({ started, ended: performance.now() });
        }
      }
    };
    const request = {
      version: 0,
      command: "gh",
      argv: ["api", "repos/fixture/benchmark"],
      credentialRefs: { token: { kind: "vault", ref: FIXTURE_VAULT_REF } },
      timeoutMs: 2_000
    };
    const policyEngine = fixedPolicy();

    const requestStart = performance.now();
    const requestStartEpochMs = nowEpochMs();
    const initial = await core.invokeToolThroughHub({
      store,
      ...scope,
      hostCommand: request,
      idempotencyKey: "host-command-benchmark-fixture",
      policyEngine
    }, { hostCommandAdapter: adapter });
    const initialEnd = performance.now();
    if (initial.decision !== "needs_approval" || typeof initial.resumeHandle !== "string") {
      throw new Error("Mandatory approval floor did not return a resume handle.");
    }
    if (normalizeWindows.length !== 1) throw new Error("Initial normalization stage was not observed exactly once.");

    const approvalStart = performance.now();
    store.decideApproval({
      ...scope,
      approvalId: initial.resumeHandle,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "auto-approved fixture benchmark",
      ownerOverride: true
    });
    const approvalEnd = performance.now();

    const resumeStart = performance.now();
    const resumed = await core.invokeToolThroughHub({
      store,
      ...scope,
      resumeHandle: initial.resumeHandle,
      policyEngine
    }, { hostCommandAdapter: adapter });
    const resumeEnd = performance.now();
    if (resumed.decision !== "host_execution_ticket" || !resumed.hostCommandTicket) {
      throw new Error("Approved replay did not issue a host execution ticket.");
    }
    if (normalizeWindows.length !== 2) throw new Error("Replay normalization stage was not observed exactly once.");

    const ticket = resumed.hostCommandTicket;
    const ticketApproval = store.snapshot().approvals.find((candidate) => candidate.id === ticket.ticketId);
    const stored = requiredRecord(
      ticketApproval?.metadata?.[core.HOST_EXECUTION_TICKET_METADATA_KEY],
      "Host execution ticket metadata"
    );
    const claimStart = performance.now();
    const claimed = await core.claimHostCommandExecutionTicket({
      store,
      scope,
      ticketId: ticket.ticketId,
      invocationId: stored.invocationId,
      approvalId: stored.approvalId,
      hostId: await adapter.hostId(),
      inputHash: stored.inputHash,
      descriptorHash: stored.descriptorHash,
      argvHash: stored.argvHash,
      executableSha256: stored.executableSha256,
      boundFileHashes: stored.boundFileHashes,
      credentialRefHashes: stored.credentialRefHashes,
      timeoutMs: stored.timeoutMs
    });
    const claimEnd = performance.now();
    if (claimed.status !== "claimed") throw new Error(`Host execution ticket claim failed: ${claimed.reason}`);

    const executeStart = performance.now();
    const execution = await adapter.executeClaimed(claimed.claim);
    const executeEnd = performance.now();
    if (execution.exitCode !== 0 || execution.stdout !== FIXTURE_OUTPUT || execution.error !== undefined) {
      throw new Error("Fixture host child did not return the expected constant output.");
    }
    if (hostSpawnAt === undefined || hostCloseAt === undefined) {
      throw new Error("Fixture host child timing markers are unavailable.");
    }

    const finalizeStart = performance.now();
    const finalized = core.finalizeClaimedHostCommandExecution({
      store,
      scope,
      ticketId: claimed.claim.ticketId,
      claimSecret: claimed.claim.claimSecret,
      inputHash: claimed.claim.descriptorHash,
      result: execution
    });
    const finalizeEnd = performance.now();
    const finalizeEndEpochMs = nowEpochMs();
    if (finalized.status !== "finalized" || finalized.receipt.status !== "executed") {
      throw new Error(`Host execution finalization failed: ${finalized.reason}`);
    }
    if (JSON.stringify({ execution, receipt: finalized.receipt }).includes(FIXTURE_SECRET)) {
      throw new Error("Fixture credential leaked into benchmark evidence.");
    }

    const [initialNormalize, replayNormalize] = normalizeWindows;
    const stages = {
      request: initialNormalize.started - requestStart,
      canonicalizeResolve:
        (initialNormalize.ended - initialNormalize.started) +
        (replayNormalize.ended - replayNormalize.started),
      policyApprovalFloor:
        (initialEnd - initialNormalize.ended) +
        (approvalEnd - approvalStart),
      ticketIssue:
        (replayNormalize.started - resumeStart) +
        (resumeEnd - replayNormalize.ended),
      claim: claimEnd - claimStart,
      preSpawn: hostSpawnAt - executeStart,
      execute: hostCloseAt - hostSpawnAt,
      scrub: executeEnd - hostCloseAt,
      finalize: finalizeEnd - finalizeStart,
      requestToFinalize: finalizeEnd - requestStart
    };
    return {
      ok: true,
      workerStartEpochMs,
      requestStartEpochMs,
      hostChildSpawnEpochMs: performance.timeOrigin + hostSpawnAt,
      finalizeEndEpochMs,
      stages
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function runColdIteration() {
  const startedEpochMs = nowEpochMs();
  // Keep the caller's home/cache selection across the fresh-process boundary.
  // A blank worker env falls back to the OS account's real home; inheriting the
  // whole environment would carry operator credentials into this synthetic run.
  const fixtureEnv = Object.fromEntries(
    ["HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "XDG_CACHE_HOME"]
      .filter((key) => process.env[key] !== undefined)
      .map((key) => [key, process.env[key]])
  );
  return await new Promise((resolveIteration, rejectIteration) => {
    const child = spawn(process.execPath, [SCRIPT_PATH], {
      cwd: REPO_ROOT,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...fixtureEnv,
        SERAI_HOST_COMMAND_ENABLED: "1",
        [WORKER_ENV_KEY]: "1"
      }
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", rejectIteration);
    child.once("close", (code) => {
      const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
      let parsed;
      try {
        parsed = JSON.parse(lines.at(-1) ?? "");
      } catch {
        rejectIteration(new Error("Benchmark worker returned invalid JSON."));
        return;
      }
      if (code !== 0 || parsed.ok !== true) {
        const reason = typeof parsed.error === "string" ? parsed.error : "benchmark_worker_failed";
        const suffix = stderr.trim() ? " Worker stderr was suppressed for credential hygiene." : "";
        rejectIteration(new Error(`${reason}${suffix}`));
        return;
      }
      const stages = {
        ...parsed.stages,
        bootstrap: parsed.requestStartEpochMs - startedEpochMs,
        coldStartToHostSpawn: parsed.hostChildSpawnEpochMs - startedEpochMs,
        coldStartToFinalize: parsed.finalizeEndEpochMs - startedEpochMs
      };
      if (Object.values(stages).some((value) => !Number.isFinite(value) || value < 0)) {
        rejectIteration(new Error("Benchmark worker returned invalid stage timings."));
        return;
      }
      resolveIteration(stages);
    });
  });
}

function buildReport(samples, iterations, gateMaxMs) {
  const stages = Object.fromEntries(STAGE_ORDER.map((stage) => [
    stage,
    summarize(samples.map((sample) => sample[stage]))
  ]));
  const observedMs = stages.coldStartToHostSpawn.p95;
  return {
    schemaVersion: 1,
    benchmark: "governed-host-command.v0",
    mode: "cold",
    iterations,
    coldModel: {
      freshWorkerPerSample: true,
      freshStorePerSample: true,
      includesTypescriptTranspilation: true,
      description: "Each sample spawns a fresh worker process that creates a fresh in-memory store and temporary host-command config; bootstrap includes TypeScript transpilation of the CLI runtime."
    },
    gate: {
      metric: "coldStartToHostSpawn",
      definition: "fresh worker process spawn to fixture host child spawn",
      percentile: "p95",
      thresholdMs: gateMaxMs,
      observedMs,
      passed: observedMs <= gateMaxMs
    },
    stages,
    units: "milliseconds"
  };
}

function printHuman(report) {
  console.log("governed-host-command.v0 cold latency benchmark");
  console.log(`iterations: ${report.iterations}`);
  console.log("");
  console.log("stage                         p50 (ms)   p95 (ms)   p99 (ms)");
  console.log("----------------------------  ---------  ---------  ---------");
  for (const stage of STAGE_ORDER) {
    const stats = report.stages[stage];
    console.log(`${stage.padEnd(28)}  ${stats.p50.toFixed(3).padStart(9)}  ${stats.p95.toFixed(3).padStart(9)}  ${stats.p99.toFixed(3).padStart(9)}`);
  }
  console.log("");
  console.log(
    `cold p95 gate: ${report.gate.observedMs.toFixed(3)} ms <= ${report.gate.thresholdMs.toFixed(0)} ms ` +
    `(${report.gate.passed ? "PASS" : "FAIL"})`
  );
}

async function main() {
  if (process.env[WORKER_ENV_KEY] === "1") {
    try {
      process.stdout.write(`${JSON.stringify(await runWorker())}\n`);
    } catch (error) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: safeError(error) })}\n`);
      process.exitCode = 2;
    }
    return;
  }

  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log("Usage: node scripts/bench-host-command.mjs [--iterations N] [--gate-max-ms N] [--json]");
    console.log("Fixtures use an absolute XDG_CACHE_HOME or ~/.cache; the directory chain must be owner-writable only.");
    return;
  }
  const samples = [];
  for (let index = 0; index < options.iterations; index += 1) {
    samples.push(await runColdIteration());
  }
  const report = buildReport(samples, options.iterations, options.gateMaxMs);
  if (options.json) console.log(JSON.stringify(report));
  else printHuman(report);
  if (!report.gate.passed) process.exitCode = 1;
}

await main().catch((error) => {
  console.error(`host-command benchmark failed: ${safeError(error)}`);
  process.exitCode = 2;
});
