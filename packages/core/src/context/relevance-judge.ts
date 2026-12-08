import type { FrameRelevanceJudgeDecision } from "../types.js";

/** @deprecated Semantic frame judging is permanently quarantined in the passive hub. */
export const DEFAULT_FRAME_RELEVANCE_JUDGE_MODEL = "gemini-2.5-flash";
/** @deprecated Semantic frame judging is permanently quarantined in the passive hub. */
export const DEFAULT_FRAME_RELEVANCE_JUDGE_TIMEOUT_MS = 1_500;
/** @deprecated Semantic frame judging is permanently quarantined in the passive hub. */
export const FRAME_RELEVANCE_SNIPPET_MAX_CHARS = 200;

export const FRAME_RELEVANCE_JUDGE_DISABLED_NOTE =
  "Frame relevance judge unavailable: semantic judging is disabled by the passive hub architecture.";

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface FrameRelevanceJudgeCandidate {
  id: string;
  title: string;
  content: string;
}

export interface FrameRelevanceCandidateScore {
  id: string;
  relevance: number;
}

export type FrameRelevanceJudgeResult = FrameRelevanceJudgeDecision;

/**
 * @deprecated Retained only for source compatibility. Every option is ignored and cannot enable
 * an in-core provider request.
 */
export interface FrameRelevanceJudgeOptions {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  fetch?: FetchLike;
  timeoutMs?: number;
  cacheTtlMs?: number;
  cacheMaxEntries?: number;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
}

/** @deprecated Retained only for source compatibility; no judge cache is consulted. */
export interface FrameRelevanceJudgeCacheContext {
  cachePartition?: string;
}

/**
 * Compatibility shell for callers that still construct the former Gemini judge directly.
 * Construction and judgment intentionally do not inspect options, task text or candidate text.
 */
export class GeminiFrameRelevanceJudge {
  constructor(_options: FrameRelevanceJudgeOptions = {}) {}

  async judge(
    _task: string,
    _candidates: readonly FrameRelevanceJudgeCandidate[],
    _context: FrameRelevanceJudgeCacheContext = {}
  ): Promise<FrameRelevanceJudgeResult> {
    return {
      available: false,
      cacheHit: false,
      note: FRAME_RELEVANCE_JUDGE_DISABLED_NOTE
    };
  }
}
