import { describe, expect, it } from "vitest";
import { createDemoDataset, InMemoryHubStore, invokeToolThroughHub } from "@serai/core";
import { asCliProblem } from "../src/cli-problem.js";
import { handleGovernanceCommand } from "../src/handlers/governance.js";

function policyCommand(
  store: InMemoryHubStore,
  command: "policy-rule-upsert" | "policy-bundle-set-status",
  flags: Record<string, unknown>,
  actorId = "agent_codex"
) {
  return handleGovernanceCommand({
    command,
    flags,
    runtimeStore: store,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId
  });
}

describe("authored policy governance CLI handlers", () => {
  it("creates a workspace draft, receipts the rule, and live-flips only after activation", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const upserted = await policyCommand(store, "policy-rule-upsert", {
      ruleKey: "cli.deny.context",
      effect: "forbid",
      resourceKind: "Tool",
      actionFamily: "*",
      cedarPolicy: "forbid(principal, action, resource);"
    }) as {
      bundle: { id: string; status: string; scope: string; projectId?: string };
      rule: { id: string; bundleId: string; ruleKey: string };
      receipt: { id: string; toolName: string };
      createdBundle: boolean;
    };

    expect(upserted.createdBundle).toBe(true);
    expect(upserted.bundle).toMatchObject({ status: "draft", scope: "global" });
    expect(upserted.bundle.projectId).toBeUndefined();
    expect(upserted.rule).toMatchObject({ bundleId: upserted.bundle.id, ruleKey: "cli.deny.context" });
    expect(upserted.receipt.toolName).toBe("hub_policy_rule_upsert");

    const before = await invokeToolThroughHub({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      toolName: "hub.get_context",
      toolInput: { task: "CLI authored-policy live flip" }
    });
    expect(before.decision).toBe("executed");

    const activated = await policyCommand(store, "policy-bundle-set-status", {
      bundleId: upserted.bundle.id,
      status: "active"
    }) as { bundle: { status: string }; receipt: { toolName: string } };
    expect(activated.bundle.status).toBe("active");
    expect(activated.receipt.toolName).toBe("hub_policy_bundle_set_status");

    const after = await invokeToolThroughHub({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      toolName: "hub.get_context",
      toolInput: { task: "CLI authored-policy live flip" }
    });
    expect(after.decision).toBe("blocked");
    expect(after.receipt.metadata?.authoredRuleIds).toEqual(["cli.deny.context"]);
  });

  it("refuses empty activation before writing a receipt", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.appendPolicyBundle({
      id: "bundle_empty",
      workspaceId: "ws_demo",
      scope: "global",
      bundleKey: "empty",
      name: "Empty",
      version: "draft-1",
      namespace: "Vegrun",
      status: "draft",
      createdAt: "2026-07-18T00:00:00.000Z",
      updatedAt: "2026-07-18T00:00:00.000Z"
    });
    const receiptCount = store.snapshot().receipts.length;

    await expect(policyCommand(store, "policy-bundle-set-status", {
      bundleId: "bundle_empty",
      status: "active"
    })).rejects.toThrow(/Refusing to activate an empty authored policy bundle/);
    expect(store.snapshot().receipts).toHaveLength(receiptCount);
    expect(store.snapshot().policyBundles[0]?.status).toBe("draft");
  });

  it.each(["bundle-503", "bundle-timeout", "service unavailable", "ECONNRESET"])(
    "answers a missing bundle id %s as a non-retryable policy_bundle_not_found",
    async (missing) => {
      const store = new InMemoryHubStore(createDemoDataset());
      for (const run of [
        () => policyCommand(store, "policy-bundle-set-status", { bundleId: missing, status: "active" }),
        () => policyCommand(store, "policy-rule-upsert", {
          ruleKey: "missing.bundle",
          bundleId: missing,
          cedarPolicy: "forbid(principal, action, resource);"
        })
      ]) {
        const thrown = await run().then(() => undefined, (error: unknown) => error);
        expect(asCliProblem(thrown)).toMatchObject({
          code: "policy_bundle_not_found",
          bundleId: missing,
          retryable: false
        });
      }
    }
  );

  it("rejects a viewer before writing policy state or receipts", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = {
      bundles: store.snapshot().policyBundles.length,
      rules: store.snapshot().policyRules.length,
      receipts: store.snapshot().receipts.length
    };

    await expect(policyCommand(store, "policy-rule-upsert", {
      ruleKey: "viewer.deny",
      cedarPolicy: "forbid(principal, action, resource);"
    }, "agent_readonly")).rejects.toThrow(/workspace owner or admin/);
    expect({
      bundles: store.snapshot().policyBundles.length,
      rules: store.snapshot().policyRules.length,
      receipts: store.snapshot().receipts.length
    }).toEqual(before);
  });
});
