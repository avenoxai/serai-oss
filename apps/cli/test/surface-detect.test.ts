import { AGENT_SURFACES } from "@serai/core/hook";
import { describe, expect, it } from "vitest";

import {
  describeObservedRuntime,
  detectInvokingSurface,
  detectRuntimeMedia,
  detectTrustedRuntimeSurface,
  isSameHostFamily,
  policySurfaceForRuntimeMedium,
  resolveEffectiveSurface
} from "../src/surface-detect.js";

describe("detectInvokingSurface", () => {
  it("recognizes every surface in the core registry as a declared runtime surface", () => {
    // The detector's membership set is derived from AGENT_SURFACES; a surface added to core
    // must be declarable through every trusted marker without a second edit here.
    expect(AGENT_SURFACES.length).toBeGreaterThan(0);
    for (const surface of AGENT_SURFACES) {
      expect(detectInvokingSurface({ SERAI_INVOKING_SURFACE: surface })).toBe(surface);
      expect(detectInvokingSurface({ SERAI_MCP_SURFACE: surface })).toBe(surface);
      expect(detectRuntimeMedia({ SERAI_RUNTIME_MEDIUM: surface })).toEqual([surface]);
    }
    expect(detectInvokingSurface({ SERAI_INVOKING_SURFACE: "not-a-surface" })).toBeUndefined();
  });

  it("detects claude-code from CLAUDECODE=1", () => {
    expect(detectInvokingSurface({ CLAUDECODE: "1" })).toBe("claude-code");
  });

  it("detects claude-code from CLAUDE_CODE_ENTRYPOINT", () => {
    expect(detectInvokingSurface({ CLAUDE_CODE_ENTRYPOINT: "cli" })).toBe("claude-code");
  });

  it("prefers SERAI_INVOKING_SURFACE over legacy harness markers", () => {
    expect(detectInvokingSurface({ SERAI_INVOKING_SURFACE: "codex", CLAUDECODE: "1" })).toBe("codex");
    expect(detectTrustedRuntimeSurface({ SERAI_INVOKING_SURFACE: "codex" })).toMatchObject({
      observedMedium: "codex",
      surface: "codex",
      source: "env"
    });
  });

  it("recognizes Flowly from an explicit trusted launcher stamp", () => {
    expect(detectTrustedRuntimeSurface({ SERAI_INVOKING_SURFACE: "flowly" })).toMatchObject({
      observedMedium: "flowly",
      surface: "flowly",
      source: "env"
    });
  });

  it("maps OMP runtime medium to the Codex policy surface", () => {
    expect(detectTrustedRuntimeSurface({ SERAI_RUNTIME_MEDIUM: "omp" })).toMatchObject({
      observedMedium: "omp",
      surface: "codex"
    });
  });

  it("honors an explicit requested surface without treating the rival declaration as observation", () => {
    expect(resolveEffectiveSurface({
      requestedSurface: "claude-code",
      surfaceFlagProvided: true,
      env: { SERAI_INVOKING_SURFACE: "codex" }
    })).toMatchObject({
      observedMedium: "unknown",
      observedMedia: [],
      requestedSurface: "claude-code",
      effectiveSurface: "claude-code",
      surfaceSource: "flag",
      corrected: false,
      forced: true
    });
  });

  it.each([
    ["empty env", {}],
    ["CLAUDECODE empty string (test-harness scrub)", { CLAUDECODE: "" }],
    ["CLAUDECODE not '1'", { CLAUDECODE: "0" }],
    ["CLAUDE_CODE_ENTRYPOINT whitespace", { CLAUDE_CODE_ENTRYPOINT: "  " }],
    ["unrelated vars only", { CODEX_HOME: "/home/x/.codex", TERM_PROGRAM: "cursor" }]
  ] as const)("returns undefined for %s (never guesses a surface)", (_label, env) => {
    expect(detectInvokingSurface(env as NodeJS.ProcessEnv)).toBeUndefined();
  });
});

describe("resolveEffectiveSurface explicit surface precedence", () => {
  it("honors an explicit --surface over a trusted CLAUDECODE runtime", () => {
    const resolution = resolveEffectiveSurface({
      requestedSurface: "codex",
      surfaceFlagProvided: true,
      env: { CLAUDECODE: "1" }
    });
    expect(resolution).toMatchObject({
      observedMedium: "claude-code", // the observation is still recorded for audit
      requestedSurface: "codex",
      effectiveSurface: "codex", // ...but the explicit flag wins
      surfaceSource: "flag",
      corrected: false,
      forced: true
    });
    expect(resolution.warning).toMatch(/honored explicit surface codex/);
    expect(resolution.warning).toMatch(/claude-code/);
  });

  it("does NOT force when no explicit --surface flag was provided (default surface stays correctable)", () => {
    const resolution = resolveEffectiveSurface({
      requestedSurface: "codex",
      surfaceFlagProvided: false,
      forceSurface: true,
      env: { CLAUDECODE: "1" }
    });
    expect(resolution).toMatchObject({
      effectiveSurface: "claude-code", // trusted runtime still wins without an explicit flag
      corrected: true,
      forced: false
    });
  });

  it("is a no-op (no override warning) when explicit and the runtime already agrees", () => {
    const resolution = resolveEffectiveSurface({
      requestedSurface: "codex",
      surfaceFlagProvided: true,
      env: {} // no trusted runtime observed
    });
    expect(resolution).toMatchObject({
      observedMedium: "unknown",
      effectiveSurface: "codex",
      corrected: false,
      forced: false
    });
    expect(resolution.warning).toBeUndefined();
  });

  it("explicit --surface beats strict when ambient runtime markers disagree", () => {
    const resolution = resolveEffectiveSurface({
      requestedSurface: "codex",
      surfaceFlagProvided: true,
      strictSurface: true,
      env: { CLAUDECODE: "1" }
    });
    expect(resolution).toMatchObject({
      effectiveSurface: "codex",
      corrected: false, // not corrected => the strict-mismatch throw never fires
      strict: true,
      forced: true
    });
  });

  it("leaves implicit default correction untouched (regression guard)", () => {
    const resolution = resolveEffectiveSurface({
      requestedSurface: "codex",
      surfaceFlagProvided: false,
      env: { CLAUDECODE: "1" }
    });
    expect(resolution).toMatchObject({
      effectiveSurface: "claude-code",
      corrected: true,
      forced: false
    });
  });

  it("honors explicit claude-code under a rival surface declaration symmetrically", () => {
    const resolution = resolveEffectiveSurface({
      requestedSurface: "claude-code",
      surfaceFlagProvided: true,
      env: { SERAI_INVOKING_SURFACE: "codex" }
    });
    expect(resolution).toMatchObject({
      observedMedium: "unknown",
      observedMedia: [],
      requestedSurface: "claude-code",
      effectiveSurface: "claude-code",
      surfaceSource: "flag",
      corrected: false,
      forced: true
    });
    expect(resolution.warning).toMatch(/honored explicit surface claude-code/);
  });

  it("pins a later hook to its established session surface over an explicit stale hook flag", () => {
    const resolution = resolveEffectiveSurface({
      requestedSurface: "codex",
      surfaceFlagProvided: true,
      hookSurface: true,
      establishedSessionSurface: "claude-code",
      env: { SERAI_INVOKING_SURFACE: "codex" }
    });
    expect(resolution).toMatchObject({
      observedMedium: "unknown",
      observedMedia: [],
      requestedSurface: "codex",
      effectiveSurface: "claude-code",
      surfaceSource: "session",
      corrected: true,
      forced: false
    });
    expect(resolution.warning).toMatch(/established session surface claude-code/);
  });

  it("does not report forced when an established session pin outranks --forceSurface", () => {
    const resolution = resolveEffectiveSurface({
      requestedSurface: "codex",
      surfaceFlagProvided: true,
      forceSurface: true,
      hookSurface: true,
      establishedSessionSurface: "claude-code",
      env: { SERAI_INVOKING_SURFACE: "codex" }
    });
    // The pin won, so the forced surface was NOT honored; reporting `forced: true` here would
    // make the provenance record contradict its own effectiveSurface.
    expect(resolution).toMatchObject({
      requestedSurface: "codex",
      effectiveSurface: "claude-code",
      surfaceSource: "session",
      corrected: true,
      forced: false
    });
  });

  it("still reports forced when --forceSurface is honored with no established session pin", () => {
    const resolution = resolveEffectiveSurface({
      requestedSurface: "codex",
      surfaceFlagProvided: true,
      forceSurface: true,
      hookSurface: true,
      establishedSessionSurface: undefined,
      env: { SERAI_INVOKING_SURFACE: "codex" }
    });
    expect(resolution).toMatchObject({
      effectiveSurface: "codex",
      corrected: false,
      forced: true
    });
  });
});

describe("detectRuntimeMedia", () => {
  it("returns nothing when the environment carries no runtime evidence", () => {
    expect(detectRuntimeMedia({})).toEqual([]);
  });

  it("reads the first-party medium attestation, which is the only way omp is observable", () => {
    expect(detectRuntimeMedia({ SERAI_RUNTIME_MEDIUM: "omp" })).toEqual(["omp"]);
    expect(detectRuntimeMedia({ SERAI_RUNTIME_MEDIUM: "oh-my-pi" })).toEqual(["omp"]);
  });

  it.each([
    ["CLAUDECODE", { CLAUDECODE: "1" }],
    ["CLAUDE_CODE_ENTRYPOINT", { CLAUDE_CODE_ENTRYPOINT: "cli" }],
    ["CLAUDE_CODE_SESSION_ID", { CLAUDE_CODE_SESSION_ID: "sess_fake_claude" }]
  ])("observes the Claude Code host through %s", (_label, env) => {
    expect(detectRuntimeMedia(env)).toEqual(["claude-code"]);
  });

  it.each([
    ["CODEX_SESSION_ID", { CODEX_SESSION_ID: "sess_fake_codex" }],
    ["CODEX_THREAD_ID", { CODEX_THREAD_ID: "thread_fake_codex" }]
  ])("observes the Codex host through %s", (_label, env) => {
    expect(detectRuntimeMedia(env)).toEqual(["codex"]);
  });

  it("does NOT treat a surface DECLARATION as runtime evidence", () => {
    // The whole point of the split: a declaration that echoed itself into the observation could
    // never contradict itself, which is how the E6 population stayed invisible.
    expect(detectRuntimeMedia({ SERAI_INVOKING_SURFACE: "codex" })).toEqual([]);
    expect(detectRuntimeMedia({ SERAI_MCP_SURFACE: "claude-desktop" })).toEqual([]);
  });

  it.each([
    ["CODEX_HOME", { CODEX_HOME: "/tmp/fake-codex-home" }],
    ["HERMES_HOME", { HERMES_HOME: "/tmp/fake-hermes-home" }],
    ["FLOWLY_HOME", { FLOWLY_HOME: "/tmp/fake-flowly-home" }]
  ])("refuses the config-directory marker %s, which a user may export globally", (_label, env) => {
    expect(detectRuntimeMedia(env)).toEqual([]);
  });

  it("reports every observed medium strongest-first, attestation ahead of host sniffs", () => {
    expect(detectRuntimeMedia({
      SERAI_RUNTIME_MEDIUM: "omp",
      CLAUDECODE: "1",
      CODEX_SESSION_ID: "sess_fake_codex"
    })).toEqual(["omp", "claude-code", "codex"]);
  });

  it("dedupes when several markers evidence the same medium", () => {
    expect(detectRuntimeMedia({
      SERAI_RUNTIME_MEDIUM: "claude-code",
      CLAUDECODE: "1",
      CLAUDE_CODE_ENTRYPOINT: "cli"
    })).toEqual(["claude-code"]);
  });

  it.each([
    ["an unrecognized value", { SERAI_RUNTIME_MEDIUM: "not-a-surface" }],
    ["a blank value", { SERAI_RUNTIME_MEDIUM: "   " }],
    ["a CLAUDECODE value other than 1", { CLAUDECODE: "0" }],
    ["a whitespace-only session id", { CODEX_SESSION_ID: "   " }]
  ])("ignores %s", (_label, env) => {
    expect(detectRuntimeMedia(env)).toEqual([]);
  });

  it("never reports the unknown medium", () => {
    expect(detectRuntimeMedia({ SERAI_RUNTIME_MEDIUM: "unknown" })).toEqual([]);
  });
});

describe("isSameHostFamily", () => {
  it.each([
    ["an identical surface", "codex", "codex"],
    ["claude-managed-agent inside claude-code", "claude-code", "claude-managed-agent"],
    ["claude-code inside claude-managed-agent", "claude-managed-agent", "claude-code"],
    ["a host-agnostic cli resolution", "claude-code", "cli"],
    ["a host-agnostic skill resolution", "codex", "skill"]
  ] as const)("treats %s as the same family", (_label, observed, resolved) => {
    expect(isSameHostFamily(observed, resolved)).toBe(true);
  });

  it.each([
    ["codex observed as claude-code", "claude-code", "codex"],
    ["cursor observed as claude-code", "claude-code", "cursor"],
    ["hermes observed as codex", "codex", "hermes"]
  ] as const)("treats %s as drift", (_label, observed, resolved) => {
    expect(isSameHostFamily(observed, resolved)).toBe(false);
  });

  it("does not make a host-agnostic OBSERVED medium excuse every resolution", () => {
    // The allowance is for an unspecific RESOLUTION, not an unspecific observation.
    expect(isSameHostFamily("cli", "codex")).toBe(false);
  });
});

describe("policySurfaceForRuntimeMedium", () => {
  it.each([
    ["omp", "codex"],
    ["codex", "codex"],
    ["claude-code", "claude-code"],
    ["hermes", "hermes"],
    ["mcp", "mcp"]
  ] as const)("maps the %s medium onto the %s policy surface", (medium, expected) => {
    expect(policySurfaceForRuntimeMedium(medium)).toBe(expected);
  });

  it("binds no surface for a medium that carries no attribution", () => {
    expect(policySurfaceForRuntimeMedium("unknown")).toBeUndefined();
    expect(policySurfaceForRuntimeMedium(undefined)).toBeUndefined();
  });

  it("agrees with the surface detectTrustedRuntimeSurface derives from the same medium", () => {
    const trusted = detectTrustedRuntimeSurface({ SERAI_RUNTIME_MEDIUM: "omp" });
    expect(trusted).toBeDefined();
    expect(policySurfaceForRuntimeMedium(trusted!.observedMedium)).toBe(trusted!.surface);
  });
});

describe("describeObservedRuntime (surface-mismatch message)", () => {
  it("names the declared surface instead of 'unknown' when a declaration drove the correction", () => {
    const resolution = resolveEffectiveSurface({
      requestedSurface: "codex",
      surfaceFlagProvided: false,
      env: { SERAI_INVOKING_SURFACE: "claude-code" }
    });
    expect(resolution).toMatchObject({ corrected: true, effectiveSurface: "claude-code", observedMedium: "unknown" });
    expect(describeObservedRuntime(resolution)).toBe("claude-code (declared; no runtime evidence observed)");
  });

  it("names the observed medium when runtime evidence exists", () => {
    const resolution = resolveEffectiveSurface({
      requestedSurface: "codex",
      surfaceFlagProvided: false,
      env: { CLAUDECODE: "1" }
    });
    expect(describeObservedRuntime(resolution)).toBe("claude-code");
  });
});

describe("observed media are evidence, never authority", () => {
  const AUTHORITY_FIELDS = ["requestedSurface", "requestedSurfaceSource", "effectiveSurface", "surfaceSource", "corrected", "strict", "forced", "warning"] as const;
  const authorityOf = (resolution: ReturnType<typeof resolveEffectiveSurface>): Record<string, unknown> =>
    Object.fromEntries(AUTHORITY_FIELDS.map((field) => [field, resolution[field]]));
  // Markers only `detectRuntimeMedia` reads: no surface is ever bound from them.
  const EVIDENCE_ONLY = { CLAUDE_CODE_SESSION_ID: "session-1", CODEX_SESSION_ID: "session-2", CODEX_THREAD_ID: "thread-3" };

  it.each([
    ["no flag, empty env", { requestedSurface: "codex", surfaceFlagProvided: false }, {}],
    ["no flag, declared surface", { requestedSurface: "codex", surfaceFlagProvided: false }, { SERAI_INVOKING_SURFACE: "hermes" }],
    ["no flag, MCP declaration", { requestedSurface: "codex", surfaceFlagProvided: false }, { SERAI_MCP_SURFACE: "cursor" }],
    ["no flag, strict", { requestedSurface: "codex", surfaceFlagProvided: false, strictSurface: true }, { SERAI_INVOKING_SURFACE: "flowly" }],
    ["explicit flag", { requestedSurface: "hermes", surfaceFlagProvided: true }, {}],
    ["explicit flag over a rival declaration", { requestedSurface: "claude-code", surfaceFlagProvided: true }, { SERAI_INVOKING_SURFACE: "codex" }],
    ["hook surface", { requestedSurface: "flowly", surfaceFlagProvided: true, hookSurface: true }, { SERAI_INVOKING_SURFACE: "codex" }],
    ["session pin", { requestedSurface: "codex", surfaceFlagProvided: true, hookSurface: true, establishedSessionSurface: "hermes" }, {}]
  ] as const)("extra evidence-only markers never move the bound surface (%s)", (_label, input, env) => {
    const bare = resolveEffectiveSurface({ ...input, env: { ...env } });
    const withEvidence = resolveEffectiveSurface({ ...input, env: { ...env, ...EVIDENCE_ONLY } });

    expect(authorityOf(withEvidence)).toEqual(authorityOf(bare));
    expect(bare.observedMedia).toEqual([]);
    expect(bare.observedMedium).toBe("unknown");
    expect(withEvidence.observedMedia).toEqual(["claude-code", "codex"]);
    expect(withEvidence.observedMedium).toBe("claude-code");
  });

  it("keeps the rival declaration on a forced row through the warning, not through observedMedium", () => {
    const resolution = resolveEffectiveSurface({
      requestedSurface: "claude-code",
      surfaceFlagProvided: true,
      env: { SERAI_INVOKING_SURFACE: "codex", CLAUDECODE: "1" }
    });
    expect(resolution).toMatchObject({ effectiveSurface: "claude-code", forced: true, observedMedium: "claude-code", observedMedia: ["claude-code"] });
    expect(resolution.warning).toMatch(/over the observed codex runtime/);
  });

  it("derives observedMedium from the list for every env, and never returns the caller's array", () => {
    for (const env of [{}, { SERAI_RUNTIME_MEDIUM: "omp" }, { CLAUDECODE: "1", CODEX_THREAD_ID: "t" }, { SERAI_RUNTIME_MEDIUM: "not-a-medium" }]) {
      const resolution = resolveEffectiveSurface({ requestedSurface: "codex", surfaceFlagProvided: false, env });
      expect(resolution.observedMedia).toEqual(detectRuntimeMedia(env));
      expect(resolution.observedMedia).not.toContain("unknown");
      expect(resolution.observedMedium).toBe(resolution.observedMedia[0] ?? "unknown");
    }
  });
});
