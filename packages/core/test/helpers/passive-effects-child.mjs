// This harness loads before the protected module in a fresh plain Node process. Public host
// APIs are tripwires; module loading uses Node's own internal loader. No core or crypto module
// is mocked, and no credentials or provider connection are available to the child.
import assert from "node:assert/strict";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import childProcess from "node:child_process";
import net from "node:net";
import http from "node:http";
import https from "node:https";
import dns from "node:dns";
import dgram from "node:dgram";
import timers from "node:timers";
import timerPromises from "node:timers/promises";
import workerThreads from "node:worker_threads";
import { syncBuiltinESMExports } from "node:module";
import { pathToFileURL } from "node:url";

const entry = process.argv[2];
const mode = process.argv[3];
const report = process.stdout.write.bind(process.stdout);
const NativeDate = Date;
const attempts = [];
let phase = "import";
let loaderReadDepth = 0;

function trap(name) {
  return () => {
    attempts.push({ phase, name });
    throw new Error(`Passive core attempted ${name} during ${phase}`);
  };
}

const loaderReads = new Set([
  "access", "accessSync", "existsSync", "fstat", "fstatSync", "lstat", "lstatSync", "open", "openSync",
  "read", "readSync", "readFile", "readFileSync", "readlink", "readlinkSync", "realpath", "realpathSync", "stat", "statSync"
]);

function guard(object, names, prefix, permitLoaderReads = false) {
  for (const name of names) {
    const original = object[name];
    if (typeof original !== "function") continue;
    const reject = trap(`${prefix}.${name}`);
    object[name] = permitLoaderReads && loaderReads.has(name)
      ? function (...args) {
          // Node's native ESM resolver reads the emitted modules after guards are armed. Only
          // its immediate internal caller may do so; a module's own read, even of its own file,
          // is an effect. No write/network/timer/process operation has this exception.
          const frames = new Error().stack?.split("\n") ?? [];
          const caller = frames[2] ?? "";
          const readOnlyOpen = name !== "open" && name !== "openSync" || args[1] === "r" || args[1] === 0;
          // Node 22's synchronous ESM loader retains the original readFileSync, which calls
          // guarded openSync/readSync through one or two node:fs helpers. Permit that path;
          // a module calling either public API cannot borrow a loader frame farther down.
          let nativeCaller = 2;
          while (nativeCaller < 4 && (frames[nativeCaller] ?? "").includes("(node:fs:")) nativeCaller++;
          const synchronousLoaderRead = ["openSync", "readSync"].includes(name) && nativeCaller > 2 &&
            (frames[nativeCaller] ?? "").includes("node:internal/modules/");
          if (phase === "import" && readOnlyOpen && (loaderReadDepth > 0 || caller.includes("node:internal/modules/") || synchronousLoaderRead)) {
            loaderReadDepth += 1;
            try { return Reflect.apply(original, this, args); } finally { loaderReadDepth -= 1; }
          }
          return reject();
        }
      : reject;
  }
}

guard(fs, [
  "access", "accessSync", "appendFile", "appendFileSync", "chmod", "chmodSync", "chown", "chownSync",
  "copyFile", "copyFileSync", "cp", "cpSync", "createReadStream", "createWriteStream", "existsSync",
  "fstat", "fstatSync", "fsync", "fsyncSync", "lstat", "lstatSync", "mkdir", "mkdirSync", "mkdtemp",
  "mkdtempSync", "open", "openSync", "opendir", "opendirSync", "read", "readSync", "readdir",
  "readdirSync", "readFile", "readFileSync", "readlink", "readlinkSync", "realpath", "realpathSync",
  "rename", "renameSync", "rm", "rmSync", "rmdir", "rmdirSync", "stat", "statSync", "symlink",
  "symlinkSync", "truncate", "truncateSync", "unlink", "unlinkSync", "watch", "watchFile", "write",
  "writeSync", "writeFile", "writeFileSync"
], "fs", true);
guard(fsPromises, [
  "access", "appendFile", "chmod", "chown", "copyFile", "cp", "lstat", "mkdir", "mkdtemp", "open",
  "opendir", "readdir", "readFile", "readlink", "realpath", "rename", "rm", "rmdir", "stat", "symlink",
  "truncate", "unlink", "watch", "writeFile"
], "fs.promises", true);
guard(childProcess, ["exec", "execFile", "execFileSync", "execSync", "fork", "spawn", "spawnSync"], "child_process");
guard(net, ["connect", "createConnection", "createServer"], "net");
guard(net.Socket.prototype, ["connect"], "net.Socket");
guard(net.Server.prototype, ["listen"], "net.Server");
guard(http, ["request", "get", "createServer"], "http");
guard(https, ["request", "get", "createServer"], "https");
guard(dns, ["lookup", "resolve", "resolve4", "resolve6", "reverse"], "dns");
guard(dns.promises, ["lookup", "resolve", "resolve4", "resolve6", "reverse"], "dns.promises");
guard(dgram, ["createSocket"], "dgram");
guard(workerThreads, ["Worker"], "worker_threads");
guard(timers, ["setTimeout", "setInterval", "setImmediate"], "timers");
guard(timerPromises, ["setTimeout", "setInterval", "setImmediate"], "timers.promises");
guard(globalThis, ["setTimeout", "setInterval", "setImmediate", "queueMicrotask", "fetch", "WebSocket", "EventSource"], "global");
guard(process, ["kill", "chdir", "exit", "send", "setuid", "setgid", "seteuid", "setegid"], "process");
guard(console, ["log", "info", "warn", "error", "debug", "trace"], "console");

globalThis.Date = new Proxy(NativeDate, {
  construct(target, args) {
    if (args.length === 0) return trap("Date.clock")();
    return Reflect.construct(target, args);
  },
  apply() { return trap("Date.clock")(); },
  get(target, key) { return key === "now" ? trap("Date.now") : Reflect.get(target, key); }
});
Math.random = trap("Math.random");
syncBuiltinESMExports();

function freeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}

function exerciseDecisions(decisions) {
  const now = "2026-10-09T10:00:00.000Z";
  const dueAt = "2026-10-09T09:00:00.000Z";
  const facts = freeze({ now, claimToken: "fixture-claim-token" });
  const input = freeze({ workspaceId: "ws_fixture", projectId: "project_fixture", actorId: "actor_fixture", surface: "codex", scheduleId: "schedule_fixture" });
  const schedule = freeze({
    id: input.scheduleId, workspaceId: input.workspaceId, projectId: input.projectId,
    scope: "project", status: "active", nextRunAt: dueAt, version: 3,
    metadata: { label: "retained", access_token: "fixture-private-value", nested: { safe: "label" } }
  });
  const dataset = freeze({ workflowSchedules: [schedule], workflowTasks: [], receipts: [] });
  const before = JSON.stringify(dataset);
  const claim = decisions.decideWorkflowScheduleRun(dataset, input, facts);
  assert.equal(claim.kind, "claim");
  assert.equal(claim.key, `schedule:${schedule.id}:${dueAt}`);
  assert.equal(claim.now, now);
  assert.equal(claim.claimToken, facts.claimToken);
  assert.equal(claim.claimLeaseExpiresAt, "2026-10-09T10:15:00.000Z");
  assert.equal(claim.claimedSchedule.version, 4);
  assert.equal(claim.claimedSchedule.metadata.label, "retained");
  assert.equal(claim.claimedSchedule.metadata.access_token, undefined);
  assert.deepEqual(claim, decisions.decideWorkflowScheduleRun(dataset, input, facts));
  assert.equal(JSON.stringify(dataset), before);

  const paused = freeze({ ...dataset, workflowSchedules: [{ ...schedule, status: "paused" }] });
  assert.equal(decisions.decideWorkflowScheduleRun(paused, input, facts).kind, "skipped");
  const held = freeze({ ...dataset, workflowSchedules: [claim.claimedSchedule] });
  assert.deepEqual(decisions.decideWorkflowScheduleRun(held, input, facts), { kind: "skipped", schedule: claim.claimedSchedule, existing: true });
  const task = freeze({ id: "task_fixture", workspaceId: input.workspaceId, projectId: input.projectId, scheduleId: schedule.id, idempotencyKey: claim.key, receiptId: "receipt_fixture" });
  const missingReceipt = freeze({ ...dataset, workflowTasks: [task] });
  assert.equal(decisions.decideWorkflowScheduleRun(missingReceipt, input, facts).kind, "missing-receipt");
  const replay = freeze({ ...missingReceipt, receipts: [{ id: task.receiptId }] });
  assert.equal(decisions.decideWorkflowScheduleRun(replay, input, facts).kind, "existing");
  assert.throws(() => decisions.decideWorkflowScheduleRun(dataset, { ...input, projectId: "another_project" }, facts), /not found in scope/);
  assert.throws(() => decisions.decideWorkflowScheduleRun(dataset, { ...input, now: "10\/09\/2026" }, facts), /ISO timestamp/);

  const outbox = freeze({
    id: "outbox_fixture", workspaceId: "ws_fixture", scope: "global", actorId: "actor_fixture",
    toolName: "fixture.tool", provider: "fixture", inputHash: "fixture-input-hash", idempotent: true,
    finalReceiptId: "receipt_fixture", state: "pending_effect", attemptCount: 1, createdAt: dueAt, updatedAt: dueAt
  });
  let outboxCases = 0;
  for (const [state, confirmation, disposition, action] of [
    ["pending_effect", false, undefined, "needs_manual"],
    ["pending_effect", true, undefined, "finalize"],
    ["effect_observed", false, undefined, "finalize"],
    ["effect_observed", true, undefined, "finalize"],
    ["no_effect_observed", false, "accepted_noop", "finalize"],
    ["no_effect_observed", false, "stale", "finalize_no_effect"],
    ["finalized", false, undefined, "noop"],
    ["compensated", true, undefined, "noop"],
    ["needs_manual", false, undefined, "noop"]
  ]) {
    const record = freeze({ ...outbox, state, ...(disposition ? { resultEnvelope: { disposition } } : {}) });
    const original = JSON.stringify(record);
    const result = decisions.reconcileOutboxEntry(record, confirmation);
    assert.equal(result.action, action);
    assert.deepEqual(result, decisions.reconcileOutboxEntry(record, confirmation));
    assert.equal(decisions.isTerminalOutboxState(state), action === "noop");
    assert.equal(JSON.stringify(record), original);
    outboxCases += 1;
  }

  // The aggregate also exposes backend selection. Hosted availability is only an input fact;
  // planning for any supported backend constructs no adapter or timer.
  let runtimeCases = 0;
  if (typeof decisions.runtimeStoreFactsFromEnv === "function" && typeof decisions.planRuntimeStore === "function") {
    for (const [env, options, backend] of [
      [{ SERAI_RUNTIME_MODE: "demo" }, {}, "in-memory"],
      [{ SERAI_STORE_PATH: "/fixture/hub.jsonl" }, {}, "jsonl"],
      [{ SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: "/fixture/hub.sqlite" }, {}, "sqlite"],
      [{ SERAI_STORE_MODE: "mirror" }, { mirrorDir: "/fixture/mirror" }, "mirror"],
      [{ SUPABASE_URL: "https://fixture.invalid", SUPABASE_SERVICE_ROLE_KEY: ["sk", "FAKE_TEST_TOKEN_xxxx"].join("-") }, {}, "supabase"]
    ]) {
      const selected = decisions.planRuntimeStore(decisions.runtimeStoreFactsFromEnv(freeze(env), freeze(options)));
      assert.equal(selected.backend, backend);
      runtimeCases += 1;
    }
  }
  return { scheduleCases: 8, outboxCases, runtimeCases };
}

try {
  const decisions = await import(pathToFileURL(entry).href);
  phase = "decision";
  const counts = mode === "decisions" ? exerciseDecisions(decisions) : (await decisions.run?.(), {});
  assert.deepEqual(attempts, [], "A caught effect still violates the passive boundary");
  report(`${JSON.stringify({ ok: true, phases: ["import", "decision"], attempts, ...counts })}\n`);
} catch (error) {
  report(`${JSON.stringify({ ok: false, phase, attempts, error: error instanceof Error ? error.message : String(error) })}\n`);
  process.exitCode = 1;
}
