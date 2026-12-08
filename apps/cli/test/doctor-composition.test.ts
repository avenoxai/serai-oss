import { afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { daemonPidfilePath } from "../src/agent-config.js";
import {
  collectDoctorProcessCensus,
  composeDoctorOperationalReport,
  listHostProcesses,
  type DoctorProcessCensus,
  type DoctorProcessRecord
} from "../src/doctor-census.js";
import {
  inspectSqliteLedgerPermissions,
  withSqliteLedgerPermissions,
  type LedgerPermissionHost
} from "../src/doctor-ledger-permissions.js";
import { mergeFleetSystemResources } from "../src/fleet-supervisor.js";
import { hostResourcePreflight } from "../src/host-resource-preflight.js";

describe("host resource preflight", () => {
  it("blocks a test gate only for critical measured swap and retains simulated fleet metrics", () => {
    const high = { swapTotalBytes: 4 * 1024 ** 3, swapUsedBytes: 3.8 * 1024 ** 3, nodeProcessCount: 150 };
    expect(hostResourcePreflight(high, false).blocked).toBe(true);
    expect(hostResourcePreflight({ ...high, mcpProcessCount: 7, possibleMcpHostProcessCount: 4 }).summary)
      .toMatch(/node=150, named-mcp=7, possible-mcp-hosts=4/);
    expect(hostResourcePreflight(high, true).blocked).toBe(false);
    expect(hostResourcePreflight({ swapTotalBytes: high.swapTotalBytes, swapUsedBytes: 1024 ** 3 }).blocked).toBe(false);
    expect(hostResourcePreflight({}).blocked).toBe(false);
    expect(mergeFleetSystemResources({ cpuCount: 8 }, high)).toMatchObject(high);
  });
});

describe("doctor process census", () => {
  // The census joins bench homes onto the temp root with the host's node:path, so the
  // synthetic root and every path derived from it are built the same way: "/tmp/..." on
  // POSIX, "<drive>:\\tmp\\..." on Windows.
  const tempRoot = resolve("/tmp");
  const liveBenchHome = join(tempRoot, "serai-bench-home-live");
  const staleBenchHome = join(tempRoot, "serai-bench-home-stale");
  const processes: DoctorProcessRecord[] = [
    { pid: 41, ppid: 1, pgid: 41, elapsedMs: 30_000, command: `node hub sync-daemon --homeDir ${liveBenchHome}` },
    { pid: 42, ppid: 1, pgid: 42, elapsedMs: 30_000, command: `node hub sync-daemon --homeDir ${join(tempRoot, "unowned-home")} --reason SECRET_SYNC_ARG` },
    { pid: 90, ppid: 1, pgid: 90, elapsedMs: 7 * 60 * 60 * 1_000, command: "/opt/codex exec SECRET_USER_PROMPT" },
    { pid: 91, ppid: 1, pgid: 91, elapsedMs: 7 * 60 * 60 * 1_000, command: "/opt/codex exec owned lane" }
  ];

  describe("SERAI_DOCTOR_PROCESS_TABLE test hook", () => {
    const isolatedDependencies = {
      listTempHomeNames: () => [],
      readDaemonPid: () => undefined,
      resolveFleetCacheRoot: () => "/isolated/fleet-cache",
      listOwnedFleetProcessGroups: () => new Set<number>()
    };

    it("uses the synthetic rows when the hook is set", () => {
      const result = collectDoctorProcessCensus({
        homeDir: "/active",
        nowMs: Date.parse("2026-08-29T00:00:00.000Z"),
        env: {
          SERAI_DOCTOR_PROCESS_TABLE: JSON.stringify([
            { pid: 987_654_321, ppid: 1, pgid: 987_654_321, elapsedMs: 30_000, command: "node hub mcp serve" }
          ])
        },
        dependencies: isolatedDependencies
      });

      expect(result.censusUnavailable).toBeUndefined();
      expect(result.scanned.processRows).toBe(1);
      expect(result.mcpServerProcesses).toEqual([
        { pid: 987_654_321, startedAt: "2026-08-28T23:59:30.000Z", matchesProjectRoot: true }
      ]);
    });

    it("uses the injected process lister when the hook is unset", () => {
      const listProcesses = vi.fn(() => processes);
      const result = collectDoctorProcessCensus({
        homeDir: "/active",
        env: {},
        dependencies: { ...isolatedDependencies, listProcesses }
      });

      expect(result.censusUnavailable).toBeUndefined();
      expect(result.scanned.processRows).toBe(processes.length);
      expect(listProcesses).toHaveBeenCalledTimes(1);
    });

    it("accepts an empty synthetic table without reading the host table", () => {
      const result = collectDoctorProcessCensus({
        homeDir: "/active",
        env: { SERAI_DOCTOR_PROCESS_TABLE: "[]" },
        dependencies: isolatedDependencies
      });

      expect(result.censusUnavailable).toBeUndefined();
      expect(result.scanned.processRows).toBe(0);
      expect(result.mcpServerProcesses).toEqual([]);
    });

    it.each([
      ["malformed JSON", "not-json"],
      ["non-array JSON", "{}"],
      ["invalid row", "[{}]"]
    ])("degrades %s to a bounded census error", (_case, serialized) => {
      const result = collectDoctorProcessCensus({
        homeDir: "/active",
        env: { SERAI_DOCTOR_PROCESS_TABLE: serialized },
        dependencies: isolatedDependencies
      });

      expect(result.censusUnavailable).toMatch(/^SERAI_DOCTOR_PROCESS_TABLE must be a JSON array of rows with positive integer pid and pgid, non-negative integer ppid, non-negative finite elapsedMs, and a non-empty command\.$/);
      expect(result.scanned.processRows).toBe(0);
      expect(result.mcpServerProcesses).toEqual([]);
    });
  });

  it("reports orphan bench pidfiles, PPID-1 daemons, and stale unowned codex groups without mutation", () => {
    const listProcesses = vi.fn(() => processes);
    const readDaemonPid = vi.fn((homeDir: string) => {
      if (homeDir === "/active") return { pid: 7 };
      if (homeDir.endsWith("serai-bench-home-live")) return { pid: 41 };
      if (homeDir.endsWith("serai-bench-home-stale")) return { pid: 999 };
      return undefined;
    });
    const result = collectDoctorProcessCensus({
      homeDir: "/active",
      tempRoot,
      staleCodexThresholdMs: 6 * 60 * 60 * 1_000,
      dependencies: {
        listTempHomeNames: () => ["serai-bench-home-live", "serai-bench-home-stale", "unrelated"],
        readDaemonPid,
        listProcesses,
        listOwnedFleetProcessGroups: () => new Set([91])
      }
    });

    expect(result.censusUnavailable).toBeUndefined();
    expect(result.artifactErrors).toEqual([]);
    expect(result.artifactErrorsTruncated).toBe(false);
    expect(result.orphanBenchHomes).toEqual([
      expect.objectContaining({ homeDir: liveBenchHome, pidfilePath: daemonPidfilePath(liveBenchHome), pid: 41, status: "live" }),
      expect.objectContaining({ homeDir: staleBenchHome, pidfilePath: daemonPidfilePath(staleBenchHome), pid: 999, status: "stale" })
    ]);
    expect(result.unownedDetachedSyncDaemons.map((process) => process.pid)).toEqual([41, 42]);
    expect(result.staleCodexExecGroups).toEqual([
      expect.objectContaining({ pgid: 90, pids: [90], oldestAgeMs: 7 * 60 * 60 * 1_000 })
    ]);
    expect(result.unownedDetachedSyncDaemons.map((process) => process.command)).toEqual(["sync-daemon", "sync-daemon"]);
    expect(result.staleCodexExecGroups.map((group) => group.command)).toEqual(["codex exec"]);
    expect(JSON.stringify(result)).not.toContain("SECRET_SYNC_ARG");
    expect(JSON.stringify(result)).not.toContain("SECRET_USER_PROMPT");
    expect(listProcesses).toHaveBeenCalledTimes(1);
    expect(readDaemonPid).toHaveBeenCalledTimes(3);
  });

  it("degrades census failures to censusUnavailable", () => {
    const result = collectDoctorProcessCensus({
      homeDir: "/active",
      dependencies: {
        listProcesses: () => {
          throw new Error("ps unavailable");
        }
      }
    });

    expect(result).toMatchObject({
      censusUnavailable: "ps unavailable",
      orphanBenchHomes: [],
      unownedDetachedSyncDaemons: [],
      staleCodexExecGroups: [],
      artifactErrors: [],
      artifactErrorsTruncated: false
    });
  });

  it("isolates malformed pidfiles and manifests while retaining independent findings", () => {
    const root = mkdtempSync(join(tmpdir(), "serai-doctor-census-corrupt-"));
    const tempRoot = join(root, "tmp");
    const badHome = join(tempRoot, "serai-bench-home-bad");
    const projectRoot = join(root, "project");
    const badManifest = join(projectRoot, ".serai", "cache", "fleets", "bad", "manifest.json");
    const validManifest = join(projectRoot, ".serai", "cache", "fleets", "valid", "manifest.json");
    mkdirSync(dirname(daemonPidfilePath(badHome)), { recursive: true });
    mkdirSync(dirname(badManifest), { recursive: true });
    mkdirSync(dirname(validManifest), { recursive: true });
    writeFileSync(daemonPidfilePath(badHome), "{torn", "utf8");
    writeFileSync(badManifest, "{torn", "utf8");
    writeFileSync(validManifest, JSON.stringify({ lanes: [{ pid: 91 }] }), "utf8");

    try {
      const result = collectDoctorProcessCensus({
        homeDir: join(root, "active"),
        cwd: projectRoot,
        projectRoot,
        tempRoot,
        staleCodexThresholdMs: 6 * 60 * 60 * 1_000,
        dependencies: { listProcesses: () => processes }
      });

      expect(result.censusUnavailable).toBeUndefined();
      expect(result.orphanBenchHomes).toEqual([
        expect.objectContaining({ homeDir: badHome, pidfilePath: daemonPidfilePath(badHome), status: "stale" })
      ]);
      expect(result.unownedDetachedSyncDaemons.map((process) => process.pid)).toEqual([41, 42]);
      expect(result.staleCodexExecGroups.map((group) => group.pgid)).toEqual([90]);
      expect(result.scanned.ownedFleetProcessGroups).toBe(1);
      expect(result.artifactErrors).toEqual([
        { kind: "daemon-pidfile", path: daemonPidfilePath(badHome), error: "Malformed JSON." },
        { kind: "fleet-manifest", path: badManifest, error: "Malformed JSON." }
      ]);
      expect(result.artifactErrorsTruncated).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("bounds per-artifact corruption visibility without dropping process findings", () => {
    const names = Array.from({ length: 128 }, (_, index) => `serai-bench-home-bad-${index}`);
    const result = collectDoctorProcessCensus({
      homeDir: "/active",
      tempRoot: "/bounded",
      staleCodexThresholdMs: 6 * 60 * 60 * 1_000,
      dependencies: {
        listProcesses: () => processes,
        listTempHomeNames: () => names,
        readDaemonPid: (homeDir) => {
          if (homeDir === "/active") return undefined;
          throw new Error(`invalid pidfile ${"x".repeat(1_000)}`);
        },
        listOwnedFleetProcessGroups: () => new Set([91])
      }
    });

    expect(result.bounded.maxArtifactErrors).toBe(64);
    expect(result.artifactErrors).toHaveLength(64);
    expect(result.artifactErrorsTruncated).toBe(true);
    expect(result.artifactErrors.every((error) => error.path.length <= 512 && error.error.length <= 240)).toBe(true);
    expect(result.unownedDetachedSyncDaemons.map((process) => process.pid)).toEqual([41, 42]);
    expect(result.staleCodexExecGroups.map((group) => group.pgid)).toEqual([90]);
  });

  // Regression: a fleet lane exports SERAI_FLEET_MANIFEST as an absolute path into the
  // real repo. Before the host-scope fix, a census that pinned cwd/projectRoot at a temp
  // root still inherited that ambient manifest through `process.env`, so the host's live
  // lanes were counted as owned inside a scan the caller believed it had scoped.
  describe("host scope injection", () => {
    const staleCodexThresholdMs = 6 * 60 * 60 * 1_000;
    const scopedProcesses: DoctorProcessRecord[] = [
      { pid: 90, ppid: 1, pgid: 90, elapsedMs: 7 * 60 * 60 * 1_000, command: "/opt/codex exec unowned lane" },
      { pid: 91, ppid: 1, pgid: 91, elapsedMs: 7 * 60 * 60 * 1_000, command: "/opt/codex exec in-scope lane" },
      { pid: 501, ppid: 1, pgid: 501, elapsedMs: 7 * 60 * 60 * 1_000, command: "/opt/codex exec host lane a" },
      { pid: 502, ppid: 1, pgid: 502, elapsedMs: 7 * 60 * 60 * 1_000, command: "/opt/codex exec host lane b" },
      { pid: 503, ppid: 1, pgid: 503, elapsedMs: 7 * 60 * 60 * 1_000, command: "/opt/codex exec host lane c" }
    ];

    interface Scope {
      root: string;
      tempRoot: string;
      projectRoot: string;
      hostManifest: string;
      decoyCwd: string;
    }

    function seedScope(): Scope {
      const root = mkdtempSync(join(tmpdir(), "serai-doctor-census-scope-"));
      const tempRoot = join(root, "tmp");
      const projectRoot = join(root, "project");
      const scopedManifest = join(projectRoot, ".serai", "cache", "fleets", "in-scope", "manifest.json");
      const hostManifest = join(root, "host", ".serai", "cache", "fleets", "host-fleet", "manifest.json");
      const decoyCwd = join(root, "decoy");
      mkdirSync(tempRoot, { recursive: true });
      mkdirSync(dirname(scopedManifest), { recursive: true });
      mkdirSync(dirname(hostManifest), { recursive: true });
      mkdirSync(decoyCwd, { recursive: true });
      writeFileSync(scopedManifest, JSON.stringify({ lanes: [{ pid: 91 }] }), "utf8");
      writeFileSync(hostManifest, JSON.stringify({ lanes: [{ pid: 501 }, { pid: 502 }, { pid: 503 }] }), "utf8");
      // Relative-manifest probes: same filename under the pinned root and under the
      // process cwd, so the resolution base is observable in the result.
      writeFileSync(join(projectRoot, "lane-manifest.json"), JSON.stringify({ lanes: [{ pid: 502 }] }), "utf8");
      writeFileSync(join(decoyCwd, "lane-manifest.json"), JSON.stringify({ lanes: [{ pid: 503 }] }), "utf8");
      return { root, tempRoot, projectRoot, hostManifest, decoyCwd };
    }

    afterEach(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });

    it("ignores an ambient SERAI_FLEET_MANIFEST when the caller pins a project scope", () => {
      const scope = seedScope();
      vi.stubEnv("SERAI_FLEET_MANIFEST", scope.hostManifest);

      try {
        const result = collectDoctorProcessCensus({
          homeDir: join(scope.root, "active"),
          cwd: scope.projectRoot,
          projectRoot: scope.projectRoot,
          tempRoot: scope.tempRoot,
          staleCodexThresholdMs,
          dependencies: { listProcesses: () => scopedProcesses }
        });

        expect(result.censusUnavailable).toBeUndefined();
        // Only the manifest that lives under the pinned root may claim ownership.
        expect(result.scanned.ownedFleetProcessGroups).toBe(1);
        // The host manifest's lanes stay unowned, so they are still reported as stale.
        expect(result.staleCodexExecGroups.map((group) => group.pgid)).toEqual([90, 501, 502, 503]);
        expect(result.artifactErrors).toEqual([]);
      } finally {
        rmSync(scope.root, { recursive: true, force: true });
      }
    });

    it("honors an explicitly injected env's SERAI_FLEET_MANIFEST outside the pinned root", () => {
      const scope = seedScope();
      // Ambient env must lose to the caller-supplied env, not merge with it.
      vi.stubEnv("SERAI_FLEET_MANIFEST", join(scope.root, "never-read", "manifest.json"));

      try {
        const result = collectDoctorProcessCensus({
          homeDir: join(scope.root, "active"),
          cwd: scope.projectRoot,
          projectRoot: scope.projectRoot,
          env: { SERAI_FLEET_MANIFEST: scope.hostManifest },
          tempRoot: scope.tempRoot,
          staleCodexThresholdMs,
          dependencies: { listProcesses: () => scopedProcesses }
        });

        expect(result.censusUnavailable).toBeUndefined();
        // In-scope lane 91 plus the three lanes of the explicitly named manifest.
        expect(result.scanned.ownedFleetProcessGroups).toBe(4);
        expect(result.staleCodexExecGroups.map((group) => group.pgid)).toEqual([90]);
        expect(result.artifactErrors).toEqual([]);
      } finally {
        rmSync(scope.root, { recursive: true, force: true });
      }
    });

    it("still reads the ambient environment when the caller pins no host scope", () => {
      const scope = seedScope();
      vi.stubEnv("SERAI_FLEET_MANIFEST", scope.hostManifest);
      vi.spyOn(process, "cwd").mockReturnValue(scope.projectRoot);

      try {
        const result = collectDoctorProcessCensus({
          homeDir: join(scope.root, "active"),
          tempRoot: scope.tempRoot,
          staleCodexThresholdMs,
          dependencies: { listProcesses: () => scopedProcesses }
        });

        expect(result.censusUnavailable).toBeUndefined();
        expect(result.scanned.ownedFleetProcessGroups).toBe(4);
        expect(result.staleCodexExecGroups.map((group) => group.pgid)).toEqual([90]);
      } finally {
        rmSync(scope.root, { recursive: true, force: true });
      }
    });

    it("resolves a relative fleet manifest against the pinned project root when cwd is omitted", () => {
      const scope = seedScope();
      vi.spyOn(process, "cwd").mockReturnValue(scope.decoyCwd);

      try {
        const result = collectDoctorProcessCensus({
          homeDir: join(scope.root, "active"),
          projectRoot: scope.projectRoot,
          env: { SERAI_FLEET_MANIFEST: "lane-manifest.json" },
          tempRoot: scope.tempRoot,
          staleCodexThresholdMs,
          dependencies: { listProcesses: () => scopedProcesses }
        });

        expect(result.censusUnavailable).toBeUndefined();
        // 91 from the pinned fleet root, 502 from the pinned root's lane-manifest.json.
        // 503 would only appear if the relative path had resolved against process.cwd().
        expect(result.scanned.ownedFleetProcessGroups).toBe(2);
        expect(result.staleCodexExecGroups.map((group) => group.pgid)).toEqual([90, 501, 503]);
        expect(result.artifactErrors).toEqual([]);
      } finally {
        rmSync(scope.root, { recursive: true, force: true });
      }
    });
  });

  describe("linked worktree scope", () => {
    const staleCodexThresholdMs = 6 * 60 * 60 * 1_000;
    const scopedProcesses: DoctorProcessRecord[] = [
      { pid: 90, ppid: 1, pgid: 90, elapsedMs: 7 * 60 * 60 * 1_000, command: "/opt/codex exec unowned lane" },
      { pid: 91, ppid: 1, pgid: 91, elapsedMs: 7 * 60 * 60 * 1_000, command: "/opt/codex exec owned lane" }
    ];

    interface LinkedWorktreeScope {
      root: string;
      tempRoot: string;
      primaryRoot: string;
      worktreeRoot: string;
    }

    function seedLinkedWorktree(
      primaryBinding: { workspace: string; project: string; schemaVersion: number },
      worktreeBinding = primaryBinding
    ): LinkedWorktreeScope {
      const root = mkdtempSync(join(tmpdir(), "serai-doctor-census-worktree-"));
      const tempRoot = join(root, "tmp");
      const primaryRoot = join(root, "repo");
      const worktreeRoot = join(root, "worktree");
      const worktreeGitDir = join(primaryRoot, ".git", "worktrees", "lane");
      const manifest = join(primaryRoot, ".serai", "cache", "fleets", "live", "manifest.json");
      mkdirSync(tempRoot, { recursive: true });
      mkdirSync(worktreeGitDir, { recursive: true });
      mkdirSync(join(primaryRoot, ".serai"), { recursive: true });
      mkdirSync(join(worktreeRoot, ".serai"), { recursive: true });
      mkdirSync(dirname(manifest), { recursive: true });
      writeFileSync(join(worktreeGitDir, "commondir"), "../..\n", "utf8");
      writeFileSync(join(worktreeRoot, ".git"), `gitdir: ${worktreeGitDir}\n`, "utf8");
      writeFileSync(join(primaryRoot, ".serai", "config.json"), `${JSON.stringify(primaryBinding)}\n`, "utf8");
      writeFileSync(join(worktreeRoot, ".serai", "config.json"), `${JSON.stringify(worktreeBinding)}\n`, "utf8");
      writeFileSync(manifest, JSON.stringify({ lanes: [{ pid: 91 }] }), "utf8");
      return { root, tempRoot, primaryRoot, worktreeRoot };
    }

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("finds live sibling lanes through the primary worktree cache", () => {
      const scope = seedLinkedWorktree({ workspace: "ws_same", project: "proj_same", schemaVersion: 1 });

      try {
        const result = collectDoctorProcessCensus({
          homeDir: join(scope.root, "active"),
          cwd: scope.worktreeRoot,
          projectRoot: scope.worktreeRoot,
          env: {},
          tempRoot: scope.tempRoot,
          staleCodexThresholdMs,
          dependencies: { listProcesses: () => scopedProcesses }
        });

        expect(result.censusUnavailable).toBeUndefined();
        expect({
          ownedFleetProcessGroups: result.scanned.ownedFleetProcessGroups,
          staleCodexExecGroups: result.staleCodexExecGroups.map((group) => group.pgid)
        }).toEqual({ ownedFleetProcessGroups: 1, staleCodexExecGroups: [90] });
        expect(result.artifactErrors).toEqual([]);
      } finally {
        rmSync(scope.root, { recursive: true, force: true });
      }
    });

    it("keeps a linked worktree isolated when its binding diverges", () => {
      const scope = seedLinkedWorktree(
        { workspace: "ws_primary", project: "proj_primary", schemaVersion: 1 },
        { workspace: "ws_other", project: "proj_other", schemaVersion: 1 }
      );

      try {
        const result = collectDoctorProcessCensus({
          homeDir: join(scope.root, "active"),
          cwd: scope.worktreeRoot,
          projectRoot: scope.worktreeRoot,
          env: {},
          tempRoot: scope.tempRoot,
          staleCodexThresholdMs,
          dependencies: { listProcesses: () => scopedProcesses }
        });

        expect(result.censusUnavailable).toBeUndefined();
        expect(result.scanned.ownedFleetProcessGroups).toBe(0);
        expect(result.staleCodexExecGroups.map((group) => group.pgid)).toEqual([90, 91]);
        expect(result.artifactErrors).toEqual([]);
      } finally {
        rmSync(scope.root, { recursive: true, force: true });
      }
    });

    it("honors SERAI_CACHE_DIR when locating fleet manifests", () => {
      const scope = seedLinkedWorktree({ workspace: "ws_same", project: "proj_same", schemaVersion: 1 });
      const cacheRoot = join(scope.root, "other-cache");
      const manifest = join(cacheRoot, "fleets", "live", "manifest.json");
      mkdirSync(dirname(manifest), { recursive: true });
      writeFileSync(manifest, JSON.stringify({ lanes: [{ pid: 91 }] }), "utf8");
      vi.stubEnv("SERAI_CACHE_DIR", cacheRoot);

      try {
        const result = collectDoctorProcessCensus({
          homeDir: join(scope.root, "active"),
          cwd: scope.worktreeRoot,
          projectRoot: scope.worktreeRoot,
          env: { SERAI_CACHE_DIR: cacheRoot },
          tempRoot: scope.tempRoot,
          staleCodexThresholdMs,
          dependencies: { listProcesses: () => scopedProcesses }
        });

        expect(result.censusUnavailable).toBeUndefined();
        expect(result.scanned.ownedFleetProcessGroups).toBe(1);
        expect(result.staleCodexExecGroups.map((group) => group.pgid)).toEqual([90]);
        expect(result.artifactErrors).toEqual([]);
      } finally {
        rmSync(scope.root, { recursive: true, force: true });
      }
    });
  });
});

describe("doctor operational composition", () => {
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
    artifactErrors: [],
    artifactErrorsTruncated: false
  };

  it("stops before a gate when host swap is critical and reports process counts", () => {
    const hostResources = {
      swapTotalBytes: 4 * 1024 ** 3,
      swapUsedBytes: 3.8 * 1024 ** 3,
      nodeProcessCount: 151,
      mcpProcessCount: 8
    };
    const report = composeDoctorOperationalReport(
      { verdict: "proceed" as const },
      { syncHealth: { health: { verdict: "ok" as const } }, processCensus: emptyCensus, hostResources },
      { compact: true }
    );
    expect(report.verdict).toBe("stop");
    expect(report.hostResources).toEqual(hostResources);
    expect(report.hostPressureReason).toMatch(/swap/i);
  });

  it("elevates an invoking-surface wiring proceed verdict when sync health is critical", () => {
    const report = composeDoctorOperationalReport(
      { allWired: true, verdict: "proceed" as const, invokingSurface: "codex" },
      {
        syncHealth: { health: { verdict: "crit" as const, reasons: ["sync cycle wedged"] } },
        processCensus: emptyCensus
      }
    );

    expect(report).toMatchObject({
      allWired: true,
      invokingSurface: "codex",
      verdict: "stop",
      syncHealth: { health: { verdict: "crit", reasons: ["sync cycle wedged"] } },
      processCensus: emptyCensus
    });
  });

  it("keeps census findings advisory while surfacing them additively", () => {
    const processCensus = {
      ...emptyCensus,
      staleCodexExecGroups: [{ pgid: 90, pids: [90], oldestAgeMs: 25_200_000, command: "codex exec old lane" }]
    };
    const report = composeDoctorOperationalReport(
      { allWired: true, verdict: "proceed" as const, invokingSurface: "codex" },
      { syncHealth: { health: { verdict: "ok" as const } }, processCensus }
    );

    expect(report.verdict).toBe("proceed");
    expect(report.processCensus.staleCodexExecGroups).toHaveLength(1);
  });

  it("adds a versioned allowlist-only operational profile without recomputing its verdict", () => {
    const fakeSecret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
    const processCensus: DoctorProcessCensus = {
      ...emptyCensus,
      orphanBenchHomes: [{
        homeDir: `/private/host/${fakeSecret}`,
        pidfilePath: "/private/host/daemon.pid",
        status: "stale"
      }],
      staleCodexExecGroups: [{
        pgid: 90,
        pids: [90],
        oldestAgeMs: 25_200_000,
        command: `codex exec --token ${fakeSecret} --host private.example.test`
      }],
      artifactErrors: [{
        kind: "fleet-manifest",
        path: "/private/host/manifest.json",
        error: `invalid token ${fakeSecret}`
      }],
      artifactErrorsTruncated: true,
      censusUnavailable: `private.example.test refused ${fakeSecret}`
    };

    const report = composeDoctorOperationalReport(
      { verdict: "proceed" as const, arbitraryCallerText: `/leak/${fakeSecret}` },
      {
        syncHealth: {
          health: { verdict: "warn" as const, reasons: [`blocked by ${fakeSecret}`] },
          daemon: { stale: true },
          scopes: [{ outboxDepth: 3, outbox: { dlqCount: 2 } }]
        },
        processCensus
      }
    );

    expect(report.schemaVersion).toBe(1);
    expect(report.operationalProfile).toEqual({
      verdict: "proceed-with-info",
      sync: { verdict: "warn", stale: true, outboxDepth: 3, dlqCount: 2 },
      processes: {
        orphanBenchHomes: 1,
        unownedDetachedSyncDaemons: 0,
        staleCodexExecGroups: 1,
        mcpServerProcesses: 0,
        artifactErrors: 1,
        artifactErrorsTruncated: true,
        censusAvailable: false
      },
      host: { criticalSwapPressure: false }
    });
    expect(JSON.stringify(report.operationalProfile)).not.toMatch(/private|codex exec|FAKE_TEST_TOKEN|example\.test/);
  });

  it("keeps the empty-profile boundaries explicit and identical in compact mode", () => {
    const report = composeDoctorOperationalReport(
      {},
      { syncHealth: { health: { verdict: "ok" as const }, scopes: [] }, processCensus: emptyCensus },
      { compact: true }
    );

    expect(report).toMatchObject({
      schemaVersion: 1,
      operationalProfile: {
        sync: { verdict: "ok", stale: false, outboxDepth: 0, dlqCount: 0 },
        processes: {
          orphanBenchHomes: 0,
          unownedDetachedSyncDaemons: 0,
          staleCodexExecGroups: 0,
          mcpServerProcesses: 0,
          artifactErrors: 0,
          artifactErrorsTruncated: false,
          censusAvailable: true
        },
        host: { criticalSwapPressure: false }
      }
    });
    expect(report.operationalProfile).not.toHaveProperty("verdict");
  });
});

// Issue #420: a host whose ps cannot answer the census invocation. The census degrades; it must
// do so once, through censusUnavailable, and never by echoing what ps printed.
describe("listHostProcesses", () => {
  const FAKE_SECRET = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
  const PS_ARGS = ["-axo", "pid=,ppid=,pgid=,etime=,command="];

  function failure(fields: Record<string, unknown>): Error {
    // The shape execFileSync throws: the message carries the command and, when stderr is piped,
    // everything the child wrote; stdout holds whatever part of the table arrived.
    return Object.assign(
      new Error(`Command failed: ps ${PS_ARGS.join(" ")}\nps: unknown option -- x\nTry \`ps --help' for more information.\n`),
      { stdout: `  501 1 501 01:00 node server.js --token ${FAKE_SECRET}\n`, stderr: `ps: unknown option -- x ${FAKE_SECRET}\n` },
      fields
    );
  }

  it("asks ps for the table with its stderr discarded, and parses the rows", () => {
    const run = vi.fn((_file: string, _args: string[], _options: unknown) =>
      "  101     1   101    01:02 node sync-daemon\n  102   101   101 1-00:00:03 codex exec --json\nnot a row\n");

    const rows = listHostProcesses(10, { platform: "darwin", run });

    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]![0]).toBe("ps");
    expect(run.mock.calls[0]![1]).toEqual(PS_ARGS);
    expect(run.mock.calls[0]![2]).toMatchObject({ encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] });
    expect(rows).toEqual([
      { pid: 101, ppid: 1, pgid: 101, elapsedMs: 62_000, command: "node sync-daemon" },
      { pid: 102, ppid: 101, pgid: 101, elapsedMs: 86_403_000, command: "codex exec --json" }
    ]);
  });

  it("honours the row limit", () => {
    const run = () => "1 0 1 00:01 a\n2 1 2 00:01 b\n3 1 3 00:01 c\n";
    expect(listHostProcesses(2, { platform: "linux", run }).map((row) => row.pid)).toEqual([1, 2]);
    expect(listHostProcesses(0, { platform: "linux", run })).toEqual([]);
  });

  it.each([
    ["no ps on PATH", { code: "ENOENT" }, "ENOENT"],
    ["a ps that rejects the flags", { status: 1 }, "exit status 1"],
    ["a ps that timed out", { code: "ETIMEDOUT", signal: "SIGTERM" }, "ETIMEDOUT"],
    ["a table larger than the buffer", { code: "ENOBUFS" }, "ENOBUFS"],
    ["a killed ps", { status: null, signal: "SIGKILL" }, "signal SIGKILL"],
    ["a code that is not a plain errno", { code: `E ${FAKE_SECRET}`, status: 2 }, "exit status 2"],
    ["an error with nothing usable", {}, "unknown failure"]
  ])("reports %s as one line that names the cause and nothing ps printed", (_name, fields, cause) => {
    let thrown: unknown;
    try {
      listHostProcesses(10, { platform: "linux", run: () => { throw failure(fields); } });
    } catch (error) {
      thrown = error;
    }

    const message = (thrown as Error).message;
    expect(message).toBe(
      `process census unavailable: ps -axo pid,ppid,pgid,etime,command did not produce a process table (${cause}); ` +
      "unownedDetachedSyncDaemons, staleCodexExecGroups, mcpServerProcesses and the other census lists are unmeasured, not empty."
    );
    expect(message).not.toMatch(/\n|unknown option|--help|server\.js|Windows/);
    expect(message).not.toContain(FAKE_SECRET);
  });

  it("treats a thrown non-error the same way", () => {
    expect(() => listHostProcesses(10, { platform: "linux", run: () => { throw `ps said ${FAKE_SECRET}`; } }))
      .toThrow(/^process census unavailable: .* \(unknown failure\); /);
  });

  it("spawns nothing on Windows and says the census cannot run there", () => {
    const run = vi.fn(() => "1 0 1 00:01 a\n");

    expect(() => listHostProcesses(10, { platform: "win32", run })).toThrow(
      /^process census unavailable on Windows: it needs a ps that reports pgid and elapsed time .* are unmeasured, not empty\.$/
    );
    expect(run).not.toHaveBeenCalled();
  });

  it("flows through the census as censusUnavailable with every list empty", () => {
    const result = collectDoctorProcessCensus({
      homeDir: "/active",
      dependencies: { listProcesses: (limit) => listHostProcesses(limit, { platform: "linux", run: () => { throw failure({ status: 1 }); } }) }
    });

    expect(result.censusUnavailable).toMatch(/^process census unavailable: .* \(exit status 1\); /);
    expect(result).toMatchObject({ unownedDetachedSyncDaemons: [], staleCodexExecGroups: [], mcpServerProcesses: [] });
    expect(JSON.stringify(result)).not.toContain(FAKE_SECRET);
  });

  describe.skipIf(process.platform === "win32")("against a real ps that rejects the flags", () => {
    let dir: string | undefined;
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      if (dir) rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    });

    it("keeps the usage text out of this process's stderr", () => {
      dir = mkdtempSync(join(tmpdir(), "serai-fake-ps-"));
      const fakePs = join(dir, "ps");
      writeFileSync(fakePs, "#!/bin/sh\necho 'ps: unknown option -- x' >&2\necho \"Try 'ps --help' for more information.\" >&2\nexit 1\n");
      chmodSync(fakePs, 0o755);
      vi.stubEnv("PATH", dir);
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

      expect(() => listHostProcesses(10)).toThrow(/\(exit status 1\); /);

      expect(stderr.mock.calls.map((call) => String(call[0])).join("")).not.toMatch(/unknown option|--help/);
    });
  });
});

// A ledger the store creates is owner-only, but one that already existed keeps its mode. Doctor
// reports group/other access with the exact chmod, and never changes a mode itself.
describe("inspectSqliteLedgerPermissions", () => {
  const ledger = "/var/serai store/hub.sqlite";
  const directory = "/var/serai store";

  function host(modes: Record<string, number>, platform: NodeJS.Platform = "linux"): LedgerPermissionHost & { asked: string[] } {
    const asked: string[] = [];
    return { platform, asked, mode: (path) => { asked.push(path); return modes[path]; } };
  }

  it("reports a group/other-accessible ledger file with the chmod that closes it", () => {
    const report = inspectSqliteLedgerPermissions(
      { storeMode: "sqlite", storePath: ledger },
      host({ [ledger]: 0o100644, [directory]: 0o040700 })
    );

    expect(report).toEqual({
      path: ledger,
      findings: [{
        level: "warning",
        code: "sqlite-ledger-file-permissions",
        path: ledger,
        mode: "0644",
        expectedMode: "0600",
        detail: expect.stringMatching(/^SQLite governance ledger \/var\/serai store\/hub\.sqlite has mode 0644: .* Expected 0600 \(owner only\)\.$/),
        fix: "chmod 600 '/var/serai store/hub.sqlite'"
      }]
    });
  });

  it("reports a group/other-accessible ledger directory with the chmod that closes it", () => {
    const report = inspectSqliteLedgerPermissions(
      { storeMode: "sqlite", storePath: ledger },
      host({ [ledger]: 0o100600, [directory]: 0o040755 })
    );

    expect(report?.findings).toEqual([{
      level: "warning",
      code: "sqlite-ledger-directory-permissions",
      path: directory,
      mode: "0755",
      expectedMode: "0700",
      detail: expect.stringMatching(/^SQLite governance ledger directory \/var\/serai store has mode 0755: .* Expected 0700 \(owner only\); /),
      fix: "chmod 700 '/var/serai store'"
    }]);
  });

  it("reports the file before the directory when both are wide", () => {
    const report = inspectSqliteLedgerPermissions(
      { storeMode: "sqlite", storePath: ledger },
      host({ [ledger]: 0o100666, [directory]: 0o041777 })
    );
    expect(report?.findings.map((finding) => [finding.code, finding.mode])).toEqual([
      ["sqlite-ledger-file-permissions", "0666"],
      ["sqlite-ledger-directory-permissions", "1777"]
    ]);
  });

  it.each([
    ["group read", 0o100640, "0640"],
    ["other read", 0o100604, "0604"],
    ["group write only", 0o100620, "0620"],
    ["other execute only", 0o100601, "0601"]
  ])("treats %s on the file as a finding", (_name, mode, shown) => {
    const report = inspectSqliteLedgerPermissions({ storeMode: "sqlite", storePath: ledger }, host({ [ledger]: mode, [directory]: 0o040700 }));
    expect(report?.findings.map((finding) => finding.mode)).toEqual([shown]);
  });

  it.each([
    ["0600 / 0700", 0o100600, 0o040700],
    ["a read-only owner file", 0o100400, 0o040700],
    ["an owner read-and-traverse-only directory", 0o100600, 0o040500]
  ])("reports nothing for owner-only modes (%s)", (_name, fileMode, directoryMode) => {
    expect(inspectSqliteLedgerPermissions(
      { storeMode: "sqlite", storePath: ledger },
      host({ [ledger]: fileMode, [directory]: directoryMode })
    )).toBeUndefined();
  });

  it("reports nothing for a ledger that does not exist yet, even in a wide directory", () => {
    const fake = host({ [directory]: 0o040777 });
    expect(inspectSqliteLedgerPermissions({ storeMode: "sqlite", storePath: ledger }, fake)).toBeUndefined();
    expect(fake.asked).toEqual([ledger]);
  });

  it("reports nothing on Windows and reads no mode there", () => {
    const fake = host({ [ledger]: 0o100666, [directory]: 0o040777 }, "win32");
    expect(inspectSqliteLedgerPermissions({ storeMode: "sqlite", storePath: ledger }, fake)).toBeUndefined();
    expect(fake.asked).toEqual([]);
  });

  it.each([
    ["the JSONL backend", { storeMode: undefined, storePath: ledger }],
    ["mirror mode", { storeMode: "mirror", storePath: ledger }],
    ["sqlite mode without a path", { storeMode: "sqlite", storePath: undefined }],
    ["sqlite mode with a blank path", { storeMode: "sqlite", storePath: "  " }]
  ])("reports nothing for %s", (_name, input) => {
    const fake = host({ [ledger]: 0o100666, [directory]: 0o040777 });
    expect(inspectSqliteLedgerPermissions(input, fake)).toBeUndefined();
    expect(fake.asked).toEqual([]);
  });

  it("quotes a path with a single quote so the hint stays one argument", () => {
    const odd = "/var/it's here/hub.sqlite";
    const report = inspectSqliteLedgerPermissions(
      { storeMode: "sqlite", storePath: odd },
      host({ [odd]: 0o100644, ["/var/it's here"]: 0o040755 })
    );
    expect(report?.findings.map((finding) => finding.fix)).toEqual([
      "chmod 600 '/var/it'\\''s here/hub.sqlite'",
      "chmod 700 '/var/it'\\''s here'"
    ]);
  });

  describe.skipIf(process.platform === "win32")("against the real filesystem", () => {
    const roots: string[] = [];
    afterEach(() => {
      for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    });

    function fixture(fileMode: number, directoryMode: number): { root: string; file: string } {
      const root = mkdtempSync(join(tmpdir(), "serai-ledger-mode-"));
      roots.push(root);
      const file = join(root, "hub.sqlite");
      writeFileSync(file, "");
      chmodSync(file, fileMode);
      chmodSync(root, directoryMode);
      return { root, file };
    }

    it("resolves a relative store path against cwd, reports both wide modes, and changes neither", () => {
      const { root, file } = fixture(0o644, 0o755);
      const report = inspectSqliteLedgerPermissions({ storeMode: "sqlite", storePath: "hub.sqlite", cwd: root });

      expect(report?.path).toBe(file);
      expect(report?.findings.map((finding) => [finding.code, finding.path, finding.mode])).toEqual([
        ["sqlite-ledger-file-permissions", file, "0644"],
        ["sqlite-ledger-directory-permissions", root, "0755"]
      ]);
      expect(statSync(file).mode & 0o777).toBe(0o644);
      expect(statSync(root).mode & 0o777).toBe(0o755);
    });

    it("reports nothing for a 0600 ledger in a 0700 directory", () => {
      const { root } = fixture(0o600, 0o700);
      expect(inspectSqliteLedgerPermissions({ storeMode: "sqlite", storePath: "hub.sqlite", cwd: root })).toBeUndefined();
    });

    it("reports nothing when the ledger file is missing", () => {
      const { root } = fixture(0o644, 0o755);
      expect(inspectSqliteLedgerPermissions({ storeMode: "sqlite", storePath: "absent.sqlite", cwd: root })).toBeUndefined();
    });
  });
});

describe("withSqliteLedgerPermissions", () => {
  const sqliteLedger = {
    path: "/var/serai/hub.sqlite",
    findings: [{
      level: "warning" as const,
      code: "sqlite-ledger-file-permissions" as const,
      path: "/var/serai/hub.sqlite",
      mode: "0644",
      expectedMode: "0600" as const,
      detail: "wide",
      fix: "chmod 600 /var/serai/hub.sqlite"
    }]
  };

  it("returns the report untouched when there is nothing to report", () => {
    const report = { allWired: true, verdict: "proceed" as const };
    expect(withSqliteLedgerPermissions(report, undefined)).toBe(report);
    expect(withSqliteLedgerPermissions(report, { path: "/x", findings: [] })).toBe(report);
  });

  it.each([
    ["proceed", "proceed-with-info"],
    ["proceed-with-info", "proceed-with-info"],
    ["stop", "stop"]
  ] as const)("attaches the findings as a warning: %s becomes %s", (verdict, expected) => {
    const report = withSqliteLedgerPermissions({ allWired: true, verdict }, sqliteLedger);
    expect(report).toEqual({ allWired: true, verdict: expected, sqliteLedger });
  });

  it("does not invent a verdict for a report that has none", () => {
    const report = withSqliteLedgerPermissions({ allWired: true } as { allWired: boolean; verdict?: "proceed" }, sqliteLedger);
    expect(report).toEqual({ allWired: true, sqliteLedger });
    expect("verdict" in report).toBe(false);
  });
});
