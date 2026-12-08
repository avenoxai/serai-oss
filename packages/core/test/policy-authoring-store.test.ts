import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  authoredBundleRecord,
  authoredRuleRecord,
  createEmptyDataset,
  JsonlHubStore
} from "../src/index.js";
import { mapPolicyBundleRow, mapPolicyRuleRow } from "../src/supabase/row-mappers.js";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("authored policy store hydration", () => {
  it("maps policy_bundles and policy_rules rows into runtime records", () => {
    expect(mapPolicyBundleRow({
      id: "bundle-1",
      workspace_id: "workspace-1",
      project_id: null,
      scope: "global",
      bundle_key: "workspace-policy",
      name: "Workspace policy",
      version: "v1",
      namespace: "Vegrun",
      status: "active",
      cedar_schema: { version: 1 },
      source_receipt_id: "receipt-1",
      created_by: "actor-1",
      created_at: "2026-07-18T00:00:00.000Z",
      updated_at: "2026-07-18T00:01:00.000Z"
    })).toMatchObject({
      id: "bundle-1",
      workspaceId: "workspace-1",
      scope: "global",
      bundleKey: "workspace-policy",
      status: "active",
      cedarSchema: { version: 1 }
    });

    expect(mapPolicyRuleRow({
      id: "rule-1",
      workspace_id: "workspace-1",
      project_id: "project-1",
      scope: "project",
      bundle_id: "bundle-1",
      rule_key: "authored.rule",
      effect: "forbid",
      resource_kind: "Tool",
      action_family: "execute",
      cedar_policy: "forbid(principal, action, resource);",
      metadata: { ticket: "POL-1" },
      created_at: "2026-07-18T00:00:00.000Z"
    })).toMatchObject({
      id: "rule-1",
      workspaceId: "workspace-1",
      projectId: "project-1",
      scope: "project",
      bundleId: "bundle-1",
      ruleKey: "authored.rule",
      effect: "forbid"
    });
  });

  it("replays bundle, rule, and status mutations through the JSONL store", () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-policy-jsonl-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "store.jsonl");
    const writer = new JsonlHubStore(createEmptyDataset(), path);
    const bundle = writer.appendPolicyBundle(authoredBundleRecord({
      id: "bundle-jsonl",
      workspaceId: "workspace-jsonl",
      bundleKey: "jsonl-policy",
      status: "draft"
    }));
    writer.upsertPolicyRule(authoredRuleRecord({
      id: "rule-jsonl",
      workspaceId: "workspace-jsonl",
      bundleId: bundle.id,
      ruleKey: "authored.jsonl.deny",
      effect: "forbid",
      cedarPolicy: "forbid(principal, action, resource);"
    }));
    writer.setPolicyBundleStatus({
      workspaceId: "workspace-jsonl",
      bundleId: bundle.id,
      status: "active",
      updatedAt: "2026-07-18T01:00:00.000Z"
    });

    const reopened = new JsonlHubStore(createEmptyDataset(), path).snapshot();
    expect(reopened.policyBundles).toHaveLength(1);
    expect(reopened.policyBundles[0]).toMatchObject({ id: bundle.id, status: "active" });
    expect(reopened.policyRules).toHaveLength(1);
    expect(reopened.policyRules[0]).toMatchObject({ id: "rule-jsonl", bundleId: bundle.id });
  });
});
