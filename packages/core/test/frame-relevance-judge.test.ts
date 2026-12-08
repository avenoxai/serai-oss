import { describe, expect, it, vi } from "vitest";

import {
  FRAME_RELEVANCE_JUDGE_DISABLED_NOTE,
  GeminiFrameRelevanceJudge,
  type FrameRelevanceJudgeOptions
} from "../src/context.js";

const DISABLED = {
  available: false as const,
  cacheHit: false as const,
  note: FRAME_RELEVANCE_JUDGE_DISABLED_NOTE
};

describe("legacy Gemini frame relevance judge quarantine", () => {
  it.each([
    ["api key", { apiKey: "test-key" }],
    ["provider environment", { env: { GEMINI_API_KEY: "test-key", GOOGLE_AI_API_KEY: "test-key-2" } }],
    ["model and endpoint", { model: "models/test", baseUrl: "https://example.invalid" }],
    ["cache and timeout", { timeoutMs: 1, cacheTtlMs: 1, cacheMaxEntries: 1, now: () => 0 }]
  ] satisfies Array<[string, FrameRelevanceJudgeOptions]>)("stays disabled with legacy %s options", async (_name, options) => {
    const transport = vi.fn(async () => {
      throw new Error("transport must stay unreachable");
    });
    const judge = new GeminiFrameRelevanceJudge({ ...options, fetch: transport });

    await expect(judge.judge("repair Orion", [{ id: "a", title: "Orion", content: "repair" }]))
      .resolves.toEqual(DISABLED);
    expect(transport).not.toHaveBeenCalled();
  });

  it("does not read task-adjacent candidate title or content", async () => {
    const titleRead = vi.fn(() => "private title");
    const contentRead = vi.fn(() => "private content");
    const candidate = {
      id: "private-candidate",
      get title() { return titleRead(); },
      get content() { return contentRead(); }
    };
    const judge = new GeminiFrameRelevanceJudge({ apiKey: "test-key" });

    await expect(judge.judge("private task", [candidate], { cachePartition: "private-scope" }))
      .resolves.toEqual(DISABLED);
    expect(titleRead).not.toHaveBeenCalled();
    expect(contentRead).not.toHaveBeenCalled();
  });

  it("never claims cache reuse, sufficiency or candidate scores", async () => {
    const judge = new GeminiFrameRelevanceJudge({ apiKey: "test-key", cacheTtlMs: 60_000 });
    const candidates = [{ id: "a", title: "Orion", content: "repair" }];

    expect(await judge.judge("repair Orion", candidates)).toEqual(DISABLED);
    expect(await judge.judge("repair Orion", candidates)).toEqual(DISABLED);
    expect(await judge.judge("", [])).toEqual(DISABLED);
  });
});
