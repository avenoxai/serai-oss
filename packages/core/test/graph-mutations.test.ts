import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/policy-cedar.js"; // registers the default Cedar policy engine (side effect)
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import { applyGraphMutation, GraphMutationAccessError, GraphMutationConflictError, GraphMutationValidationError } from "../src/graph-mutations.js";
import { APPROVAL_LIFETIME_METADATA_KEY, approvalLifetimeState, gateApprovalLifetimeMarker, validateApprovalForTool } from "../src/approvals.js";
import { buildWarRoomExecutionLog, classifyWarRoomExecutionLogLevel } from "../src/war-room.js";
import type { GraphMutationInput } from "../src/types.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const OWNER_AGENT = "agent_codex"; // owned by user_avenox (workspace owner → admin access)
const READONLY_AGENT = "agent_readonly"; // owned by user_reader (viewer)

/**
 * The demo approval (`approval_github_push`) carries a request lifetime that ended on 2026-05-19,
 * and a lapsed pending approval can no longer be GRANTED (B-C3-LAPSED-APPROVAL-DECISION). The tests
 * that use it are about the decision itself, so they decide it while its request is still live.
 */
function freshStore() {
  const dataset = createDemoDataset();
  for (const approval of dataset.approvals) {
    if (approval.status === "pending" && approval.expiresAt) approval.expiresAt = "2099-01-01T00:00:00.000Z";
  }
  return new InMemoryHubStore(dataset);
}

function counts(store: InMemoryHubStore) {
  const d = store.snapshot();
  return {
    receipts: d.receipts.length,
    versions: d.resourceVersions.length,
    events: d.warRoomEvents.length
  };
}

function baseInput(overrides: Partial<GraphMutationInput>): GraphMutationInput {
  return {
    workspaceId: WS,
    projectId: PROJECT,
    actorId: OWNER_AGENT,
    mutationType: "register_context_source",
    params: {},
    ...overrides
  };
}

function addNonPrivilegedActors(store: InMemoryHubStore): string[] {
  store.snapshot().actors.push({
    id: "agent_editor",
    workspaceId: WS,
    projectId: PROJECT,
    ownerId: "user_ayse",
    surface: "cli",
    label: "Editor Agent",
    runtimeFamily: "generic-agent",
    connectionMode: "cli",
    capabilities: ["context-read", "tool-routing", "receipt-write"],
    displayName: "Editor Agent"
  });
  store.snapshot().actors.push({
    id: "agent_roleless",
    workspaceId: WS,
    projectId: PROJECT,
    ownerId: "user_not_a_member",
    surface: "cli",
    label: "Roleless Agent",
    runtimeFamily: "generic-agent",
    connectionMode: "cli",
    capabilities: ["context-read", "tool-routing", "receipt-write"],
    displayName: "Roleless Agent"
  });
  store.snapshot().members.push({
    id: "member_disabled",
    workspaceId: WS,
    userId: "user_disabled",
    role: "admin",
    status: "disabled",
    invitedBy: "user_avenox",
    createdAt: "2026-05-17T12:00:00.000Z"
  });
  store.snapshot().actors.push({
    id: "agent_disabled",
    workspaceId: WS,
    projectId: PROJECT,
    ownerId: "user_disabled",
    surface: "cli",
    label: "Disabled Agent",
    runtimeFamily: "generic-agent",
    connectionMode: "cli",
    capabilities: ["context-read", "tool-routing", "receipt-write"],
    displayName: "Disabled Agent"
  });
  return ["agent_missing", READONLY_AGENT, "agent_editor", "agent_roleless", "agent_disabled"];
}

describe("applyGraphMutation — envelope invariant (LG3)", () => {
  const cases: Array<{ name: string; input: Partial<GraphMutationInput>; expectKind: string }> = [
    {
      name: "enable_connector",
      input: {
        mutationType: "enable_connector",
        params: { provider: "composio", appSlug: "linear", displayName: "Linear", toolSlugs: ["create_issue"] }
      },
      expectKind: "integration"
    },
    {
      name: "register_context_source",
      input: {
        mutationType: "register_context_source",
        params: { name: "Runbook vault", type: "manual-upload" }
      },
      expectKind: "context-source"
    },
    {
      name: "request_approval",
      input: {
        mutationType: "request_approval",
        params: { surface: "web", toolName: "github.push_branch", riskLevel: "write", reason: "ship", input: {} }
      },
      expectKind: "workflow-state"
    },
    {
      name: "create_goal",
      input: {
        mutationType: "create_goal",
        params: { name: "Marketing focus", anchors: ["campaign"], sourceWeightOverrides: { docs: 1.5 } }
      },
      expectKind: "goal-profile"
    }
  ];

  it.each(cases)("$name produces exactly one receipt + one version + one event, all linked", ({ input, expectKind }) => {
    const store = freshStore();
    const before = counts(store);
    const result = applyGraphMutation(store, baseInput(input));
    const after = counts(store);

    expect(result.applied).toBe(true);
    expect(result.idempotent).toBe(false);
    expect(after.receipts).toBe(before.receipts + 1);
    expect(after.versions).toBe(before.versions + 1);
    expect(after.events).toBe(before.events + 1);

    expect(result.resourceKind).toBe(expectKind);
    // the three artifacts are linked by the single receipt
    expect(result.version?.sourceReceiptIds).toContain(result.receipt.id);
    expect(result.warRoomEvent?.receiptId).toBe(result.receipt.id);
    expect(result.warRoomEvent?.idempotencyKey).toBeTruthy();
    // war-room event carries no raw payload
    expect(result.warRoomEvent?.safePayload).not.toHaveProperty("input");
  });
});

describe("applyGraphMutation — idempotency", () => {
  it("replaying the same idempotency key writes nothing new and returns the prior artifacts", () => {
    const store = freshStore();
    const input = baseInput({
      mutationType: "register_context_source",
      params: { name: "Idempotent source" },
      idempotencyKey: "graph-mut-dupe-1"
    });
    const first = applyGraphMutation(store, input);
    const after1 = counts(store);
    const second = applyGraphMutation(store, input);
    const after2 = counts(store);

    expect(first.idempotent).toBe(false);
    expect(second.idempotent).toBe(true);
    expect(after2).toEqual(after1);
    expect(second.warRoomEvent?.id).toBe(first.warRoomEvent?.id);
    expect(second.receipt.id).toBe(first.receipt.id);
  });

  it("auto-derives a stable idempotency key from the mutation when none is supplied", () => {
    const store = freshStore();
    const input = baseInput({ mutationType: "register_context_source", params: { name: "Auto key" } });
    const first = applyGraphMutation(store, input);
    const second = applyGraphMutation(store, input);
    expect(second.idempotent).toBe(true);
    expect(second.warRoomEvent?.id).toBe(first.warRoomEvent?.id);
  });
});

describe("applyGraphMutation — optimistic concurrency (LG6)", () => {
  it("rejects a stale parentVersionId before writing anything", () => {
    const store = freshStore();
    const id = "ctx_concurrency_target";
    // First mutation creates the resource + its head version.
    applyGraphMutation(store, baseInput({
      mutationType: "register_context_source",
      target: { kind: "context-source", id },
      params: { name: "v1" }
    }));
    const before = counts(store);

    // A second edit that claims a stale parent must throw and write nothing.
    expect(() =>
      applyGraphMutation(store, baseInput({
        mutationType: "register_context_source",
        target: { kind: "context-source", id },
        parentVersionId: "stale-version-id",
        params: { name: "v2" }
      }))
    ).toThrow(GraphMutationConflictError);
    expect(counts(store)).toEqual(before);
  });

  it("accepts a mutation whose parentVersionId matches the current head", () => {
    const store = freshStore();
    const id = "ctx_concurrency_ok";
    const first = applyGraphMutation(store, baseInput({
      mutationType: "register_context_source",
      target: { kind: "context-source", id },
      params: { name: "v1" }
    }));
    const head = first.version!.id;
    const second = applyGraphMutation(store, baseInput({
      mutationType: "register_context_source",
      target: { kind: "context-source", id },
      parentVersionId: head,
      params: { name: "v2" }
    }));
    expect(second.applied).toBe(true);
    expect(second.version?.parentVersionId).toBe(head);
  });
});

describe("applyGraphMutation — denied mutations", () => {
  it("records a receipt only (no version, no event) when the actor is denied", () => {
    const store = freshStore();
    const before = counts(store);
    const result = applyGraphMutation(store, baseInput({
      actorId: READONLY_AGENT,
      mutationType: "enable_connector",
      params: { provider: "composio", appSlug: "linear", displayName: "Linear", toolSlugs: ["create_issue"] }
    }));
    const after = counts(store);

    expect(result.applied).toBe(false);
    expect(result.decisionReason).toBeTruthy();
    expect(result.version).toBeUndefined();
    expect(result.warRoomEvent).toBeUndefined();
    // the receipt (the denial record) is still written; no version/event
    expect(after.receipts).toBe(before.receipts + 1);
    expect(after.versions).toBe(before.versions);
    expect(after.events).toBe(before.events);
  });

  it("denies register_context_source from a non-writer seat (#3 — closes the inline writer bypass)", () => {
    const store = freshStore();
    const before = counts(store);
    const result = applyGraphMutation(store, baseInput({
      actorId: READONLY_AGENT,
      mutationType: "register_context_source",
      params: { name: "Sneaky source", type: "manual-upload" }
    }));
    const after = counts(store);
    expect(result.applied).toBe(false);
    expect(result.decisionReason).toBeTruthy();
    expect(result.version).toBeUndefined();
    expect(result.warRoomEvent).toBeUndefined();
    // receipt-only denial, recorded as blocked and attributed to the real (non-escalated) actor
    expect(after.receipts).toBe(before.receipts + 1);
    expect(after.versions).toBe(before.versions);
    expect(result.receipt.status).toBe("blocked");
    expect(result.receipt.actorId).toBe(READONLY_AGENT);
  });

  it("allows register_context_source from a writer-capable seat", () => {
    const store = freshStore();
    const result = applyGraphMutation(store, baseInput({
      actorId: OWNER_AGENT,
      mutationType: "register_context_source",
      params: { name: "Legit source", type: "manual-upload" }
    }));
    expect(result.applied).toBe(true);
    expect(result.resourceKind).toBe("context-source");
  });

  it("rejects governance-sensitive mutations from non-admin actors before any envelope write", () => {
    const store = freshStore();
    const actorIds = addNonPrivilegedActors(store);
    const before = counts(store);

    for (const actorId of actorIds) {
      expect(() =>
        applyGraphMutation(store, baseInput({
          actorId,
          mutationType: "create_goal",
          params: { name: `Blocked goal for ${actorId}`, anchors: ["poison context"] }
        }))
      ).toThrow(GraphMutationAccessError);
    }
    expect(counts(store)).toEqual(before);
  });

  it("does NOT let params.actorId escalate the acting principal (#2)", () => {
    // The envelope actor is a viewer; a malicious params.actorId names the owner-admin agent.
    // The canonical envelope actor must win — the mutation stays denied and is attributed to
    // the viewer, never the spoofed admin. (Before the fix, params.actorId overrode the scope
    // via object spread and would have been evaluated under the admin's permissions.)
    const store = freshStore();
    const before = counts(store);
    const result = applyGraphMutation(store, baseInput({
      actorId: READONLY_AGENT,
      mutationType: "enable_connector",
      params: {
        actorId: OWNER_AGENT, // spoof attempt
        provider: "composio",
        appSlug: "linear",
        displayName: "Linear",
        toolSlugs: ["create_issue"]
      }
    }));
    const after = counts(store);
    expect(result.applied).toBe(false); // NOT escalated to admin
    expect(result.receipt.actorId).toBe(READONLY_AGENT); // attributed to the real envelope actor
    expect(after.versions).toBe(before.versions);
  });

  // Regression: unlike bind/grant (which throw on denial), promoteResource RETURNS for a
  // blocked/needs-approval decision. The dispatch must honor that decision instead of
  // hardcoding applied:true — otherwise a non-applied promotion mints a phantom version +
  // "Promoted X" war-room event, breaking the LG3 denied-path invariant.
  it("treats a blocked promote_resource as receipt-only (no phantom version/event)", () => {
    const store = freshStore();
    store.snapshot().resourceMarkings.push({
      id: "mark_memory_no_agent_private",
      workspaceId: WS,
      resourceKind: "memory",
      resourceId: "memory_no_agent",
      audience: "seat-private",
      seatOwnerId: "user_avenox",
      createdBy: OWNER_AGENT,
      createdAt: "2026-05-21T00:00:00.000Z",
      updatedAt: "2026-05-21T00:00:00.000Z"
    });
    const before = counts(store);
    // A viewer seat is not write-capable → evaluateResourcePromotion returns "block"
    // WITHOUT throwing, so the mutation returns a rejected promotion + blocked receipt.
    const result = applyGraphMutation(store, baseInput({
      actorId: READONLY_AGENT,
      mutationType: "promote_resource",
      params: { resourceKind: "memory", resourceId: "memory_no_agent", toAudience: "workspace-shared" }
    }));
    const after = counts(store);

    expect(result.applied).toBe(false);
    expect(result.decisionReason).toBeTruthy();
    expect(result.version).toBeUndefined();
    expect(result.warRoomEvent).toBeUndefined();
    expect(after.receipts).toBe(before.receipts + 1);
    expect(after.versions).toBe(before.versions);
    expect(after.events).toBe(before.events);
  });

  // Regression: the share/promote dispatch cases must thread the envelope's canonical
  // actorId (not silently rely on a params.actorId override). The receipt, version, and
  // war-room event must all be attributed to the SAME authenticated actor.
  it("attributes grant_resource_share to the envelope actor, linking all three artifacts", () => {
    const store = freshStore();
    const before = counts(store);
    const result = applyGraphMutation(store, baseInput({
      actorId: OWNER_AGENT,
      mutationType: "grant_resource_share",
      // note: NO actorId in params — the envelope actor must drive the mutation
      params: {
        resourceKind: "memory",
        resourceId: "memory_no_agent",
        granteeWorkspaceId: "ws_partner",
        permission: "use"
      }
    }));
    const after = counts(store);

    expect(result.applied).toBe(true);
    expect(after.receipts).toBe(before.receipts + 1);
    expect(after.versions).toBe(before.versions + 1);
    expect(after.events).toBe(before.events + 1);
    expect(result.version?.sourceReceiptIds).toContain(result.receipt.id);
    expect(result.warRoomEvent?.receiptId).toBe(result.receipt.id);
    // every artifact is attributed to the single authenticated actor
    expect(result.receipt.actorId).toBe(OWNER_AGENT);
    expect(result.version?.actorId).toBe(OWNER_AGENT);
    expect(result.warRoomEvent?.actorId).toBe(OWNER_AGENT);
  });
});

describe("applyGraphMutation — decide_approval (Batch 11)", () => {
  it("decides a pending approval and emits the full envelope", () => {
    const store = freshStore();
    const before = counts(store);
    const result = applyGraphMutation(store, baseInput({
      mutationType: "decide_approval",
      target: { kind: "workflow-state", id: "approval_github_push" },
      params: { approvalId: "approval_github_push", decision: "approved", decidedBy: "user_spoofed", ownerOverride: true }
    }));
    const after = counts(store);
    const decidedApproval = store.snapshot().approvals.find((a) => a.id === "approval_github_push");

    expect(result.applied).toBe(true);
    expect(after.receipts).toBe(before.receipts + 1);
    expect(after.versions).toBe(before.versions + 1);
    expect(after.events).toBe(before.events + 1);
    expect(result.warRoomEvent?.eventType).toBe("approval_decided");
    expect(decidedApproval?.status).toBe("approved");
    expect(decidedApproval?.decidedBy).toBe("user_avenox");
    expect(result.receipt.metadata?.decidedBy).toBe("user_avenox");
    expect(result.version?.snapshot).toMatchObject({ decidedBy: "user_avenox" });
  });

  it("rejects approval decisions from unknown, viewer, editor, roleless, and disabled actors", () => {
    const store = freshStore();
    const actorIds = addNonPrivilegedActors(store);
    const before = counts(store);

    for (const actorId of actorIds) {
      expect(() =>
        applyGraphMutation(store, baseInput({
          actorId,
          mutationType: "decide_approval",
          params: { approvalId: "approval_github_push", decision: "approved", decidedBy: "user_spoofed" }
        }))
      ).toThrow(GraphMutationAccessError);
    }
    expect(counts(store)).toEqual(before);
    expect(store.snapshot().approvals.find((a) => a.id === "approval_github_push")?.status).toBe("pending");
  });

  // Batch 11 review (P2): a decided approval must not be re-decided into another envelope.
  it("rejects re-deciding an already-decided approval", () => {
    const store = freshStore();
    applyGraphMutation(store, baseInput({
      mutationType: "decide_approval",
      params: { approvalId: "approval_github_push", decision: "approved", decidedBy: "user_avenox", ownerOverride: true }
    }));
    const after = counts(store);
    expect(() =>
      applyGraphMutation(store, baseInput({
        mutationType: "decide_approval",
        // different params → different idempotency key → reaches the dispatch + guard
        params: { approvalId: "approval_github_push", decision: "rejected", decidedBy: "user_avenox" }
      }))
    ).toThrow(/already approved/);
    expect(counts(store)).toEqual(after);
  });
});

describe("applyGraphMutation — upsert_policy_rule (Batch 11, LG7)", () => {
  it("rejects an invalid Cedar draft before any write", () => {
    const store = freshStore();
    const before = counts(store);
    expect(() =>
      applyGraphMutation(store, baseInput({
        mutationType: "upsert_policy_rule",
        params: { name: "bad rule", policyText: "this is not valid cedar @@@" }
      }))
    ).toThrow(GraphMutationValidationError);
    expect(counts(store)).toEqual(before);
  });

  it("persists a valid Cedar rule in a real inert draft bundle and keeps the receipt/version/event copy", () => {
    const store = freshStore();
    const before = counts(store);
    const result = applyGraphMutation(store, baseInput({
      mutationType: "upsert_policy_rule",
      params: { name: "allow-all", policyText: "permit(principal, action, resource);" }
    }));
    const after = counts(store);

    expect(result.applied).toBe(true);
    expect(after.receipts).toBe(before.receipts + 1);
    expect(after.versions).toBe(before.versions + 1);
    expect(after.events).toBe(before.events + 1);
    expect(result.resourceKind).toBe("workflow-state");
    expect(result.version?.resourceName).toBe("Graph draft policy rule: allow-all");
    expect(result.version?.changeSummary).toContain("workspace draft bundle");
    expect(result.version?.changeSummary).toContain("not enforced until explicit activation");
    expect(result.version?.snapshot).toMatchObject({
      name: "allow-all",
      policyText: "permit(principal, action, resource);",
      lifecycleStage: "graph_draft",
      enforcementStatus: "draft",
      simulationOnly: true,
      activePolicyBundleBinding: "draft_bundle_not_active",
      enforcedByActiveCedarBundle: false
    });
    expect(result.version?.snapshot.enforcementSummary).toContain("explicitly activates");
    expect(result.receipt.safeSummary?.decision).toContain("explicit activation");
    expect(result.receipt.metadata).toMatchObject({
      resourceMode: "graph_draft",
      enforcementStatus: "draft",
      simulationOnly: true,
      activePolicyBundleBinding: "draft_bundle_not_active",
      enforcedByActiveCedarBundle: false
    });
    expect(result.warRoomEvent?.safeTitle).toBe("Saved graph draft policy rule allow-all (activation required)");
    expect(result.warRoomEvent?.safePayload).toMatchObject({
      mutationType: "upsert_policy_rule",
      resourceKind: "workflow-state",
      ruleName: "allow-all",
      resourceMode: "graph_draft",
      enforcementStatus: "draft",
      simulationOnly: true,
      activePolicyBundleBinding: "draft_bundle_not_active",
      enforcedByActiveCedarBundle: false
    });
    expect(store.snapshot().policyBundles).toEqual([
      expect.objectContaining({
        id: result.receipt.metadata?.policyBundleId,
        workspaceId: WS,
        scope: "global",
        status: "draft"
      })
    ]);
    expect(store.snapshot().policyRules).toEqual([
      expect.objectContaining({
        id: result.resourceId,
        bundleId: result.receipt.metadata?.policyBundleId,
        ruleKey: "graph.allow.all",
        effect: "permit",
        cedarPolicy: "permit(principal, action, resource);"
      })
    ]);
  });
});

describe("applyGraphMutation — save_layout (Batch 12, cosmetic / LG10)", () => {
  it("persists node positions as a workflow-state version with the full envelope", () => {
    const store = freshStore();
    const before = counts(store);
    const result = applyGraphMutation(store, baseInput({
      mutationType: "save_layout",
      params: { positions: { "agent:agent_codex": { x: 10, y: 20 }, "tool:t1": { x: 30, y: 40 } } }
    }));
    const after = counts(store);

    expect(result.applied).toBe(true);
    expect(after.receipts).toBe(before.receipts + 1);
    expect(after.versions).toBe(before.versions + 1);
    expect(after.events).toBe(before.events + 1);
    expect(result.resourceKind).toBe("workflow-state");
    expect((result.version?.snapshot as { positions: Record<string, unknown> }).positions).toEqual({
      "agent:agent_codex": { x: 10, y: 20 },
      "tool:t1": { x: 30, y: 40 }
    });
  });

  it("forms an undo lineage: a second save increments the version on the same resource", () => {
    const store = freshStore();
    const first = applyGraphMutation(store, baseInput({
      mutationType: "save_layout",
      params: { positions: { "agent:agent_codex": { x: 1, y: 1 } } }
    }));
    const second = applyGraphMutation(store, baseInput({
      mutationType: "save_layout",
      params: { positions: { "agent:agent_codex": { x: 2, y: 2 } } }
    }));
    expect(second.resourceId).toBe(first.resourceId);
    expect(second.version!.version).toBe(first.version!.version + 1);
    expect(second.version!.parentVersionId).toBe(first.version!.id);
  });
});

describe("applyGraphMutation — approval lifetimes and the decided-approval payload", () => {
  const NOW = "2026-09-18T18:00:00.000Z";

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function requestApprovalIn(store: InMemoryHubStore, params: Record<string, unknown>) {
    const result = applyGraphMutation(store, baseInput({
      mutationType: "request_approval",
      params: { surface: "web", toolName: "github.push_branch", riskLevel: "write", reason: "ship", input: {}, ...params }
    }));
    const approval = store.snapshot().approvals.find((item) => item.id === result.resourceId);
    if (!approval) throw new Error("approval not stored");
    return approval;
  }

  function requestApproval(params: Record<string, unknown>) {
    return requestApprovalIn(freshStore(), params);
  }

  /** Validate a stored approval against the canonical gated tool at a chosen instant. */
  function validAt(store: InMemoryHubStore, approvalId: string, nowMs: number): boolean {
    const dataset = store.snapshot();
    const tool = dataset.tools.find((entry) => entry.name === "github.push_branch");
    expect(tool).toBeDefined();
    const approval = dataset.approvals.find((item) => item.id === approvalId);
    expect(approval).toBeDefined();
    return validateApprovalForTool({
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: OWNER_AGENT,
      surface: "web",
      approvalId,
      tool: tool!,
      inputHash: approval!.inputHash,
      now: new Date(nowMs)
    }).valid;
  }

  it("stamps the default wait lifetime when the caller supplied no ttlMinutes", () => {
    const approval = requestApproval({});
    expect(approval.expiresAt).toBe(new Date(Date.parse(NOW) + 7 * 24 * 3_600_000).toISOString());
    // No gate marker: a human authored this request in the graph, so the deadline they were
    // shown is the only one that governs it.
    expect(approval.metadata?.[APPROVAL_LIFETIME_METADATA_KEY]).toBeUndefined();
  });

  it("lets a caller-supplied ttlMinutes win over the default", () => {
    const approval = requestApproval({ ttlMinutes: 30 });
    expect(approval.expiresAt).toBe(new Date(Date.parse(NOW) + 30 * 60_000).toISOString());
  });

  it.each<[string, unknown]>([
    ["zero", 0],
    ["negative", -30],
    ["NaN", Number.NaN],
    ["a numeric string", "30"],
    ["null", null]
  ])("falls back to the default when the caller's ttlMinutes is %s", (_label, ttlMinutes) => {
    const approval = requestApproval({ ttlMinutes });
    // Never undefined: a row with no deadline is one the janitor's sweep can never reach.
    expect(approval.expiresAt).toBe(new Date(Date.parse(NOW) + 7 * 24 * 3_600_000).toISOString());
  });

  it("a CALLER-SUPPLIED lifetime marker cannot carry an approval past its own expiresAt", () => {
    // `params` is passthrough, so a caller CAN write metadata.lifetime through this mutation. The
    // min() cap is what makes that harmless: the marker asks for a 7-day grant on a 30-minute
    // request, and the 30-minute request deadline still wins.
    const store = freshStore();
    const approval = requestApprovalIn(store, {
      ttlMinutes: 30,
      metadata: { [APPROVAL_LIFETIME_METADATA_KEY]: { kind: "gate", grantTtlMinutes: 10_080 } }
    });
    expect(approval.expiresAt).toBe(new Date(Date.parse(NOW) + 30 * 60_000).toISOString());
    // The marker is stored verbatim and reads as well-formed — it is not sanitised away.
    expect(gateApprovalLifetimeMarker(approval)).toEqual({ kind: "gate", grantTtlMinutes: 10_080 });

    vi.setSystemTime(new Date(Date.parse(NOW) + 60_000));
    applyGraphMutation(store, baseInput({
      mutationType: "decide_approval",
      params: { approvalId: approval.id, decision: "approved", decidedBy: "user_avenox", ownerOverride: true }
    }));

    expect(validAt(store, approval.id, Date.parse(NOW) + 29 * 60_000)).toBe(true);
    expect(validAt(store, approval.id, Date.parse(NOW) + 30 * 60_000 - 1)).toBe(true);
    expect(validAt(store, approval.id, Date.parse(NOW) + 30 * 60_000)).toBe(false);
    // Without the cap the marker would have bought 7 days from the decision.
    expect(approvalLifetimeState(store.snapshot().approvals.find((item) => item.id === approval.id)!,
      Date.parse(NOW) + 29 * 60_000)).toMatchObject({
        kind: "wait",
        deadlineMs: Date.parse(NOW) + 30 * 60_000
      });
  });

  it("a caller-supplied marker on a request with no ttl only ever ADDS a deadline", () => {
    const store = freshStore();
    const approval = requestApprovalIn(store, {
      metadata: { [APPROVAL_LIFETIME_METADATA_KEY]: { kind: "gate", grantTtlMinutes: 10_080 } }
    });
    // The mutation supplies the default wait lifetime, so there is a deadline at all...
    const waitDeadlineMs = Date.parse(NOW) + 7 * 24 * 3_600_000;
    expect(approval.expiresAt).toBe(new Date(waitDeadlineMs).toISOString());

    vi.setSystemTime(new Date(Date.parse(NOW) + 60_000));
    applyGraphMutation(store, baseInput({
      mutationType: "decide_approval",
      params: { approvalId: approval.id, decision: "approved", decidedBy: "user_avenox", ownerOverride: true }
    }));
    const decided = store.snapshot().approvals.find((item) => item.id === approval.id)!;

    // ...and the maximal marker cannot push the usable life past it.
    expect(approvalLifetimeState(decided, waitDeadlineMs - 1)).toMatchObject({
      kind: "wait",
      deadlineMs: waitDeadlineMs,
      expired: false
    });
    expect(validAt(store, approval.id, waitDeadlineMs - 1)).toBe(true);
    expect(validAt(store, approval.id, waitDeadlineMs)).toBe(false);
  });

  it.each<[string, number, number]>([
    ["keeps the 30-day ceiling itself", 43_200, 43_200],
    ["clamps one minute above the ceiling", 43_201, 43_200],
    ["clamps a 9.5-year request", 5_000_000, 43_200],
    ["leaves an explicit 30-minute TTL alone", 30, 30]
  ])("clamps a caller ttlMinutes centrally — %s", (_label, requested, effective) => {
    const approval = requestApproval({ ttlMinutes: requested });
    expect(approval.expiresAt).toBe(new Date(Date.parse(NOW) + effective * 60_000).toISOString());
  });

  it("emits a decision the war-room classifier can raise: a denial is warn, a grant stays info", () => {
    for (const [decision, expectedLevel] of [["rejected", "warn"], ["approved", "info"]] as const) {
      const store = freshStore();
      const result = applyGraphMutation(store, baseInput({
        mutationType: "decide_approval",
        params: { approvalId: "approval_github_push", decision, decidedBy: "user_avenox", ownerOverride: true }
      }));
      const event = result.warRoomEvent;
      expect(event?.eventType).toBe("approval_decided");
      expect(event?.safePayload).toMatchObject({ decision });
      expect(classifyWarRoomExecutionLogLevel(event!)).toBe(expectedLevel);
      expect(buildWarRoomExecutionLog(event!).level).toBe(expectedLevel);
    }
  });
});

describe("applyGraphMutation context-source exclusion defaults", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());

  it.each([
    { caller: undefined, extras: [] },
    { caller: [], extras: [] },
    { caller: ["**/drafts/**"], extras: ["**/drafts/**"] },
    { caller: ["**/.env*", "**/drafts/**", "**/drafts/**"], extras: ["**/drafts/**"] }
  ])("keeps defaults plus unique caller exclusions: $caller", ({ caller, extras }) => {
    const store = freshStore();
    const result = applyGraphMutation(store, baseInput({
      params: { name: "Filtered graph source", type: "markdown-folder", excludeGlobs: caller }
    }));
    expect(result.applied).toBe(true);
    expect(store.snapshot().contextSources.find((source) => source.id === result.resourceId)?.excludeGlobs)
      .toEqual(["**/.mcp.json", "**/.env*", "**/node_modules/**", ...extras]);
  });
});
