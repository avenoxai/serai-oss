import { describe, expect, it } from "vitest";
import { AGENT_SURFACES, isAgentSurface } from "../src/agent-enrollment.js";
import { agentSurfaceArrayField, agentSurfaceField } from "../src/tool-executors/field-parsers.js";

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

describe("agent surface registry contract", () => {
  it("preserves every accepted surface in canonical order", () => {
    expect(AGENT_SURFACES).toEqual(expectedSurfaces);
    expect(expectedSurfaces.every((surface) => isAgentSurface(surface))).toBe(true);
  });

  it("keeps the native parser acceptance and fallback behavior", () => {
    expect(expectedSurfaces.map((surface) => agentSurfaceField({ surface }, "surface", "cli"))).toEqual(expectedSurfaces);
    expect(agentSurfaceField({}, "surface", "codex")).toBe("codex");
    expect(agentSurfaceArrayField({ surfaces: [...expectedSurfaces] }, "surfaces")).toEqual(expectedSurfaces);
  });

  it.each(["unknown", "", "CODEX", " codex", "codex ", "claude", "managed-agent"])("rejects the non-surface %j", (surface) => {
    expect(isAgentSurface(surface)).toBe(false);
  });

  it.each([undefined, null, 42, false, {}, ""])("preserves scalar fallback for %j", (surface) => {
    expect(agentSurfaceField({ surface }, "surface", "codex")).toBe("codex");
  });

  it.each(["unknown", "CODEX", " codex", "codex "])("preserves the native parser's exact rejection for %j", (surface) => {
    const choices = expectedSurfaces.join(", ");
    expect(() => agentSurfaceField({ surface }, "surface", "cli")).toThrowError(
      new Error(`surface must be one of ${choices}.`)
    );
    expect(() => agentSurfaceArrayField({ surfaces: ["codex", surface] }, "surfaces")).toThrowError(
      new Error(`surfaces must be one of ${choices}.`)
    );
  });

  it("preserves missing, empty, duplicate and ordered array values", () => {
    expect(agentSurfaceArrayField({}, "surfaces")).toBeUndefined();
    expect(agentSurfaceArrayField({ surfaces: [] }, "surfaces")).toEqual([]);
    expect(agentSurfaceArrayField({ surfaces: ["codex", "cli", "codex"] }, "surfaces")).toEqual(["codex", "cli", "codex"]);
    expect(() => agentSurfaceArrayField({ surfaces: [""] }, "surfaces")).toThrowError(
      new Error(`surfaces must be one of ${expectedSurfaces.join(", ")}.`)
    );
  });

  it.each([null, "codex", 42, ["codex", 42]])("preserves the malformed array error for %j", (surfaces) => {
    expect(() => agentSurfaceArrayField({ surfaces }, "surfaces")).toThrowError(
      new Error("surfaces must be an array of strings.")
    );
  });
});
