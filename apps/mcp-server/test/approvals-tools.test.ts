import { sha256 } from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type ToolResponse = { content: Array<{ text: string }> };
type ToolHandler = (input: Record<string, unknown>) => Promise<ToolResponse>;

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex"
};

let approvalsContext: Promise<typeof import("../src/server-context.js")> | undefined;

function parseToolResponse<T>(response: ToolResponse): T {
  return JSON.parse(response.content[0]!.text) as T;
}

async function loadApprovalsTool(name: string): Promise<ToolHandler> {
  approvalsContext ??= (async () => {
    const context = await import("../src/server-context.js");
    const { registerApprovalsTools } = await import("../src/tools/approvals.js");
    registerApprovalsTools();
    return context;
  })();
  const context = await approvalsContext;
  const handler = context.toolLoader.getEntry(name)?.handler;
  expect(handler, `tool ${name} is not registered`).toBeDefined();
  return handler!;
}

async function invoke<T>(name: string, input: Record<string, unknown>): Promise<T> {
  const handler = await loadApprovalsTool(name);
  return parseToolResponse<T>(await handler(input));
}

describe("approvals MCP tools", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-21T12:00:00.000Z"));
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", "");
    vi.stubEnv("SUPABASE_JWT_SECRET", "");
    vi.stubEnv("SERAI_HUB_TOKEN", "");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.resetModules();
    approvalsContext = undefined;
  });

  describe("hub_request_approval", () => {
    it("derives all five bound fields for a manual git.push request without changing existing fields", async () => {
      const toolInput = { repoPath: "/srv/repo", remote: "origin", branch: "topic", expectedSha: "a".repeat(40), pushUrl: "https://github.com/org/repo.git" };
      const result = await invoke<{ approval: { toolName: string; inputHash: string; metadata: Record<string, unknown>; status: string; reusable: boolean }; receipt: { toolName: string; status: string } }>("hub_request_approval", {
        ...SCOPE, toolName: "git.push", reason: "review destination", riskLevel: "external", toolInput
      });
      expect(result.approval).toMatchObject({ toolName: "git.push", inputHash: sha256(toolInput), status: "pending", reusable: false });
      expect(result.approval.metadata).toMatchObject({ boundInput: toolInput, boundInputHashMatches: true });
      expect(result.receipt).toMatchObject({ toolName: "hub_request_approval", status: "blocked" });
    });

    it("creates a scoped approval, request receipt, idempotency metadata, and TTL", async () => {
      const result = await invoke<{
        approval: {
          id: string;
          workspaceId: string;
          projectId?: string;
          actorId: string;
          surface?: string;
          sessionId?: string;
          runId?: string;
          toolName: string;
          reason: string;
          riskLevel: string;
          status: string;
          requestedAt: string;
          expiresAt?: string;
          inputHash?: string;
          metadata?: Record<string, unknown>;
          requestReceiptId?: string;
        };
        receipt: {
          id: string;
          toolName: string;
          status: string;
          approvalId?: string;
          inputHash: string;
          metadata?: Record<string, unknown>;
        };
      }>("hub_request_approval", {
        ...SCOPE,
        surface: "codex",
        sessionId: "sess_mcp_approval",
        runId: "run_mcp_approval",
        toolName: "github.push_branch",
        reason: "Ship the release branch",
        riskLevel: "write",
        toolInput: { branch: "main" },
        idempotencyKey: "mcp-approval-create",
        ttlMinutes: 15
      });

      expect(result.approval).toMatchObject({
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        actorId: SCOPE.actorId,
        surface: "codex",
        sessionId: "sess_mcp_approval",
        runId: "run_mcp_approval",
        toolName: "github.push_branch",
        reason: "Ship the release branch",
        riskLevel: "write",
        status: "pending",
        requestedAt: "2026-06-21T12:00:00.000Z",
        expiresAt: "2026-06-21T12:15:00.000Z",
        metadata: { idempotencyKey: "mcp-approval-create" }
      });
      expect(result.approval.inputHash).toMatch(/^[0-9a-f]{64}$/);
      expect(result.receipt).toMatchObject({
        toolName: "hub_request_approval",
        status: "blocked",
        approvalId: result.approval.id,
        metadata: {
          approvalInputHash: result.approval.inputHash,
          idempotencyKey: "mcp-approval-create"
        }
      });
      expect(result.approval.requestReceiptId).toBe(result.receipt.id);
    });

    it("rejects approval requests without an authenticated actor", async () => {
      const handler = await loadApprovalsTool("hub_request_approval");

      await expect(
        handler({
          workspaceId: SCOPE.workspaceId,
          projectId: SCOPE.projectId,
          toolName: "github.push_branch",
          reason: "actor intentionally omitted",
          riskLevel: "write"
        })
      ).rejects.toThrow(/actorId is required for approval requests\./);
    });
  });

  describe("hub_list_pending_approvals", () => {
    it("filters pending approvals by injected wall clock and exposes expired approvals only when requested", async () => {
      const requested = await invoke<{ approval: { id: string } }>("hub_request_approval", {
        ...SCOPE,
        surface: "codex",
        sessionId: "sess_mcp_expiry",
        toolName: "github.push_branch",
        reason: "temporary approval",
        riskLevel: "write",
        ttlMinutes: 1
      });

      const pending = await invoke<{ approvals: Array<{ id: string; status: string }> }>("hub_list_pending_approvals", {
        ...SCOPE,
        sessionId: "sess_mcp_expiry",
        status: ["pending"],
        now: "2026-06-21T12:00:30.000Z"
      });
      expect(pending.approvals.map((approval) => approval.id)).toContain(requested.approval.id);

      const afterExpiry = await invoke<{ approvals: Array<{ id: string }> }>("hub_list_pending_approvals", {
        ...SCOPE,
        sessionId: "sess_mcp_expiry",
        status: ["pending"],
        now: "2026-06-21T12:02:00.000Z"
      });
      expect(afterExpiry.approvals.map((approval) => approval.id)).not.toContain(requested.approval.id);

      const expired = await invoke<{ approvals: Array<{ id: string; status: string }> }>("hub_list_pending_approvals", {
        ...SCOPE,
        sessionId: "sess_mcp_expiry",
        status: ["expired"],
        now: "2026-06-21T12:02:00.000Z"
      });
      expect(expired.approvals).toContainEqual(expect.objectContaining({
        id: requested.approval.id,
        status: "pending"
      }));
    });

    it("applies actor, session, and limit filters without mutating approval state", async () => {
      const first = await invoke<{ approval: { id: string } }>("hub_request_approval", {
        ...SCOPE,
        sessionId: "sess_mcp_limit",
        toolName: "github.push_branch",
        reason: "first limited approval",
        riskLevel: "write"
      });
      vi.setSystemTime(new Date("2026-06-21T12:01:00.000Z"));
      const second = await invoke<{ approval: { id: string } }>("hub_request_approval", {
        ...SCOPE,
        sessionId: "sess_mcp_limit",
        toolName: "github.push_branch",
        reason: "second limited approval",
        riskLevel: "write"
      });

      const limited = await invoke<{ approvals: Array<{ id: string }> }>("hub_list_pending_approvals", {
        ...SCOPE,
        sessionId: "sess_mcp_limit",
        limit: 1
      });
      expect(limited.approvals.map((approval) => approval.id)).toEqual([first.approval.id]);

      const otherActor = await invoke<{ approvals: Array<{ id: string }> }>("hub_list_pending_approvals", {
        ...SCOPE,
        actorId: "agent_claude_code",
        sessionId: "sess_mcp_limit"
      });
      expect(otherActor.approvals.map((approval) => approval.id)).not.toContain(first.approval.id);
      expect(otherActor.approvals.map((approval) => approval.id)).not.toContain(second.approval.id);
    });
  });

  describe("hub_find_receipt", () => {
    it("returns a clear not-found response when no hash is supplied", async () => {
      const result = await invoke<{ found: boolean; reason?: string }>("hub_find_receipt", {
        ...SCOPE
      });

      expect(result).toEqual({
        found: false,
        reason: "Provide a requestHash or inputHash to look up."
      });
    });

    it("looks up receipts by requestHash or inputHash using a hashes-only projection", async () => {
      const created = await invoke<{
        receipt: {
          id: string;
          toolName: string;
          status: string;
          requestHash: string;
          inputHash: string;
          outputHash?: string;
          approvalId?: string;
          receiptHash: string;
        };
      }>("hub_request_approval", {
        ...SCOPE,
        sessionId: "sess_mcp_find_receipt",
        toolName: "github.push_branch",
        reason: "hash lookup approval",
        riskLevel: "write",
        toolInput: { branch: "main" }
      });

      const byRequest = await invoke<{ found: boolean; receipt: Record<string, unknown> }>("hub_find_receipt", {
        ...SCOPE,
        requestHash: created.receipt.requestHash
      });
      expect(byRequest.found).toBe(true);
      expect(byRequest.receipt).toMatchObject({
        id: created.receipt.id,
        toolName: "hub_request_approval",
        status: "blocked",
        requestHash: created.receipt.requestHash,
        inputHash: created.receipt.inputHash,
        approvalId: created.receipt.approvalId,
        receiptHash: created.receipt.receiptHash
      });
      expect(byRequest.receipt).not.toHaveProperty("input");
      expect(byRequest.receipt).not.toHaveProperty("output");
      expect(byRequest.receipt).not.toHaveProperty("metadata");

      const byInput = await invoke<{ found: boolean; receipt: { id: string } }>("hub_find_receipt", {
        ...SCOPE,
        inputHash: created.receipt.inputHash
      });
      expect(byInput).toMatchObject({
        found: true,
        receipt: { id: created.receipt.id }
      });
    });

    it("does not return project-scoped receipts from a global lookup", async () => {
      const created = await invoke<{ receipt: { requestHash: string } }>("hub_request_approval", {
        ...SCOPE,
        sessionId: "sess_mcp_scope",
        toolName: "github.push_branch",
        reason: "project scoped approval",
        riskLevel: "write"
      });

      const result = await invoke<{ found: boolean }>("hub_find_receipt", {
        workspaceId: SCOPE.workspaceId,
        actorId: SCOPE.actorId,
        requestHash: created.receipt.requestHash
      });

      expect(result).toEqual({ found: false });
    });
  });
});
