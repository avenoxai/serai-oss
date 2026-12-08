import { describe, expect, it } from "vitest";

import { resolveCommandSurface } from "../src/surface-resolution.js";
import { agentEnrollmentFallbackWarning } from "../src/surface-detect.js";

describe("agent enrollment fallback warning", () => {
  const enrollment = { surface: "codex" as const, surfaces: ["codex", "claude-code"] as const };

  it("does not warn when a shared enrollment covers the detected surface", () => {
    expect(agentEnrollmentFallbackWarning("claude-code", undefined, enrollment)).toBeUndefined();
  });

  it("warns when the detected surface is missing from the enrollment", () => {
    expect(agentEnrollmentFallbackWarning("hermes", undefined, enrollment)).toContain("using codex agent enrollment for hermes");
  });

  it("does not warn for an explicit or absent detected surface", () => {
    expect(agentEnrollmentFallbackWarning("hermes", "hermes", enrollment)).toBeUndefined();
    expect(agentEnrollmentFallbackWarning(undefined, undefined, enrollment)).toBeUndefined();
  });
});

/**
 * SKR-14 / BL-1742(b): the precedence itself is correct (a codex-bound token inside a Claude Code
 * Bash call really is a codex actor), but nothing recorded that the host could be OBSERVED to be a
 * different runtime — so "94.9 % of forge intake is codex" was unfalsifiable.
 *
 * Revise round 1 (S5-REVIEW MAJOR-1/2/3): `observedMedium` is now runtime evidence only, so a
 * `SERAI_INVOKING_SURFACE` declaration can no longer echo itself into the field that is supposed to
 * check it. Every assertion below that carries a conflict names which precedence branch produced it.
 */
describe("resolveCommandSurface conflict reporting — declared markers (the dominant population)", () => {
  it("reports the contradiction for a codex-stamped lane inside a Claude Code host", () => {
    // MAJOR-1: fleet-supervisor stamps SERAI_INVOKING_SURFACE on every spawned lane, so this is the
    // normal shape of codex intake. Before the fix this returned observedMedium "codex" and no conflict.
    const result = resolveCommandSurface({
      enrollmentSurface: "codex",
      env: { SERAI_INVOKING_SURFACE: "codex", CLAUDECODE: "1" }
    });

    expect(result.surface).toBe("codex");
    expect(result.source).toBe("env");
    expect(result.observedMedium).toBe("claude-code");
    expect(result.conflict).toEqual({
      observedMedium: "claude-code",
      observedSurface: "claude-code",
      observedMedia: ["claude-code"],
      resolvedSurface: "codex",
      signal: "declared"
    });
  });

  it("reports a declared SERAI_MCP_SURFACE contradicted by the host markers", () => {
    const result = resolveCommandSurface({
      env: { SERAI_MCP_SURFACE: "chatgpt-desktop", CLAUDE_CODE_ENTRYPOINT: "cli" }
    });

    expect(result.surface).toBe("chatgpt-desktop");
    expect(result.conflict).toMatchObject({ resolvedSurface: "chatgpt-desktop", signal: "declared" });
  });

  it("does not report a conflict when the declared surface IS the observed runtime", () => {
    const result = resolveCommandSurface({
      enrollmentSurface: "codex",
      env: { SERAI_INVOKING_SURFACE: "claude-code", CLAUDECODE: "1" }
    });

    expect(result.surface).toBe("claude-code");
    expect(result.observedMedium).toBe("claude-code");
    expect(Object.hasOwn(result, "conflict")).toBe(false);
  });

  it("does not report a conflict for a genuine Codex lane that carries its own host markers", () => {
    // A codex lane spawned from a Claude Code Bash call inherits CLAUDECODE while setting its own
    // CODEX_SESSION_ID. Both media are evidence; the resolved surface is corroborated by one of them,
    // so this must NOT be counted as drift or every real lane becomes a false positive.
    const result = resolveCommandSurface({
      env: { SERAI_INVOKING_SURFACE: "codex", CLAUDECODE: "1", CODEX_SESSION_ID: "sess_fake_codex" }
    });

    expect(result.surface).toBe("codex");
    expect(result.observedMedium).toBe("claude-code");
    expect(Object.hasOwn(result, "conflict")).toBe(false);
  });
});

describe("resolveCommandSurface conflict reporting — the OMP medium reaches surfaceConflict", () => {
  it("judges an omp runtime medium resolving to the codex policy surface as agreement", () => {
    // MAJOR-3: this now travels through surfaceConflict (observedSurfaces === ["codex"]) instead of
    // returning before it, so the omp -> codex mapping is what makes it agreement.
    const result = resolveCommandSurface({
      enrollmentSurface: "hermes",
      env: { SERAI_RUNTIME_MEDIUM: "omp" }
    });

    expect(result.surface).toBe("codex");
    expect(result.observedMedium).toBe("omp");
    expect(Object.hasOwn(result, "conflict")).toBe(false);
  });

  it("reports a conflict when an omp runtime medium does not corroborate the resolved surface", () => {
    // Proves the previous case is agreement because of the omp -> codex mapping, not because an omp
    // medium can never conflict: the same medium against a hermes resolution DOES conflict.
    const result = resolveCommandSurface({
      enrollmentSurface: "hermes",
      env: { SERAI_RUNTIME_MEDIUM: "omp", SERAI_INVOKING_SURFACE: "hermes" }
    });

    expect(result.surface).toBe("hermes");
    expect(result.conflict).toEqual({
      observedMedium: "omp",
      observedSurface: "codex",
      observedMedia: ["omp"],
      resolvedSurface: "hermes",
      signal: "declared"
    });
  });
});

describe("resolveCommandSurface conflict reporting — the enrollment branch (E6)", () => {
  it("reports the enrollment-over-sniff contradiction that produced E6", () => {
    const result = resolveCommandSurface({ enrollmentSurface: "codex", env: { CLAUDECODE: "1" } });

    expect(result.surface).toBe("codex");
    expect(result.source).toBe("enrollment");
    expect(result.observedMedium).toBe("claude-code");
    expect(result.conflict).toEqual({
      observedMedium: "claude-code",
      observedSurface: "claude-code",
      observedMedia: ["claude-code"],
      resolvedSurface: "codex",
      signal: "enrollment"
    });
  });

  it.each([
    ["CLAUDE_CODE_ENTRYPOINT", { CLAUDE_CODE_ENTRYPOINT: "cli" }],
    ["CLAUDE_CODE_SESSION_ID", { CLAUDE_CODE_SESSION_ID: "sess_fake_claude" }]
  ])("observes the Claude Code host through %s too", (_label, env) => {
    const result = resolveCommandSurface({ enrollmentSurface: "hermes", env });

    expect(result.observedMedium).toBe("claude-code");
    expect(result.conflict).toMatchObject({ resolvedSurface: "hermes", observedSurface: "claude-code" });
  });

  it("observes the Codex host through its session markers", () => {
    const result = resolveCommandSurface({
      enrollmentSurface: "claude-code",
      env: { CODEX_THREAD_ID: "thread_fake_codex" }
    });

    expect(result.observedMedium).toBe("codex");
    expect(result.conflict).toMatchObject({
      observedSurface: "codex",
      resolvedSurface: "claude-code",
      signal: "enrollment"
    });
  });
});

describe("resolveCommandSurface conflict reporting — the default branch", () => {
  it("reports a conflict when only the bare default named the surface", () => {
    // CLAUDE_CODE_SESSION_ID is runtime evidence but binds no surface, so precedence falls all the
    // way to the default. That default is exactly the claim worth flagging.
    const result = resolveCommandSurface({ env: { CLAUDE_CODE_SESSION_ID: "sess_fake_claude" } });

    expect(result.surface).toBe("codex");
    expect(result.source).toBe("default");
    expect(result.conflict).toEqual({
      observedMedium: "claude-code",
      observedSurface: "claude-code",
      observedMedia: ["claude-code"],
      resolvedSurface: "codex",
      signal: "default"
    });
  });
});

describe("resolveCommandSurface conflict reporting — what is deliberately NOT drift", () => {
  it("does not report a conflict when the caller declared the surface with --surface", () => {
    const result = resolveCommandSurface({
      explicitSurface: "codex",
      enrollmentSurface: "hermes",
      env: { CLAUDECODE: "1" }
    });

    expect(result.surface).toBe("codex");
    expect(result.source).toBe("flag");
    expect(result.observedMedium).toBe("claude-code");
    expect(Object.hasOwn(result, "conflict")).toBe(false);
  });

  it.each([
    ["cli", "cli" as const],
    ["skill", "skill" as const]
  ])("treats a host-agnostic %s enrollment inside a Claude Code host as unspecific, not drift", (_label, surface) => {
    // MINOR-4: `cli` and `skill` describe how the hub was entered, not which runtime is executing.
    const result = resolveCommandSurface({ enrollmentSurface: surface, env: { CLAUDECODE: "1" } });

    expect(result.surface).toBe(surface);
    expect(Object.hasOwn(result, "conflict")).toBe(false);
  });

  it("treats claude-managed-agent inside a Claude Code host as the same host family", () => {
    const result = resolveCommandSurface({
      enrollmentSurface: "claude-managed-agent",
      env: { CLAUDECODE: "1" }
    });

    expect(result.surface).toBe("claude-managed-agent");
    expect(Object.hasOwn(result, "conflict")).toBe(false);
  });

  it("still reports a non-family surface inside a Claude Code host", () => {
    // Guards the equivalence set from widening into "nothing is ever drift".
    expect(resolveCommandSurface({ enrollmentSurface: "cursor", env: { CLAUDECODE: "1" } }).conflict)
      .toMatchObject({ observedSurface: "claude-code", resolvedSurface: "cursor" });
  });

  it("does not report a conflict when the legacy sniff itself is the resolution", () => {
    const result = resolveCommandSurface({ env: { CLAUDECODE: "1" } });

    expect(result).toEqual({ surface: "claude-code", source: "env", observedMedium: "claude-code", observedMedia: ["claude-code"] });
  });

  it("does not invent a conflict when nothing was observed", () => {
    const enrolled = resolveCommandSurface({ enrollmentSurface: "codex", env: {} });
    const bare = resolveCommandSurface({ env: {} });

    expect(enrolled).toEqual({ surface: "codex", source: "enrollment", observedMedium: null, observedMedia: [] });
    expect(bare).toEqual({ surface: "codex", source: "default", observedMedium: null, observedMedia: [] });
  });

  it.each([
    ["an unrecognized SERAI_RUNTIME_MEDIUM value", { SERAI_RUNTIME_MEDIUM: "not-a-surface" }],
    ["a blank Claude Code entrypoint", { CLAUDE_CODE_ENTRYPOINT: "   " }],
    ["a CLAUDECODE value other than 1", { CLAUDECODE: "0" }],
    ["a config-dir marker that must never bind a surface", { CODEX_HOME: "/tmp/fake-codex-home" }]
  ])("ignores %s rather than calling it evidence", (_label, env) => {
    const result = resolveCommandSurface({ enrollmentSurface: "hermes", env });

    expect(result).toEqual({ surface: "hermes", source: "enrollment", observedMedium: null, observedMedia: [] });
  });
});

describe("resolveCommandSurface persisted-shape guarantees", () => {
  it("omits the conflict key entirely rather than setting it undefined", () => {
    // Necessary because bare toEqual treats an undefined-valued key as absent, so the closed-shape
    // assertions elsewhere would not catch a regression here on their own.
    const clean = resolveCommandSurface({ enrollmentSurface: "codex", env: {} });
    expect(Object.hasOwn(clean, "conflict")).toBe(false);
    expect(Object.keys(clean).sort()).toEqual(["observedMedia", "observedMedium", "source", "surface"]);
  });

  it("serializes the additive observedMedia field even when no runtime was observed", () => {
    expect(JSON.parse(JSON.stringify(resolveCommandSurface({ enrollmentSurface: "codex", env: {} })))).toEqual({
      surface: "codex",
      source: "enrollment",
      observedMedium: null,
      observedMedia: []
    });
  });

  it("never changes the surface it returns because of a conflict", () => {
    const withSniff = resolveCommandSurface({ enrollmentSurface: "codex", env: { CLAUDECODE: "1" } });
    const withoutSniff = resolveCommandSurface({ enrollmentSurface: "codex", env: {} });

    expect(withSniff.conflict).toBeDefined();
    expect(withoutSniff.conflict).toBeUndefined();
    expect(withSniff.surface).toBe(withoutSniff.surface);
    expect(withSniff.source).toBe(withoutSniff.source);
  });
});
