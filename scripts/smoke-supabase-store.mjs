#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function exitCode(result, { command, stderr }) {
  if (Number.isInteger(result?.status)) return result.status;
  const detail = result?.error?.message ? `: ${result.error.message}` : "";
  stderr.write(`${command} did not return an exit code${detail}\n`);
  return 1;
}

function runCommand(command, commandArgs, { spawn, env, stderr, cwd }) {
  const result = spawn(command, commandArgs, {
    cwd,
    stdio: "inherit",
    env
  });
  return exitCode(result, { command: `${command} ${commandArgs.join(" ")}`, stderr });
}

function parseExactQueue(output) {
  let value;
  try {
    value = JSON.parse(String(output).trim());
  } catch {
    throw new Error("db:push:exact --list returned malformed JSON");
  }
  if (
    !value ||
    value.mode !== "list" ||
    !Array.isArray(value.pending) ||
    !Array.isArray(value.files) ||
    value.pending.length !== value.files.length
  ) {
    throw new Error("db:push:exact --list returned an invalid queue envelope");
  }
  const seen = new Set();
  for (const [index, version] of value.pending.entries()) {
    const file = value.files[index];
    if (
      typeof version !== "string" ||
      !/^[0-9]{14}$/.test(version) ||
      seen.has(version) ||
      typeof file !== "string" ||
      !file.startsWith(`${version}_`) ||
      !file.endsWith(".sql")
    ) {
      throw new Error("db:push:exact --list returned an invalid migration queue");
    }
    seen.add(version);
  }
  const ordered = [...value.pending].sort();
  if (!ordered.every((version, index) => version === value.pending[index])) {
    throw new Error("db:push:exact --list returned a non-canonical migration queue");
  }
  return value.pending;
}

export function runExactMigrationSetup({
  spawn = spawnSync,
  env = process.env,
  stderr = process.stderr,
  cwd = repoRoot
} = {}) {
  const exactScript = resolve(cwd, "scripts", "db-push-exact.mjs");
  const inspection = spawn("node", [exactScript, "--list", "--json"], {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  });
  const inspectionCode = exitCode(inspection, { command: "db:push:exact --list --json", stderr });
  if (inspectionCode !== 0) return inspectionCode;

  let pending;
  try {
    pending = parseExactQueue(inspection.stdout);
  } catch (error) {
    stderr.write(`${error.message}. Applying nothing.\n`);
    return 1;
  }
  if (pending.length === 0) return 0;

  return runCommand("pnpm", ["db:push:exact", ...pending, "--apply"], {
    spawn,
    env,
    stderr,
    cwd
  });
}

// Decide on the parsed hostname: a substring test also matched hosts such as
// localhost.example.com and URLs that only mention 127.0.0.1 in a path or query.
function isLoopbackUrl(url) {
  try {
    const { hostname } = new URL(url);
    return hostname === "localhost" || hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(hostname);
  } catch {
    return false;
  }
}

function requireEnv({ env, allowSharedDb, stderr }) {
  const url = env.SUPABASE_URL ?? env.NEXT_PUBLIC_SUPABASE_URL;
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    stderr.write("Missing SUPABASE_URL or NEXT_PUBLIC_SUPABASE_URL plus SUPABASE_SERVICE_ROLE_KEY.\n");
    return false;
  }
  if (!isLoopbackUrl(url) && !allowSharedDb) {
    stderr.write("Refusing to run write smoke against a non-local Supabase URL without --allow-shared-db.\n");
    return false;
  }
  return true;
}

export async function main({
  argv = process.argv.slice(2),
  env = process.env,
  spawn = spawnSync,
  stderr = process.stderr,
  stdout = process.stdout,
  cwd = repoRoot
} = {}) {
  const args = new Set(argv);
  const skipDbPush = args.has("--skip-db-push");
  const skipSeed = args.has("--skip-seed");
  const allowSharedDb = args.has("--allow-shared-db") || env.SERAI_ALLOW_SHARED_SUPABASE_SMOKE === "1";

  if (!requireEnv({ env, allowSharedDb, stderr })) return 1;
  if (!skipDbPush) {
    const migrationCode = runExactMigrationSetup({ spawn, env, stderr, cwd });
    if (migrationCode !== 0) return migrationCode;
  }
  if (!skipSeed) {
    const seedCode = runCommand("pnpm", ["db:seed"], { spawn, env, stderr, cwd });
    if (seedCode !== 0) return seedCode;
  }
  const buildCode = runCommand("pnpm", ["--filter", "@serai/core", "build"], {
    spawn,
    env,
    stderr,
    cwd
  });
  if (buildCode !== 0) return buildCode;

const [{ createDemoDataset }, { evaluateHookEvent }, { createReceipt, sha256 }, { SupabaseHubStore }] = await Promise.all([
  import("../packages/core/dist/fixtures.js"),
  import("../packages/core/dist/harness.js"),
  import("../packages/core/dist/receipt.js"),
  import("../packages/core/dist/supabase-store.js")
]);

const store = new SupabaseHubStore(createDemoDataset());
await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });

const runId = randomUUID();
const sourceReceiptId = store.snapshot().receipts.find((receipt) => receipt.status === "executed")?.id;
if (!sourceReceiptId) throw new Error("Atomic memory smoke requires one executed source receipt.");
const proposal = {
  operation: "ADD",
  candidate: {
    namespace: "smoke.supabase-store",
    subject: `SupabaseHubStore smoke ${runId}`,
    content: "SupabaseHubStore smoke wrote this memory through atomic reconciliation.",
    source: "agent",
    confidence: 0.93,
    audience: { audience: "seat-private", seatOwnerId: store.snapshot().actors.find((actor) => actor.id === "agent_codex")?.ownerId }
  },
  priors: [],
  sourceReceiptIds: [sourceReceiptId],
  rationale: "Exercise the atomic Supabase memory repository."
};
const sagaId = randomUUID();
const finalReceiptId = randomUUID();
const proposalHash = sha256(proposal);
const saga = store.appendToolInvocationOutboxRecord({
  id: sagaId,
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  scope: "project",
  actorId: "agent_codex",
  toolName: "hub.record_memory",
  provider: "native",
  inputHash: proposalHash,
  inputPayload: proposal,
  idempotent: true,
  finalReceiptId,
  providerIdempotencyKey: `memory-smoke-${runId}`,
  state: "pending_effect",
  attemptCount: 1,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString()
});
await store.flush();
const reconciled = await store.reconcileMemory(proposal, {
  sagaId,
  invocationId: sagaId,
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  finalReceiptId,
  inputHash: proposalHash,
  idempotencyKey: saga.providerIdempotencyKey
});
if (reconciled.status !== "applied") throw new Error(`Atomic memory smoke returned ${reconciled.status}.`);
const memory = reconciled.memory;
const memoryReceipt = store.appendReceipt(createReceipt({
  id: finalReceiptId,
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  toolName: "hub.record_memory",
  riskLevel: "write",
  status: "executed",
  idempotencyKey: saga.providerIdempotencyKey,
  outputHash: sha256(reconciled),
  input: proposal
}));
saga.state = "finalized";
store.appendToolInvocationOutboxRecord(saga);
const approval = store.requestApproval({
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex",
  toolName: "hub.supabase_store_smoke",
  riskLevel: "write",
  reason: "SupabaseHubStore smoke approval.",
  input: { runId, memoryId: memory.id }
});
const idempotencyKey = `supabase-store-smoke-${runId}`;
const first = store.appendReceipt(createReceipt({
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  toolName: "hub.supabase_store_idempotency",
  riskLevel: "write",
  status: "planned",
  idempotencyKey,
  input: { runId }
}));
const second = store.appendReceipt(createReceipt({
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  toolName: "hub.supabase_store_idempotency",
  riskLevel: "write",
  status: "planned",
  idempotencyKey,
  input: { runId }
}));
const hook = evaluateHookEvent(store.snapshot(), {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex",
  sessionId: "session_skeleton",
  eventName: "PreToolUse",
  toolName: "hub.get_context"
});

if (first.id !== second.id) {
  throw new Error("Idempotency check failed before persistence.");
}
if (hook.receipt) hook.receipt = store.appendReceipt(hook.receipt);
store.appendHookEvent(hook.event);

await store.flush();
await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });

const bundle = store.getContext({
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex",
  task: `Supabase retrieval smoke ${runId}`,
  limit: 100
});
await store.flush();
await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });

const storedMemory = bundle.memories.find((item) => item.id === memory.id);
const snapshot = store.snapshot();
const storedApproval = snapshot.approvals.find((item) => item.id === approval.approval.id);
const storedMemoryReceipt = snapshot.receipts.find((item) => item.id === memoryReceipt.id);
const idempotentReceipts = snapshot.receipts.filter((item) => item.idempotencyKey === idempotencyKey);
const storedHookEvent = snapshot.hookEvents.find((item) => item.id === hook.event.id);
const storedRetrievalReceipt = snapshot.retrievalReceipts.find((item) => item.query === `Supabase retrieval smoke ${runId}`);

if (!storedMemory) throw new Error("Memory was not readable after Supabase refresh.");
if (!storedApproval) throw new Error("Approval was not readable after Supabase refresh.");
if (!storedMemoryReceipt?.receiptHash) throw new Error("Receipt hash-chain was not readable after Supabase refresh.");
if (idempotentReceipts.length !== 1) throw new Error(`Expected 1 idempotent receipt, found ${idempotentReceipts.length}.`);
if (!storedHookEvent?.receiptId) throw new Error("Hook event was not readable with a receipt link after Supabase refresh.");
if (!storedRetrievalReceipt?.citationIds.length) throw new Error("Retrieval receipt was not readable after Supabase refresh.");

  stdout.write("✓ SupabaseHubStore smoke passed\n");
  stdout.write(`  memory=${memory.id}\n`);
  stdout.write(`  approval=${approval.approval.id}\n`);
  stdout.write(`  receipt=${storedMemoryReceipt.id}\n`);
  stdout.write(`  receiptHash=${storedMemoryReceipt.receiptHash}\n`);
  stdout.write(`  hookEvent=${storedHookEvent.id}\n`);
  stdout.write(`  retrievalReceipt=${storedRetrievalReceipt.id}\n`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = await main();
}
