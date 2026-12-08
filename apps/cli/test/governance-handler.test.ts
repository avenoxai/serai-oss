import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createApprovalPlan,
  createDemoDataset,
  InMemoryHubStore,
  invokeToolThroughHub,
  registerMcpConnectionAdapter
} from "@serai/core";
import { commands } from "../src/cli-help.js";
import { handleGovernanceCommand } from "../src/handlers/governance.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

afterEach(() => {
  registerMcpConnectionAdapter(undefined);
});

function baseInput(command: string, flags: Record<string, unknown>, store = new InMemoryHubStore(createDemoDataset())) {
  return {
    command,
    flags,
    runtimeStore: store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR
  };
}

describe("handleGovernanceCommand", () => {
  it("appends and reads manual receipts through the runtime store", async () => {
    const store = new InMemoryHubStore(createDemoDataset());

    const created = await handleGovernanceCommand(baseInput("receipt", {
      risk: "write",
      status: "executed",
      subject: "manual governance note",
      content: "handler carve complete"
    }, store)) as { receipt: { id: string; inputHash?: string; toolName: string } };
    const listed = await handleGovernanceCommand(baseInput("receipts", {}, store)) as {
      receipts: Array<{ id: string; inputHash?: string; toolName?: string }>;
    };

    expect(created.receipt.toolName).toBe("hub.get_context");
    expect(listed.receipts.find((receipt) => receipt.id === created.receipt.id)).toMatchObject({
      inputHash: created.receipt.inputHash,
      toolName: "hub.get_context"
    });
  });

  it("preserves the approval decision required flag error", async () => {
    await expect(handleGovernanceCommand(baseInput("approval:decide", {}))).rejects.toThrow(
      /approval decide requires --approval <id>\./
    );
  });

  it("passes the bound decider session to the approval decision store", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { approval } = store.requestApproval({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      toolName: "github.push_branch",
      reason: "Fixture approval for explicit decider-session propagation.",
      riskLevel: "write"
    });

    const result = await handleGovernanceCommand(baseInput("approval:decide", {
      approval: approval.id,
      decision: "approved",
      reason: "Reviewed fixture request.",
      session: "session_skeleton",
      ownerOverride: true
    }, store)) as { receipt: { actorId: string; sessionId?: string } };

    expect(result.receipt).toMatchObject({ actorId: ACTOR, sessionId: "session_skeleton" });
    expect(approval.sessionId).toBeUndefined();
  });

  describe("approval decide session propagation (B-C3-APPROVAL-DECIDER-SESSION)", () => {
    const AMBIENT_KEYS = ["SERAI_SESSION_ID", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "CODEX_SESSION_ID"] as const;

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    function isolateAmbient(overrides: Partial<Record<(typeof AMBIENT_KEYS)[number], string>> = {}) {
      for (const key of AMBIENT_KEYS) vi.stubEnv(key, overrides[key] ?? "");
    }

    const FOREIGN_SESSION = "session_owned_by_another_actor";

    /** The demo dataset plus a session in the same workspace/project owned by a different actor. */
    function storeWithForeignSession() {
      const dataset = createDemoDataset();
      const own = dataset.sessions.find((item) => item.id === "session_skeleton");
      const other = dataset.actors.find((item) => item.workspaceId === WS && item.id !== ACTOR);
      if (!own || !other) throw new Error("fixture needs session_skeleton and a second workspace actor");
      expect(own).toMatchObject({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR });
      dataset.sessions.push({ ...structuredClone(own), id: FOREIGN_SESSION, actorId: other.id });
      return new InMemoryHubStore(dataset);
    }

    function pendingApproval(store: InMemoryHubStore) {
      return store.requestApproval({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        toolName: "github.push_branch",
        reason: "Fixture approval for decider-session propagation.",
        riskLevel: "write"
      }).approval;
    }

    function decideFlags(approvalId: string, session?: string) {
      return {
        approval: approvalId,
        decision: "approved",
        reason: "Reviewed fixture request.",
        ownerOverride: true,
        ...(session === undefined ? {} : { session })
      };
    }

    it("omits an ambient host session that has no durable row instead of refusing the decision", async () => {
      // The dispatcher folds CLAUDE_CODE_SESSION_ID into flags.session; it is not a session row.
      isolateAmbient({ CLAUDE_CODE_SESSION_ID: "host-native-session-without-a-row" });
      const store = new InMemoryHubStore(createDemoDataset());
      const approval = pendingApproval(store);

      const result = await handleGovernanceCommand(
        baseInput("approval:decide", decideFlags(approval.id, "host-native-session-without-a-row"), store)
      ) as { approval: { status: string }; receipt: { sessionId?: string } };

      expect(result.approval.status).toBe("approved");
      expect(result.receipt.sessionId).toBeUndefined();
    });

    it("omits an ambient session that belongs to another actor instead of borrowing it", async () => {
      const store = storeWithForeignSession();
      const foreign = { id: FOREIGN_SESSION };
      isolateAmbient({ SERAI_SESSION_ID: foreign.id });
      const approval = pendingApproval(store);

      const result = await handleGovernanceCommand(
        baseInput("approval:decide", decideFlags(approval.id, foreign.id), store)
      ) as { approval: { status: string }; receipt: { sessionId?: string } };

      expect(result.approval.status).toBe("approved");
      expect(result.receipt.sessionId).toBeUndefined();
    });

    it("propagates an ambient session that is bound to the deciding actor and scope", async () => {
      isolateAmbient({ SERAI_SESSION_ID: "session_skeleton" });
      const store = new InMemoryHubStore(createDemoDataset());
      const approval = pendingApproval(store);

      const result = await handleGovernanceCommand(
        baseInput("approval:decide", decideFlags(approval.id, "session_skeleton"), store)
      ) as { receipt: { sessionId?: string } };

      expect(result.receipt.sessionId).toBe("session_skeleton");
    });

    it.each([
      ["a session that does not exist", "session_typed_but_missing"],
      ["another actor's session", FOREIGN_SESSION]
    ] as const)("refuses an explicitly typed --session naming %s and writes nothing", async (_label, session) => {
      isolateAmbient();
      const store = storeWithForeignSession();
      const approval = pendingApproval(store);
      const receiptCount = store.snapshot().receipts.length;

      await expect(handleGovernanceCommand(
        baseInput("approval:decide", decideFlags(approval.id, session), store)
      )).rejects.toThrow(/^Approval decision session must belong to the deciding actor in the exact workspace\/project scope\.$/);

      expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.status).toBe("pending");
      expect(store.snapshot().receipts).toHaveLength(receiptCount);
    });

    // Review N1: a typed --session is refused when unbound even if it equals the ambient id; the
    // dispatcher tells the handler whether the flag was on the command line.
    it.each([
      ["a host session without a row", { CLAUDE_CODE_SESSION_ID: "host-native-session-without-a-row" }, "host-native-session-without-a-row"],
      ["another actor's session", { SERAI_SESSION_ID: FOREIGN_SESSION }, FOREIGN_SESSION]
    ] as const)("refuses a typed --session equal to the ambient id when it is %s", async (_label, ambient, session) => {
      isolateAmbient(ambient);
      const store = storeWithForeignSession();
      const approval = pendingApproval(store);
      const receiptCount = store.snapshot().receipts.length;

      await expect(handleGovernanceCommand({
        ...baseInput("approval:decide", decideFlags(approval.id, session), store),
        sessionFlagProvided: true
      })).rejects.toThrow(/^Approval decision session must belong to the deciding actor in the exact workspace\/project scope\.$/);
      expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.status).toBe("pending");
      expect(store.snapshot().receipts).toHaveLength(receiptCount);

      // The same id folded in from the environment (flag not typed) is omitted, not refused.
      const ambientResult = await handleGovernanceCommand({
        ...baseInput("approval:decide", decideFlags(approval.id, session), store),
        sessionFlagProvided: false
      }) as { approval: { status: string }; receipt: { sessionId?: string } };
      expect(ambientResult.approval.status).toBe("approved");
      expect(ambientResult.receipt.sessionId).toBeUndefined();
    });

    it("omits an unbound session the dispatcher says was not typed, even when it differs from the ambient id", async () => {
      isolateAmbient();
      const store = storeWithForeignSession();
      const approval = pendingApproval(store);

      const result = await handleGovernanceCommand({
        ...baseInput("approval:decide", decideFlags(approval.id, "session_not_typed_and_unbound"), store),
        sessionFlagProvided: false
      }) as { approval: { status: string }; receipt: { sessionId?: string } };

      expect(result.approval.status).toBe("approved");
      expect(result.receipt.sessionId).toBeUndefined();
    });

    it("keeps the conservative fallback when no session is named at all", async () => {
      isolateAmbient();
      const store = new InMemoryHubStore(createDemoDataset());
      const approval = pendingApproval(store);

      const result = await handleGovernanceCommand(
        baseInput("approval:decide", decideFlags(approval.id), store)
      ) as { receipt: { sessionId?: string } };

      expect(result.receipt.sessionId).toBeUndefined();
    });
  });

  it("rejects ambiguous catalog and passthrough identities before execution", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const receiptCount = store.snapshot().receipts.length;

    await expect(handleGovernanceCommand(baseInput("invoke-tool", {
      tool: "hub.get_context",
      connection: "mcp_github",
      providerTool: "create_issue"
    }, store))).rejects.toThrow(/either --tool or --connection with --providerTool, not both/);

    expect(store.snapshot().receipts).toHaveLength(receiptCount);
  });

  it("rejects a connection without a provider tool", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const receiptCount = store.snapshot().receipts.length;

    await expect(handleGovernanceCommand(baseInput("invoke-tool", {
      connection: "mcp_github"
    }, store))).rejects.toThrow(
      /requires both --connection and --providerTool/
    );

    expect(store.snapshot().receipts).toHaveLength(receiptCount);
  });

  it("returns an actionable block for a declared-only backend override", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await handleGovernanceCommand(baseInput("invoke-tool", {
      tool: "hub.get_context",
      surface: "codex",
      input: "{}",
      executorBackend: "daytona"
    }, store)) as {
      decision: string;
      reason: string;
      output: { code?: string };
      receipt: { metadata?: Record<string, unknown> };
    };

    expect(result.decision).toBe("blocked");
    expect(result.reason).toMatch(/historical compatibility.*not executable/i);
    expect(result.output.code).toBe("executor_backend_not_implemented");
    expect(result.receipt.metadata?.executorOutcome).toBe("not_implemented");
  });

  it("accepts --providerTool without --connection when one enabled connection offers it", async () => {
    const dataset = createDemoDataset();
    const mcp = {
      id: "mcp_cli_short",
      workspaceId: WS,
      projectId: PROJECT,
      ownerId: "user_avenox",
      scope: "project" as const,
      name: "cli-short",
      transport: "http" as const,
      endpoint: "https://mcp.example.test",
      enabled: true,
      createdAt: "2026-07-29T00:00:00.000Z"
    };
    dataset.mcpConnections = [mcp];
    dataset.tools.push({
      id: "tool_cli_short",
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      connectionId: mcp.id,
      provider: "mcp",
      providerToolSlug: "echo.cli",
      name: "cli-short.echo_cli",
      namespace: "cli-short",
      description: "CLI short-form fixture.",
      riskLevel: "read",
      requiresApproval: false,
      inputSchema: { type: "object", properties: {} },
      executorBackend: "local-mcp",
      status: "active",
      metadata: { importedVia: "hub_mcp_tools" }
    });
    const store = new InMemoryHubStore(dataset);
    const listTools = vi.fn(async () => ({
      tools: [{ name: "echo.cli", inputSchema: { type: "object", properties: {} } }]
    }));
    const callTool = vi.fn(async () => ({ ok: true }));
    registerMcpConnectionAdapter({ listTools, callTool });

    const result = await handleGovernanceCommand(baseInput("invoke-tool", {
      providerTool: "echo.cli",
      surface: "codex",
      input: "{}"
    }, store)) as { decision: string; receipt: { metadata?: Record<string, unknown> } };

    expect(result.decision).toBe("executed");
    expect(result.receipt.metadata?.connectionId).toBe(mcp.id);
    expect(listTools).toHaveBeenCalledOnce();
    expect(callTool).toHaveBeenCalledOnce();
  });

  it("names up to three nearest connection refs and references a real listing verb", async () => {
    const dataset = createDemoDataset();
    dataset.mcpConnections.push(
      {
        id: "mcp_github_prod",
        workspaceId: WS,
        projectId: PROJECT,
        ownerId: "user_avenox",
        scope: "project",
        name: "github-prod",
        transport: "http",
        enabled: true,
        createdAt: "2026-07-14T00:00:00.000Z"
      },
      {
        id: "mcp_github_prd_2",
        workspaceId: WS,
        projectId: PROJECT,
        ownerId: "user_avenox",
        scope: "project",
        name: "github-prd-2",
        transport: "http",
        enabled: true,
        createdAt: "2026-07-14T00:00:00.000Z"
      },
      {
        id: "mcp_github_prd_3",
        workspaceId: WS,
        projectId: PROJECT,
        ownerId: "user_avenox",
        scope: "project",
        name: "github-prd-3",
        transport: "http",
        enabled: true,
        createdAt: "2026-07-14T00:00:00.000Z"
      }
    );
    const store = new InMemoryHubStore(dataset);
    let message = "";
    try {
      await handleGovernanceCommand(baseInput("invoke-tool", {
        connection: "github-prd",
        providerTool: "create_issue",
        surface: "codex",
        input: "{}"
      }, store));
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toContain("Nearest registered connection refs:");
    const suggestedRefs = message.match(/Nearest registered connection refs: (.+)\.$/)?.[1]?.match(/"[^"]+"/g) ?? [];
    expect(suggestedRefs).toHaveLength(3);
    expect(suggestedRefs).toEqual(expect.arrayContaining(['"github-prod"', '"github-prd-2"', '"github-prd-3"']));
    const listingVerb = message.match(/hub ([a-z-]+) --json/)?.[1];
    expect(listingVerb).toBe("integrations");
    expect(commands).toContain(listingVerb);
  });

  it("dry-runs approval expiry sweep without mutating approvals", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.snapshot().approvals = [];
    const plan = createApprovalPlan({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      toolName: "github.push_branch",
      reason: "stale gated push",
      riskLevel: "write",
      ttlMinutes: 1
    });
    plan.approval.requestedAt = "2026-01-01T00:00:00.000Z";
    plan.approval.expiresAt = "2026-01-01T00:01:00.000Z";
    store.appendApproval(plan.approval);

    const result = await handleGovernanceCommand(baseInput("approval:sweep", {
      dryRun: true,
      now: "2026-01-01T00:02:00.000Z"
    }, store)) as { dryRun: boolean; wouldExpire: Array<{ id: string }> };

    expect(result.dryRun).toBe(true);
    expect(result.wouldExpire.map((approval) => approval.id)).toEqual([plan.approval.id]);
    expect(store.snapshot().approvals.find((approval) => approval.id === plan.approval.id)?.status).toBe("pending");
    expect(store.snapshot().receipts.some((receipt) => receipt.toolName === "hub_expire_approval")).toBe(false);
  });

  it("requires a reason before bulk denying stale approvals", async () => {
    await expect(handleGovernanceCommand(baseInput("approval:deny-stale", {
      olderThanDays: "7",
      dryRun: true
    }))).rejects.toThrow(/approval deny-stale requires --reason/);
  });

  it("bulk-denies stale approvals through the existing decide path and receipts each row", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.snapshot().approvals = [];
    const stale = createApprovalPlan({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      toolName: "github.push_branch",
      reason: "stale gated push",
      riskLevel: "write"
    });
    stale.approval.requestedAt = "2026-01-01T00:00:00.000Z";
    const fresh = createApprovalPlan({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      toolName: "github.push_branch",
      reason: "fresh gated push",
      riskLevel: "write"
    });
    fresh.approval.requestedAt = "2026-01-10T00:00:00.000Z";
    store.appendApproval(stale.approval);
    store.appendApproval(fresh.approval);

    const result = await handleGovernanceCommand(baseInput("approval:deny-stale", {
      olderThanDays: "7",
      reason: "stale unattended request",
      ownerOverride: true,
      now: "2026-01-10T00:00:00.000Z"
    }, store)) as { denied: Array<{ id: string; receiptId: string }> };

    expect(result.denied.map((approval) => approval.id)).toEqual([stale.approval.id]);
    expect(result.denied[0]!.receiptId).toBeDefined();
    expect(store.snapshot().approvals.find((approval) => approval.id === stale.approval.id)?.status).toBe("rejected");
    expect(store.snapshot().approvals.find((approval) => approval.id === fresh.approval.id)?.status).toBe("pending");
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_decide_approval")).toHaveLength(1);
  });

  it("tolerates concurrent approval decisions during deny-stale without aborting remaining denials", async () => {
    const dataset = createDemoDataset();
    dataset.approvals = [];
    const store = new InMemoryHubStore(dataset);
    const stale1 = createApprovalPlan({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      toolName: "github.push_branch",
      reason: "stale 1",
      riskLevel: "write"
    });
    stale1.approval.requestedAt = "2026-01-01T00:00:00.000Z";
    const stale2 = createApprovalPlan({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      toolName: "github.push_branch",
      reason: "stale 2",
      riskLevel: "write"
    });
    stale2.approval.requestedAt = "2026-01-01T00:00:00.000Z";
    store.appendApproval(stale1.approval);
    store.appendApproval(stale2.approval);

    const originalDecide = store.decideApproval.bind(store);
    let firstCall = true;
    store.decideApproval = (input) => {
      if (firstCall) {
        firstCall = false;
        // Concurrent worker decides stale1 right before the handler's decideApproval executes
        originalDecide({
          ...input,
          decision: "approved",
          reason: "concurrent operator approval"
        });
      }
      return originalDecide(input);
    };

    const result = await handleGovernanceCommand(baseInput("approval:deny-stale", {
      olderThanDays: "7",
      reason: "stale unattended request",
      ownerOverride: true,
      now: "2026-01-10T00:00:00.000Z"
    }, store)) as { denied: Array<{ id: string; receiptId: string }> };

    expect(result.denied.map((approval) => approval.id)).toEqual([stale2.approval.id]);
    expect(store.snapshot().approvals.find((approval) => approval.id === stale1.approval.id)?.status).toBe("approved");
    expect(store.snapshot().approvals.find((approval) => approval.id === stale2.approval.id)?.status).toBe("rejected");
  });
});

describe("approval:deny-stale on lapsed requests (B-C3-LAPSED-APPROVAL-DECISION)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("still denies a stale pending approval whose request lifetime lapsed long ago", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-01T00:00:00.000Z"));
    const dataset = createDemoDataset();
    dataset.approvals = [];
    const store = new InMemoryHubStore(dataset);
    const lapsed = store.requestApproval({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      toolName: "github.push_branch",
      reason: "unattended gated push",
      riskLevel: "write"
    }).approval;
    lapsed.requestedAt = "2026-01-01T00:00:00.000Z";
    lapsed.expiresAt = "2026-01-01T01:00:00.000Z";

    // The same row can no longer be granted...
    await expect(handleGovernanceCommand(baseInput("approval:decide", {
      approval: lapsed.id,
      decision: "approved",
      ownerOverride: true
    }, store))).rejects.toThrow(
      new RegExp(`^Approval ${lapsed.id} lapsed at 2026-01-01T01:00:00\\.000Z\\. Request a new approval before deciding it\\.$`)
    );
    expect(store.snapshot().approvals.find((item) => item.id === lapsed.id)?.status).toBe("pending");

    // ...but the cleanup verb that exists for exactly these rows keeps working.
    const result = await handleGovernanceCommand(baseInput("approval:deny-stale", {
      olderThanDays: "7",
      reason: "stale unattended request",
      ownerOverride: true
    }, store)) as { denied: Array<{ id: string; receiptId: string }> };

    expect(result.denied.map((approval) => approval.id)).toEqual([lapsed.id]);
    expect(store.snapshot().approvals.find((item) => item.id === lapsed.id)?.status).toBe("rejected");
  });
});

/**
 * B-APPROVAL-EXPIRE-NOW. `hub approval sweep --now <date>` used to hand any caller-chosen clock to
 * the store with no seat check, so a read-only token holder could expire every pending approval in
 * scope by naming a future date. A real sweep is now authorized up front, whether or not anything
 * is due: a parseable clock, a write-privileged seat, and a --now ahead of the hub clock only for
 * an owner or admin. The dry run stays a read that previews any clock.
 */
describe("approval:sweep authority (B-APPROVAL-EXPIRE-NOW)", () => {
  const HUB_CLOCK = "2026-01-01T00:00:00.000Z";
  const FORGED_CLOCK = "2026-01-09T00:00:00.000Z";
  const EDITOR = "agent_editor";
  const VIEWER = "agent_readonly";

  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * The hub clock at HUB_CLOCK, an editor seat beside the demo owner and viewer, one approval whose
   * TTL elapsed an hour ago, and one that is due in a week.
   */
  function seededStore() {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(HUB_CLOCK));
    const dataset = createDemoDataset();
    dataset.approvals = [];
    dataset.actors.push({
      ...structuredClone(dataset.actors.find((actor) => actor.id === VIEWER)!),
      id: EDITOR,
      ownerId: "user_ayse",
      label: EDITOR,
      displayName: EDITOR
    });
    const store = new InMemoryHubStore(dataset);
    const approval = (reason: string, expiresAt: string) => {
      const plan = createApprovalPlan({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        toolName: "github.push_branch",
        reason,
        riskLevel: "write",
        input: { reason }
      });
      plan.approval.requestedAt = "2025-12-31T00:00:00.000Z";
      plan.approval.expiresAt = expiresAt;
      store.appendApproval(plan.approval);
      return plan.approval;
    };
    const overdue = approval("overdue gated push", "2025-12-31T23:00:00.000Z");
    const notDue = approval("pending gated push", "2026-01-08T00:00:00.000Z");
    return { store, overdue, notDue };
  }

  function statuses(store: InMemoryHubStore): Record<string, string> {
    return Object.fromEntries(store.snapshot().approvals.map((approval) => [approval.id, approval.status]));
  }

  function expiryReceipts(store: InMemoryHubStore) {
    return store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_expire_approval");
  }

  function sweep(store: InMemoryHubStore, actorId: string, flags: Record<string, unknown> = {}) {
    return handleGovernanceCommand({ ...baseInput("approval:sweep", flags, store), actorId });
  }

  it("refuses a viewer sweep with a forged clock and leaves every approval pending", async () => {
    const { store, overdue, notDue } = seededStore();

    await expect(sweep(store, VIEWER, { now: FORGED_CLOCK })).rejects.toThrow(
      /^Approval expiry requires a write-privileged seat \(owner, admin, or editor\); got viewer\.$/
    );

    expect(statuses(store)).toEqual({ [overdue.id]: "pending", [notDue.id]: "pending" });
    expect(expiryReceipts(store)).toEqual([]);
  });

  it("refuses a viewer sweep on the hub clock even when an approval is overdue", async () => {
    const { store, overdue, notDue } = seededStore();

    await expect(sweep(store, VIEWER)).rejects.toThrow(/got viewer\.$/);

    expect(statuses(store)).toEqual({ [overdue.id]: "pending", [notDue.id]: "pending" });
    expect(expiryReceipts(store)).toEqual([]);
  });

  it("refuses a viewer sweep even when nothing is due, instead of reporting an empty success", async () => {
    const { store, overdue } = seededStore();
    store.snapshot().approvals = store.snapshot().approvals.filter((approval) => approval.id !== overdue.id);

    await expect(sweep(store, VIEWER)).rejects.toThrow(/got viewer\.$/);
    expect(expiryReceipts(store)).toEqual([]);
  });

  it("checks the current principal's project even when the requested sweep scope has no candidates", async () => {
    const { store } = seededStore();
    const before = structuredClone(store.snapshot());
    await expect(handleGovernanceCommand({
      ...baseInput("approval:sweep", {}, store), projectId: "proj_avenoxos"
    })).rejects.toThrow("Approval expiry principal does not belong to the current scope.");
    expect(store.snapshot()).toEqual(before);
    expect(expiryReceipts(store)).toEqual([]);
  });

  it("refuses an editor sweep whose --now runs ahead of the hub clock, so the not-yet-due approval stays pending", async () => {
    const { store, overdue, notDue } = seededStore();

    await expect(sweep(store, EDITOR, { now: FORGED_CLOCK })).rejects.toThrow(
      /^Approval expiry clock 2026-01-09T00:00:00\.000Z is ahead of the hub clock; only an owner or admin may expire an approval before its TTL elapses \(got editor\)\.$/
    );

    expect(statuses(store)).toEqual({ [overdue.id]: "pending", [notDue.id]: "pending" });
    expect(expiryReceipts(store)).toEqual([]);
  });

  it("refuses an invalid --now before any receipt", async () => {
    const { store, overdue, notDue } = seededStore();

    await expect(sweep(store, ACTOR, { now: "not-a-timestamp" })).rejects.toThrow(/Invalid approval expiry/);

    expect(statuses(store)).toEqual({ [overdue.id]: "pending", [notDue.id]: "pending" });
    expect(expiryReceipts(store)).toEqual([]);
  });

  it("lets an editor sweep on the hub clock expire only the overdue approval, in the unchanged JSON shape", async () => {
    const { store, overdue, notDue } = seededStore();

    const result = await sweep(store, EDITOR) as {
      dryRun: boolean;
      now: string;
      expired: Array<Record<string, unknown>>;
    };

    expect(result.dryRun).toBe(false);
    expect(result.now).toBe(HUB_CLOCK);
    expect(result.expired).toEqual([{
      id: overdue.id,
      toolName: "github.push_branch",
      actorId: ACTOR,
      projectId: PROJECT,
      requestedAt: "2025-12-31T00:00:00.000Z",
      expiresAt: "2025-12-31T23:00:00.000Z",
      status: "expired",
      resolution: "expired-unattended",
      receiptId: expiryReceipts(store)[0]!.id
    }]);
    expect(statuses(store)).toEqual({ [overdue.id]: "expired", [notDue.id]: "pending" });
    expect(expiryReceipts(store)).toHaveLength(1);
  });

  it("keeps the --now override for the workspace owner", async () => {
    const { store, overdue, notDue } = seededStore();

    const result = await sweep(store, ACTOR, { now: FORGED_CLOCK }) as { expired: Array<{ id: string }> };

    expect(result.expired.map((approval) => approval.id)).toEqual([overdue.id, notDue.id]);
    expect(statuses(store)).toEqual({ [overdue.id]: "expired", [notDue.id]: "expired" });
  });

  it("keeps the dry run a read: a viewer may preview a forged clock, and nothing is written", async () => {
    const { store, overdue, notDue } = seededStore();

    const result = await sweep(store, VIEWER, { dryRun: true, now: FORGED_CLOCK }) as {
      dryRun: boolean;
      wouldExpire: Array<{ id: string }>;
    };

    expect(result.dryRun).toBe(true);
    expect(result.wouldExpire.map((approval) => approval.id)).toEqual([overdue.id, notDue.id]);
    expect(statuses(store)).toEqual({ [overdue.id]: "pending", [notDue.id]: "pending" });
    expect(expiryReceipts(store)).toEqual([]);
  });
});

describe("owner-elevation authorizer is derived from the acting actor (X-1)", () => {
  const OWNER_USER = "user_avenox";
  const EDITOR_USER = "user_ayse";
  const EDITOR_ACTOR = "agent_editor_fixture";
  const VIEWER_ACTOR = "agent_readonly";
  const OWNER_ONLY_GRANT = /Granting owner elevation requires the workspace owner; an agent cannot self-grant\./;
  const OWNER_ONLY_REVOKE = /Revoking owner elevation requires the workspace owner\./;

  function storeWithEditorActor(): InMemoryHubStore {
    const dataset = createDemoDataset();
    const template = dataset.actors.find((actor) => actor.id === ACTOR);
    if (!template) throw new Error("demo dataset lost its owner-held actor fixture");
    dataset.actors.push({ ...template, id: EDITOR_ACTOR, ownerId: EDITOR_USER });
    return new InMemoryHubStore(dataset);
  }

  function elevationInput(store: InMemoryHubStore, command: string, actorId: string, flags: Record<string, unknown>) {
    return { ...baseInput(command, flags, store), actorId };
  }

  it.each([
    ["an editor's actor typing the owner id", EDITOR_ACTOR, { grantedBy: OWNER_USER }],
    ["an editor's actor with no flag", EDITOR_ACTOR, {}],
    ["a viewer's actor typing the owner id", VIEWER_ACTOR, { grantedBy: OWNER_USER }],
    ["a viewer's actor with no flag", VIEWER_ACTOR, {}]
  ])("refuses elevation-grant from %s and writes nothing", async (_label, actorId, extra) => {
    const store = storeWithEditorActor();
    const before = store.snapshot();

    await expect(
      handleGovernanceCommand(elevationInput(store, "elevation-grant", actorId, { tier: "root", targetActor: ACTOR, ...extra }))
    ).rejects.toThrow(OWNER_ONLY_GRANT);

    expect(store.snapshot().ownerElevationGrants).toHaveLength(before.ownerElevationGrants.length);
    expect(store.snapshot().receipts).toHaveLength(before.receipts.length);
  });

  it.each([
    ["an editor's actor typing the owner id", EDITOR_ACTOR, { revokedBy: OWNER_USER }],
    ["an editor's actor with no flag", EDITOR_ACTOR, {}],
    ["a viewer's actor typing the owner id", VIEWER_ACTOR, { revokedBy: OWNER_USER }]
  ])("refuses elevation-revoke from %s and leaves the grant live", async (_label, actorId, extra) => {
    const store = storeWithEditorActor();
    const { grant } = store.grantOwnerElevation({ workspaceId: WS, actorId: ACTOR, tier: "root", principalId: OWNER_USER });
    const receiptsBefore = store.snapshot().receipts.length;

    await expect(
      handleGovernanceCommand(elevationInput(store, "elevation-revoke", actorId, { grantId: grant.id, ...extra }))
    ).rejects.toThrow(OWNER_ONLY_REVOKE);

    expect(store.snapshot().ownerElevationGrants.find((item) => item.id === grant.id)).toMatchObject({ status: "active" });
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
  });

  it("routes owner-authorized grant and revoke through the governed executor without a direct write", async () => {
    const store = storeWithEditorActor();
    const invokeGovernedCliTool = vi.fn(async (toolName: string, toolInput: Record<string, unknown>) => ({ toolName, toolInput }));

    const granted = await handleGovernanceCommand(
      { ...elevationInput(store, "elevation-grant", ACTOR, { tier: "build" }), invokeGovernedCliTool }
    );
    expect(granted).toMatchObject({ toolName: "hub.grant_owner_elevation", toolInput: { targetActorId: ACTOR, tier: "build", grantedBy: OWNER_USER } });

    await handleGovernanceCommand(
      { ...elevationInput(store, "elevation-revoke", ACTOR, { grantId: "elevation_fixture" }), invokeGovernedCliTool }
    );
    expect(invokeGovernedCliTool).toHaveBeenLastCalledWith("hub.revoke_owner_elevation", {
      grantId: "elevation_fixture", revokedBy: OWNER_USER
    });
    expect(store.snapshot().ownerElevationGrants).toHaveLength(0);
  });

  it("grants only after the governed tool's approval is decided, then revokes the same way", async () => {
    const store = storeWithEditorActor();
    const governed = (approvalId?: string) => async (toolName: string, toolInput: Record<string, unknown>) =>
      invokeToolThroughHub({
        store, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex",
        toolName, toolInput, ...(approvalId ? { approvalId } : {})
      });

    const pending = await handleGovernanceCommand(
      { ...elevationInput(store, "elevation-grant", ACTOR, { tier: "build" }), invokeGovernedCliTool: governed() }
    ) as { decision: string; approval?: { id: string } };
    expect(pending.decision).toBe("needs_approval");
    expect(store.snapshot().ownerElevationGrants).toHaveLength(0);

    store.decideApproval({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, approvalId: pending.approval!.id,
      decision: "approved", decidedBy: OWNER_USER, ownerOverride: true
    });
    const executed = await handleGovernanceCommand(
      { ...elevationInput(store, "elevation-grant", ACTOR, { tier: "build" }), invokeGovernedCliTool: governed(pending.approval!.id) }
    ) as { decision: string };
    expect(executed.decision).toBe("executed");
    const grants = store.snapshot().ownerElevationGrants;
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ actorId: ACTOR, grantedBy: OWNER_USER, tier: "build", status: "active" });

    const revokePending = await handleGovernanceCommand(
      { ...elevationInput(store, "elevation-revoke", ACTOR, { grantId: grants[0]!.id }), invokeGovernedCliTool: governed() }
    ) as { decision: string; approval?: { id: string } };
    expect(revokePending.decision).toBe("needs_approval");
    expect(store.snapshot().ownerElevationGrants[0]?.status).toBe("active");
    store.decideApproval({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, approvalId: revokePending.approval!.id,
      decision: "approved", decidedBy: OWNER_USER, ownerOverride: true
    });
    await handleGovernanceCommand(
      { ...elevationInput(store, "elevation-revoke", ACTOR, { grantId: grants[0]!.id }), invokeGovernedCliTool: governed(revokePending.approval!.id) }
    );
    expect(store.snapshot().ownerElevationGrants[0]).toMatchObject({ status: "revoked", revokedBy: OWNER_USER });
  });

  it("refuses grant and revoke with a static error when no governed executor is wired", async () => {
    const store = storeWithEditorActor();
    await expect(handleGovernanceCommand(elevationInput(store, "elevation-grant", ACTOR, { tier: "build" })))
      .rejects.toThrow(/^elevation-grant requires the governed tool executor\.$/);
    await expect(handleGovernanceCommand(elevationInput(store, "elevation-revoke", ACTOR, { grantId: "g" })))
      .rejects.toThrow(/^elevation-revoke requires the governed tool executor\.$/);
    expect(store.snapshot().ownerElevationGrants).toHaveLength(0);
  });

  it("treats --grantedBy as a confirmation: the owner id is accepted, anyone else is refused", async () => {
    const store = storeWithEditorActor();
    const invokeGovernedCliTool = vi.fn(async () => ({ decision: "needs_approval" }));

    const confirmed = await handleGovernanceCommand(
      { ...elevationInput(store, "elevation-grant", ACTOR, { tier: "build", grantedBy: OWNER_USER }), invokeGovernedCliTool }
    );
    expect(confirmed).toEqual({ decision: "needs_approval" });

    const before = store.snapshot().ownerElevationGrants.length;
    await expect(
      handleGovernanceCommand(elevationInput(store, "elevation-grant", ACTOR, { tier: "build", grantedBy: EDITOR_USER }))
    ).rejects.toThrow(/does not accept a caller-supplied authorizer \(grantedBy\)/);
    expect(store.snapshot().ownerElevationGrants).toHaveLength(before);
  });

  it("keeps the verified-subject rule: a non-owner auth subject is refused even on the owner's actor", async () => {
    const store = storeWithEditorActor();
    await expect(
      handleGovernanceCommand({ ...elevationInput(store, "elevation-grant", ACTOR, { tier: "build" }), authSub: EDITOR_USER })
    ).rejects.toThrow(/Only the workspace owner can manage owner elevation\./);
    expect(store.snapshot().ownerElevationGrants).toHaveLength(0);
  });

  it("refuses a verified owner subject acting through a non-owner actor", async () => {
    const store = storeWithEditorActor();
    await expect(
      handleGovernanceCommand({
        ...elevationInput(store, "elevation-grant", EDITOR_ACTOR, { tier: "build", targetActor: ACTOR }),
        authSub: OWNER_USER
      })
    ).rejects.toThrow(OWNER_ONLY_GRANT);
    expect(store.snapshot().ownerElevationGrants).toHaveLength(0);
  });
});
