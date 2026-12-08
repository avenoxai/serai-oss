import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const contextToolSource = readFileSync(new URL("../src/tools/context.ts", import.meta.url), "utf8");

describe("context frame purpose MCP contract", () => {
  it("accepts framePurpose and knownStateHash on frame/session tools", () => {
    expect(contextToolSource).toContain('z.enum(["boot", "reanchor", "gate", "delegate", "liveness"])');
    expect(contextToolSource.match(/framePurpose: contextFramePurposeSchema\.optional\(\)/g)?.length).toBeGreaterThanOrEqual(2);
    expect(contextToolSource.match(/knownStateHash: z\.string\(\)\.optional\(\)/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it("defaults hub_session_start to boot and builds frames without the legacy host compiler", () => {
    expect(contextToolSource).toContain('framePurpose: input.framePurpose ?? "boot"');
    expect(contextToolSource).toContain("buildContextFrameFromBundle");
    expect(contextToolSource).not.toContain("compileContextFrameForHost");
  });
});
