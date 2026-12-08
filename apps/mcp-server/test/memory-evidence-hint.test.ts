import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MCP_MEMORY_EVIDENCE_HINTS, withMcpMemoryEvidenceHint } from "../src/memory-evidence-hint.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

interface GovernedPayload {
  decision?: string;
  reason?: string;
  hint?: string;
  approval?: { id?: string };
  output?: { status?: string; code?: string; reason?: string };
}

function textPayload(response: unknown): GovernedPayload {
  const content = (response as { content: Array<{ type: string; text?: string }> }).content;
  return JSON.parse(String(content.find((item) => item.type === "text")?.text)) as GovernedPayload;
}

function structuredPayload(response: unknown): GovernedPayload {
  return (response as { structuredContent: GovernedPayload }).structuredContent;
}

describe("withMcpMemoryEvidenceHint", () => {
  it.each(Object.entries(MCP_MEMORY_EVIDENCE_HINTS))("adds the %s hint and changes nothing else", (code, hint) => {
    const citedId = "receipt_0123456789";
    const blocked = {
      decision: "blocked",
      reason: `Source receipt ${citedId} is refused.`,
      receipt: { id: "receipt_final" },
      output: { status: "rejected", code, reason: `Source receipt ${citedId} is refused.` }
    };
    expect(withMcpMemoryEvidenceHint(blocked)).toEqual({ ...blocked, hint });
    // The hint restates the rule only: no id, scope or path, no CLI verb an MCP client lacks, and
    // no advice to change scope or widen an audience.
    for (const leaked of [citedId, WS, PROJECT, ACTOR, "/", "\\", "hub receipts", "--project", "--workspace", "--global", "widen"]) {
      expect(hint).not.toContain(leaked);
    }
  });

  it.each([
    ["a refusal with another code", { decision: "blocked", output: { status: "rejected", code: "stale_revision" } }],
    ["an executed call", { decision: "executed", output: { status: "rejected", code: "source_receipt_not_found" } }],
    ["a pending approval", { decision: "needs_approval", output: { status: "rejected", code: "source_receipt_not_found" } }],
    ["a failed call", { decision: "failed", output: { status: "rejected", code: "source_receipt_not_found" } }],
    ["a blocked call that is not a rejection", { decision: "blocked", output: { code: "source_receipt_not_found" } }],
    ["a blocked call with no output", { decision: "blocked" }],
    ["a non-string code", { decision: "blocked", output: { status: "rejected", code: 7 } }],
    ["an inherited property name as the code", { decision: "blocked", output: { status: "rejected", code: "constructor" } }],
    ["a payload that already has a hint", { decision: "blocked", hint: "kept", output: { status: "rejected", code: "source_receipt_not_found" } }],
    ["a non-object result", "plain text"],
    ["a null result", null],
    ["an array result", [{ decision: "blocked" }]]
  ])("returns %s untouched", (_label, payload) => {
    expect(withMcpMemoryEvidenceHint(payload)).toBe(payload);
  });

  it("covers exactly the four evidence refusal codes", () => {
    expect(Object.keys(MCP_MEMORY_EVIDENCE_HINTS).sort()).toEqual([
      "source_receipt_not_eligible",
      "source_receipt_not_found",
      "source_receipt_not_readable",
      "source_receipt_scope_mismatch"
    ]);
  });
});

describe("MCP memory evidence refusal hints", () => {
  const repoRoot = mkdtempSync(join(tmpdir(), "serai-memory-evidence-hint-"));
  let client: Client;
  let server: { connect(transport: unknown): Promise<void>; close(): Promise<void> };
  let context: typeof import("../src/server-context.js");
  let sequence = 0;

  beforeAll(async () => {
    mkdirSync(join(repoRoot, ".git"));
    mkdirSync(join(repoRoot, ".serai"));
    writeFileSync(join(repoRoot, ".serai", "config.json"), JSON.stringify({ workspace: WS, project: PROJECT, schemaVersion: 1 }));
    vi.stubEnv("SERAI_MCP_NO_AUTOSTART", "1");
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_AUTH_MODE", "demo");
    vi.stubEnv("SERAI_REPO_ROOT", repoRoot);
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    vi.stubEnv("SERAI_HUB_TOKEN", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", "");

    context = await import("../src/server-context.js");
    await import("../src/index.js");
    server = context.server as typeof server;
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: "memory-evidence-hint-test", version: "1.0.0" });
    await client.connect(clientTransport);
    await client.callTool({ name: "hub_load_tools", arguments: { domain: "memory" } });
  });

  afterAll(async () => {
    await client?.close();
    await server?.close();
    vi.unstubAllEnvs();
    rmSync(repoRoot, { recursive: true, force: true });
  });

  function proposal(sourceReceiptId: string) {
    sequence += 1;
    return {
      operation: "ADD",
      candidate: {
        namespace: "agent.note",
        subject: `evidence hint ${sequence}`,
        content: "A governed write that cites its evidence.",
        source: "agent",
        confidence: 0.72,
        audience: { audience: "project-shared" }
      },
      priors: [],
      sourceReceiptIds: [sourceReceiptId],
      rationale: "Evidence refusals must say what to cite instead."
    };
  }

  /** Calls the tool, approves the request it raises, and returns the response of the approved call. */
  async function approvedCall(name: string, args: Record<string, unknown>) {
    const gated = textPayload(await client.callTool({ name, arguments: args }));
    expect(gated.decision, JSON.stringify(gated).slice(0, 400)).toBe("needs_approval");
    const approvalId = gated.approval?.id;
    if (!approvalId) throw new Error("missing generated approval request");
    context.getRuntimeStore().decideApproval({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      approvalId,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "approve the evidence hint fixture write",
      ownerOverride: true
    });
    return client.callTool({ name, arguments: { ...args, approvalId } });
  }

  function receiptFixture(id: string, overrides: Record<string, unknown>): void {
    const store = context.getRuntimeStore();
    const template = store.snapshot().receipts.find((item) =>
      item.workspaceId === WS && item.projectId === PROJECT && item.status === "executed");
    if (!template) throw new Error("demo dataset has no executed project receipt");
    store.appendReceipt({ ...template, id, ...overrides } as typeof template);
  }

  it.each([
    ["source_receipt_not_found", (): string => "receipt_that_was_never_recorded"],
    ["source_receipt_scope_mismatch", (): string => {
      receiptFixture("receipt_other_project_fixture", { projectId: "proj_other_fixture" });
      return "receipt_other_project_fixture";
    }],
    ["source_receipt_not_eligible", (): string => {
      receiptFixture("receipt_blocked_fixture", { status: "blocked" });
      return "receipt_blocked_fixture";
    }]
  ] as const)("hub_record_memory returns the %s hint beside the refusal, on both response channels", async (code, cite) => {
    const cited = cite();
    const response = await approvedCall("hub_record_memory", {
      actorId: ACTOR,
      ...proposal(cited),
      idempotencyKey: `evidence-hint-${code}`
    });

    for (const payload of [textPayload(response), structuredPayload(response)]) {
      expect(payload.decision).toBe("blocked");
      expect(payload.output).toMatchObject({ status: "rejected", code });
      expect(payload.hint).toBe(MCP_MEMORY_EVIDENCE_HINTS[code]);
    }
  });

  it("hub_invoke_tool returns the same hint when the generic governed call is refused", async () => {
    const response = await approvedCall("hub_invoke_tool", {
      actorId: ACTOR,
      projectId: PROJECT,
      sessionId: "session_memory_evidence_hint",
      toolName: "hub.record_memory",
      toolInput: proposal("receipt_never_recorded_generic"),
      idempotencyKey: "evidence-hint-generic"
    });

    for (const payload of [textPayload(response), structuredPayload(response)]) {
      expect(payload.decision).toBe("blocked");
      expect(payload.output, JSON.stringify(payload.output)).toMatchObject({ status: "rejected", code: "source_receipt_not_found" });
      expect(payload.hint).toBe(MCP_MEMORY_EVIDENCE_HINTS.source_receipt_not_found);
    }
  });

  it("hub_invoke_tool preserves the complete, ordered reason for every missing memory input", async () => {
    const toolInput = { operation: "UPDATE", priors: [], sourceReceiptIds: [], rationale: "  " };
    const response = await approvedCall("hub_invoke_tool", {
      actorId: ACTOR,
      projectId: PROJECT,
      sessionId: "session_memory_missing_inputs",
      toolName: "hub.record_memory",
      toolInput,
      idempotencyKey: "memory-missing-inputs"
    });
    const reason = "Memory rationale must be 1-2000 characters. Memory evidence must contain 1-32 receipt ids. " +
      "UPDATE candidate shape is invalid. UPDATE requires at least one prior.";

    for (const payload of [textPayload(response), structuredPayload(response)]) {
      expect(payload.decision).toBe("blocked");
      expect(payload.reason).toBe(reason);
      expect(payload.output).toEqual({ status: "rejected", code: "invalid_proposal", reason });
      expect(payload).not.toHaveProperty("hint");
    }
  });

  it("adds no hint to a write the hub accepted", async () => {
    const cited = context.getRuntimeStore().snapshot().receipts.find((item) =>
      item.workspaceId === WS && item.projectId === PROJECT && item.status === "executed");
    if (!cited) throw new Error("demo dataset has no executed project receipt");
    const response = await approvedCall("hub_record_memory", {
      actorId: ACTOR,
      ...proposal(cited.id),
      idempotencyKey: "evidence-hint-accepted"
    });

    const payload = textPayload(response);
    expect(payload.decision).toBe("executed");
    expect(payload).not.toHaveProperty("hint");
    // A success carries no failure envelope; whatever the structured channel holds has no hint.
    expect(JSON.stringify(response)).not.toContain(MCP_MEMORY_EVIDENCE_HINTS.source_receipt_not_found);
    expect((response as { structuredContent?: Record<string, unknown> }).structuredContent ?? {}).not.toHaveProperty("hint");
  });
});
