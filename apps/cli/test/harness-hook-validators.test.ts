import { describe, expect, it } from "vitest";
import { assertSurface } from "../src/harness-hook-validators.js";

const expectedSurfaces = [
  "mcp",
  "cli",
  "skill",
  "web",
  "codex",
  "claude-code",
  "chatgpt-desktop",
  "claude-desktop",
  "cursor",
  "hermes",
  "flowly",
  "openclaw",
  "claude-managed-agent"
] as const;

describe("harness hook surface validator contract", () => {
  it("accepts every agent surface in canonical order", () => {
    expect(expectedSurfaces.map(assertSurface)).toEqual(expectedSurfaces);
  });

  it.each(["unknown", "", "CODEX", " codex", "codex ", "claude", "managed-agent"])("preserves the exact error and ordered choices for %j", (surface) => {
    expect(() => assertSurface(surface)).toThrowError(
      new Error(`Unknown surface "${surface}". Expected one of: ${expectedSurfaces.join(", ")}`)
    );
  });
});
