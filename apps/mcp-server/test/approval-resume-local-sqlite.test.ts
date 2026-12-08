import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createEmptyDataset, hashSecret, serializeLocalMcpStdioAllowlist, sha256, SqliteHubStore } from "@serai/core";
import { sealPersistedInvocation } from "../../../packages/core/src/tool-router/recovery.js";
import { afterEach, describe, expect, it, vi } from "vitest";

const workspaceId = "ws_approval_journey", projectId = "proj_approval_journey", ownerId = "owner_approval_journey";
const fixturePath = fileURLToPath(new URL("../../../packages/core/test/fixtures/local-mcp-effect-fixture.mjs", import.meta.url));
const cliEntry = fileURLToPath(new URL("../../cli/dist/index.js", import.meta.url));
const mcpEntry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const cleanup: Array<() => Promise<void>> = [];
type WireResult = Record<string, any>;

function payload(result: Awaited<ReturnType<Client["callTool"]>>): WireResult {
  const text = (result.content as Array<{ type: string; text?: string }>).find(item => item.type === "text")?.text;
  if (!text) throw new Error("Missing MCP text result.");
  return JSON.parse(text) as WireResult;
}
afterEach(async () => {
  const failures: unknown[] = [];
  for (const dispose of cleanup.splice(0).reverse()) {
    try { await dispose(); } catch (error) { failures.push(error); }
  }
  vi.unstubAllEnvs();
  if (failures.length) throw new AggregateError(failures, "Fixture cleanup failed.");
});

async function until(predicate: () => boolean, label: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
  expect(predicate(), label).toBe(true);
}
function running(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}
function assertReservedLoser(value: WireResult) {
  if (value.status === "resume_reserved") {
    expect(value.reason).toMatch(/reserved/i);
  } else {
    // Both processes may read resumable before either reserves; the durable CAS
    // then rejects one inside the resumed call rather than at the initial read.
    expect(value).toMatchObject({ status: "resumed", decision: "blocked", reason: "Approval has already been reserved or consumed." });
  }
}

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "serai-approval-journey-"));
  const repo = join(root, "repo"), effectsDir = join(root, "effects"), storePath = join(root, "hub.sqlite");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(repo, ".serai"));
  mkdirSync(effectsDir);
  cleanup.push(async () => { rmSync(root, { recursive: true, force: true }); });
  const writer = new SqliteHubStore(createEmptyDataset(), storePath);
  cleanup.push(async () => { writer.close(); });
  const createdAt = "2026-09-12T00:00:00Z";
  writer.appendWorkspace({ id: workspaceId, ownerId, name: "Approval journey", slug: "approval-journey", createdAt,
    settings: { allowHostExecution: true } });
  writer.appendProject({ id: projectId, workspaceId, ownerId, name: "Fixture repo", slug: "fixture-repo", createdAt });
  writer.appendProject({ id: "proj_other_journey", workspaceId, ownerId, name: "Other", slug: "other", createdAt });
  writeFileSync(join(repo, ".serai", "config.json"), JSON.stringify({ workspace: workspaceId, project: projectId }));
  const otherRepo = join(root, "other-repo");
  mkdirSync(join(otherRepo, ".git"), { recursive: true });
  mkdirSync(join(otherRepo, ".serai"));
  writeFileSync(join(otherRepo, ".serai", "config.json"), JSON.stringify({ workspace: workspaceId, project: "proj_other_journey" }));
  const actors: Array<{ id: string; home: string }> = [];
  for (const label of ["owner", "requester"]) {
    const home = join(root, label);
    mkdirSync(join(home, ".serai"), { recursive: true });
    const token = `fixture-enrollment-value-${label}`;
    const claimHash = hashSecret(`fixture-claim-${label}`);
    const enrolled = await writer.enrollAgent({ surface: "codex", label, displayName: label,
      tokenHash: hashSecret(token), tokenPreview: "fake", claimCodeHash: claimHash, claimCodePreview: "fake" });
    await writer.claimAgent({ claimCodeHash: claimHash, targetWorkspaceId: workspaceId, callerId: ownerId });
    writeFileSync(join(home, ".serai", "agent.codex.json"), JSON.stringify({ token, agentId: enrolled.agentId,
      enrollmentId: enrolled.enrollment.id, surface: "codex" }), { mode: 0o600 });
    actors.push({ id: enrolled.agentId, home });
  }
  const [owner, requester] = actors as [typeof actors[number], typeof actors[number]];
  const fixtureArgs = [fixturePath, effectsDir];
  vi.stubEnv("SERAI_LOCAL_MCP_STDIO_ALLOWLIST", serializeLocalMcpStdioAllowlist([{ command: process.execPath, args: fixtureArgs }]));
  const registered = writer.registerMcpConnection({ dataset: writer.snapshot(), workspaceId, projectId, actorId: owner.id,
    name: "Fixture effects", transport: "stdio", endpoint: JSON.stringify({ command: process.execPath, args: fixtureArgs, timeoutMs: 60_000 }) });
  expect(registered.resource?.id, registered.reason).toEqual(expect.any(String));
  const effectTool = writer.appendTool({ id: "tool_journey_effect", workspaceId, projectId, scope: "project", connectionId: registered.resource!.id,
    provider: "mcp", providerToolSlug: "fixture.effect", name: "fixture.effect", namespace: "fixture",
    description: "Harmless fixture effect", riskLevel: "external", requiresApproval: true, status: "active",
    executorBackend: "local-mcp", inputSchema: { type: "object", properties: {
      effectId: { type: "string", pattern: "^[a-z][a-z0-9-]{0,63}$" }, mode: { type: "string", enum: ["success", "controlled-effect", "hold-before-effect", "hold-after-effect"] }
    }, required: ["effectId"], additionalProperties: false } });
  writer.appendTool({ ...effectTool, id: "tool_journey_other_effect", name: "fixture.other_effect" });
  function childEnv(home: string): Record<string, string> {
    return { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home,
      ...(process.platform === "win32" && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot, SystemDrive: process.env.SystemDrive ?? "C:" } : {}),
      TMPDIR: root, NO_COLOR: "1",
      SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: storePath, SERAI_MCP_SURFACE: "codex",
      SERAI_LOCAL_MCP_ENABLED: "1", SERAI_LOCAL_MCP_STDIO_ALLOWLIST: serializeLocalMcpStdioAllowlist([{ command: process.execPath, args: fixtureArgs }]) };
  }
  async function client(actor = requester, otherProject = false) {
    const connection = new Client({ name: "approval-sqlite-journey", version: "1" });
    const transport = new StdioClientTransport({ command: process.execPath,
      args: ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href, mcpEntry], cwd: otherProject ? otherRepo : repo, env: childEnv(actor.home), stderr: "pipe" });
    // Drain diagnostics even when an assertion fails, preventing stderr backpressure.
    transport.stderr?.on("data", () => {});
    cleanup.push(async () => { await connection.close(); });
    await connection.connect(transport);
    return { connection, transport };
  }
  async function runDecide(approvalId: string, decision: "approve" | "reject") {
    expect(existsSync(cliEntry), "Build CLI before the wire journey.").toBe(true);
    const args = [cliEntry, "approval", "decide", "--surface", "codex", "--approval", approvalId,
      "--decision", decision, "--ownerOverride", "--reason", "Fixture owner decision", "--json"];
    const result = await new Promise<{ code: number | string; stdout: string }>(resolve => {
      execFile(process.execPath, args, { cwd: repo, env: childEnv(owner.home), timeout: 60_000, maxBuffer: 2 * 1024 * 1024 },
        (error, stdout) => resolve({ code: error?.code ?? 0, stdout }));
    });
    return { code: result.code, safe: JSON.parse(result.stdout || "{}") };
  }
  async function decide(approvalId: string, decision: "approve" | "reject") {
    const { code, safe } = await runDecide(approvalId, decision);
    expect(code, JSON.stringify({ code: safe.code, error: safe.error, message: safe.message })).toBe(0);
    return safe;
  }
  /** `hub approval decide` on a request the hub refuses to decide: a non-zero exit and its message. */
  async function refusedDecide(approvalId: string, decision: "approve" | "reject"): Promise<string> {
    const { code, safe } = await runDecide(approvalId, decision);
    expect(code, JSON.stringify(safe)).not.toBe(0);
    return String(safe.error?.message ?? safe.message ?? "");
  }
  const markers = (name: string, id: string) => existsSync(join(effectsDir, name))
    ? readFileSync(join(effectsDir, name), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as { effectId: string; pid: number }).filter(row => row.effectId === id)
    : [];
  const effects = (id: string) => markers("effects.jsonl", id);
  const started = (id: string) => markers("started.jsonl", id);
  const release = (id: string) => writeFileSync(join(effectsDir, `${id}.release`), "release\n", { mode: 0o600 });
  async function request(connection: Client, effectId: string, mode = "success") {
    const response = await connection.callTool({ name: "hub_invoke_tool", arguments: {
      toolName: "fixture.effect", toolInput: { effectId, mode }, idempotencyKey: effectId, enrichment: { mode: "off" }
    } });
    const result = payload(response);
    expect(response.isError, JSON.stringify(result)).toBe(true);
    expect(response.structuredContent).toMatchObject({ ok: false, code: "APPROVAL_REQUIRED" });
    expect(result.decision).toBe("needs_approval");
    expect(result.resumeHandle).toEqual(expect.any(String));
    expect(effects(effectId)).toHaveLength(0);
    return result;
  }
  function expiredRequest(effectId: string) {
    // The wire invoke API has no TTL parameter. Build a bounded request with the
    // canonical sealing/request primitives, using an explicit fixture clock only
    // during synchronous creation. Subsequent decisions and resumes use real APIs.
    const approvalId = randomUUID();
    const toolInput = { effectId, mode: "success" };
    const invocation = { store: writer, workspaceId, projectId, actorId: requester.id, surface: "codex" as const,
      sessionId: "session_auto_mcp", toolName: "fixture.effect", toolInput, idempotencyKey: effectId };
    const sealed = sealPersistedInvocation(invocation, sha256(toolInput), approvalId);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2000-01-01T00:00:00Z"));
    try {
      const plan = writer.requestApproval({ approvalId, workspaceId, projectId, actorId: requester.id,
        surface: "codex", sessionId: "session_auto_mcp", toolName: "fixture.effect", riskLevel: "external",
        input: toolInput, reason: "Fixture with explicit elapsed TTL", ttlMinutes: 1,
        metadata: { resumableInvocation: sealed.metadata } });
      expect(plan.approval.expiresAt).toBe("2000-01-01T00:01:00.000Z");
      return { approval: plan.approval, resumeHandle: plan.approval.id };
    } finally { vi.useRealTimers(); }
  }
  function audit(approvalId: string) {
    // Reopen the durable file: an in-process snapshot is not enough for crash proof.
    const reopened = new SqliteHubStore(createEmptyDataset(), storePath);
    try {
      const snapshot = reopened.snapshot();
      const approval = snapshot.approvals.find(row => row.id === approvalId)!;
      expect(approval).toMatchObject({ workspaceId, projectId, actorId: requester.id });
      const request = snapshot.receipts.find(row => row.id === approval.requestReceiptId)!;
      expect(request).toMatchObject({ workspaceId, projectId, actorId: requester.id, approvalId, status: "blocked" });
      expect(request.metadata?.approvalInputHash).toBe(approval.inputHash);
      const decision = snapshot.receipts.find(row => row.id === approval.decisionReceiptId)!;
      expect(decision).toMatchObject({ workspaceId, projectId, actorId: owner.id, approvalId, status: "executed" });
      expect(decision.metadata?.requestReceiptId).toBe(request.id);
      expect(approval.decidedBy).toBe(ownerId);
      const attempts = snapshot.receipts.filter(row => row.approvalId === approvalId && row.metadata?.attemptPurpose === "pre_side_effect_audit");
      for (const attempt of attempts) {
        expect(attempt).toMatchObject({ workspaceId, projectId, actorId: requester.id, status: "planned" });
        expect(attempt.metadata?.targetInputHash).toBe(approval.inputHash);
      }
      const final = snapshot.receipts.find(row => row.id === approval.consumedReceiptId);
      if (final) {
        expect(final).toMatchObject({ workspaceId, projectId, actorId: requester.id, approvalId, status: "executed" });
        const attempt = attempts.find(row => row.id === final.metadata?.toolInvocationAttemptId)!;
        expect(attempt).toBeDefined();
        expect(final.metadata?.toolInvocationAttemptHash).toBe(attempt.receiptHash);
        expect(final.metadata?.targetInputHash).toBe(approval.inputHash);
      }
      const terminals = snapshot.receipts.filter(row => row.approvalId === approvalId && row.actorId === requester.id && (row.status === "executed" || row.status === "failed"));
      const reservationReceipt = snapshot.receipts.find(row => row.id === approval.consumptionReservationId);
      return { approval, request, decision, attempts, final, terminals, reservationReceipt };
    } finally { reopened.close(); }
  }
  return { writer, owner, requester, client, decide, refusedDecide, effects, started, release, request, expiredRequest, audit };
}

describe("approval effects across actual SQLite MCP processes", () => {
  it("runs an owner-approved effect once and preserves its receipt after restart", async () => {
    const f = await fixture();
    const first = await f.client();
    const pending = await f.request(first.connection, "approved-effect");
    expect(payload(await first.connection.callTool({ name: "hub_invoke_tool", arguments: { resumeHandle: pending.resumeHandle } })).status).toBe("resume_pending");
    await f.decide(pending.approval.id, "approve");
    await first.connection.close();
    const execution = await f.client();
    const result = payload(await execution.connection.callTool({ name: "hub_invoke_tool", arguments: { resumeHandle: pending.resumeHandle } }));
    expect(result).toMatchObject({ status: "resumed", decision: "executed" });
    expect(f.effects("approved-effect")).toHaveLength(1);
    await execution.connection.close();
    const cold = await f.client();
    const replay = payload(await cold.connection.callTool({ name: "hub_invoke_tool", arguments: { resumeHandle: pending.resumeHandle } }));
    expect(replay.status).toBe("resume_already_executed");
    expect(f.effects("approved-effect")).toHaveLength(1);
    f.writer.syncFromDisk();
    const approval = f.writer.snapshot().approvals.find(row => row.id === pending.approval.id)!;
    expect(approval.consumedReceiptId).toBe(result.receipt.id);
    expect(f.writer.snapshot().receipts.find(row => row.id === approval.consumedReceiptId))
      .toMatchObject({ status: "executed", approvalId: approval.id, actorId: f.requester.id });
    expect(approval.requestReceiptId).toEqual(expect.any(String));
    expect(approval.decisionReceiptId).toEqual(expect.any(String));
    expect(f.audit(approval.id).attempts).toHaveLength(1);
  }, 120_000);

  it("keeps rejected, expired and wrong-identity resumes effect-free", async () => {
    const f = await fixture();
    const b = await f.client();
    const rejected = await f.request(b.connection, "rejected-effect");
    await f.decide(rejected.approval.id, "reject");
    expect(payload(await b.connection.callTool({ name: "hub_invoke_tool", arguments: { resumeHandle: rejected.resumeHandle } })).status).toBe("resume_denied");
    expect(f.audit(rejected.approval.id).attempts).toHaveLength(0);
    const expired = f.expiredRequest("expired-effect");
    expect(payload(await b.connection.callTool({ name: "hub_invoke_tool", arguments: { resumeHandle: expired.resumeHandle } })).status).toBe("resume_expired");
    // B-C3-LAPSED-APPROVAL-DECISION: a late approval used to be recorded and then ignored by the
    // lifetime rule. The hub now refuses to grant a lapsed request at all, so no approved state
    // is created; the resume stays expired either way.
    expect(await f.refusedDecide(expired.approval.id, "approve")).toMatch(
      new RegExp(`^Approval ${expired.approval.id} lapsed at .* Request a new approval before deciding it\\.$`)
    );
    for (const reader of [b, await f.client()]) {
      expect(payload(await reader.connection.callTool({ name: "hub_invoke_tool", arguments: { resumeHandle: expired.resumeHandle } })).status).toBe("resume_expired");
    }
    f.writer.syncFromDisk();
    // Asserted per field: a row re-read from the ledger omits unset keys, and toMatchObject
    // treats an omitted key and an undefined one differently. The invariant is "never consumed".
    const lapsed = f.writer.snapshot().approvals.find(row => row.id === expired.approval.id)!;
    expect(lapsed.status).toBe("pending");
    expect(lapsed.consumedAt).toBeUndefined();
    expect(lapsed.consumedReceiptId).toBeUndefined();
    expect(f.writer.snapshot().approvals.find(row => row.id === expired.approval.id)?.decidedAt).toBeUndefined();
    const bound = await f.request(b.connection, "bound-effect");
    await f.decide(bound.approval.id, "approve");
    const wrongActor = await f.client(f.owner);
    expect(payload(await wrongActor.connection.callTool({ name: "hub_invoke_tool", arguments: { resumeHandle: bound.resumeHandle } })).status).toBe("resume_unknown");
    const otherProject = await f.client(f.requester, true);
    expect(payload(await otherProject.connection.callTool({ name: "hub_invoke_tool", arguments: { resumeHandle: bound.resumeHandle } })).status).toBe("resume_unknown");
    for (const [addition, error] of [
      [{ actorId: f.owner.id }, /actor mismatch/i],
      [{ toolInput: { effectId: "changed-effect" } }, /not accepted|does not accept/i]
    ] as const) {
      const response = await b.connection.callTool({ name: "hub_invoke_tool", arguments: { resumeHandle: bound.resumeHandle, ...addition } });
      expect(response.isError).toBe(true);
      const errorText = (response.content as Array<{ type: string; text?: string }>).filter(row => row.type === "text").map(row => row.text).join("\n");
      expect(errorText).toMatch(error);
    }
    const wrongProjectOverride = await b.connection.callTool({ name: "hub_invoke_tool", arguments: {
      resumeHandle: bound.resumeHandle, projectId: "proj_other_journey"
    } });
    expect(wrongProjectOverride.isError).toBe(true);
    expect(payload(wrongProjectOverride)).toMatchObject({
      error: "mcp_scope_mismatch",
      ok: false,
      code: "REPO_BINDING_MISMATCH",
      category: "scope",
      retryable: false,
      restartRequired: true,
      doNotRetrySameRoute: true
    });
    for (const [toolName, effectId, error] of [
      ["fixture.other_effect", "bound-effect", /tool name does not match/i],
      ["fixture.effect", "changed-effect", /input hash does not match/i]
    ] as const) {
      const mismatch = payload(await b.connection.callTool({ name: "hub_invoke_tool", arguments: {
        toolName, toolInput: { effectId, mode: "success" }, approvalId: bound.approval.id, enrichment: { mode: "off" }
      } }));
      expect(mismatch.decision).toBe("needs_approval");
      expect(mismatch.reason).toMatch(error);
    }
    for (const id of ["rejected-effect", "expired-effect", "bound-effect", "changed-effect"]) expect(f.effects(id)).toHaveLength(0);
    expect(f.audit(bound.approval.id).attempts).toHaveLength(0);
    expect(payload(await b.connection.callTool({ name: "hub_invoke_tool", arguments: { resumeHandle: bound.resumeHandle } })))
      .toMatchObject({ status: "resumed", decision: "executed" });
    expect(f.effects("bound-effect")).toHaveLength(1);
  }, 120_000);

  it("lets two independently running clients resume one approved effect at most once", async () => {
    const f = await fixture();
    const first = await f.client(), second = await f.client();
    const pending = await f.request(first.connection, "racing-effect", "controlled-effect");
    await f.decide(pending.approval.id, "approve");
    let settled = false;
    const winning = first.connection.callTool({ name: "hub_invoke_tool", arguments: { resumeHandle: pending.resumeHandle } })
      .then(result => { settled = true; return result; }, error => { settled = true; throw error; });
    // Observe cleanup rejection if an earlier assertion exits before the await.
    void winning.catch(() => undefined);
    await until(() => f.started("racing-effect").length === 1, "first invocation reached the held executor");
    expect(settled).toBe(false);
    expect(f.effects("racing-effect")).toHaveLength(0);
    const loser = payload(await second.connection.callTool({ name: "hub_invoke_tool", arguments: { resumeHandle: pending.resumeHandle } }));
    expect(loser.status).toBe("resume_reserved");
    expect(f.started("racing-effect")).toHaveLength(1);
    f.release("racing-effect");
    const winner = payload(await winning);
    expect(winner).toMatchObject({ status: "resumed", decision: "executed" });
    expect(f.effects("racing-effect")).toHaveLength(1);
    const replay = payload(await second.connection.callTool({ name: "hub_invoke_tool", arguments: { resumeHandle: pending.resumeHandle } }));
    expect(replay.status).toBe("resume_already_executed");
    f.writer.syncFromDisk();
    // The owner decision is another executed receipt; count only the requester's
    // terminal execution, without assuming a catalog alias survives normalization.
    const final = f.writer.snapshot().receipts.filter(row => row.approvalId === pending.approval.id && row.actorId === f.requester.id && row.status === "executed");
    expect(final).toHaveLength(1);
    expect(final[0]?.id).toBe(winner.receipt.id);
    const authoredReplay = payload(await second.connection.callTool({ name: "hub_invoke_tool", arguments: {
      toolName: "fixture.effect", toolInput: { effectId: "racing-effect", mode: "controlled-effect" }, idempotencyKey: "racing-effect", enrichment: { mode: "off" }
    } }));
    expect(authoredReplay.receipt.id).toBe(winner.receipt.id);
    expect(f.effects("racing-effect")).toHaveLength(1);
    expect(f.audit(pending.approval.id).attempts).toHaveLength(1);
  }, 120_000);

  it.each(["hold-before-effect", "hold-after-effect"])("preserves in-flight audit and prevents replay after a %s process crash", async mode => {
    const f = await fixture();
    const first = await f.client();
    const pending = await f.request(first.connection, "interrupted-effect", mode);
    await f.decide(pending.approval.id, "approve");
    let settled = false;
    const inFlight = first.connection.callTool({ name: "hub_invoke_tool", arguments: { resumeHandle: pending.resumeHandle } })
      .then(result => { settled = true; return { result, error: undefined }; }, error => { settled = true; return { result: undefined, error }; });
    const expectedEffects = mode === "hold-after-effect" ? 1 : 0;
    await until(() => f.started("interrupted-effect").length === 1 && f.effects("interrupted-effect").length === expectedEffects, "executor reached requested crash boundary");
    const before = f.audit(pending.approval.id);
    expect(before.attempts).toHaveLength(1);
    expect(before.final).toBeUndefined();
    expect(before.terminals).toHaveLength(0);
    expect(before.reservationReceipt).toBeUndefined();
    expect(before.approval.consumptionReservationId).toEqual(expect.any(String));
    expect(settled).toBe(false);
    const pid = first.transport.pid;
    expect(pid).not.toBeNull();
    process.kill(pid!, "SIGKILL");
    const closed = await inFlight;
    expect(closed.result).toBeUndefined();
    expect(String(closed.error)).toMatch(/connection closed/i);
    await until(() => !running(f.started("interrupted-effect")[0]!.pid), "held fixture exits after requesting process dies");
    const cold = await f.client();
    const replay = payload(await cold.connection.callTool({ name: "hub_invoke_tool", arguments: { resumeHandle: pending.resumeHandle } }));
    expect(replay.status).toBe("resume_reserved");
    expect(replay.decision).not.toBe("executed");
    expect(f.effects("interrupted-effect")).toHaveLength(expectedEffects);
    const after = f.audit(pending.approval.id);
    expect(after.attempts.map(row => row.id)).toEqual(before.attempts.map(row => row.id));
    expect(after.approval.consumptionReservationId).toBe(before.approval.consumptionReservationId);
    expect(after.final).toBeUndefined();
    expect(after.terminals).toHaveLength(0);
    expect(after.reservationReceipt).toBeUndefined();
  }, 120_000);

  it("arbitrates simultaneously submitted cold-process resumes with one effect and a classified loser", async () => {
    const f = await fixture();
    const origin = await f.client();
    const pending = await f.request(origin.connection, "simultaneous-effect", "controlled-effect");
    await f.decide(pending.approval.id, "approve");
    await origin.connection.close();
    const contenders = [await f.client(), await f.client()];
    const completed: WireResult[] = [];
    // Submit both before waiting for either process to reach reservation/execution.
    const requests = contenders.map(({ connection }) => connection.callTool({
      name: "hub_invoke_tool", arguments: { resumeHandle: pending.resumeHandle }
    }).then(response => { const value = payload(response); completed.push(value); return value; }));
    for (const request of requests) void request.catch(() => undefined);
    await until(() => f.started("simultaneous-effect").length > 0 && completed.length > 0, "one contender holds execution while the other is classified");
    expect(completed).toHaveLength(1);
    assertReservedLoser(completed[0]!);
    expect(f.started("simultaneous-effect")).toHaveLength(1);
    expect(f.effects("simultaneous-effect")).toHaveLength(0);
    f.release("simultaneous-effect");
    const results = await Promise.all(requests);
    expect(results.filter(value => value.status === "resumed" && value.decision === "executed")).toHaveLength(1);
    const losers = results.filter(value => value.decision !== "executed");
    expect(losers).toHaveLength(1);
    assertReservedLoser(losers[0]!);
    expect(f.effects("simultaneous-effect")).toHaveLength(1);
    const audit = f.audit(pending.approval.id);
    expect(audit.attempts).toHaveLength(1);
    expect(audit.terminals).toHaveLength(1);
    expect(audit.final?.id).toBe(audit.terminals[0]?.id);
  }, 120_000);
});
