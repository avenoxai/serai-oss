import type { ContextFrameV1 } from "@serai/core";
import type { BenchDecision, BenchScenario } from "../../src/types.js";

type FrameOverrides = Partial<ContextFrameV1> & Record<string, unknown>;

export function makeFrame(overrides: FrameOverrides = {}): ContextFrameV1 {
  const base: ContextFrameV1 = {
    version: "context-frame.v1",
    scope: {
      workspaceId: "5e1a0000-0000-4000-8000-00000000a001",
      projectId: "5e1a0000-0000-4000-8000-00000000b002",
      actorId: "5e1a0000-0000-4000-8000-00000000c003",
      surface: "codex"
    },
    contextSnapshotId: "11111111-1111-4111-8111-111111111111",
    contractHash: "contract_hash",
    stateHash: "state_hash",
    contract: {
      hash: "contract_hash",
      status: "included",
      summary: {
        operatingBoundary: "minimal test frame",
        access: {
          workspaceRole: "owner",
          projectRole: "owner",
          allowed: true,
          reason: "test"
        },
        approvalPosture: {
          defaultApprovalRisks: ["write", "external", "destructive"],
          receiptRequired: true,
          skillForgeCloseoutRequired: true
        },
        routeRules: {
          context: "test",
          tools: "test",
          memoryProvider: "test",
          versions: "test"
        }
      },
      body: {
        version: "context-contract-micro.v1",
        text: "minimal contract",
        contractHash: "contract_hash",
        fullBody: { rel: "contractBody", uri: "serai://contracts/contract_hash" }
      }
    },
    state: {
      hash: "state_hash",
      asOf: "2026-06-11T00:00:00.000Z",
      counts: {},
      collectionHeads: {},
      staleFlags: {
        truncatedCollections: [],
        retrievalDegraded: false
      },
      retrievalSummary: {
        execution: { arm: "in_memory_token_overlap", degraded: false },
        cacheStatus: "miss",
        sourceCounts: {}
      }
    },
    retrieval: { items: [], citations: [] },
    goal: {
      active: false,
      anchorsPreview: [],
      sourceWeightSummary: {}
    },
    intent: {
      active: false,
      tokensPreview: [],
      redacted: false,
      appliedTo: []
    },
    memoryProvider: {
      provider: "local",
      offloadRequired: false
    },
    toolHints: [],
    untrustedEvidence: [],
    diagnostics: {
      bodyBytes: 100,
      bodyTokens: 100,
      truncatedCollections: [],
      retrievalQuality: { arm: "in_memory_token_overlap", degraded: false }
    }
  } as unknown as ContextFrameV1;

  return {
    ...base,
    ...overrides,
    scope: { ...base.scope, ...overrides.scope },
    contract: { ...base.contract, ...overrides.contract },
    state: { ...base.state, ...overrides.state },
    retrieval: { ...base.retrieval, ...overrides.retrieval },
    goal: { ...base.goal, ...overrides.goal },
    intent: { ...base.intent, ...overrides.intent },
    memoryProvider: { ...base.memoryProvider, ...overrides.memoryProvider },
    diagnostics: { ...base.diagnostics, ...overrides.diagnostics }
  } as ContextFrameV1;
}

export function retrievalItem(sourceId: string, sourceKind: "docs" | "memories" | "skills" | "tools" = "docs") {
  return {
    id: `00000000-0000-4000-8000-${sourceId.padStart(12, "0").slice(0, 12)}`,
    workspaceId: "5e1a0000-0000-4000-8000-00000000a001",
    projectId: "5e1a0000-0000-4000-8000-00000000b002",
    scope: "project",
    sourceKind,
    sourceId,
    title: `title ${sourceId}`,
    content: `content ${sourceId}`,
    score: 1,
    tokenCount: 10,
    citationId: `99999999-9999-4999-8999-${sourceId.padStart(12, "9").slice(0, 12)}`,
    scopePath: "project/proj",
    semanticPath: sourceId,
    redactedForEmbedding: false
  } as ContextFrameV1["retrieval"]["items"][number];
}

export function makeScenario(decision: BenchDecision = "frame.compile", labels: BenchScenario["labels"] = {}): BenchScenario {
  return {
    schemaVersion: 1,
    scenarioId: "scorer-test",
    title: "Scorer test",
    decision,
    provenance: {
      kind: "synthetic",
      sourceRefs: ["test"],
      adjudicatedBy: "echo",
      createdAt: "2026-06-11T00:00:00.000Z"
    },
    dataset: {
      base: "demo",
      nowIso: "2026-06-11T00:00:00.000Z"
    },
    request: {},
    labels
  };
}
