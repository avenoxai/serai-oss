import {
  buildContextBundle,
  buildContextFrameFromBundle,
  clearRetrievalCache,
  countTokens,
  createDemoDataset,
  measureContextOutput,
  type AgentSurface,
  type BenchTraceCollector,
  type ContextBundleInput,
  type ContextFrameInclude,
  type ContextFramePurpose,
  type ContextFrameV1,
  type HubDataset
} from "@serai/core";
import { MICRO_FROZEN_NOW, withFrozenClock } from "./clock.js";

/**
 * SystemEval token/latency micro-bench — the FROZEN fixed task set.
 *
 * A fast deterministic proxy for the L2 `ΔktokUncached` cost axis: build the hub
 * context frame for a curated, representative set of tasks (boot/reanchor/gate/
 * delegate/liveness purposes, warm vs cold, retrieval-heavy, exact-anchor,
 * tight-budget) over the in-memory demo dataset with a frozen clock, count o200k
 * tokens, and assert the must-survive context set is intact. Sub-second.
 *
 * This is the inner-loop fitness for the token axis; live L2 (`bench-l2 run
 * --live`) remains the periodic ground-truth gate. The absolute numbers here are
 * a PROXY (different task mix, no repeat-injection outliers) — what matters is
 * that this moves DOWN when injection gets leaner and tracks L2 directionally.
 *
 * FROZEN: out of any optimization lane's edit scope. A lane may never edit the
 * bench that scores it.
 */

const DEMO_DEFAULTS = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as AgentSurface
} as const;

const ALL_INCLUDE: ContextFrameInclude[] = [
  "tools",
  "memories",
  "facts",
  "skills",
  "receipts",
  "goals"
];

export type MicroFrameInput = ContextBundleInput & {
  maxFrameTokens?: number;
  knownContractHash?: string;
  knownStateHash?: string;
};

/** A structural assertion that essential context survived the frame build. */
export type MustSurvive =
  | { kind: "frame-text"; contains: string; why: string }
  | { kind: "min-retrieval-items"; n: number; why: string }
  | { kind: "contract-present"; why: string };

export interface MicroTask {
  id: string;
  description: string;
  input: MicroFrameInput;
  /** Essential context that a token cut must NOT drop (the must-include floor). */
  mustSurvive?: MustSurvive[];
}

function baseInput(partial: Partial<MicroFrameInput>): MicroFrameInput {
  return {
    workspaceId: DEMO_DEFAULTS.workspaceId,
    projectId: DEMO_DEFAULTS.projectId,
    actorId: DEMO_DEFAULTS.actorId,
    surface: DEMO_DEFAULTS.surface,
    ...partial
  };
}

/**
 * The frozen micro task set. Ordered, stable ids. Adding/removing a task changes
 * the aggregate baselines (pinned by the token test) — a deliberate, reviewed act.
 */
export const MICRO_TASK_SET: readonly MicroTask[] = [
  {
    id: "boot-cold-full",
    description: "Cold SessionStart boot, full include — the heaviest injection (the token hog).",
    input: baseInput({
      framePurpose: "boot",
      task: "Start a fresh session: orient on the workspace, open approvals, recent receipts, and active goals.",
      include: ALL_INCLUDE
    }),
    mustSurvive: [{ kind: "contract-present", why: "the contract spine is constitutional at boot" }]
  },
  {
    id: "boot-warm-reuse",
    description: "Warm boot with known contract+state hashes — should reuse, not re-inject the full frame.",
    input: baseInput({
      framePurpose: "boot",
      task: "Resume the session where it left off; nothing structural changed.",
      include: ALL_INCLUDE,
      knownContractHash: "AUTO_WARM",
      knownStateHash: "AUTO_WARM"
    })
  },
  {
    id: "reanchor-mid",
    description: "Mid-session reanchor after drift — moderate frame.",
    input: baseInput({
      framePurpose: "reanchor",
      task: "Re-anchor: summarize what changed since the last checkpoint and the current goal.",
      include: ALL_INCLUDE
    })
  },
  {
    id: "gate-decision",
    description: "Gate purpose — a tight pre-action decision card, should be lean.",
    input: baseInput({
      framePurpose: "gate",
      task: "Decide whether pushing to the main branch needs approval.",
      include: ["tools", "receipts"]
    })
  },
  {
    id: "delegate-handoff",
    description: "Delegate purpose — handoff brief to a sub-agent.",
    input: baseInput({
      framePurpose: "delegate",
      task: "Hand off the deploy verification subtask to a codex lane.",
      include: ALL_INCLUDE
    })
  },
  {
    id: "liveness-ping",
    description: "Liveness purpose — minimal keepalive card.",
    input: baseInput({
      framePurpose: "liveness",
      task: "Confirm the session is still live and on-task.",
      include: ["tools"]
    })
  },
  {
    id: "retrieval-heavy",
    description: "A broad recall task that should pull many retrieval items.",
    input: baseInput({
      framePurpose: "boot",
      task: "Summarize every receipt, approval, and recent memory relevant to the deploy pipeline and the hub schema.",
      include: ALL_INCLUDE
    }),
    mustSurvive: [{ kind: "contract-present", why: "the contract spine must survive a broad recall frame" }]
  },
  {
    id: "exact-anchor",
    description: "A task needing exact values (ports/refs) — retrieval must surface the anchor verbatim.",
    input: baseInput({
      framePurpose: "boot",
      task: "What exact port and Supabase project ref does the Serai deploy use, and on which host?",
      include: ALL_INCLUDE
    }),
    mustSurvive: [{ kind: "contract-present", why: "the contract spine must survive an exact-anchor frame" }]
  },
  {
    id: "tight-budget-spine",
    description: "Hard token cut (maxFrameTokens 1200) — the constitutional spine must still survive.",
    input: baseInput({
      framePurpose: "boot",
      task: "Under a hard token budget, keep only the essential spine.",
      include: ALL_INCLUDE,
      maxFrameTokens: 1200
    }),
    mustSurvive: [{ kind: "contract-present", why: "after a hard token cut the contract spine must remain" }]
  },
  {
    id: "generic-medium",
    description: "A generic mid-size task — the common case.",
    input: baseInput({
      framePurpose: "boot",
      task: "Draft the next step for the current goal and note any blocking approvals.",
      include: ALL_INCLUDE
    })
  }
] as const;

export interface MicroFrameResult {
  frame: ContextFrameV1;
  /**
   * SCORED injected-token proxy — o200k count of the frame body the bench
   * serializes itself (diagnostics stripped, since the observability block is not
   * injected to the agent). Computed in-bench from the real serialized string —
   * NOT read from `frame.diagnostics.bodyTokens`, so a lane editing
   * `packages/core` cannot under-report tokens without actually shrinking the frame.
   */
  bodyTokens: number;
  /** Multiplier-immune cross-check: UTF-8 byte length of the same body. */
  bodyBytes: number;
  /** Core's self-reported body token count — kept ONLY as a tamper cross-check. */
  diagnosticsTokens: number | null;
  /** Honest delivered-payload measurement of the full serialized frame. */
  delivered: { outputBytes: number; estimatedTokens: number };
  serialized: string;
  /** Composition diagnostics — number of retrieval items surfaced into the frame. */
  retrievalItemCount: number;
  /** Whether the contract spine is present with a real compiled hash. */
  contractPresent: boolean;
}

/**
 * Build a frame for a micro task under the frozen clock. Resolves `AUTO_WARM`
 * hashes by pre-building once (mirrors `runner.ts` `resolveAutoWarm`), then
 * clears the retrieval cache so the measured build is cold-cache deterministic.
 */
export function buildMicroFrame(dataset: HubDataset, task: MicroTask, collector?: BenchTraceCollector): MicroFrameResult {
  return withFrozenClock(MICRO_FROZEN_NOW, () => {
    let input = task.input;
    if (input.knownContractHash === "AUTO_WARM" || input.knownStateHash === "AUTO_WARM") {
      clearRetrievalCache();
      const warmBundle = buildContextBundle(dataset, input);
      input = {
        ...input,
        knownContractHash: input.knownContractHash === "AUTO_WARM" ? warmBundle.contractHash : input.knownContractHash,
        knownStateHash: input.knownStateHash === "AUTO_WARM" ? warmBundle.stateHash : input.knownStateHash
      };
    }
    clearRetrievalCache();
    const bundle = buildContextBundle(dataset, input, {}, collector);
    const frame = buildContextFrameFromBundle(bundle, input, collector);
    const serialized = JSON.stringify(frame);
    const measured = measureContextOutput(serialized);
    // Bench-owned scored token count: strip the diagnostics block (observability,
    // not injected) and count the body the bench serializes itself. Do NOT trust
    // core's `frame.diagnostics.bodyTokens` for the score — keep it only as a
    // tamper cross-check so a core edit can't quietly lie about token cost.
    const { diagnostics, ...frameBody } = frame;
    const bodySerialized = JSON.stringify(frameBody);
    const bodyTokens = countTokens(bodySerialized, "mixed");
    const bodyBytes = Buffer.byteLength(bodySerialized, "utf8");
    const diagnosticsTokens = diagnostics?.bodyTokens ?? null;
    const retrievalItemCount = frame.retrieval?.items?.length ?? 0;
    const contractHash = typeof frame.contract?.hash === "string" ? frame.contract.hash : "";
    const contractPresent =
      frame.contract !== undefined &&
      frame.contract !== null &&
      contractHash.trim().length > 0 &&
      contractHash === frame.contractHash;
    return {
      frame,
      bodyTokens,
      bodyBytes,
      diagnosticsTokens,
      delivered: { outputBytes: measured.outputBytes, estimatedTokens: measured.estimatedTokens.total },
      serialized,
      retrievalItemCount,
      contractPresent
    };
  });
}

/** Fresh demo dataset for a hermetic micro build. */
export function microDataset(): HubDataset {
  return createDemoDataset();
}
