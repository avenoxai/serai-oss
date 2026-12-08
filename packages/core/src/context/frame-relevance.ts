import { sha256 } from "../receipt.js";
import { knobNumber } from "../tuning/accessors.js";
import type {
  ContextBundleInput,
  FrameRelevanceJudgeDecision
} from "../types.js";
import type { RetrievalResult } from "../retrieval/engine.js";
import {
  FRAME_RELEVANCE_JUDGE_DISABLED_NOTE,
  type FrameRelevanceJudgeCacheContext,
  type FrameRelevanceJudgeCandidate
} from "./relevance-judge.js";

/** @deprecated The callback shape remains exported for compatibility but is never invoked. */
export interface FrameRelevanceJudge {
  judge(
    task: string,
    candidates: readonly FrameRelevanceJudgeCandidate[],
    context?: FrameRelevanceJudgeCacheContext
  ): Promise<FrameRelevanceJudgeDecision>;
}

/**
 * @deprecated Retained for source compatibility. Neither an injected judge nor environment can
 * enable semantic judgment.
 */
export interface JudgeFrameRetrievalOptions {
  judge?: FrameRelevanceJudge;
  env?: NodeJS.ProcessEnv;
}

/**
 * Async compatibility seam for the quarantined frame judge.
 *
 * With every consumer knob off this returns the exact retrieval object. If a retired consumer is
 * requested, it records one fixed unavailable decision without reading candidate title/content,
 * invoking an injected callback, consulting provider environment, or changing retrieval output.
 */
export async function judgeFrameRetrieval(
  retrieval: RetrievalResult,
  input: ContextBundleInput,
  _options: JudgeFrameRetrievalOptions = {}
): Promise<RetrievalResult> {
  const sufficiencyGateEnabled = knobNumber("frame.sufficiencyGateEnabled", input.tuning) > 0;
  const rerankMode = knobNumber("retrieval.rerankMode", input.tuning);
  if (!sufficiencyGateEnabled && rerankMode !== 1) return retrieval;

  const candidateIds = retrieval.items.map((item) => item.id);
  const decision: FrameRelevanceJudgeDecision = {
    available: false,
    cacheHit: false,
    note: FRAME_RELEVANCE_JUDGE_DISABLED_NOTE
  };
  const frameRelevance = { candidateIds, judge: decision };
  const relevanceFloor = knobNumber("retrieval.relevanceFloor", input.tuning);
  const receiptId = `retrieval_${sha256({
    baseReceiptId: retrieval.receipt.id,
    frameRelevance,
    sufficiencyGateEnabled,
    rerankMode,
    relevanceFloor,
    itemIds: candidateIds
  }).slice(0, 24)}`;
  const {
    frameRelevanceJudge: _previousJudge,
    frameRelevanceSelection: _previousSelection,
    ...metadata
  } = retrieval.receipt.metadata ?? {};

  return {
    ...retrieval,
    receipt: {
      ...retrieval.receipt,
      id: receiptId,
      metadata: {
        ...metadata,
        frameRelevanceJudge: {
          available: false,
          cacheHit: false,
          candidateIds,
          note: FRAME_RELEVANCE_JUDGE_DISABLED_NOTE
        }
      }
    },
    summary: {
      ...retrieval.summary,
      frameRelevance
    }
  };
}
