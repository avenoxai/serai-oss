import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { Command } from "@oclif/core";
import { describe, expect, it, vi } from "vitest";

import {
  buildDoctorExecutionPlan,
  buildDoctorIdentityReport,
  doctorIdentityVerified,
  executeDoctorPlan,
  hydrateDoctorStoreForPlan
} from "../src/doctor-probe.js";
import {
  buildDoctorRuntimeReport,
  collectDoctorProcessCensus,
  composeDoctorOperationalReport,
  type DoctorProcessCensus
} from "../src/doctor-census.js";
import { writeAgentConfig } from "../src/agent-config.js";
import { buildCommandHelpPayload, renderCommandHelp } from "../src/cli-help.js";

const emptyCensus: DoctorProcessCensus = {
  bounded: {
    maxTempHomes: 128,
    maxProcessRows: 2_048,
    maxFleetManifests: 64,
    maxArtifactErrors: 64,
    staleCodexThresholdMs: 21_600_000
  },
  scanned: { tempHomes: 0, processRows: 0, ownedFleetProcessGroups: 0 },
  orphanBenchHomes: [],
  unownedDetachedSyncDaemons: [],
  staleCodexExecGroups: [],
  mcpServerProcesses: [],
  artifactErrors: [],
  artifactErrorsTruncated: false
};

describe("hub doctor local-first execution plan", () => {
  it.each([
    ["default", {}, false, undefined],
    ["verbose local", { verbose: true }, false, undefined],
    ["deep", { deep: true }, true, ["kernel", "host", "skills", "resourceAudience"]],
    ["probe implies deep", { probe: true }, true, ["kernel", "host", "skills", "resourceAudience", "receipts"]],
    ["deep probe", { deep: true, probe: true }, true, ["kernel", "host", "skills", "resourceAudience", "receipts"]]
  ])("plans %s with explicit audience evidence in deep modes", (_label, flags, roundTrip, sections) => {
    expect(buildDoctorExecutionPlan(flags)).toEqual({
      roundTrip,
      ...(sections ? { sections } : {})
    });
  });

  it("performs zero hydration by default and exactly one scoped hydrate for deep modes", async () => {
    const hydrate = vi.fn(async () => undefined);

    expect(await hydrateDoctorStoreForPlan(
      buildDoctorExecutionPlan({}),
      { workspaceId: "ws", projectId: "project" },
      hydrate
    )).toBe(false);
    expect(hydrate).not.toHaveBeenCalled();

    expect(await hydrateDoctorStoreForPlan(
      buildDoctorExecutionPlan({ deep: true }),
      { workspaceId: "ws", projectId: "project" },
      hydrate
    )).toBe(true);
    expect(hydrate).toHaveBeenCalledTimes(1);
    expect(hydrate).toHaveBeenLastCalledWith(
      { workspaceId: "ws", projectId: "project" },
      { sections: ["kernel", "host", "skills", "resourceAudience"] }
    );

    hydrate.mockClear();
    await hydrateDoctorStoreForPlan(
      buildDoctorExecutionPlan({ deep: true, probe: true }),
      { workspaceId: "ws" },
      hydrate
    );
    expect(hydrate).toHaveBeenCalledTimes(1);
    expect(hydrate).toHaveBeenLastCalledWith(
      { workspaceId: "ws" },
      { sections: ["kernel", "host", "skills", "resourceAudience", "receipts"] }
    );
  });

  it("routes the real dispatch seam locally by default and to one deep branch on opt-in", async () => {
    const local = vi.fn(() => "local");
    const roundTrip = vi.fn(() => "deep");
    expect(await executeDoctorPlan(buildDoctorExecutionPlan({}), { local, roundTrip })).toBe("local");
    expect(local).toHaveBeenCalledTimes(1);
    expect(roundTrip).not.toHaveBeenCalled();

    local.mockClear();
    expect(await executeDoctorPlan(buildDoctorExecutionPlan({ deep: true }), { local, roundTrip })).toBe("deep");
    expect(local).not.toHaveBeenCalled();
    expect(roundTrip).toHaveBeenCalledTimes(1);
    expect(roundTrip).toHaveBeenLastCalledWith({ roundTrip: true, sections: ["kernel", "host", "skills", "resourceAudience"] });
  });

  it("proves the hydration count and facet diet through Hub.dispatch across multiple surfaces", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "serai-doctor-dispatch-"));
    const homeDir = join(fixtureRoot, "home");
    const projectRoot = join(fixtureRoot, "repo");
    const storePath = join(fixtureRoot, "store.jsonl");
    const originalEnv = {
      SERAI_RUNTIME_MODE: process.env.SERAI_RUNTIME_MODE,
      SERAI_STORE_PATH: process.env.SERAI_STORE_PATH,
      SUPABASE_URL: process.env.SUPABASE_URL,
      NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
      SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY
    };

    mkdirSync(join(projectRoot, ".git"), { recursive: true });
    mkdirSync(join(projectRoot, ".serai"), { recursive: true });
    writeFileSync(join(projectRoot, ".serai", "config.json"), `${JSON.stringify({
      workspace: "ws_demo",
      project: "proj_serai",
      schemaVersion: 1
    }, null, 2)}\n`);
    for (const [surface, agentId] of [["codex", "agent_codex"], ["claude-code", "agent_claude"]] as const) {
      writeAgentConfig(homeDir, {
        token: `sat_FAKE_${surface}_xxxxxxxxxxxxxxxxxxxxxxxx`,
        agentId,
        enrollmentId: `enrollment-${surface}`,
        surface,
        hubUrl: "https://example.invalid",
        createdAt: "2026-08-27T00:00:00.000Z"
      });
    }

    process.env.SERAI_RUNTIME_MODE = "demo";
    process.env.SERAI_STORE_PATH = storePath;
    process.env.SUPABASE_URL = "";
    process.env.NEXT_PUBLIC_SUPABASE_URL = "";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "";

    const restoreEnv = () => {
      for (const [key, value] of Object.entries(originalEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    };

    try {
      const runtimeStoreModule = await import("../src/runtime-store.js");
      const hydrate = vi.spyOn(runtimeStoreModule, "hydrateRuntimeStore");
      const autoRun = vi.spyOn(Command, "run").mockResolvedValue(undefined);
      let Hub: typeof import("../src/index.js").Hub;
      try {
        ({ Hub } = await import("../src/index.js"));
      } finally {
        autoRun.mockRestore();
      }

      const command = Object.create(Hub.prototype) as {
        argv: string[];
        dispatch(command: string, flags: Record<string, unknown>): Promise<unknown>;
      };
      command.argv = ["doctor"];
      const baseFlags = {
        workspace: "ws_demo",
        project: "proj_serai",
        actor: "agent_codex",
        surface: "codex",
        surfaces: "codex,claude-code",
        homeDir,
        projectRoot,
        json: true,
        lenient: true
      };

      const runDoctor = async (flags: Record<string, unknown>) => {
        hydrate.mockClear();
        const payload = await command.dispatch("doctor", { ...baseFlags, ...flags }) as {
          surfaces: Array<{ checks: Array<{ name: string }> }>;
        };
        expect(payload.surfaces).toHaveLength(2);
        return payload;
      };

      const local = await runDoctor({});
      expect(hydrate).not.toHaveBeenCalled();
      for (const surface of local.surfaces) {
        expect(surface.checks).toEqual(expect.arrayContaining([
          expect.objectContaining({ name: "hub-round-trip-skipped" })
        ]));
      }

      for (const [label, flags, sections] of [
        ["deep", { deep: true }, ["kernel", "host", "skills", "resourceAudience"]],
        ["deep probe", { deep: true, probe: true, nonce: "doctor-deep-probe" }, ["kernel", "host", "skills", "resourceAudience", "receipts"]],
        ["probe implies deep", { probe: true, nonce: "doctor-probe-implies-deep" }, ["kernel", "host", "skills", "resourceAudience", "receipts"]]
      ] as const) {
        const payload = await runDoctor(flags);
        expect(hydrate, `${label} must share one hydrate across both surfaces`).toHaveBeenCalledTimes(1);
        expect(hydrate.mock.calls[0]?.[0]).toEqual({ workspaceId: "ws_demo", projectId: "proj_serai" });
        expect(hydrate.mock.calls[0]?.[1]?.sections).toEqual(sections);
        for (const surface of payload.surfaces) {
          expect(surface.checks).toEqual(expect.arrayContaining([
            expect.objectContaining({ name: "hub-reachable" })
          ]));
        }
      }

      hydrate.mockRestore();
    } finally {
      restoreEnv();
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  it("does not report hook-bundle-stale or restartRequired for an unconnected invoking surface", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "serai-doctor-unconnected-"));
    const homeDir = join(fixtureRoot, "home");
    const projectRoot = join(fixtureRoot, "repo");

    mkdirSync(join(projectRoot, ".git"), { recursive: true });
    mkdirSync(join(projectRoot, ".serai"), { recursive: true });
    writeFileSync(join(projectRoot, ".serai", "config.json"), `${JSON.stringify({
      workspace: "ws_demo",
      project: "proj_serai",
      schemaVersion: 1
    }, null, 2)}\n`);

    // Only codex is connected/installed in this home
    writeAgentConfig(homeDir, {
      token: "sat_FAKE_codex_xxxxxxxxxxxxxxxxxxxxxxxx",
      agentId: "agent_codex",
      enrollmentId: "enrollment-codex",
      surface: "codex",
      hubUrl: "https://example.invalid",
      createdAt: "2026-08-27T00:00:00.000Z"
    });
    mkdirSync(join(homeDir, ".serai"), { recursive: true });
    writeFileSync(join(homeDir, ".serai", "harness.json"), `${JSON.stringify({
      schemaVersion: 1,
      release: "v1.0.0",
      bundleVersion: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      installedAt: "2026-08-27T00:00:00.000Z",
      perSurface: {
        codex: {}
      }
    }, null, 2)}\n`);

    const autoRun = vi.spyOn(Command, "run").mockResolvedValue(undefined);
    let Hub: typeof import("../src/index.js").Hub;
    try {
      ({ Hub } = await import("../src/index.js"));
    } finally {
      autoRun.mockRestore();
    }

    const command = Object.create(Hub.prototype) as {
      argv: string[];
      dispatch(command: string, flags: Record<string, unknown>): Promise<unknown>;
    };
    command.argv = ["doctor"];

    const origClaude = process.env.CLAUDECODE;
    process.env.CLAUDECODE = "1";
    try {
      // Doctor invoked for claude-code (e.g. running from Claude Code terminal when claude-code was never connected)
      const payload = await command.dispatch("doctor", {
        workspace: "ws_demo",
        project: "proj_serai",
        surface: "claude-code",
        homeDir,
        projectRoot,
        json: true
      }) as {
        verdict: string;
        invokingSurface?: string;
        restartRequired: boolean;
        restartReasons: string[];
        restartFixes: Array<{ reason: string; fix: string }>;
        surfaces: Array<{ surface: string; fix?: string }>;
      };

      expect(payload.invokingSurface).toBe("claude-code");
      expect(payload.verdict).toBe("stop");
      // The invariant is "no hook-bundle-stale for a surface that was never connected". Other
      // restart reasons are facts about this checkout (mcp-dist-stale fires whenever
      // apps/mcp-server/dist is absent or older than its src), so they are not pinned to empty.
      expect(payload.restartReasons).not.toContain("hook-bundle-stale");
      expect(payload.restartFixes.map((entry) => entry.reason)).not.toContain("hook-bundle-stale");
      expect(payload.restartRequired).toBe(payload.restartReasons.length > 0);
      expect(payload.surfaces[0]?.fix).toMatch(/connect --surfaces claude-code/);
    } finally {
      if (origClaude === undefined) delete process.env.CLAUDECODE;
      else process.env.CLAUDECODE = origClaude;
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });
});

describe("hub doctor decides installed from the record or from hooks on disk", () => {
  type InstallRecord = "absent" | "empty-file" | "unparsable" | "wrong-schema" | "codex-only" | "claude-code";

  interface DoctorRestartPayload {
    verdict: string;
    restartRequired: boolean;
    restartReasons: string[];
    restartFixes: Array<{ reason: string; fix: string }>;
    harness: { installedSurfaces: string[] };
    surfaces: Array<{ surface: string; wired: boolean; restartRequired: boolean; fix?: string; missing: string[] }>;
  }

  /** An old hub-owned SessionStart entry: matches the hook grammar, differs from the canonical shape. */
  const staleClaudeHooks = {
    hooks: {
      SessionStart: [{ hooks: [{ type: "command", command: "hub-hook session-start --surface claude-code --json" }] }]
    }
  };

  async function doctorForClaudeCode(options: { record: InstallRecord; hooksOnDisk: boolean; claudeIdentity?: boolean }): Promise<DoctorRestartPayload> {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "serai-doctor-installed-"));
    const homeDir = join(fixtureRoot, "home");
    const projectRoot = join(fixtureRoot, "repo");
    mkdirSync(join(projectRoot, ".git"), { recursive: true });
    mkdirSync(join(projectRoot, ".serai"), { recursive: true });
    writeFileSync(join(projectRoot, ".serai", "config.json"), `${JSON.stringify({
      workspace: "ws_demo",
      project: "proj_serai",
      schemaVersion: 1
    }, null, 2)}\n`);
    for (const surface of options.claudeIdentity === false ? ["codex"] as const : ["codex", "claude-code"] as const) {
      writeAgentConfig(homeDir, {
        token: `sat_FAKE_${surface}_xxxxxxxxxxxxxxxxxxxxxxxx`,
        agentId: `agent_${surface}`,
        enrollmentId: `enrollment-${surface}`,
        surface,
        hubUrl: "https://example.invalid",
        createdAt: "2026-08-27T00:00:00.000Z"
      });
    }
    mkdirSync(join(homeDir, ".serai"), { recursive: true });
    const record = (perSurface: Record<string, unknown>, schemaVersion = 1) => JSON.stringify({
      schemaVersion,
      release: "v1.0.0",
      bundleVersion: "a".repeat(64),
      installedAt: "2026-08-27T00:00:00.000Z",
      perSurface
    });
    const harnessPath = join(homeDir, ".serai", "harness.json");
    if (options.record === "empty-file") writeFileSync(harnessPath, "");
    if (options.record === "unparsable") writeFileSync(harnessPath, "{ not json");
    if (options.record === "wrong-schema") writeFileSync(harnessPath, record({ "claude-code": {} }, 99));
    if (options.record === "codex-only") writeFileSync(harnessPath, record({ codex: {} }));
    if (options.record === "claude-code") writeFileSync(harnessPath, record({ codex: {}, "claude-code": {} }));
    if (options.hooksOnDisk) {
      mkdirSync(join(homeDir, ".claude"), { recursive: true });
      writeFileSync(join(homeDir, ".claude", "settings.json"), `${JSON.stringify(staleClaudeHooks, null, 2)}\n`);
    }

    const autoRun = vi.spyOn(Command, "run").mockResolvedValue(undefined);
    let Hub: typeof import("../src/index.js").Hub;
    try {
      ({ Hub } = await import("../src/index.js"));
    } finally {
      autoRun.mockRestore();
    }
    const command = Object.create(Hub.prototype) as {
      argv: string[];
      dispatch(command: string, flags: Record<string, unknown>): Promise<unknown>;
    };
    command.argv = ["doctor"];
    // Pin the invoking surface: doctor reads it from the host markers, and a runner started from a
    // Codex lane (or with no marker at all) would otherwise report codex first.
    const hostMarkers = ["CLAUDECODE", "CODEX_SESSION_ID", "CODEX_THREAD_ID"] as const;
    const saved = hostMarkers.map((name) => [name, process.env[name]] as const);
    process.env.CLAUDECODE = "1";
    delete process.env.CODEX_SESSION_ID;
    delete process.env.CODEX_THREAD_ID;
    try {
      return await command.dispatch("doctor", {
        workspace: "ws_demo",
        project: "proj_serai",
        surface: "claude-code",
        homeDir,
        projectRoot,
        json: true
      }) as DoctorRestartPayload;
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  }

  // No record for the surface and nothing on disk: it was never connected. A missing hook is not
  // a stale bundle here, and `hub update` cannot connect anything.
  it.each(["absent", "empty-file", "unparsable", "codex-only"] as const)(
    "reports no stale bundle for a never-connected surface (record: %s, no hooks on disk)",
    async (record) => {
      const payload = await doctorForClaudeCode({ record, hooksOnDisk: false, claudeIdentity: false });
      expect(payload.harness.installedSurfaces).not.toContain("claude-code");
      expect(payload.restartReasons).not.toContain("hook-bundle-stale");
      expect(payload.restartFixes.map((entry) => entry.reason)).not.toContain("hook-bundle-stale");
      expect(payload.surfaces[0]).toMatchObject({ surface: "claude-code", wired: false });
      expect(payload.surfaces[0]?.missing).toEqual(expect.arrayContaining(["missing:hook:SessionStart"]));
      expect(payload.surfaces[0]?.fix).toMatch(/connect --surfaces claude-code$/);
      // Not connected is still not governed: the verdict keeps stopping.
      expect(payload.verdict).toBe("stop");
    }
  );

  it("keeps hook-bundle-stale for a connected surface whose recorded hooks are stale", async () => {
    const payload = await doctorForClaudeCode({ record: "claude-code", hooksOnDisk: true });
    expect(payload.harness.installedSurfaces).toContain("claude-code");
    expect(payload.restartRequired).toBe(true);
    expect(payload.restartReasons).toContain("hook-bundle-stale");
    expect(payload.restartFixes).toContainEqual({
      reason: "hook-bundle-stale",
      fix: expect.stringMatching(/hub update/)
    });
    expect(payload.surfaces[0]).toMatchObject({ surface: "claude-code", wired: false, restartRequired: true });
    expect(payload.surfaces[0]?.fix).toMatch(/update --surface claude-code --surfaces claude-code/);
    expect(payload.verdict).toBe("stop");
  });

  it("keeps hook-bundle-stale for a recorded surface whose hooks were removed from disk", async () => {
    const payload = await doctorForClaudeCode({ record: "claude-code", hooksOnDisk: false });
    expect(payload.harness.installedSurfaces).toContain("claude-code");
    expect(payload.restartReasons).toContain("hook-bundle-stale");
    expect(payload.surfaces[0]).toMatchObject({ wired: false, restartRequired: true });
  });

  // The record is gone or unreadable, but the client still loads old Serai hooks. That is a stale
  // bundle, not a surface that was never connected: the restart reason and `hub update` must stay.
  it.each(["absent", "empty-file", "unparsable", "wrong-schema", "codex-only"] as const)(
    "keeps hook-bundle-stale when hooks are on disk but the install record is %s",
    async (record) => {
      const payload = await doctorForClaudeCode({ record, hooksOnDisk: true });
      expect(payload.harness.installedSurfaces).toContain("claude-code");
      expect(payload.restartRequired).toBe(true);
      expect(payload.restartReasons).toContain("hook-bundle-stale");
      expect(payload.restartFixes).toContainEqual({
        reason: "hook-bundle-stale",
        fix: expect.stringMatching(/hub update/)
      });
      expect(payload.surfaces[0]).toMatchObject({ surface: "claude-code", wired: false, restartRequired: true });
      expect(payload.surfaces[0]?.missing).toEqual(expect.arrayContaining([expect.stringMatching(/^drifted:hook:SessionStart$/)]));
      expect(payload.surfaces[0]?.fix).toMatch(/update --surface claude-code --surfaces claude-code/);
      expect(payload.verdict).toBe("stop");
    }
  );
});

describe("hub doctor local identity and output shapes", () => {
  const enrollment = [{
    surface: "codex",
    path: "/fixture/.serai/agent.codex.json",
    config: {
      token: "test-token",
      agentId: "agent-codex",
      enrollmentId: "enrollment-codex",
      surface: "codex",
      hubUrl: "https://example.invalid",
      createdAt: "2026-08-27T00:00:00.000Z"
    }
  }];

  it("labels the on-disk selected identity as unverified until deep succeeds", () => {
    expect(buildDoctorIdentityReport(enrollment, "codex", false)).toEqual({
      source: "enrollment-file",
      verified: false,
      file: "/fixture/.serai/agent.codex.json",
      agentId: "agent-codex",
      surface: "codex",
      selectedFile: "/fixture/.serai/agent.codex.json",
      divergent: false,
      files: [{
        file: "/fixture/.serai/agent.codex.json",
        agentId: "agent-codex",
        surface: "codex",
        createdAt: "2026-08-27T00:00:00.000Z"
      }]
    });
    expect(buildDoctorIdentityReport(enrollment, "codex", true).verified).toBe(true);
    expect(doctorIdentityVerified({ agentId: "agent-codex" }, "agent-codex", true)).toBe(true);
    expect(doctorIdentityVerified({ agentId: "agent-codex" }, "another-agent", true)).toBe(false);
    expect(doctorIdentityVerified({ agentId: "agent-codex" }, "agent-codex", false)).toBe(false);
  });

  it("keeps compact summaries bounded while --verbose restores the detailed shapes", () => {
    const syncHealth = {
      health: { verdict: "warn" as const, reasons: ["outbox blocked"], counts: { ok: 0, warn: 1, crit: 0 } },
      daemon: { stale: true, pushWedged: false, pidPath: "/fixture/pid" },
      registry: { path: "/fixture/registry", scopeCount: 1 },
      scopes: [{
        outboxDepth: 3,
        outbox: { dlqCount: 2 },
        failureSearchDeadLetters: { count: 3, byErrorKind: { permanent: 2, "attempts-exhausted": 1 }, malformed: 1, unreadable: false },
        failureSearchQuarantine: { count: 4, unreadable: false }
      }]
    };
    const census: DoctorProcessCensus = {
      ...emptyCensus,
      orphanBenchHomes: [{ homeDir: "/fixture/home", pidfilePath: "/fixture/pid", pid: 7, status: "live" }],
      mcpServerProcesses: [{ pid: 42, startedAt: "2026-08-27T00:00:00.000Z" }]
    };

    const compact = composeDoctorOperationalReport(
      { allWired: true, verdict: "proceed" as const },
      { syncHealth, processCensus: census },
      { compact: true }
    );
    expect(compact.syncHealth).toEqual({
      verdict: "warn",
      stale: true,
      outboxDepth: 3,
      dlqCount: 2,
      failureSearchDeadLetters: { count: 3, byErrorKind: { permanent: 2, "attempts-exhausted": 1 }, malformed: 1, unreadableScopes: 0 },
      failureSearchQuarantine: { count: 4, unreadableScopes: 0 },
      blockedReason: "outbox blocked"
    });
    expect(compact.processCensus).toEqual({
      counts: {
        orphanBenchHomes: 1,
        unownedDetachedSyncDaemons: 0,
        staleCodexExecGroups: 0,
        mcpServerProcesses: 1,
        artifactErrors: 0
      },
      artifactErrorsTruncated: false
    });

    const verbose = composeDoctorOperationalReport(
      { allWired: true, verdict: "proceed" as const },
      { syncHealth, processCensus: census }
    );
    expect(verbose.syncHealth).toBe(syncHealth);
    expect(verbose.processCensus).toBe(census);
  });

  it("documents --deep and --verbose in scoped doctor help", () => {
    const rendered = renderCommandHelp(buildCommandHelpPayload("doctor", [
      { name: "json", description: "JSON" },
      { name: "deep", description: "Deep" },
      { name: "verbose", description: "Verbose" },
      { name: "probe", description: "Probe" }
    ]));
    expect(rendered).toContain("--deep");
    expect(rendered).toContain("--verbose");
    expect(rendered).toContain("hub doctor --surface codex --deep");
  });

  it("reports CLI/MCP runtime provenance and classifies process age against source", () => {
    const runtime = buildDoctorRuntimeReport({
      cliCurrent: true,
      launch: {
        schemaVersion: 1,
        launchMode: "source-tsx",
        commit: "abc123",
        builtAt: "2026-08-27T11:00:00.000Z",
        bundleSha256: "a".repeat(64),
        distNewestAt: "2026-08-27T11:59:59.000Z",
        srcNewestAt: "2026-08-27T12:00:00.000Z",
        distStale: true,
        launchedAt: "2026-08-27T13:00:00.000Z"
      },
      processCensus: {
        ...emptyCensus,
        mcpServerProcesses: [
          { pid: 41, startedAt: "2026-08-27T11:00:00.000Z" },
          { pid: 42, startedAt: "2026-08-27T12:00:00.000Z" },
          { pid: 43, startedAt: "2026-08-27T12:01:00.000Z" }
        ]
      }
    });
    expect(runtime.cli).toEqual({
      commit: "abc123",
      builtAt: "2026-08-27T11:00:00.000Z",
      bundleSha256: "a".repeat(64),
      current: true
    });
    expect(runtime.mcp).toMatchObject({
      launchMode: "source-tsx",
      distStale: true,
      processes: [
        { pid: 41, predatesSource: true },
        { pid: 42, predatesSource: false },
        { pid: 43, predatesSource: false }
      ]
    });
  });

  it("excludes a process that belongs to another checkout from this runtime projection", () => {
    const runtime = buildDoctorRuntimeReport({
      cliCurrent: true,
      launch: {
        schemaVersion: 1,
        launchMode: "source-tsx",
        commit: null,
        builtAt: null,
        bundleSha256: null,
        distNewestAt: null,
        srcNewestAt: "2026-08-27T12:00:00.000Z",
        distStale: false,
        launchedAt: "2026-08-27T13:00:00.000Z"
      },
      processCensus: {
        ...emptyCensus,
        mcpServerProcesses: [{
          pid: 41,
          startedAt: "2026-08-27T11:00:00.000Z",
          matchesProjectRoot: false
        }]
      }
    });
    expect(runtime.mcp.processes).toEqual([]);
  });

  it("classifies direct hub launches while fencing dev-hook processes to this checkout", () => {
    // The census fences dev-hook processes by the host-resolved project root, and a real process
    // table carries host-native paths, so both launcher commands are built with node:path.
    const projectRoot = resolve("/fixture/repo");
    const devHookIn = (root: string) => join(root, "apps", "cli", "bin", "dev-hook.mjs");
    const census = collectDoctorProcessCensus({
      homeDir: "/fixture/home",
      cwd: projectRoot,
      projectRoot,
      nowMs: Date.parse("2026-08-27T13:00:00.000Z"),
      dependencies: {
        listTempHomeNames: () => [],
        readDaemonPid: () => undefined,
        listProcesses: () => [
          { pid: 41, ppid: 1, pgid: 41, elapsedMs: 7_200_000, command: "node hub mcp serve" },
          { pid: 42, ppid: 1, pgid: 42, elapsedMs: 7_200_000, command: `node ${devHookIn(resolve("/other/repo"))} mcp serve` },
          { pid: 43, ppid: 1, pgid: 43, elapsedMs: 3_600_000, command: `node ${devHookIn(projectRoot)} mcp serve` }
        ],
        resolveFleetCacheRoot: () => "/fixture/cache",
        listOwnedFleetProcessGroups: () => new Set()
      }
    });
    expect(census.mcpServerProcesses).toEqual([
      { pid: 41, startedAt: "2026-08-27T11:00:00.000Z", matchesProjectRoot: true },
      { pid: 42, startedAt: "2026-08-27T11:00:00.000Z", matchesProjectRoot: false },
      { pid: 43, startedAt: "2026-08-27T12:00:00.000Z", matchesProjectRoot: true }
    ]);
  });
});
