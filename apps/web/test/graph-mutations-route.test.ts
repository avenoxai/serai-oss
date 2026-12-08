import { expectedPublicFailure } from "./helpers/public-failure";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { NextRequest } from "next/server";
import { resetDbClientForTesting } from "../lib/db";
import { POST as mutate } from "../app/api/graph/mutations/route";
import { POST as validatePolicy } from "../app/api/graph/policy/validate/route";

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO",
  "SERAI_STORE_PATH"
];

const DEFAULT_GRAPH_MUTATION_SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex"
};

function jsonReq(body: unknown): NextRequest {
  return new Request("http://test.local/api/graph/mutations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(
      body && typeof body === "object" && !Array.isArray(body)
        ? { workspaceId: DEFAULT_GRAPH_MUTATION_SCOPE.workspaceId, ...body }
        : body
    )
  }) as NextRequest;
}

function unscopedJsonReq(body: unknown): NextRequest {
  return new Request("http://test.local/api/graph/mutations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  }) as NextRequest;
}

function jsonReqWithHeaders(body: unknown, headers: HeadersInit): NextRequest {
  return new Request("http://test.local/api/graph/mutations", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body)
  }) as NextRequest;
}

function rawReq(body: string): NextRequest {
  return new Request("http://test.local/api/graph/mutations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body
  }) as NextRequest;
}

describe("apps/web graph mutations route (demo mode)", () => {
  const original: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    resetDbClientForTesting();
  });
  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  it("applies a governed mutation and returns the updated snapshot", async () => {
    const res = await mutate(jsonReq({
      projectId: "proj_serai",
      actorId: "agent_codex",
      mutationType: "register_context_source",
      params: { name: "Route source", type: "manual-upload" }
    }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.result.applied).toBe(true);
    expect(body.result.resourceKind).toBe("context-source");
    expect(body.result.version.sourceReceiptIds).toContain(body.result.receipt.id);
    expect(body.snapshot.nodes.some((n: { kind: string }) => n.kind === "context_source")).toBe(true);
  });

  it("applies mutations inside the active request-scope project when the body omits scope", async () => {
    const res = await mutate(jsonReqWithHeaders(
      {
        actorId: "agent_codex",
        mutationType: "register_context_source",
        params: { name: "Scoped route source", type: "manual-upload" }
      },
      { cookie: "serai_workspace_id=ws_demo; serai_project_id=proj_avenoxos" }
    ));

    expect(res.status).toBe(200);
    const body = (await res.json()) as { snapshot: { workspaceId: string; projectId: string } };
    expect(body.snapshot.workspaceId).toBe("ws_demo");
    expect(body.snapshot.projectId).toBe("proj_avenoxos");
  });

  it("refuses a non-string body project instead of falling back to the request-scope project", async () => {
    const res = await mutate(jsonReqWithHeaders(
      {
        actorId: "agent_codex",
        projectId: 7,
        mutationType: "register_context_source",
        params: { name: "Typed scope source", type: "manual-upload" }
      },
      { cookie: "serai_workspace_id=ws_demo; serai_project_id=proj_avenoxos" }
    ));

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: "Project scope must be a string." });
  });

  it("rejects missing mutation scope instead of falling back to demo ids", async () => {
    const res = await mutate(unscopedJsonReq({
      mutationType: "register_context_source",
      params: { name: "Unscoped source", type: "manual-upload" }
    }));

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: "Workspace, project, and actor scope are required." });
  });

  it("fails closed instead of defaulting graph mutations into the demo scope", async () => {
    const res = await mutate(jsonReqWithHeaders(
      {
        actorId: "agent_codex",
        mutationType: "register_context_source",
        params: { name: "Unscoped route source", type: "manual-upload" }
      },
      {}
    ));

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: "Workspace, project, and actor scope are required." });
  });

  it("requires an explicit graph mutation actor", async () => {
    const res = await mutate(jsonReqWithHeaders(
      {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        mutationType: "register_context_source",
        params: { name: "Actorless route source", type: "manual-upload" }
      },
      {}
    ));

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: "Workspace, project, and actor scope are required." });
  });

  it("accepts a graph mutation with explicit valid actor and scope", async () => {
    const res = await mutate(unscopedJsonReq({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      mutationType: "register_context_source",
      params: { name: "Actor-bound route source", type: "manual-upload" }
    }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.result.applied).toBe(true);
    expect(body.result.resourceKind).toBe("context-source");
  });

  it("rejects an unknown mutationType with 400", async () => {
    const res = await mutate(jsonReq({ mutationType: "bogus_action", params: {} }));
    expect(res.status).toBe(400);
  });

  // PRD operator-activation-loop E2: the web-native extension install path. Before E2
  // the route rejected install_extension as an unknown type (it was absent from
  // MUTATION_TYPES/isMutationType, like "bogus_action" above); now it round-trips
  // through the SAME core installExtension method the CLI/MCP call, with the receipt +
  // resource_version envelope intact.
  it("installs an extension end-to-end through the web route (E2.A1)", async () => {
    const res = await mutate(jsonReq({
      projectId: "proj_serai",
      actorId: "agent_codex",
      mutationType: "install_extension",
      params: { catalogEntryId: "ext_cat_manual_vault_reference" }
    }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.result.applied).toBe(true);
    expect(body.result.resourceKind).toBe("extension-install");
    // Receipt + resource_version chain persists exactly as on the CLI/MCP path.
    expect(body.result.version.sourceReceiptIds).toContain(body.result.receipt.id);
  });

  // PRD operator-activation-loop E3: the first-run wizard advances setup steps through the SAME
  // governed envelope. Before E3 the route rejected advance_setup_step as an unknown type; now it
  // mints a receipt + resource_version so first-run progress is durable, not client memory (E3.A5).
  it("advances a setup step end-to-end through the web route (E3.A1)", async () => {
    const res = await mutate(jsonReq({
      projectId: "proj_serai",
      actorId: "agent_codex",
      mutationType: "advance_setup_step",
      params: { stepKey: "install_tool", status: "complete" }
    }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.result.applied).toBe(true);
    expect(body.result.resourceKind).toBe("workspace-setup-step");
    // Receipt + resource_version chain persists exactly as on every other governed write path.
    expect(body.result.version.sourceReceiptIds).toContain(body.result.receipt.id);
  });

  it("rejects malformed mutation JSON before touching the graph store", async () => {
    const res = await mutate(rawReq("{not-json"));
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: "invalid_json", failure: expectedPublicFailure("MALFORMED_REQUEST_BODY", "The request body is not valid JSON.") });
  });

  it.each(["null", "[]", "\"x\"", "7"])("answers a non-object JSON body (%s) with the mutationType 400 instead of throwing", async (raw) => {
    const res = await mutate(rawReq(raw));
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: "Unknown or missing mutationType." });
  });

  it.each([
    { mutationType: "create_goal", workspaceId: 7, projectId: ["p"], actorId: "owner_taha" },
    { mutationType: "create_goal", workspaceId: { id: 1 }, actorId: 7 }
  ])("answers non-string scope fields %j with the fixed scope 400 instead of throwing", async (body) => {
    const res = await mutate(rawReq(JSON.stringify(body)));
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: "Workspace scope must be a string." });
  });

  it("rejects oversized mutation payloads before touching the graph store", async () => {
    const res = await mutate(rawReq(JSON.stringify({
      mutationType: "register_context_source",
      params: { name: "large", padding: "x".repeat(65 * 1024) }
    })));
    expect(res.status).toBe(413);
    await expect(res.json()).resolves.toEqual({ error: "payload_too_large", failure: expectedPublicFailure("INVALID_TOOL_INPUT", "The request body exceeds the allowed size.") });
  });

  it("returns 409 with conflict:true on a stale parentVersionId", async () => {
    const res = await mutate(jsonReq({
      projectId: "proj_serai",
      actorId: "agent_codex",
      mutationType: "register_context_source",
      target: { kind: "context-source", id: "ctx_stale_target" },
      parentVersionId: "a-version-that-does-not-exist",
      params: { name: "v2" }
    }));
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.conflict).toBe(true);
  });

  it("rejects an invalid Cedar policy rule with 400 (no write)", async () => {
    const res = await mutate(jsonReq({
      projectId: "proj_serai",
      actorId: "agent_codex",
      mutationType: "upsert_policy_rule",
      params: { name: "bad gate", policyText: "this is not valid cedar @@@" }
    }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.field).toBe("policy draft");
  });

  it("commits a valid Cedar gate into an inert workspace draft through the envelope", async () => {
    const res = await mutate(jsonReq({
      projectId: "proj_serai",
      actorId: "agent_codex",
      mutationType: "upsert_policy_rule",
      params: { name: "allow-all gate", policyText: "permit(principal, action, resource);" }
    }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.result.applied).toBe(true);
    expect(body.result.warRoomEvent.receiptId).toBe(body.result.receipt.id);
    expect(body.result.receipt.metadata).toMatchObject({
      policyBundleId: expect.any(String),
      policyRuleId: expect.any(String),
      enforcementStatus: "draft",
      activePolicyBundleBinding: "draft_bundle_not_active"
    });
    expect(body.result.version.snapshot).toMatchObject({
      bundleId: body.result.receipt.metadata.policyBundleId,
      enforcementStatus: "draft",
      enforcedByActiveCedarBundle: false
    });
  });

  it("forbids a viewer-seat actor from deciding an approval (403)", async () => {
    const res = await mutate(jsonReq({
      projectId: "proj_serai",
      actorId: "agent_readonly", // owned by user_reader (viewer)
      mutationType: "decide_approval",
      params: { approvalId: "approval_github_push", decision: "approved", decidedBy: "user_reader" }
    }));
    expect(res.status).toBe(403);
  });

  it("forbids a viewer-seat actor from creating a goal lens (403)", async () => {
    const res = await mutate(jsonReq({
      projectId: "proj_serai",
      actorId: "agent_readonly", // owned by user_reader (viewer)
      mutationType: "create_goal",
      params: { name: "Viewer goal", anchors: ["steer context"] }
    }));
    expect(res.status).toBe(403);
  });

  // Gap 1 — non-coder intake valve. enqueue_task / start_run originate governed work through the
  // SAME envelope every other web write rides. The hub only enqueues a PENDING task/run.
  it("enqueues a task end-to-end through the web route (Gap 1)", async () => {
    const res = await mutate(jsonReq({
      projectId: "proj_serai",
      actorId: "agent_codex",
      mutationType: "enqueue_task",
      params: { brief: "Draft and schedule the Q3 launch thread." }
    }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.result.applied).toBe(true);
    expect(body.result.resourceKind).toBe("workflow-task");
    expect(body.result.version.sourceReceiptIds).toContain(body.result.receipt.id);
  });

  it("starts a run end-to-end through the web route (Gap 1)", async () => {
    const res = await mutate(jsonReq({
      projectId: "proj_serai",
      actorId: "agent_codex",
      mutationType: "start_run",
      params: { brief: "Investigate the latency spike." }
    }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.result.applied).toBe(true);
    expect(body.result.resourceKind).toBe("workflow-state");
    expect(body.result.version.sourceReceiptIds).toContain(body.result.receipt.id);
  });

  // The route's MUTATION_TYPES array has no compile-time guard (unlike the core union). This is
  // its only protection against drift: a verb absent from the allowlist is rejected as an unknown
  // type BEFORE dispatch. Sending each verb with an empty params object proves it is allowlisted
  // (it reaches the arm and 400s on the missing brief) rather than 400ing as "unknown".
  it("allowlists enqueue_task and start_run (drift guard)", async () => {
    for (const mutationType of ["enqueue_task", "start_run"] as const) {
      const res = await mutate(jsonReq({ projectId: "proj_serai", actorId: "agent_codex", mutationType, params: {} }));
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).not.toBe("Unknown or missing mutationType.");
      expect(body.field).toBe("brief"); // reached the dispatch arm, not the allowlist reject
    }
  });

  it("forbids a viewer-seat actor from enqueuing a task (403)", async () => {
    const res = await mutate(jsonReq({
      projectId: "proj_serai",
      actorId: "agent_readonly", // owned by user_reader (viewer)
      mutationType: "enqueue_task",
      params: { brief: "viewer attempt" }
    }));
    expect(res.status).toBe(403);
  });

  it("saves an authored layout through the envelope (Batch 12)", async () => {
    const res = await mutate(jsonReq({
      projectId: "proj_serai",
      actorId: "agent_codex",
      mutationType: "save_layout",
      params: { positions: { "agent:agent_codex": { x: 10, y: 20 } } }
    }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.result.applied).toBe(true);
    expect(body.result.resourceKind).toBe("workflow-state");
    // the returned snapshot exposes reconciled layout
    expect(body.snapshot.layout).toBeDefined();
  });
});

describe("apps/web graph policy validate route (demo mode)", () => {
  function validateReq(body: unknown): NextRequest {
    return new Request("http://test.local/api/graph/policy/validate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    }) as NextRequest;
  }

  it("validates a correct Cedar draft", async () => {
    const res = await validatePolicy(validateReq({ policyText: "permit(principal, action, resource);" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.validation.valid).toBe(true);
  });

  it("reports errors for an invalid draft without throwing", async () => {
    const res = await validatePolicy(validateReq({ policyText: "garbage @@@ not cedar" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.validation.valid).toBe(false);
    expect(body.validation.errors.length).toBeGreaterThan(0);
  });
});
