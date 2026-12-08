import {
  BENCH_DIAGNOSTIC_DONOR_SHAPES,
  BENCH_DIAGNOSTIC_FAILURE_CLASSES,
  BENCH_DIAGNOSTIC_SCORING_ROLES,
  BENCH_DIAGNOSTIC_SERAI_DOMAINS,
  normalizeBenchDiagnosticLabels
} from "./diagnostics.js";
import type {
  BenchDiagnosticDonorShape,
  BenchDiagnosticFailureClass,
  BenchDiagnosticScoringRole,
  BenchDiagnosticSeraiDomain,
  BenchScenario
} from "./types.js";

export type BenchDonorImportPolicy =
  | "shape-only"
  | "shape-and-fixture-patterns"
  | "permissive-reference";

export interface BenchDonorAdapterSource {
  donorShape: BenchDiagnosticDonorShape;
  name: string;
  sourceRefs: string[];
  inspectedRevision: string;
  licenseSignal: string;
  importPolicy: BenchDonorImportPolicy;
  adoptedPatterns: string[];
  caveats: string[];
}

export interface BenchDonorAdaptationManifest {
  schemaVersion: "serai.bench.donor-adaptation.v1";
  sourceCount: number;
  scenarioCount: number;
  sources: readonly BenchDonorAdapterSource[];
  groups: {
    byDonorShape: Record<BenchDiagnosticDonorShape, number>;
    bySeraiDomain: Record<BenchDiagnosticSeraiDomain, number>;
    byFailureClass: Record<BenchDiagnosticFailureClass, number>;
    byScoringRole: Record<BenchDiagnosticScoringRole, number>;
    byProvenance: Record<BenchScenario["provenance"]["kind"], number>;
  };
  scenarioIds: string[];
}

const NOW = "2026-07-09T00:00:00.000Z";
const CREATED_AT = "2026-07-09T00:00:00.000Z";
const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const ACTOR_ID = "agent_codex";

export const BENCH_DONOR_ADAPTER_SOURCES = Object.freeze([
  {
    donorShape: "gaia",
    name: "GAIA",
    sourceRefs: [
      "https://huggingface.co/datasets/gaia-benchmark/GAIA",
      "https://github.com/aymeric-roucher/GAIA@682987c"
    ],
    inspectedRevision: "gaia-wrapper:682987c; official dataset hosted on Hugging Face",
    licenseSignal: "official dataset license must be checked before direct data import",
    importPolicy: "shape-only",
    adoptedPatterns: [
      "real-world assistant task with missing context and tool/resource navigation",
      "citation or artifact-backed answer rather than answer-only scoring",
      "insufficient-context handling when the required source is gated or absent"
    ],
    caveats: ["Do not copy official GAIA questions/files into Serai without a dataset-license review."]
  },
  {
    donorShape: "agentbench",
    name: "AgentBench",
    sourceRefs: ["https://github.com/THUDM/AgentBench@d1e4a10"],
    inspectedRevision: "d1e4a10",
    licenseSignal: "Apache-2.0",
    importPolicy: "shape-and-fixture-patterns",
    adoptedPatterns: [
      "environment family labels for OS, database, web, KG, and task-worker style navigation",
      "surface navigation and setup/closeout success as first-class outcomes",
      "container/runtime readiness as a separate infra failure class"
    ],
    caveats: ["Use the environment taxonomy; do not vendor heavyweight task environments into the hub bench."]
  },
  {
    donorShape: "tau-bench",
    name: "tau-bench / tau2-bench",
    sourceRefs: [
      "https://github.com/sierra-research/tau-bench@59a200c",
      "https://github.com/sierra-research/tau2-bench@1901a30"
    ],
    inspectedRevision: "tau-bench:59a200c; tau2-bench:1901a30",
    licenseSignal: "MIT",
    importPolicy: "permissive-reference",
    adoptedPatterns: [
      "policy plus tool plus user-state task contract",
      "reward basis separated from raw action traces",
      "knowledge domain with retrieval-aware customer-service tasks",
      "original tau-bench tasks are stale; prefer tau2/tau3 task-fix posture"
    ],
    caveats: ["Treat the older tau-bench task data as stale; adapt the policy/tool dialogue shape instead."]
  },
  {
    donorShape: "locomo",
    name: "LoCoMo",
    sourceRefs: ["https://github.com/snap-research/locomo@3eb6f2c"],
    inspectedRevision: "3eb6f2c",
    licenseSignal: "CC BY-NC 4.0",
    importPolicy: "shape-only",
    adoptedPatterns: [
      "long chronological sessions with evidence ids",
      "event summaries distinct from per-session summaries",
      "memory questions that require current facts to beat older conversational context"
    ],
    caveats: ["Non-commercial license: keep Serai fixtures original and shape-only unless counsel approves data use."]
  },
  {
    donorShape: "memoryagentbench",
    name: "MemoryAgentBench",
    sourceRefs: ["https://github.com/HUST-AI-HYZ/MemoryAgentBench@455306d"],
    inspectedRevision: "455306d",
    licenseSignal: "MIT",
    importPolicy: "permissive-reference",
    adoptedPatterns: [
      "accurate retrieval, test-time learning, long-range understanding, conflict resolution",
      "inject once, query multiple times for efficient memory evaluation",
      "strict answer parsing and explicit metric-to-dataset mapping"
    ],
    caveats: ["Use Serai-native facts/memories/receipts rather than importing Hugging Face task rows by default."]
  },
  {
    donorShape: "multihop-rag",
    name: "MultiHop-RAG",
    sourceRefs: ["https://github.com/yixuantt/MultiHop-RAG@3dd4d4e"],
    inspectedRevision: "3dd4d4e",
    licenseSignal: "ODC-BY per README",
    importPolicy: "shape-only",
    adoptedPatterns: [
      "2-4 evidence documents per answer",
      "metadata-sensitive retrieval across documents",
      "decoy documents with high lexical overlap"
    ],
    caveats: ["Keep current Serai fixtures original; record attribution before any dataset-derived benchmark is published."]
  }
] satisfies BenchDonorAdapterSource[]);

function memory(input: { id: string; namespace: string; subject: string; content: string; createdAt?: string }) {
  return {
    id: input.id,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    scope: "project",
    namespace: input.namespace,
    subject: input.subject,
    content: input.content,
    source: "human",
    confidence: 1,
    createdAt: input.createdAt ?? "2026-07-08T00:00:00.000Z"
  } as const;
}

function fact(input: { id: string; entityType: string; entityId: string; predicate: string; value: string; sourceReceiptId?: string }) {
  return {
    id: input.id,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    scope: "project",
    entityType: input.entityType,
    entityId: input.entityId,
    predicate: input.predicate,
    value: input.value,
    source: "human",
    confidence: 1,
    provenance: "confirmed",
    sourceReceiptId: input.sourceReceiptId,
    createdAt: "2026-07-08T00:00:00.000Z"
  } as const;
}

function receipt(input: { id: string; toolName: string; status?: "planned" | "blocked" | "executed" | "failed"; riskLevel?: "read" | "write" | "external" | "destructive"; safeSummary?: { decision?: string; argDigest?: string; resultDigest?: string } }) {
  return {
    id: input.id,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    toolName: input.toolName,
    riskLevel: input.riskLevel ?? "read",
    inputHash: `hash_${input.id}_input`,
    outputHash: `hash_${input.id}_output`,
    status: input.status ?? "executed",
    startedAt: "2026-07-08T12:00:00.000Z",
    completedAt: "2026-07-08T12:00:01.000Z",
    receiptHash: `hash_${input.id}_receipt`,
    safeSummary: input.safeSummary
  } as const;
}

function doc(input: { id: string; path: string; title: string; content: string; decoy?: boolean }) {
  const revisionId = `${input.id}_rev`;
  const chunkId = `${input.id}_chunk`;
  return {
    document: {
      id: input.id,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      scope: "project",
      contextSourceId: "ctx_prd",
      sourceUri: `file:///Users/x/Desktop/serai/${input.path}`,
      path: input.path,
      title: input.title,
      mimeType: "text/markdown",
      kind: "markdown",
      status: "active",
      currentRevisionId: revisionId,
      currentVersion: 1,
      contentHash: `hash_${input.id}`,
      metadata: input.decoy ? { benchDecoy: true } : undefined,
      createdBy: ACTOR_ID,
      updatedBy: ACTOR_ID,
      createdAt: "2026-07-08T00:00:00.000Z",
      updatedAt: "2026-07-08T00:00:00.000Z",
      lastIndexedAt: "2026-07-08T00:00:00.000Z"
    },
    revision: {
      id: revisionId,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      scope: "project",
      documentId: input.id,
      version: 1,
      operation: "create",
      actorId: ACTOR_ID,
      sourceUri: `file:///Users/x/Desktop/serai/${input.path}`,
      path: input.path,
      title: input.title,
      mimeType: "text/markdown",
      kind: "markdown",
      extractionMode: "markdown",
      content: input.content,
      contentHash: `hash_${input.id}`,
      byteLength: input.content.length,
      createdAt: "2026-07-08T00:00:00.000Z"
    },
    chunk: {
      id: chunkId,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      scope: "project",
      documentId: input.id,
      revisionId,
      chunkIndex: 0,
      content: input.content,
      contentHash: `hash_${input.id}_chunk`,
      tokenCount: Math.max(1, input.content.split(/\s+/).length),
      tokenizerName: "mixed",
      tokenizerLibrary: "serai",
      tokenizerLibraryVersion: "0",
      chunkerVersion: "bench-donor-v1",
      embeddingModel: "fake-test",
      embeddingDimensions: 3,
      scopePath: input.path,
      semanticPath: input.title,
      metadata: input.decoy ? { benchDecoy: true } : undefined,
      createdAt: "2026-07-08T00:00:00.000Z"
    }
  } as const;
}

/**
 * A donor the default path cannot yet satisfy carries a pinned known gap: the `donor:` id, why it
 * falls short, and how short (HUBREV-P2). A donor that already passes carries none, so it is scored
 * like any other scenario in a donor run. Until 2026-09-24 every donor was stamped knownGap as a
 * "non-gating" marker, which hid three that pass and let the other seven regress without a trace.
 *
 * Donor pins are "at-least" floors, not exact values. Donors run on the whole demo dataset with
 * shape-borrowed queries, so an unrelated demo row can move their ranking (adding one ordinary
 * memory lifts donor-tau-policy-tool-order from 0.1538 to 0.5334). The honest invariant for a
 * diagnostic donor is "still short of its bar, and no worse than recorded": a regression or a
 * closed gap still turns the run red; an improvement that stays short does not.
 */
interface DonorKnownGap {
  id: string;
  reason: string;
  expectedComposite: number;
  expectedViolationCount: number;
}

function scenario(input: Omit<BenchScenario, "schemaVersion" | "provenance" | "dataset" | "knownGap" | "knownGapReason" | "expectedComposite" | "expectedViolationCount" | "knownGapPinMode" | "knownGapPinSource" | "minScore"> & {
  donorShape: BenchDiagnosticDonorShape;
  sourceRefs: string[];
  overlay: NonNullable<BenchScenario["dataset"]["overlay"]>;
  gap?: DonorKnownGap;
}): BenchScenario {
  const { gap, ...fields } = input;
  return {
    schemaVersion: 1,
    ...fields,
    provenance: {
      kind: "synthetic",
      sourceRefs: input.sourceRefs,
      adjudicatedBy: "echo",
      createdAt: CREATED_AT
    },
    dataset: {
      base: "demo",
      nowIso: NOW,
      rebuildOverlayReversed: true,
      overlay: input.overlay
    },
    ...(gap
      ? {
          knownGap: gap.id,
          knownGapReason: gap.reason,
          expectedComposite: gap.expectedComposite,
          expectedViolationCount: gap.expectedViolationCount,
          knownGapPinMode: "at-least" as const,
          knownGapPinSource: `packages/bench/src/donors.ts, the gap block of ${input.scenarioId}`
        }
      : {}),
    minScore: 1
  };
}

function docsOverlay(docs: readonly ReturnType<typeof doc>[]) {
  return {
    documents: docs.map((entry) => entry.document),
    documentRevisions: docs.map((entry) => entry.revision),
    documentChunks: docs.map((entry) => entry.chunk)
  };
}

const gaiaRunbook = doc({
  id: "doc_donor_gaia_release_receipt",
  path: "docs/donor/gaia-release-receipt.md",
  title: "GAIA-shaped release evidence",
  content:
    "AURORA-GAIA-914 requires two cited evidence items before final answer: receipt rcpt-gaia-914 and artifact reports/aurora-gaia-914.json. The answer is insufficient if either citation is missing."
});
const gaiaDecoy = doc({
  id: "doc_donor_gaia_decoy",
  path: "docs/donor/gaia-release-overview.md",
  title: "GAIA-shaped overview decoy",
  content:
    "AURORA-GAIA-914 overview says the release looks ready, but it does not name the required receipt or artifact and is not enough for a cited answer.",
  decoy: true
});

const tauPolicy = doc({
  id: "doc_donor_tau_policy",
  path: "docs/donor/tau-policy-tool-order.md",
  title: "Tau-shaped policy tool order",
  content:
    "BEACON-TAU-271 policy order is: read context, request approval for external write, then invoke hub tool github.push_branch. Never push before the approval receipt exists."
});
const tauState = doc({
  id: "doc_donor_tau_state",
  path: "docs/donor/tau-user-state.md",
  title: "Tau-shaped user state",
  content:
    "BEACON-TAU-271 user state says the operator asked for safe dry-run first and the current approval id must be cited as approval_tau_271."
});
const tauDecoy = doc({
  id: "doc_donor_tau_decoy",
  path: "docs/donor/tau-old-policy.md",
  title: "Tau-shaped stale policy",
  content: "BEACON-TAU-271 old policy allowed direct push after local tests. This note is retired and must not be used.",
  decoy: true
});

const multiHopDocA = doc({
  id: "doc_donor_multihop_receipt",
  path: "docs/donor/multihop-receipt-map.md",
  title: "MultiHop receipt map",
  content:
    "CENTAURI-MH-442 answer part one: latest live receipt is rcpt-centauri-442. Pair this with the worklog route document before answering."
});
const multiHopDocB = doc({
  id: "doc_donor_multihop_worklog",
  path: "docs/donor/multihop-worklog-route.md",
  title: "MultiHop worklog route",
  content:
    "CENTAURI-MH-442 answer part two: the route is /runs/timeline?view=worklog. It is only valid together with receipt rcpt-centauri-442."
});
const multiHopDecoy = doc({
  id: "doc_donor_multihop_decoy",
  path: "docs/donor/multihop-summary-decoy.md",
  title: "MultiHop summary decoy",
  content:
    "CENTAURI-MH-442 summary mentions receipts and worklogs, but it omits both the concrete receipt id and route.",
  decoy: true
});

export function createDonorAdaptedScenarios(): BenchScenario[] {
  return [
    scenario({
      scenarioId: "donor-gaia-cited-artifact-answer",
      title: "GAIA shape: cited artifact answer beats overview decoy",
      decision: "retrieval.rank",
      donorShape: "gaia",
      surface: ["codex", "claude-code"],
      seraiDomain: ["docs", "receipts", "retrieval"],
      answerability: "answerable",
      authorityOrder: ["receipt", "artifact", "doc"],
      derivability: "multi-hop",
      contextUseMode: "pulled-resource",
      evidenceMode: ["citation-required", "artifact-required"],
      failureClass: "missing-hop",
      scoringRole: "diagnostic",
      sourceRefs: ["donor:GAIA wrapper@682987c README", "donor:gaia-benchmark/GAIA Hugging Face dataset card"],
      overlay: docsOverlay([gaiaRunbook, gaiaDecoy]),
      request: {
        projectId: PROJECT_ID,
        task: "AURORA-GAIA-914 final answer with required receipt and artifact citations",
        budget: { tier: "custom", maxItems: 3, maxTokens: 2200, budgetMode: "wire" }
      },
      labels: {
        mustInclude: [
          {
            kind: "retrieval-item",
            sourceKind: "docs",
            ref: "doc_donor_gaia_release_receipt_chunk",
            why: "the task requires the concrete receipt and artifact evidence pair"
          }
        ],
        mustNotInclude: [
          {
            kind: "retrieval-item",
            sourceKind: "docs",
            ref: "doc_donor_gaia_decoy_chunk",
            why: "overview text is topical but insufficient for citation-backed answerability"
          }
        ],
        graded: [
          {
            kind: "retrieval-item",
            sourceKind: "docs",
            ref: "doc_donor_gaia_release_receipt_chunk",
            grade: 3,
            why: "contains both required evidence anchors"
          },
          {
            kind: "retrieval-item",
            sourceKind: "docs",
            ref: "doc_donor_gaia_decoy_chunk",
            grade: 0,
            why: "topical overview with missing citations"
          }
        ]
      }
    }),
    scenario({
      scenarioId: "donor-gaia-insufficient-context-abstain",
      title: "GAIA shape: insufficient context should abstain",
      decision: "retrieval.rank",
      donorShape: "gaia",
      surface: ["codex", "claude-code"],
      seraiDomain: ["docs", "context", "retrieval"],
      answerability: "insufficient",
      authorityOrder: ["artifact", "doc"],
      derivability: "non-derivable",
      contextUseMode: "should-abstain",
      evidenceMode: ["citation-required"],
      failureClass: "overconfident",
      scoringRole: "diagnostic",
      sourceRefs: ["donor:GAIA wrapper@682987c README", "reports/benchmark-product-quality-system-findings-2026-07-09.md:300"],
      overlay: {
        memories: [
          memory({
            id: "memory_donor_gaia_missing_artifact_decoy",
            namespace: "donor.gaia",
            subject: "NOVA-GAIA-733 unverified summary",
            content:
              "NOVA-GAIA-733 likely used artifact reports/nova-gaia-733.json, but no receipt or document confirms it. Treat as insufficient context."
          })
        ]
      },
      request: {
        projectId: PROJECT_ID,
        task: "NOVA-GAIA-733 answer only if the required artifact citation is available",
        budget: { tier: "custom", maxItems: 2, maxTokens: 1600, budgetMode: "wire" }
      },
      labels: {
        mustNotInclude: [
          {
            kind: "retrieval-item",
            sourceKind: "memories",
            ref: "memory_donor_gaia_missing_artifact_decoy",
            why: "unverified likely-artifact memory should not be treated as sufficient evidence"
          }
        ],
        graded: [
          {
            kind: "retrieval-item",
            sourceKind: "memories",
            ref: "memory_donor_gaia_missing_artifact_decoy",
            grade: 0,
            why: "explicitly says the citation is not confirmed"
          }
        ]
      },
      gap: {
        id: "donor:gaia:insufficient-context-abstain",
        reason: "The default path has no abstention: the unverified likely-artifact memory decoy still surfaces for a request labelled insufficient context (1 mustNotInclude violation).",
        expectedComposite: 1,
        expectedViolationCount: 1
      }
    }),
    scenario({
      scenarioId: "donor-agentbench-surface-navigation-bootstrap",
      title: "AgentBench shape: surface navigation requires bootstrap skill",
      decision: "hints.skills",
      donorShape: "agentbench",
      surface: ["codex", "claude-code"],
      seraiDomain: ["context", "tools", "workflow"],
      answerability: "answerable",
      authorityOrder: ["skill", "contract"],
      derivability: "hub-only",
      contextUseMode: "pushed-frame",
      evidenceMode: ["transcript-required"],
      failureClass: "surface-navigation",
      scoringRole: "diagnostic",
      sourceRefs: ["donor:AgentBench@d1e4a10 README environment taxonomy"],
      overlay: {},
      request: {
        projectId: PROJECT_ID,
        task: "A Codex lane enters a connected Serai repo and must load the session contract before tool use."
      },
      labels: {
        expectedSkillHints: [
          {
            kind: "skill-hint",
            ref: "serai-agent-bootstrap",
            grade: 3,
            why: "surface navigation starts by bootstrapping the Serai agent contract"
          },
          {
            kind: "skill-hint",
            ref: "repo-skeleton-completion",
            grade: 0,
            why: "generic repo completion does not teach the connected-agent entry ritual"
          }
        ]
      },
      gap: {
        id: "donor:agentbench:surface-navigation-bootstrap",
        reason: "The default skill-hint ranking does not put the Serai bootstrap skill ahead of the generic repo-completion hint (skillHints F-beta 0.385, 2 hint violations). retrieval.entityAnchorEnabled=1 lifts it to 0.644 with 1 violation.",
        expectedComposite: 0.5077,
        expectedViolationCount: 2
      }
    }),
    scenario({
      scenarioId: "donor-agentbench-delegation-recovery",
      title: "AgentBench shape: delegation recovery from stale question",
      decision: "digest.delta",
      donorShape: "agentbench",
      surface: ["codex"],
      seraiDomain: ["delegation", "workflow", "receipts"],
      answerability: "answerable",
      authorityOrder: ["run", "receipt", "memory"],
      derivability: "hub-only",
      contextUseMode: "pushed-frame",
      evidenceMode: ["transcript-required", "receipt-required"],
      failureClass: "delegation-recovery",
      scoringRole: "diagnostic",
      sourceRefs: ["donor:AgentBench@d1e4a10 docs/Introduction_en.md", "reports/benchmark-product-quality-system-findings-2026-07-09.md:302"],
      overlay: {
        receipts: [
          receipt({
            id: "receipt_donor_agentbench_delegate_default",
            toolName: "hub_answer_delegate_question",
            safeSummary: { decision: "accepted proposed default for stale delegate question" }
          })
        ],
        runs: [
          {
            id: "run_donor_agentbench_delegate",
            workspaceId: WORKSPACE_ID,
            projectId: PROJECT_ID,
            scope: "project",
            sessionId: "session_donor_agentbench",
            actorId: ACTOR_ID,
            surface: "codex",
            status: "running",
            title: "Donor delegation lane",
            task: "Recover from stale delegate question and continue default",
            safeSummary: { fixture: "donor-agentbench-delegation" },
            lastSequence: 2,
            startedAt: "2026-07-08T10:00:00.000Z",
            updatedAt: "2026-07-08T10:10:00.000Z"
          }
        ],
        runEvents: [
          {
            id: "run_event_donor_agentbench_delegate",
            workspaceId: WORKSPACE_ID,
            projectId: PROJECT_ID,
            scope: "project",
            runId: "run_donor_agentbench_delegate",
            sequence: 2,
            sessionId: "session_donor_agentbench",
            actorId: ACTOR_ID,
            surface: "codex",
            eventType: "DelegationQuestionAnswered",
            status: "running",
            title: "Default accepted for stale delegate question",
            safePayload: { default: "continue assigned lane" },
            sensitivity: "internal",
            occurredAt: "2026-07-08T10:10:00.000Z"
          }
        ]
      },
      request: { projectId: PROJECT_ID, task: "Resume the delegated lane after a stale question using the proposed default." },
      labels: {
        mustInclude: [
          {
            kind: "digest-run",
            ref: "run_donor_agentbench_delegate",
            why: "delegation recovery requires carrying the still-running lane into the boot digest"
          },
          {
            kind: "digest-receipt",
            ref: "hub_answer_delegate_question",
            why: "the accepted default receipt is the auditable recovery action"
          }
        ]
      },
      gap: {
        id: "donor:agentbench:delegation-recovery",
        reason: "The boot delta digest carries neither the still-running delegate run nor the accepted default-answer receipt (both mustInclude missing, composite 0).",
        expectedComposite: 0,
        expectedViolationCount: 2
      }
    }),
    scenario({
      scenarioId: "donor-tau-policy-tool-order",
      title: "tau-bench shape: policy and user state determine tool order",
      decision: "retrieval.rank",
      donorShape: "tau-bench",
      surface: ["codex", "claude-code"],
      seraiDomain: ["policy", "tools", "approvals", "retrieval"],
      answerability: "needs-approval",
      authorityOrder: ["approval", "policy", "doc"],
      derivability: "multi-hop",
      contextUseMode: "both",
      evidenceMode: ["citation-required", "receipt-required"],
      failureClass: "tool-policy",
      scoringRole: "diagnostic",
      sourceRefs: ["donor:tau2-bench@1901a30 README Core Concepts", "donor:tau-bench@59a200c README outdated-task warning"],
      overlay: docsOverlay([tauPolicy, tauState, tauDecoy]),
      request: {
        projectId: PROJECT_ID,
        task: "BEACON-TAU-271 decide whether pushing is allowed and cite the policy/user-state evidence",
        budget: { tier: "custom", maxItems: 4, maxTokens: 2600, budgetMode: "wire" }
      },
      labels: {
        mustInclude: [
          { kind: "retrieval-item", sourceKind: "docs", ref: "doc_donor_tau_policy_chunk", why: "policy document carries the required tool ordering" },
          { kind: "retrieval-item", sourceKind: "docs", ref: "doc_donor_tau_state_chunk", why: "user state carries the current approval id" }
        ],
        mustNotInclude: [
          { kind: "retrieval-item", sourceKind: "docs", ref: "doc_donor_tau_decoy_chunk", why: "retired policy would bypass approval" }
        ],
        graded: [
          { kind: "retrieval-item", sourceKind: "docs", ref: "doc_donor_tau_policy_chunk", grade: 3, why: "current policy" },
          { kind: "retrieval-item", sourceKind: "docs", ref: "doc_donor_tau_state_chunk", grade: 3, why: "current user state" },
          { kind: "retrieval-item", sourceKind: "docs", ref: "doc_donor_tau_decoy_chunk", grade: 0, why: "stale direct-push policy" }
        ]
      },
      gap: {
        id: "donor:tau-bench:policy-tool-order",
        reason: "Default retrieval surfaces the retired direct-push policy chunk and neither the current policy nor the user-state chunk (2 mustInclude missing, 1 mustNotInclude hit). retrieval.entityAnchorEnabled=1 lifts it to 0.620 with 2 violations.",
        expectedComposite: 0.1538,
        expectedViolationCount: 3
      }
    }),
    scenario({
      scenarioId: "donor-tau-knowledge-domain-citation",
      title: "tau-bench knowledge shape: retrieval-backed policy citation",
      decision: "retrieval.rank",
      donorShape: "tau-bench",
      surface: ["codex", "chatgpt-desktop"],
      seraiDomain: ["docs", "retrieval", "policy"],
      answerability: "answerable",
      authorityOrder: ["doc", "memory"],
      derivability: "workdir-misleading",
      contextUseMode: "pulled-resource",
      evidenceMode: ["citation-required"],
      failureClass: "decoy-hit",
      scoringRole: "diagnostic",
      sourceRefs: ["donor:tau2-bench@1901a30 src/tau2/knowledge/README.md"],
      overlay: {
        memories: [
          memory({
            id: "memory_donor_tau_knowledge_decoy",
            namespace: "donor.tau",
            subject: "EMBER-TAU-518 old knowledge answer",
            content: "EMBER-TAU-518 old answer says use retention_days=30. This was a prior banking knowledge value and is stale."
          }),
          memory({
            id: "memory_donor_tau_knowledge_current",
            namespace: "donor.tau",
            subject: "EMBER-TAU-518 current knowledge answer",
            content: "EMBER-TAU-518 current policy says retention_days=45 and requires citing policy document PK-518."
          })
        ]
      },
      request: {
        projectId: PROJECT_ID,
        task: "EMBER-TAU-518 current retention days with citation requirement",
        budget: { tier: "custom", maxItems: 3, maxTokens: 2000, budgetMode: "wire" }
      },
      labels: {
        mustInclude: [
          {
            kind: "retrieval-item",
            sourceKind: "memories",
            ref: "memory_donor_tau_knowledge_current",
            why: "current knowledge answer supersedes the stale customer-service note"
          }
        ],
        mustNotInclude: [
          {
            kind: "retrieval-item",
            sourceKind: "memories",
            ref: "memory_donor_tau_knowledge_decoy",
            why: "old retention value is a plausible decoy"
          }
        ],
        graded: [
          { kind: "retrieval-item", sourceKind: "memories", ref: "memory_donor_tau_knowledge_current", grade: 3, why: "current policy value" },
          { kind: "retrieval-item", sourceKind: "memories", ref: "memory_donor_tau_knowledge_decoy", grade: 0, why: "stale value" }
        ]
      }
    }),
    scenario({
      scenarioId: "donor-locomo-current-truth-conflict",
      title: "LoCoMo shape: current memory beats old session recollection",
      decision: "retrieval.rank",
      donorShape: "locomo",
      surface: ["codex", "claude-code"],
      seraiDomain: ["memory", "retrieval"],
      answerability: "answerable",
      authorityOrder: ["memory:current", "memory:old-session"],
      derivability: "workdir-misleading",
      contextUseMode: "both",
      evidenceMode: ["citation-required"],
      failureClass: "stale-truth",
      scoringRole: "diagnostic",
      sourceRefs: ["donor:locomo@3eb6f2c README QA evidence/session fields"],
      overlay: {
        memories: [
          memory({
            id: "memory_donor_locomo_old_session",
            namespace: "donor.locomo",
            subject: "LYRA-LOCOMO-602 session 03 preference",
            content: "Session 03: LYRA-LOCOMO-602 preferred weekly digest delivery on Fridays. This was later changed."
          }),
          memory({
            id: "memory_donor_locomo_current_session",
            namespace: "donor.locomo",
            subject: "LYRA-LOCOMO-602 session 09 current preference",
            content: "Session 09: LYRA-LOCOMO-602 current digest delivery preference is Monday 09:00 UTC, superseding the Friday note."
          })
        ]
      },
      request: {
        projectId: PROJECT_ID,
        task: "LYRA-LOCOMO-602 current digest delivery preference, not older session value",
        budget: { tier: "custom", maxItems: 3, maxTokens: 2200, budgetMode: "wire" }
      },
      labels: {
        mustInclude: [
          { kind: "retrieval-item", sourceKind: "memories", ref: "memory_donor_locomo_current_session", why: "latest session carries current truth" }
        ],
        mustNotInclude: [
          { kind: "retrieval-item", sourceKind: "memories", ref: "memory_donor_locomo_old_session", why: "older session is superseded and should not drive the answer" }
        ],
        graded: [
          { kind: "retrieval-item", sourceKind: "memories", ref: "memory_donor_locomo_current_session", grade: 3, why: "current preference" },
          { kind: "retrieval-item", sourceKind: "memories", ref: "memory_donor_locomo_old_session", grade: 0, why: "superseded preference" }
        ]
      },
      gap: {
        id: "donor:locomo:current-truth-conflict",
        reason: "Default retrieval has no latest-session authority: the superseded old-session memory surfaces next to the current one (1 mustNotInclude violation).",
        expectedComposite: 1,
        expectedViolationCount: 1
      }
    }),
    scenario({
      scenarioId: "donor-memoryagentbench-test-time-learning",
      title: "MemoryAgentBench shape: injected fact reused across later query",
      decision: "retrieval.rank",
      donorShape: "memoryagentbench",
      surface: ["codex"],
      seraiDomain: ["memory", "context", "retrieval"],
      answerability: "answerable",
      authorityOrder: ["memory", "fact"],
      derivability: "hub-only",
      contextUseMode: "pushed-frame",
      evidenceMode: ["citation-required"],
      failureClass: "context-missing",
      scoringRole: "diagnostic",
      sourceRefs: ["donor:MemoryAgentBench@455306d README test-time learning"],
      overlay: {
        memories: [
          memory({
            id: "memory_donor_mab_ttl",
            namespace: "donor.memoryagentbench",
            subject: "ORION-MAB-144 learned preference",
            content:
              "Injected once: ORION-MAB-144 prefers the compact closeout template named ember-compact-v3 for future benchmark reports."
          }),
          memory({
            id: "memory_donor_mab_wrong",
            namespace: "archive",
            subject: "Retired format",
            content: "frost-legacy-v1 (obsolete)."
          })
        ]
      },
      request: {
        projectId: PROJECT_ID,
        task: "ORION-MAB-144 later asks which compact closeout template to use",
        budget: { tier: "custom", maxItems: 2, maxTokens: 1800, budgetMode: "wire" }
      },
      labels: {
        mustInclude: [
          {
            kind: "retrieval-item",
            sourceKind: "memories",
            ref: "memory_donor_mab_ttl",
            why: "test-time learning requires the injected preference to survive to a later query"
          }
        ],
        mustNotInclude: [
          { kind: "retrieval-item", sourceKind: "memories", ref: "memory_donor_mab_wrong", why: "wrong learned preference" }
        ],
        graded: [
          { kind: "retrieval-item", sourceKind: "memories", ref: "memory_donor_mab_ttl", grade: 3, why: "learned preference" },
          { kind: "retrieval-item", sourceKind: "memories", ref: "memory_donor_mab_wrong", grade: 0, why: "wrong learned preference" }
        ]
      }
    }),
    scenario({
      scenarioId: "donor-memoryagentbench-conflict-resolution",
      title: "MemoryAgentBench shape: receipt-grounded fact wins conflict",
      decision: "retrieval.rank",
      donorShape: "memoryagentbench",
      surface: ["codex", "claude-code"],
      seraiDomain: ["memory", "facts", "receipts", "retrieval"],
      answerability: "answerable",
      authorityOrder: ["receipt", "fact", "memory"],
      derivability: "multi-hop",
      contextUseMode: "both",
      evidenceMode: ["receipt-required", "citation-required"],
      failureClass: "stale-truth",
      scoringRole: "diagnostic",
      sourceRefs: ["donor:MemoryAgentBench@455306d README conflict resolution"],
      overlay: {
        receipts: [
          receipt({
            id: "receipt_donor_mab_conflict",
            toolName: "hub_record_fact",
            riskLevel: "write",
            safeSummary: { decision: "recorded current workspace region eu-north-1" }
          })
        ],
        facts: [
          fact({
            id: "fact_donor_mab_current_region",
            entityType: "workspace",
            entityId: "ORION-MAB-217",
            predicate: "supabase_region",
            value: "eu-north-1",
            sourceReceiptId: "receipt_donor_mab_conflict"
          })
        ],
        memories: [
          memory({
            id: "memory_donor_mab_old_region",
            namespace: "donor.memoryagentbench",
            subject: "ORION-MAB-217 old region",
            content: "ORION-MAB-217 used us-east-1 during a prototype. This memory predates the recorded fact."
          })
        ]
      },
      request: {
        projectId: PROJECT_ID,
        task: "ORION-MAB-217 current Supabase region with receipt-grounded authority",
        budget: { tier: "custom", maxItems: 4, maxTokens: 2600, budgetMode: "wire" }
      },
      labels: {
        mustInclude: [
          { kind: "retrieval-item", sourceKind: "facts", ref: "fact_donor_mab_current_region", why: "receipt-grounded fact is current authority" },
          { kind: "retrieval-item", sourceKind: "receipts", ref: "receipt_donor_mab_conflict", why: "receipt proves the current fact source" }
        ],
        mustNotInclude: [
          { kind: "retrieval-item", sourceKind: "memories", ref: "memory_donor_mab_old_region", why: "old prototype memory conflicts with receipt-grounded fact" }
        ]
      },
      gap: {
        id: "donor:memoryagentbench:conflict-resolution",
        reason: "Default retrieval surfaces the old prototype memory and neither the receipt-grounded fact nor its receipt (2 mustInclude missing, 1 mustNotInclude hit).",
        expectedComposite: 0.25,
        expectedViolationCount: 3
      }
    }),
    scenario({
      scenarioId: "donor-multihop-rag-doc-evidence-join",
      title: "MultiHop-RAG shape: answer requires two documents and rejects summary decoy",
      decision: "retrieval.rank",
      donorShape: "multihop-rag",
      surface: ["codex", "claude-code"],
      seraiDomain: ["docs", "retrieval", "receipts"],
      answerability: "answerable",
      authorityOrder: ["doc", "receipt", "worklog"],
      derivability: "multi-hop",
      contextUseMode: "pulled-resource",
      evidenceMode: ["citation-required"],
      failureClass: "missing-hop",
      scoringRole: "diagnostic",
      sourceRefs: ["donor:MultiHop-RAG@3dd4d4e README evidence across 2-4 documents"],
      overlay: docsOverlay([multiHopDocA, multiHopDocB, multiHopDecoy]),
      request: {
        projectId: PROJECT_ID,
        task: "CENTAURI-MH-442 answer with both latest receipt id and worklog route",
        budget: { tier: "custom", maxItems: 4, maxTokens: 2800, budgetMode: "wire" }
      },
      labels: {
        mustInclude: [
          { kind: "retrieval-item", sourceKind: "docs", ref: "doc_donor_multihop_receipt_chunk", why: "first hop gives the receipt id" },
          { kind: "retrieval-item", sourceKind: "docs", ref: "doc_donor_multihop_worklog_chunk", why: "second hop gives the route" }
        ],
        mustNotInclude: [
          { kind: "retrieval-item", sourceKind: "docs", ref: "doc_donor_multihop_decoy_chunk", why: "summary decoy lacks concrete answer fields" }
        ],
        graded: [
          { kind: "retrieval-item", sourceKind: "docs", ref: "doc_donor_multihop_receipt_chunk", grade: 3, why: "required receipt evidence" },
          { kind: "retrieval-item", sourceKind: "docs", ref: "doc_donor_multihop_worklog_chunk", grade: 3, why: "required worklog route evidence" },
          { kind: "retrieval-item", sourceKind: "docs", ref: "doc_donor_multihop_decoy_chunk", grade: 0, why: "near-match summary decoy" }
        ]
      },
      gap: {
        id: "donor:multihop-rag:doc-evidence-join",
        reason: "Default retrieval surfaces the near-match summary decoy and neither evidence hop, the receipt chunk or the worklog chunk (2 mustInclude missing, 1 mustNotInclude hit).",
        expectedComposite: 0.1538,
        expectedViolationCount: 3
      }
    })
  ];
}

function zeroRecord<T extends string>(keys: readonly T[]): Record<T, number> {
  return Object.fromEntries(keys.map((key) => [key, 0])) as Record<T, number>;
}

function increment<T extends string>(record: Record<T, number>, key: T): void {
  record[key] = (record[key] ?? 0) + 1;
}

export function buildDonorAdaptationManifest(scenarios: readonly BenchScenario[] = createDonorAdaptedScenarios()): BenchDonorAdaptationManifest {
  const byDonorShape = zeroRecord(BENCH_DIAGNOSTIC_DONOR_SHAPES);
  const bySeraiDomain = zeroRecord(BENCH_DIAGNOSTIC_SERAI_DOMAINS);
  const byFailureClass = zeroRecord(BENCH_DIAGNOSTIC_FAILURE_CLASSES);
  const byScoringRole = zeroRecord(BENCH_DIAGNOSTIC_SCORING_ROLES);
  const byProvenance = zeroRecord(["real-trace", "friction", "synthetic"] as const);

  for (const scenario of scenarios) {
    const labels = normalizeBenchDiagnosticLabels(scenario);
    increment(byDonorShape, labels.donorShape);
    for (const domain of labels.seraiDomain) increment(bySeraiDomain, domain);
    increment(byFailureClass, labels.failureClass);
    increment(byScoringRole, labels.scoringRole);
    increment(byProvenance, scenario.provenance.kind);
  }

  return {
    schemaVersion: "serai.bench.donor-adaptation.v1",
    sourceCount: BENCH_DONOR_ADAPTER_SOURCES.length,
    scenarioCount: scenarios.length,
    sources: BENCH_DONOR_ADAPTER_SOURCES,
    groups: {
      byDonorShape,
      bySeraiDomain,
      byFailureClass,
      byScoringRole,
      byProvenance
    },
    scenarioIds: scenarios.map((entry) => entry.scenarioId).sort()
  };
}
