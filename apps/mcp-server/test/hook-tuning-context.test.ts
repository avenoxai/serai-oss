import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  BENCH_TRACE_TUNING_NOT_CONSUMED,
  createDemoDataset,
  createReceipt,
  InMemoryHubStore,
  resolvedTuningSnapshotIdentity,
  resolveWorkspaceTuning,
  type HubDataset
} from "@serai/core";
import { toolLoader } from "../src/server-context.js";
import { registerContextTools } from "../src/tools/context.js";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "mcp" as const
};

class CountingStore extends InMemoryHubStore {
  tuningReads = 0;
  flushes = 0;

  override async getActiveWorkspaceTuningOverride(workspaceId: string) {
    this.tuningReads += 1;
    return super.getActiveWorkspaceTuningOverride(workspaceId);
  }

  async flush() {
    this.flushes += 1;
  }
}

async function candidateStore(prepare?: (dataset: HubDataset) => void) {
  const dataset = createDemoDataset();
  prepare?.(dataset);
  const store = new CountingStore(dataset);
  const proposal = await store.proposeWorkspaceTuningOverride({
    ...scope,
    values: { "retrieval.lowBudgetMaxItems": 1 },
    reason: "MCP owned tuning fixture"
  });
  store.decideApproval({
    ...scope,
    approvalId: proposal.approval.id,
    decision: "approved",
    decidedBy: "user_avenox",
    ownerOverride: true
  });
  await store.activateWorkspaceTuningOverride({
    ...scope,
    revisionId: proposal.override.id,
    approvalId: proposal.approval.id
  });
  const expected = await resolveWorkspaceTuning(store, scope.workspaceId);
  store.tuningReads = 0;
  return { store, expected };
}

function parse(response: { content: Array<{ text: string }> }) {
  return JSON.parse(response.content[0]!.text) as Record<string, unknown>;
}

registerContextTools();

beforeEach(() => {
  vi.stubEnv("SERAI_ALLOW_UNAUTHENTICATED_HUB", "1");
  vi.stubEnv("SERAI_HUB_TOKEN", "");
  vi.stubEnv("SERAI_BENCH_TRACE", "1");
});

afterEach(() => vi.unstubAllEnvs());

describe("MCP hook execution context", () => {
  it("uses one owned tuning snapshot and persists precedent artifacts before their trace", async () => {
    const { store, expected } = await candidateStore((dataset) => {
      dataset.receipts.push(createReceipt({
        id: "receipt_mcp_prior_failure",
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        toolName: "github.push_branch",
        riskLevel: "write",
        status: "failed",
        input: {}
      }));
    });
    const entry = toolLoader.getEntry("hub_hook_event")!;
    const input = {
      ...scope,
      sessionId: "sess_mcp_owned_tuning",
      eventName: "PreToolUse",
      toolName: "github.push_branch",
      toolInput: { repo: "owner/repo", branch: "review" }
    };
    const response = await entry.handler(input, { dataset: store.snapshot(), store, scopedInput: input });

    expect(parse(response)).toMatchObject({ originalDecision: "needs_approval" });
    expect(store.tuningReads).toBe(1);
    expect(store.flushes).toBe(1);
    const event = store.snapshot().hookEvents.find((item) => item.sessionId === input.sessionId);
    const retrievalId = event?.metadata?.failurePrecedentRetrievalReceiptId;
    const retrieval = store.snapshot().retrievalReceipts.find((item) => item.id === retrievalId);
    expect(retrieval?.metadata?.consumedTuning).toEqual(resolvedTuningSnapshotIdentity(expected));
    const traces = await store.listBenchTraces({ workspaceId: scope.workspaceId, projectId: scope.projectId });
    const trace = traces.find((item) =>
      item.payload.kind === "retrieval.rank" && item.payload.retrievalReceiptId === retrievalId
    );
    expect(trace?.inputsRef.tuningContentHash).toBe(resolvedTuningSnapshotIdentity(expected).contentHash);
  });

  it("keeps a successful PostToolUse as a genuine zero-read path", async () => {
    const { store } = await candidateStore();
    const entry = toolLoader.getEntry("hub_hook_event")!;
    const input = {
      ...scope,
      sessionId: "sess_mcp_zero_read",
      eventName: "PostToolUse",
      toolName: "github.push_branch",
      toolOutput: { ok: true }
    };
    await entry.handler(input, { dataset: store.snapshot(), store, scopedInput: input });

    expect(store.tuningReads).toBe(0);
    const traces = await store.listBenchTraces({ workspaceId: scope.workspaceId, projectId: scope.projectId });
    expect(traces.some((trace) => trace.decisionKind === "retrieval.rank")).toBe(false);
    expect(traces.filter((trace) => trace.decisionKind === "hook.decision")).toEqual([
      expect.objectContaining({ tuningVersion: BENCH_TRACE_TUNING_NOT_CONSUMED })
    ]);
  });

  it.each([
    {
      label: "first failed PostToolUse",
      eventName: "PostToolUse",
      extra: { toolName: "github.push_branch", toolOutput: { ok: false, exitCode: 1 } }
    },
    { label: "review-off PreCompact", eventName: "PreCompact", extra: {} },
    {
      label: "SubagentStart",
      eventName: "SubagentStart",
      extra: { fanOutGroupId: "fanout_mcp_not_consumed", subagentSessionId: "subagent_mcp_start" }
    },
    {
      label: "SubagentStop",
      eventName: "SubagentStop",
      extra: { fanOutGroupId: "fanout_mcp_not_consumed", subagentSessionId: "subagent_mcp_stop" }
    }
  ] as const)("uses truthful not-consumed provenance for $label", async ({ eventName, extra }) => {
    const { store } = await candidateStore((dataset) => {
      if (eventName === "PreCompact") {
        for (const profile of dataset.harnessProfiles) profile.rules.skillReviewMode = "off";
      }
    });
    const entry = toolLoader.getEntry("hub_hook_event")!;
    const input = {
      ...scope,
      sessionId: `sess_mcp_not_consumed_${eventName}`,
      eventName,
      ...extra
    };

    await entry.handler(input, { dataset: store.snapshot(), store, scopedInput: input });

    expect(store.tuningReads).toBe(0);
    const traces = await store.listBenchTraces({ workspaceId: scope.workspaceId, projectId: scope.projectId });
    expect(traces.some((trace) => trace.decisionKind === "retrieval.rank")).toBe(false);
    expect(traces.filter((trace) => trace.decisionKind === "hook.decision")).toEqual([
      expect.objectContaining({ tuningVersion: BENCH_TRACE_TUNING_NOT_CONSUMED })
    ]);
  });
});
