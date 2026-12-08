import assert from "node:assert/strict";
import test from "node:test";

import {
  applyToolCatalogReconcile,
  buildCanonicalNativeToolCatalog,
  createDemoDataset,
  InMemoryHubStore,
  planToolCatalogReconcile
} from "../packages/core/src/index.js";
import {
  hydrateCatalog,
  TOOL_CATALOG_RECONCILE_REFRESH_SECTIONS
} from "./reconcile-native-tool-catalog.ts";

const scope = {
  workspaceId: "ws_wrapper_recovery",
  projectId: "proj_wrapper_recovery"
};
const actorId = "agent_wrapper_recovery";

function fixtureDataset(tools) {
  return { ...createDemoDataset(), tools };
}

test("wrapper hydration makes a fresh process recover post-CAS audit artifacts exactly once", async () => {
  const canonical = buildCanonicalNativeToolCatalog(scope);
  const missingName = "hub.evaluate_skill_forge";
  const crashedBacking = new InMemoryHubStore(fixtureDataset(
    canonical.filter((tool) => tool.name !== missingName)
  ));
  const reviewed = planToolCatalogReconcile({ ...scope, dataset: crashedBacking.snapshot() });
  let crashFlushCount = 0;
  let durable = structuredClone(crashedBacking.snapshot());
  const crashedStore = {
    snapshot: () => crashedBacking.snapshot(),
    appendReceipt: (receipt) => crashedBacking.appendReceipt(receipt),
    appendResourceVersion: (version) => crashedBacking.appendResourceVersion(version),
    appendTool: (tool) => crashedBacking.appendTool(tool),
    flush: async () => {
      crashFlushCount += 1;
      if (crashFlushCount === 2) throw new Error("wrapper restart fixture fault");
      durable = structuredClone(crashedBacking.snapshot());
    },
    compareAndApplyToolCatalogReconcile: async ({ changes }) => {
      const committed = changes.map((change) => crashedBacking.appendTool(change.after));
      durable = structuredClone(crashedBacking.snapshot());
      return committed;
    }
  };

  await assert.rejects(
    applyToolCatalogReconcile(crashedStore, {
      ...scope,
      actorId,
      expectedPlanHash: reviewed.planHash,
      plan: reviewed
    }),
    /wrapper restart fixture fault/u
  );
  assert.equal(durable.tools.some((tool) => tool.name === missingName), true);
  assert.deepEqual(
    durable.receipts.filter((receipt) => receipt.metadata?.operation === "tool_catalog_reconcile")
      .map((receipt) => receipt.status),
    ["planned"]
  );

  let active = new InMemoryHubStore({
    ...createDemoDataset(),
    tools: [],
    receipts: [],
    resourceVersions: []
  });
  const refreshCalls = [];
  let restartCasCalls = 0;
  const restartedStore = {
    snapshot: () => active.snapshot(),
    appendReceipt: (receipt) => active.appendReceipt(receipt),
    appendResourceVersion: (version) => active.appendResourceVersion(version),
    appendTool: (tool) => active.appendTool(tool),
    flush: async () => {
      durable = structuredClone(active.snapshot());
    },
    refresh: async (_refreshScope, options) => {
      refreshCalls.push(structuredClone(options));
      const sections = new Set(options.sections);
      active = new InMemoryHubStore({
        ...createDemoDataset(),
        tools: sections.has("capabilities") ? structuredClone(durable.tools) : [],
        receipts: sections.has("receipts") ? structuredClone(durable.receipts) : [],
        resourceVersions: sections.has("versionLedger")
          ? structuredClone(durable.resourceVersions)
          : []
      });
      return active.snapshot();
    },
    compareAndApplyToolCatalogReconcile: async () => {
      restartCasCalls += 1;
      throw new Error("wrapper recovery must not replay CAS");
    }
  };

  await hydrateCatalog(restartedStore, scope.workspaceId, scope.projectId);
  assert.deepEqual(refreshCalls[0], {
    sections: [...TOOL_CATALOG_RECONCILE_REFRESH_SECTIONS],
    requiredSections: [...TOOL_CATALOG_RECONCILE_REFRESH_SECTIONS],
    degradeOnError: false
  });
  const postCommitPlan = planToolCatalogReconcile({ ...scope, dataset: restartedStore.snapshot() });
  assert.equal(postCommitPlan.hasDrift, false);
  const recovered = await applyToolCatalogReconcile(restartedStore, {
    ...scope,
    actorId,
    expectedPlanHash: postCommitPlan.planHash,
    plan: postCommitPlan
  });
  assert.equal(restartCasCalls, 0);
  assert.equal(recovered.status, "executed");
  assert.equal(recovered.versions.length, 1);
  assert.equal(recovered.receipt?.status, "executed");
  assert.deepEqual(
    durable.receipts.filter((receipt) => receipt.metadata?.operation === "tool_catalog_reconcile")
      .map((receipt) => receipt.status),
    ["planned", "executed"]
  );

  const settledCounts = {
    receipts: durable.receipts.length,
    versions: durable.resourceVersions.length
  };
  await hydrateCatalog(restartedStore, scope.workspaceId, scope.projectId);
  const settledPlan = planToolCatalogReconcile({ ...scope, dataset: restartedStore.snapshot() });
  const settled = await applyToolCatalogReconcile(restartedStore, {
    ...scope,
    actorId,
    expectedPlanHash: settledPlan.planHash,
    plan: settledPlan
  });
  assert.equal(settled.status, "noop");
  assert.deepEqual(
    { receipts: durable.receipts.length, versions: durable.resourceVersions.length },
    settledCounts
  );
});
