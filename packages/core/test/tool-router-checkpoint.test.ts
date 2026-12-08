import { describe, expect, it, vi } from "vitest";
import {
  CHECKPOINT_BLOCK_CALLER_MESSAGES,
  blockCheckpoint,
  checkpointPayload,
  persistAutoCheckpoint,
  requiresDestructiveCheckpoint
} from "../src/tool-router/checkpoint.js";
import type {
  HubStore,
  ToolCallReceipt,
  ToolEnrichmentFacet,
  ToolInvocationEnrichment,
  VersionedResourceKind
} from "../src/index.js";
import type { ToolInvocationInput } from "../src/tool-router/types.js";

const FACETS: ToolEnrichmentFacet[] = [
  "skill",
  "context",
  "prewarm",
  "checkpoint",
  "pattern",
  "approver",
  "tone",
  "provenance"
];

function enrichment(input: {
  checkpointStatus?: ToolInvocationEnrichment["components"]["checkpoint"]["status"];
  checkpointReason?: string;
  checkpointData?: unknown;
} = {}): ToolInvocationEnrichment {
  const components = Object.fromEntries(
    FACETS.map((facet) => [
      facet,
      {
        facet,
        status: facet === "checkpoint" ? input.checkpointStatus ?? "ready" : "skipped",
        reason: facet === "checkpoint" ? input.checkpointReason ?? "ready" : "not requested",
        ...(facet === "checkpoint" ? { data: input.checkpointData } : {})
      }
    ])
  ) as ToolInvocationEnrichment["components"];
  return {
    status: "ready",
    mode: "standard",
    requested: true,
    traceId: "trace_checkpoint_test",
    budget: {
      mode: "standard",
      softLatencyMs: 1_000,
      hardLatencyMs: 2_000,
      contextTokenBudget: 1_000,
      maxPrewarmTools: 0,
      paidPrewarmBudget: 0,
      allowPaidPrewarm: false
    },
    budgetReport: {
      softLatencyMs: 1_000,
      hardLatencyMs: 2_000,
      elapsedMs: 10,
      softExceeded: false,
      hardExceeded: false
    },
    cache: { key: "cache_key", resourceVersionHead: "head" },
    omissions: [],
    components,
    trace: {
      startedAt: "2026-07-05T02:17:00.000Z",
      completedAt: "2026-07-05T02:17:00.010Z",
      steps: []
    }
  };
}

function invocation(store: ToolInvocationInput["store"], enrichmentRequest: ToolInvocationInput["enrichment"] = undefined): ToolInvocationInput {
  return {
    store,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    toolName: "sandbox.run_migration",
    enrichment: enrichmentRequest
  };
}

function checkpointStore() {
  return {
    snapshot: () => ({ resourceVersions: [] }),
    createFeatureCheckpoint: vi.fn((input: {
      workspaceId: string;
      projectId?: string;
      actorId: string;
      name: string;
      resourceKinds?: VersionedResourceKind[];
    }) => {
      expect(input).toMatchObject({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        name: "before destructive call",
        resourceKinds: ["memory"]
      });
      return {
        checkpoint: { id: "checkpoint_before_destructive_call" },
        receipt: { id: "receipt_checkpoint_before_destructive_call" } as ToolCallReceipt
      };
    })
  } as unknown as HubStore & {
    createFeatureCheckpoint: ReturnType<typeof vi.fn>;
  };
}

describe("tool-router checkpoint helpers", () => {
  it("extracts checkpoint payloads only from object component data", () => {
    expect(checkpointPayload(enrichment({ checkpointData: { name: "cp", resourceKinds: ["memory"] } }))).toEqual({
      name: "cp",
      resourceKinds: ["memory"]
    });
    expect(checkpointPayload(enrichment({ checkpointData: undefined }))).toBeUndefined();
    expect(checkpointPayload(enrichment({ checkpointData: null }))).toBeUndefined();
    expect(checkpointPayload(enrichment({ checkpointData: "not-object" }))).toBeUndefined();
  });

  it("requires checkpoints for destructive risk or explicit destructive-chain enrichment", () => {
    expect(requiresDestructiveCheckpoint(invocation({} as ToolInvocationInput["store"], false), "write")).toBe(false);
    expect(requiresDestructiveCheckpoint(invocation({} as ToolInvocationInput["store"], false), "destructive")).toBe(true);
    expect(
      requiresDestructiveCheckpoint(
        invocation({} as ToolInvocationInput["store"], { destructiveChain: true }),
        "write"
      )
    ).toBe(true);
  });

  it("blocks checkpoint enrichment fail-closed with a durable omission", () => {
    const value = enrichment({ checkpointData: { name: "cp" } });

    expect(blockCheckpoint(value, "checkpoint provider failed", "provider_error")).toBe(
      "the required checkpoint could not be created."
    );

    expect(value.status).toBe("blocked");
    expect(value.components.checkpoint.status).toBe("blocked");
    expect(value.components.checkpoint.reason).toBe(
      "Destructive checkpoint failed: the required checkpoint could not be created."
    );
    expect(value.omissions).toEqual([
      {
        facet: "checkpoint",
        code: "provider_error",
        message: "checkpoint provider failed",
        failOpen: false
      }
    ]);
  });

  it.each([
    ["provider_error", "the required checkpoint could not be created."],
    ["not_applicable", "a checkpoint was required but none was available."],
    [undefined, "a checkpoint was required but none was available."]
  ] as const)("gives the caller only the fixed sentence for code %s, whatever the detail says", (code, sentence) => {
    const secret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
    for (const detail of ["", "plain provider text", `key ${secret} at /Users/operator/.serai/agent.codex.json`, "x".repeat(5_000)]) {
      const value = enrichment({ checkpointData: { name: "cp" } });
      const returned = code === undefined ? blockCheckpoint(value, detail) : blockCheckpoint(value, detail, code);

      expect(returned).toBe(sentence);
      expect(returned).toBe(CHECKPOINT_BLOCK_CALLER_MESSAGES[code ?? "not_applicable"]);
      expect(value.components.checkpoint.reason).toBe(`Destructive checkpoint failed: ${sentence}`);
      expect(value.omissions).toHaveLength(1);
      expect(value.omissions[0]).toMatchObject({ facet: "checkpoint", code: code ?? "not_applicable", failOpen: false });
      // The detail survives only on the omission, redacted and capped.
      expect(value.omissions[0]!.message.length).toBeLessThanOrEqual(400);
      expect(JSON.stringify(value)).not.toContain("FAKE_TEST_TOKEN");
      expect(JSON.stringify(value)).not.toContain("/Users/operator");
      if (detail === "plain provider text") expect(value.omissions[0]!.message).toBe(detail);
    }
  });

  it("persists required checkpoints and stamps checkpoint identifiers into the enrichment payload", () => {
    const store = checkpointStore();
    const value = enrichment({
      checkpointData: {
        name: "before destructive call",
        resourceKinds: ["memory"]
      }
    });

    expect(persistAutoCheckpoint(invocation(store), value, true)).toBeUndefined();

    expect(store.createFeatureCheckpoint).toHaveBeenCalledTimes(1);
    expect(value.components.checkpoint.data).toEqual({
      name: "before destructive call",
      resourceKinds: ["memory"],
      checkpointId: "checkpoint_before_destructive_call",
      checkpointReceiptId: "receipt_checkpoint_before_destructive_call"
    });
  });

  it("blocks required checkpoints when the facet is not ready, lacks a name, or persistence fails", () => {
    const skipped = enrichment({ checkpointStatus: "skipped", checkpointReason: "provider declined" });
    expect(persistAutoCheckpoint(invocation({} as ToolInvocationInput["store"]), skipped, true)).toBe(
      "checkpoint facet was skipped."
    );
    expect(skipped.status).toBe("blocked");
    expect(skipped.components.checkpoint.reason).toBe("Destructive checkpoint failed: checkpoint facet was skipped.");
    expect(skipped.omissions[0]?.message).toMatch(/checkpoint facet was skipped: provider declined/);
    expect(skipped.omissions[0]?.code).toBe("not_applicable");

    const missingName = enrichment({ checkpointData: { resourceKinds: ["memory"] } });
    expect(persistAutoCheckpoint(invocation({} as ToolInvocationInput["store"]), missingName, true)).toBe(
      "checkpoint payload did not include a checkpoint name"
    );
    expect(missingName.omissions[0]?.message).toBe("checkpoint payload did not include a checkpoint name");
    expect(missingName.omissions[0]?.code).toBe("not_applicable");

    const providerFailure = enrichment({ checkpointData: { name: "before destructive call" } });
    const noCheckpointStore = { snapshot: () => ({}) } as ToolInvocationInput["store"];
    expect(persistAutoCheckpoint(invocation(noCheckpointStore), providerFailure, true)).toBe(
      "the required checkpoint could not be created."
    );
    expect(providerFailure.omissions[0]?.message).toBe("Store does not support checkpoint creation.");
    expect(providerFailure.omissions[0]?.code).toBe("provider_error");
    expect(providerFailure.components.checkpoint.reason).toBe(
      "Destructive checkpoint failed: the required checkpoint could not be created."
    );
  });

  it.each([
    ["cached", "checkpoint facet was cached."],
    ["skipped", "checkpoint facet was skipped."],
    ["omitted", "checkpoint facet was omitted."],
    ["blocked", "checkpoint facet was blocked."],
    ["status\nwith provider text", "checkpoint facet was not ready."]
  ])("names only the facet status %j when the facet is not ready, never the facet's own reason", (status, sentence) => {
    const secret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
    const value = enrichment({
      checkpointStatus: status as "skipped",
      checkpointReason: `Destructive checkpoint failed: provider said ${secret}`
    });

    expect(persistAutoCheckpoint(invocation({} as ToolInvocationInput["store"]), value, true)).toBe(sentence);
    expect(value.components.checkpoint.reason).toBe(`Destructive checkpoint failed: ${sentence}`);
    expect(value.omissions[0]?.message).toContain("provider said");
    expect(JSON.stringify(value)).not.toContain("FAKE_TEST_TOKEN");
  });

  it("does nothing when a checkpoint is not required", () => {
    const value = enrichment({ checkpointStatus: "ready", checkpointData: { name: "not used" } });

    expect(persistAutoCheckpoint(invocation({} as ToolInvocationInput["store"]), value, false)).toBeUndefined();

    expect(value.status).toBe("ready");
    expect(value.omissions).toEqual([]);
    expect(value.components.checkpoint.data).toEqual({ name: "not used" });
  });
});
