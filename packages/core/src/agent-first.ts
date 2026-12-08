import { sha256 } from "./receipt.js";
import type { AgentFirstContract, AgentSurface, VersionedResourceKind } from "./types.js";

const managedResourceKinds: VersionedResourceKind[] = [
  "memory",
  "memory-provider",
  "fact",
  "skill",
  "context-source",
  "mcp-connection",
  "integration",
  "tool",
  "workflow-state",
  "harness-profile",
  "agent-identity",
  "soul-profile",
  "seat-profile",
  "agent-registration",
  "goal-profile",
  "goal-resource-link",
  "dataset",
  "operation",
  "policy-bundle",
  "document"
];

/**
 * What the contract says while a workspace has switched the Jev typed scorer on. With it off (the
 * default, and every workspace that never opted in) the contract is byte-identical to the one served
 * before the scorer existed. With it on, the inference is stated where a reader looks for it: the
 * execution mode, a second delegated provider, `policy.hubExecutesLlmCalls: true` (the hub may send
 * hosted model inference requests) and `policy.mem0OnlyDelegatedIntelligence: false`. `hubRunsLlm`
 * stays false in both states because Serai hosts no model runtime and performs no generative
 * reasoning; no boolean is left meaning "no inference happens" while it does.
 */
const TYPED_SCORER_DELEGATION = {
  provider: "typesafe-jev",
  purpose: "shadow-numeric-scoring",
  boundary:
    "Opt-in per workspace by an owner or admin seat. Hosted model inference by TypeSafe AI (pinned jev-1.13.0) that returns numbers only, never text. Where the arm can run, its answers are recorded in shadow beside the hub's unchanged decision; they never gate, allow, answer, identify, authorise, or execute; only minimised public excerpts and aggregate counts leave the hub, and no hook calls it."
} as const;
const TYPED_SCORER_PROHIBITION =
  "No typed-scorer number gates, allows, blocks, drops, answers, identifies, authorises, or executes anything; the absence of a finding is never evidence of safety.";
const TYPED_SCORER_NOTE =
  "This workspace has opted into the Jev typed scorer: the hub may send minimised material to hosted model inference (hubExecutesLlmCalls is true) and record the numbers in shadow. Nothing is sent or recorded on a backend whose ledger is windowed (the hosted Supabase backend today) or without a workspace-scoped JEV_API_KEY; `hub jev-consent status` says which applies here. hubRunsLlm stays false because no model runtime or generative reasoning runs inside Serai. See delegatedIntelligence.";

export function buildAgentFirstContract(input?: {
  surface?: AgentSurface;
  actorId?: string;
  projectId?: string;
  /**
   * The workspace's Jev consent as `workspaceJevScorerEnabled` (modes.ts) reads it. Callers derive it
   * from the same dataset the Jev runner admits calls against, so the contract cannot deny an arm
   * that runs. Omitted means off.
   */
  typedScorerEnabled?: boolean;
}): AgentFirstContract {
  const surface = input?.surface ?? "cli";
  const actorLabel = input?.actorId ?? "connected-agent";
  const typedScorer = input?.typedScorerEnabled === true;

  return {
    primaryDriver: "connected-agent",
    hubRunsLlm: false,
    hubLlmExecutionMode: typedScorer ? "opt-in-shadow-numeric-scorer" : "none",
    delegatedIntelligence: [
      {
        provider: "mem0",
        purpose: "memory-quality",
        boundary:
          "mem0 may create, retrieve, and rank memory on behalf of the connected agent. Serai still owns identity, credential custody, scope, receipts, and policy."
      },
      ...(typedScorer ? [{ ...TYPED_SCORER_DELEGATION }] : [])
    ],
    agentResponsibilities: [
      `Identify as ${actorLabel} on the ${surface} surface before mutating hub state.`,
      "Drive reasoning, planning, code changes, tool decisions, and final synthesis from the external LLM session.",
      "Request project/global context from Serai before assuming state.",
      "Bootstrap or check mem0 through the hub, then scan the current repo, docs, and session for safe durable memory candidates.",
      "Route tools, connectors, MCPs, skills, docs, approvals, checkpoints, and receipts through hub commands instead of bypassing the control plane.",
      "Record versions and receipts for durable changes, then close meaningful sessions with Skill Forge."
    ],
    hubResponsibilities: [
      "Serve scoped context bundles, agent identity, project/global boundaries, and seat permissions.",
      "Hold credentials, mem0 API keys, encrypted payload metadata, and connector references without exposing raw secrets to agents.",
      "Route tools across native hub actions, Composio imports, user MCPs, and future integrations with approval gates.",
      "Separate memory facts, workflow state, receipts, Soul persona context, and versioned resources.",
      "Keep append-only versions and checkpoints so agent-made changes can be reviewed or rolled back.",
      "Render human-facing inspection and approval surfaces in the web app."
    ],
    managedResourceKinds,
    requiredAgentRoutes: [
      "hub_session_start",
      "hub_identify_agent",
      "hub_get_agent_first_contract",
      "hub_get_context_frame",
      "hub_list_documents",
      "hub_create_document",
      "hub_update_document",
      "hub_get_document_lines",
      "hub_patch_document_lines",
      "hub_get_document_history",
      "hub_restore_document_revision",
      "hub_get_document_context",
      "hub_search_documents",
      "hub_get_memory_provider",
      "hub_list_tools",
      "hub_hook_event",
      "hub_request_approval",
      "hub_record_receipt",
      "hub_record_resource_version",
      "hub_evaluate_skill_forge"
    ],
    prohibitedHubBehaviors: [
      "No proprietary agent, planner, or background LLM worker inside Serai.",
      "No model completion call from the hub to decide user intent, tool choice, or next action.",
      "No autonomous hub mutation without a connected actor, permission check, version, and receipt.",
      "No raw credential or mem0 API key exposure to an agent after custody is captured.",
      "No external-facing or destructive execution without the configured approval policy.",
      ...(typedScorer ? [TYPED_SCORER_PROHIBITION] : [])
    ],
    policy: {
      agentMustIdentify: true,
      agentDrivesPlanning: true,
      hubAutonomyForbidden: true,
      hubExecutesLlmCalls: typedScorer,
      mem0OnlyDelegatedIntelligence: !typedScorer,
      toolsRequireHubRoute: true,
      receiptsRequired: true,
      credentialsStayInHub: true
    },
    notes: [
      input?.projectId
        ? `This contract is scoped to project ${input.projectId}; global resources still require explicit global scope.`
        : "No project was supplied; project-scoped resources should not be assumed available.",
      "The web app is a human control plane, not the agent endpoint. Agents use CLI, Skill, MCP, hooks, or webhooks.",
      ...(typedScorer ? [TYPED_SCORER_NOTE] : [])
    ]
  };
}

export type AgentFirstContractStatus = "known" | "changed" | "included";

/**
 * P2.R4 warm short-circuit result. When the caller already holds the current
 * contract hash, only the hash is returned (status "known"); otherwise the full
 * contract ships ("included" on a cold call, "changed" when the caller sent a
 * stale hash). The connected agent caches `contractHash` and replays it as
 * `knownContractHash` so the ~2.5k-token blob is sent at most once per
 * (surface, project, actor).
 */
export type AgentFirstContractResult =
  | { contractStatus: "known"; contractHash: string }
  | { contractStatus: "changed" | "included"; contractHash: string; agentFirst: AgentFirstContract };

/**
 * Build the agent-first contract, hash it, and apply the warm short-circuit.
 * Mirrors `buildContextFrameFromBundle`'s known/changed/included pattern. The
 * hash is over the full contract struct only (deterministic via stableJson);
 * different surfaces/actors/projects naturally yield different hashes because
 * those values feed the contract body (`agentResponsibilities[0]`, `notes[]`).
 * `buildAgentFirstContract` itself is left untouched so internal callers
 * (context bundle, tool executors) keep getting the plain contract.
 */
export function resolveAgentFirstContract(input?: {
  surface?: AgentSurface;
  actorId?: string;
  projectId?: string;
  // ctx·A5 dual-hash split: Agent-First suppresses on its OWN contract hash, distinct from the
  // context-frame's `knownContractHash`. Session-start callers persist + replay both. The legacy
  // `knownContractHash` is kept as a one-release fallback for standalone agent-first callers
  // (hub_get_agent_first_contract, `hub agent-first`) whose cached hash already meant this hash.
  knownAgentFirstHash?: string;
  knownContractHash?: string;
  /** See buildAgentFirstContract. A consent change therefore changes the contract hash. */
  typedScorerEnabled?: boolean;
}): AgentFirstContractResult {
  const agentFirst = buildAgentFirstContract({
    surface: input?.surface,
    actorId: input?.actorId,
    projectId: input?.projectId,
    ...(input?.typedScorerEnabled === true ? { typedScorerEnabled: true } : {})
  });
  const contractHash = sha256(agentFirst);
  const knownHash = input?.knownAgentFirstHash ?? input?.knownContractHash;
  if (knownHash === contractHash) {
    return { contractStatus: "known", contractHash };
  }
  return {
    contractStatus: knownHash ? "changed" : "included",
    contractHash,
    agentFirst
  };
}
