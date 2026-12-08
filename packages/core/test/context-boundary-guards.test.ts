import { describe, expect, it } from "vitest";
import { splitTextByTokenWindow } from "../src/tokenizer.js";
import { jsonBytes } from "../src/context/internal.js";

describe("context and tokenizer boundary guards", () => {
  it("splits text with fallback window when maxTokens is NaN", () => {
    const text = "Hello world from SerAI agent hub token budgeting";
    const chunks = splitTextByTokenWindow(text, NaN);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.join("")).toContain("Hello");
  });

  it("splits text with fallback window when maxTokens is zero or negative", () => {
    const text = "Sample text for zero token budget";
    const zeroChunks = splitTextByTokenWindow(text, 0);
    expect(zeroChunks.length).toBeGreaterThan(0);

    const negativeChunks = splitTextByTokenWindow(text, -5);
    expect(negativeChunks.length).toBeGreaterThan(0);
  });

  it("jsonBytes safely returns 0 without throwing on circular object structures", () => {
    const circularObj: any = { name: "circular-metadata" };
    circularObj.self = circularObj;

    expect(() => jsonBytes(circularObj)).not.toThrow();
    expect(jsonBytes(circularObj)).toBe(0);
  });
});
