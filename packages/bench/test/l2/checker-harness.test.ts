import { describe, expect, it } from "vitest";
import { runL2Checker } from "../../src/l2/checkers.js";

describe("runL2Checker", () => {
  it("returns checker failures unchanged", async () => {
    const result = await runL2Checker(() => ({ success: false, evidence: ["missing artifact"] }), "/tmp/workdir");
    expect(result).toEqual({ success: false, evidence: ["missing artifact"] });
  });

  it("catches thrown checker errors as binary failures", async () => {
    const result = await runL2Checker(() => {
      throw new Error("boom");
    }, "/tmp/workdir");
    expect(result.success).toBe(false);
    expect(result.evidence.join("\n")).toMatch(/checker threw: Error: boom/);
  });

  it("normalizes malformed checker output to failure", async () => {
    const result = await runL2Checker(() => ({ success: true, evidence: [404] } as never), "/tmp/workdir");
    expect(result).toEqual({ success: false, evidence: ["checker result evidence must be string[]"] });
  });
});
