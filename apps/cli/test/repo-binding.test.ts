import { grantCodebaseBypass } from "../src/bypass-marker.js";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "@oclif/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveTsxLoaderUrl } from "./tsx-loader-url.js";
import { cliNodeArgs } from "./cli-launch.js";
import {
  repoUnboundCopy,
  resolveRepoBinding,
  resolveScopeDecision,
  type AgentConfig,
  type RepoBinding
} from "../src/agent-config.js";
import { createDemoDataset, hashSecret, InMemoryHubStore } from "@serai/core";
import { resolveAuthenticatedScope } from "../src/harness-hook-core.js";

function writeConfig(dir: string, workspace = "workspace_TEST", project = "project_TEST"): void {
  mkdirSync(join(dir, ".serai"), { recursive: true });
  writeFileSync(join(dir, ".serai", "config.json"), JSON.stringify({ workspace, project, schemaVersion: 1 }), "utf8");
}

function writeGitDir(dir: string): void {
  mkdirSync(join(dir, ".git"), { recursive: true });
}

function writeSurfaceToken(home: string): void {
  const record: AgentConfig = {
    token: "sat_FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
    agentId: "agent_TESTX",
    enrollmentId: "enroll_TESTX",
    surface: "codex",
    hubUrl: "https://app.serai.run",
    createdAt: "2026-07-07T00:00:00.000Z"
  };
  mkdirSync(join(home, ".serai"), { recursive: true });
  writeFileSync(join(home, ".serai", "agent.codex.json"), `${JSON.stringify(record)}\n`, "utf8");
}

const UNBOUND_COPY = {
  message: "This directory isn't a Serai project.",
  hint: "This directory isn't a Serai project. Run `hub connect` to govern it, or `hub connect --never` to silence Serai here."
};

describe("repoUnboundCopy", () => {
  it.each<RepoBinding["reason"]>(["config", "no-config-in-repo", "no-binding", "bypass-marker"])(
    "describes %s without changing ordinary unbound copy", (reason) => {
      const copy = repoUnboundCopy(reason);
      if (reason !== "bypass-marker") {
        expect(copy).toEqual(UNBOUND_COPY);
        return;
      }
      expect(copy.message).toBe("Serai is bypassed for this directory.");
      expect(copy.hint).toMatch(/granted \.serai-bypass marker/);
      expect(copy.hint).toContain("SERAI_BYPASS=1");
      expect(copy.hint).toContain("hub doctor");
      expect(copy.hint).toMatch(/remove.*marker/i);
      expect(copy.hint).toMatch(/unset SERAI_BYPASS/);
      expect(`${copy.message} ${copy.hint}`).not.toMatch(/hub connect/);
    }
  );
});

/**
 * `hub bypass --grant` is refused on win32 because the consent registry cannot be
 * permission-verified there (issue #259), so a fixture that starts from an owner grant cannot be
 * staged on Windows. Those rows are skipped there, and only there, with that reason in the title.
 */
const GRANT_SKIP_REASON = "bypass grants are refused on Windows until issue #259";
function grantUnavailable(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32";
}
function grantTitle(title: string, platform: NodeJS.Platform = process.platform): string {
  return grantUnavailable(platform) ? `${title} [skipped: ${GRANT_SKIP_REASON}]` : title;
}

describe("grant-dependent fixture gating", () => {
  it("skips only on win32 and names issue #259", () => {
    expect(grantUnavailable("win32")).toBe(true);
    expect(grantTitle("resolves %s", "win32")).toBe("resolves %s [skipped: bypass grants are refused on Windows until issue #259]");
    for (const platform of ["linux", "darwin", "freebsd"] as const) {
      expect(grantUnavailable(platform)).toBe(false);
      expect(grantTitle("resolves %s", platform)).toBe("resolves %s");
    }
  });

  it("matches production: the grant itself is refused on win32", () => {
    expect(() => grantCodebaseBypass(tmpdir(), tmpdir(), "win32")).toThrowError(/not supported on Windows yet.*#259/);
  });
});

describe("CLI repo_unbound refusal", () => {
  const describesRefusal = async (kind: string): Promise<void> => {
      const home = mkdtempSync(join(tmpdir(), "serai-refusal-copy-"));
      const repo = join(home, "repo");
      writeGitDir(repo);
      const savedArgv = process.argv;
      const savedExitCode = process.exitCode;
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
      vi.stubEnv("HOME", home);
      vi.stubEnv("SERAI_RUNTIME_MODE", "");
      vi.stubEnv("SERAI_STORE_PATH", "");
      vi.stubEnv("SUPABASE_URL", "");
      vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
      vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
      vi.stubEnv("SERAI_BYPASS", kind === "environment override" ? "1" : "");
      process.argv = ["node", "hub", "status", "--json"];
      try {
        const autoRun = vi.spyOn(Command, "run").mockResolvedValue(undefined);
        let Hub: typeof import("../src/index.js").Hub;
        try { ({ Hub } = await import("../src/index.js")); }
        finally { autoRun.mockRestore(); }
        const instance = Object.create(Hub.prototype) as {
          argv: string[];
          log: (value: string) => void;
          dispatch(command: string, flags: Record<string, unknown>): Promise<unknown>;
        };
        instance.argv = ["status", "--json"];
        const log = vi.fn();
        instance.log = log;
        await instance.dispatch("status", { json: true, surface: "codex", homeDir: home, projectRoot: repo });
        expect(process.exitCode).toBe(1);
        expect(log).toHaveBeenCalledTimes(1);
        const payload = JSON.parse(log.mock.calls[0]![0]);
        expect(Object.keys(payload).sort()).toEqual(["error", "ok"]);
        expect(Object.keys(payload.error).sort()).toEqual(["code", "hint", "message", "reason", "root", "tokenPresent"]);
        expect(payload).toMatchObject({ ok: false, error: { code: "repo_unbound", root: repo, tokenPresent: false } });
        expect(payload.error).toEqual({ code: "repo_unbound", ...UNBOUND_COPY, reason: "no-config-in-repo", root: repo, tokenPresent: false });
        log.mockClear();
        await instance.dispatch("status", { json: false, surface: "codex", homeDir: home, projectRoot: repo });
        expect(log).toHaveBeenCalledExactlyOnceWith(`${payload.error.message} ${payload.error.hint}`);
      } finally {
        process.argv = savedArgv;
        process.exitCode = savedExitCode;
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        vi.useRealTimers();
        rmSync(home, { recursive: true, force: true });
      }
  };
  it("preserves the JSON keys and describes an unbound repo", () => describesRefusal("unbound"));

  const returnsLocalStatus = async (kind: "granted marker" | "environment override") => {
    const home = mkdtempSync(join(tmpdir(), "serai-bypassed-status-"));
    const repo = join(home, "repo");
    writeGitDir(repo);
    writeConfig(repo);
    writeSurfaceToken(home);
    if (kind === "granted marker") {
      writeFileSync(join(repo, ".serai-bypass"), "");
      grantCodebaseBypass(repo, home);
    }
    const savedArgv = process.argv;
    const savedExitCode = process.exitCode;
    vi.stubEnv("HOME", home);
    vi.stubEnv("SERAI_BYPASS", kind === "environment override" ? "1" : "");
    vi.stubEnv("SERAI_RUNTIME_MODE", "");
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    process.argv = ["node", "hub", "status", "--json"];
    try {
      const runtimeStoreModule = await import("../src/runtime-store.js");
      const hydrate = vi.spyOn(runtimeStoreModule, "hydrateRuntimeStore");
      const snapshot = vi.spyOn(runtimeStoreModule.runtimeStore, "snapshot");
      const autoRun = vi.spyOn(Command, "run").mockResolvedValue(undefined);
      let Hub: typeof import("../src/index.js").Hub;
      try { ({ Hub } = await import("../src/index.js")); }
      finally { autoRun.mockRestore(); }
      const instance = Object.create(Hub.prototype) as {
        argv: string[];
        log: (value: string) => void;
        dispatch(command: string, flags: Record<string, unknown>): Promise<unknown>;
      };
      instance.argv = ["status", "--json"];
      const log = vi.fn();
      instance.log = log;
      await instance.dispatch("status", { json: true, surface: "codex", homeDir: home, projectRoot: repo });
      expect(process.exitCode).not.toBe(1);
      expect(hydrate).not.toHaveBeenCalled();
      expect(snapshot).not.toHaveBeenCalled();
      expect(JSON.parse(log.mock.calls[0]![0])).toMatchObject({
        repository: { root: repo, binding: "bypassed" },
        bypass: kind === "granted marker"
          // The marker walk reports the canonical path; the OS temp dir is a symlink on macOS.
          ? { active: true, source: "marker", markerPath: join(realpathSync(repo), ".serai-bypass") }
          : { active: true, source: "env" },
        identity: { configured: true, agentId: "agent_TESTX", surface: "codex" }
      });
    } finally {
      process.argv = savedArgv;
      process.exitCode = savedExitCode;
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      rmSync(home, { recursive: true, force: true });
    }
  };
  it("returns local-only status under SERAI_BYPASS=1 without hydrating or reading the runtime store", () => returnsLocalStatus("environment override"));
  it.skipIf(grantUnavailable())(grantTitle("returns local-only status for a granted marker without hydrating or reading the runtime store"), () => returnsLocalStatus("granted marker"));
});

describe("bypassed-tree dispatch boundary", () => {
  type Fixture = { home: string; repo: string };
  // Same value writeSurfaceToken stores, assembled so no second contiguous token-shaped literal lands here.
  const FIXTURE_TOKEN = ["sat", "FAKE", "TEST", "TOKEN", "xxxxxxxxxxxxxxxxxxxxx"].join("_");
  type Setup = { bypass: "env" | "granted marker" | "ungranted marker"; config?: boolean; identity?: boolean; legacyIdentity?: boolean };

  /** Drives the real `Hub.dispatch` in a throwaway home; nothing here reaches a hub or a store. */
  const dispatchIn = async (
    setup: Setup,
    command: string,
    json: boolean,
    inspect: (result: { fixture: Fixture; lines: string[]; exitCode: typeof process.exitCode; hydrated: number; snapshots: number }) => void
  ): Promise<void> => {
    const home = mkdtempSync(join(tmpdir(), "serai-bypassed-boundary-"));
    const repo = join(home, "repo");
    writeGitDir(repo);
    if (setup.config !== false) writeConfig(repo);
    if (setup.identity !== false && !setup.legacyIdentity) writeSurfaceToken(home);
    if (setup.legacyIdentity) {
      mkdirSync(join(home, ".serai"), { recursive: true });
      writeFileSync(join(home, ".serai", "agent.json"), `${JSON.stringify({
        token: FIXTURE_TOKEN,
        agentId: "agent_LEGACY",
        enrollmentId: "enroll_LEGACY",
        hubUrl: "https://app.serai.run",
        createdAt: "2026-07-07T00:00:00.000Z"
      })}\n`, "utf8");
    }
    if (setup.bypass !== "env") writeFileSync(join(repo, ".serai-bypass"), "");
    if (setup.bypass === "granted marker") grantCodebaseBypass(repo, home);
    const savedArgv = process.argv;
    const savedExitCode = process.exitCode;
    vi.stubEnv("HOME", home);
    vi.stubEnv("SERAI_BYPASS", setup.bypass === "env" ? "1" : "");
    // findBypassMarker records "already reported" in the env it is handed; stub both so they restore.
    vi.stubEnv("SERAI_OWNER_BYPASS_REJECTION_REPORTED", "1");
    vi.stubEnv("SERAI_BYPASS_REJECTION_REPORTED", "1");
    for (const name of ["SERAI_RUNTIME_MODE", "SERAI_STORE_PATH", "SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"]) {
      vi.stubEnv(name, "");
    }
    process.argv = ["node", "hub", command, ...(json ? ["--json"] : [])];
    try {
      const runtimeStoreModule = await import("../src/runtime-store.js");
      const hydrate = vi.spyOn(runtimeStoreModule, "hydrateRuntimeStore");
      const snapshot = vi.spyOn(runtimeStoreModule.runtimeStore, "snapshot");
      const autoRun = vi.spyOn(Command, "run").mockResolvedValue(undefined);
      let Hub: typeof import("../src/index.js").Hub;
      try { ({ Hub } = await import("../src/index.js")); }
      finally { autoRun.mockRestore(); }
      const instance = Object.create(Hub.prototype) as {
        argv: string[];
        log: (value: string) => void;
        dispatch(command: string, flags: Record<string, unknown>): Promise<unknown>;
      };
      instance.argv = [command, ...(json ? ["--json"] : [])];
      const log = vi.fn();
      instance.log = log;
      process.exitCode = undefined;
      await instance.dispatch(command, { json, surface: "codex", homeDir: home, projectRoot: repo });
      inspect({
        fixture: { home, repo },
        lines: log.mock.calls.map((call) => String(call[0])),
        exitCode: process.exitCode,
        hydrated: hydrate.mock.calls.length,
        snapshots: snapshot.mock.calls.length
      });
    } finally {
      process.argv = savedArgv;
      process.exitCode = savedExitCode;
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      rmSync(home, { recursive: true, force: true });
    }
  };
  const WITHHELD = [FIXTURE_TOKEN, "FAKE_TEST_TOKEN", "enroll_TESTX", "app.serai.run", "workspace_TEST", "project_TEST"];

  it.skipIf(grantUnavailable())(grantTitle("runs the real `hub status` process in a granted bypassed tree"), () => {
    const fixtureRoot = realpathSync(mkdtempSync(join(tmpdir(), "serai-bypassed-status-process-")));
    const home = join(fixtureRoot, "home");
    const repo = join(home, "repo");
    const scratch = join(fixtureRoot, "tmp");
    mkdirSync(home);
    mkdirSync(repo);
    mkdirSync(scratch);
    writeGitDir(repo);
    writeConfig(repo);
    writeSurfaceToken(home);
    writeFileSync(join(repo, ".serai-bypass"), "");
    grantCodebaseBypass(repo, home);

    // FORCE_COLOR beside NO_COLOR makes node warn on stderr, which this case asserts is empty.
    const { FORCE_COLOR: _forceColor, ...inheritedEnv } = process.env;
    try {
      const result = spawnSync(process.execPath, cliNodeArgs(["status", "--json", "--surface", "codex"], [
        "--import",
        resolveTsxLoaderUrl(),
        fileURLToPath(new URL("../src/index.ts", import.meta.url))
      ]), {
        cwd: realpathSync(repo),
        encoding: "utf8",
        // A cold tsx start of the whole CLI under a loaded runner; stays inside the case's own
        // 120 s so a slow child reports as this spawn timing out rather than as a bare test timeout.
        timeout: 110_000,
        env: {
          ...inheritedEnv,
          HOME: realpathSync(home),
          USERPROFILE: realpathSync(home),
          // The child must not write into, or resolve anything from, the developer's temp dir or
          // an agent-config path the launching shell exported: everything it can reach is the fixture.
          TMPDIR: scratch,
          TMP: scratch,
          TEMP: scratch,
          SERAI_AGENT_CONFIG_PATH: "",
          SERAI_CACHE_DIR: join(scratch, "cache"),
          SERAI_CONTEXT_CACHE_PATH: "off",
          NO_COLOR: "1",
          SERAI_BYPASS: "",
          SERAI_AGENT_TOKEN: "",
          SERAI_HUB_TOKEN: "",
          SERAI_HUB_TOKEN_SECRET: "",
          SERAI_RUNTIME_MODE: "",
          SERAI_STORE_PATH: "",
          SUPABASE_URL: "",
          NEXT_PUBLIC_SUPABASE_URL: "",
          SUPABASE_SERVICE_ROLE_KEY: "",
          TSX_TSCONFIG_PATH: fileURLToPath(new URL("../tsconfig.source.json", import.meta.url))
        }
      });

      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      const output = result.stdout.trim();
      const payload = JSON.parse(output);
      expect(payload).toEqual({
        repository: { root: realpathSync(repo), binding: "bypassed" },
        governed: false,
        bypass: {
          active: true,
          source: "marker",
          markerPath: join(realpathSync(repo), ".serai-bypass")
        },
        identity: {
          configured: true,
          agentId: "agent_TESTX",
          surface: "codex",
          createdAt: "2026-07-07T00:00:00.000Z"
        }
      });
      for (const withheld of WITHHELD) expect(output).not.toContain(withheld);
      // Hermetic by construction: the identity it reports is the fixture's, read from the fixture home.
      expect(payload.repository.root.startsWith(fixtureRoot)).toBe(true);
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it("says governed:false and exposes only the doctor identity fields in the JSON status", async () => {
    await dispatchIn({ bypass: "env" }, "status", true, ({ fixture, lines, exitCode, hydrated, snapshots }) => {
      expect(lines).toHaveLength(1);
      const payload = JSON.parse(lines[0]!);
      expect(Object.keys(payload).sort()).toEqual(["bypass", "governed", "identity", "repository"]);
      expect(payload.governed).toBe(false);
      expect(payload.repository).toEqual({ root: fixture.repo, binding: "bypassed" });
      expect(payload.bypass).toEqual({ active: true, source: "env" });
      expect(payload.identity).toEqual({
        configured: true,
        agentId: "agent_TESTX",
        surface: "codex",
        createdAt: "2026-07-07T00:00:00.000Z"
      });
      for (const secret of WITHHELD) expect(lines[0]).not.toContain(secret);
      expect(exitCode).toBeUndefined();
      expect([hydrated, snapshots]).toEqual([0, 0]);
    });
  });

  it("prints a human status that names the bypass and the ungoverned state, and nothing from the token file but the agent id", async () => {
    await dispatchIn({ bypass: "env" }, "status", false, ({ fixture, lines, hydrated, snapshots }) => {
      expect(lines).toEqual([[
        "Serai repository status",
        `repo root: ${fixture.repo}`,
        "binding: bypassed",
        "governed: no (no project context, policy, approvals, or receipts were loaded)",
        "bypass: active (SERAI_BYPASS=1)",
        "agent: agent_TESTX (codex)"
      ].join("\n")]);
      for (const secret of WITHHELD) expect(lines[0]).not.toContain(secret);
      expect([hydrated, snapshots]).toEqual([0, 0]);
    });
  });

  it("reports an unconfigured identity instead of guessing one", async () => {
    await dispatchIn({ bypass: "env", identity: false }, "status", true, ({ lines }) => {
      expect(JSON.parse(lines[0]!).identity).toEqual({ configured: false, surface: "codex" });
    });
    await dispatchIn({ bypass: "env", identity: false }, "status", false, ({ lines }) => {
      expect(lines[0]!.split("\n").at(-1)).toBe("agent: not configured (codex)");
    });
  });

  it("labels an unlabeled legacy identity with the requested surface, never `undefined`", async () => {
    await dispatchIn({ bypass: "env", legacyIdentity: true }, "status", true, ({ lines }) => {
      expect(JSON.parse(lines[0]!).identity).toMatchObject({ configured: true, agentId: "agent_LEGACY", surface: "codex" });
    });
    await dispatchIn({ bypass: "env", legacyIdentity: true }, "status", false, ({ lines }) => {
      expect(lines[0]!.split("\n").at(-1)).toBe("agent: agent_LEGACY (codex)");
    });
  });

  // The local answer is for `status` alone. Every governed verb keeps the bypass refusal the
  // status case used to pin: same keys, bypass copy, exit 1, no store access.
  const refusesGovernedVerb = async (bypass: Setup["bypass"], command: string): Promise<void> => {
    await dispatchIn({ bypass }, command, true, ({ fixture, lines, exitCode, hydrated, snapshots }) => {
      expect(exitCode).toBe(1);
      expect(lines).toHaveLength(1);
      const payload = JSON.parse(lines[0]!);
      expect(Object.keys(payload).sort()).toEqual(["error", "ok"]);
      expect(payload.ok).toBe(false);
      expect(payload.error).toEqual({
        code: "repo_unbound",
        ...repoUnboundCopy("bypass-marker"),
        reason: "bypass-marker",
        root: fixture.repo,
        tokenPresent: true
      });
      expect(payload.error.message).toBe("Serai is bypassed for this directory.");
      expect(payload.error.hint).not.toContain("hub connect");
      expect([hydrated, snapshots]).toEqual([0, 0]);
    });
  };
  it.each(["context", "receipts", "approvals", "memory:search", "agents"])(
    "still refuses `%s` under SERAI_BYPASS=1",
    (command) => refusesGovernedVerb("env", command)
  );
  it.skipIf(grantUnavailable()).each(["context", "receipts"])(
    grantTitle("still refuses `%s` under a granted marker"),
    (command) => refusesGovernedVerb("granted marker", command)
  );

  // A `.serai-bypass` file is repo content; only the owner-only registry in the home turns it
  // into a bypass. Without a grant it must neither unlock the local answer nor hide the binding.
  it("does not answer status locally for a marker file that has no grant", async () => {
    await dispatchIn({ bypass: "ungranted marker", config: false }, "status", true, ({ fixture, lines, exitCode, hydrated, snapshots }) => {
      expect(exitCode).toBe(1);
      const payload = JSON.parse(lines[0]!);
      expect(payload.governed).toBeUndefined();
      expect(payload.repository).toBeUndefined();
      expect(payload.error).toEqual({ code: "repo_unbound", ...UNBOUND_COPY, reason: "no-config-in-repo", root: fixture.repo, tokenPresent: true });
      expect([hydrated, snapshots]).toEqual([0, 0]);
    });
  });

  it("keeps a bound repo bound when the marker file has no grant", () => {
    const home = mkdtempSync(join(tmpdir(), "serai-ungranted-marker-"));
    try {
      const repo = join(home, "repo");
      writeGitDir(repo);
      writeConfig(repo);
      writeFileSync(join(repo, ".serai-bypass"), "");
      const env = { SERAI_OWNER_BYPASS_REJECTION_REPORTED: "1" } as NodeJS.ProcessEnv;
      expect(resolveRepoBinding(repo, home, { env })).toMatchObject({ state: "bound", reason: "config" });
      expect(resolveScopeDecision({}, repo, home, { env })).toMatchObject({ kind: "bound", project: "project_TEST" });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("resolveRepoBinding", () => {
  let root: string;
  let home: string;
  let savedArgv: string[];
  const savedRuntimeMode = process.env.SERAI_RUNTIME_MODE;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "serai-repo-binding-"));
    home = join(root, "home");
    mkdirSync(home, { recursive: true });
    savedArgv = process.argv;
    process.argv = ["node", "hub"];
    delete process.env.SERAI_RUNTIME_MODE;
  });

  afterEach(() => {
    process.argv = savedArgv;
    if (savedRuntimeMode === undefined) delete process.env.SERAI_RUNTIME_MODE;
    else process.env.SERAI_RUNTIME_MODE = savedRuntimeMode;
    rmSync(root, { recursive: true, force: true });
  });

  type BindingRow = {
    name: string;
    setup: (cwd: string) => void;
    env: Record<string, string>;
    expectedState: string;
    expectedReason: string;
    customCwd?: () => string;
    needsGrant?: boolean;
  };
  const bindingRows: BindingRow[] = [
    {
      name: "bypass marker file",
      setup: (cwd: string) => { writeFileSync(join(cwd, ".serai-bypass"), "never\n", "utf8"); grantCodebaseBypass(cwd, home); },
      env: {},
      expectedState: "bypassed",
      expectedReason: "bypass-marker",
      needsGrant: true
    },
    {
      name: "SERAI_BYPASS=1 env",
      setup: () => undefined,
      env: { SERAI_BYPASS: "1" },
      expectedState: "bypassed",
      expectedReason: "bypass-marker"
    },
    {
      name: "config in cwd",
      setup: (cwd: string) => { writeGitDir(cwd); writeConfig(cwd); },
      env: {},
      expectedState: "bound",
      expectedReason: "config"
    },
    {
      name: "config in parent dir",
      setup: (cwd: string) => {
        const parent = join(cwd, "..", "parent-bound");
        mkdirSync(parent, { recursive: true });
      },
      env: {},
      expectedState: "bound",
      expectedReason: "config",
      customCwd: () => {
        const parent = join(home, "parent-bound");
        const child = join(parent, "pkg");
        mkdirSync(child, { recursive: true });
        writeConfig(parent);
        writeGitDir(parent);
        return child;
      }
    },
    {
      name: "git repo with no config",
      setup: (cwd: string) => writeGitDir(cwd),
      env: {},
      expectedState: "unbound",
      expectedReason: "no-config-in-repo"
    },
    {
      name: "non-repo cwd plus home config",
      setup: () => writeConfig(home, "workspace_HOME", "project_HOME"),
      env: {},
      expectedState: "unbound",
      expectedReason: "no-binding"
    },
    {
      name: "non-repo cwd plus nothing",
      setup: () => undefined,
      env: {},
      expectedState: "unbound",
      expectedReason: "no-binding"
    }
  ];
  const resolvesRow = ({ setup, env, expectedState, expectedReason, customCwd }: BindingRow): void => {
    const cwd = customCwd ? customCwd() : join(home, "repo");
    mkdirSync(cwd, { recursive: true });
    setup(cwd);

    const binding = resolveRepoBinding(cwd, home, { env: env as NodeJS.ProcessEnv });

    expect(binding.state).toBe(expectedState);
    expect(binding.reason).toBe(expectedReason);
  };
  it.each(bindingRows.filter((row) => !row.needsGrant))("resolves $name as $expectedState/$expectedReason", resolvesRow);
  it.skipIf(grantUnavailable()).each(bindingRows.filter((row) => row.needsGrant))(
    grantTitle("resolves $name as $expectedState/$expectedReason"), resolvesRow
  );

  it("keeps the grant-staging row in the table", () => {
    expect(bindingRows.filter((row) => row.needsGrant).map((row) => row.name)).toEqual(["bypass marker file"]);
    expect(bindingRows.length).toBeGreaterThan(5);
  });

  it("does not promote home config into an unrelated git repository", () => {
    const repo = join(home, "unrelated-repo");
    mkdirSync(repo, { recursive: true });
    writeGitDir(repo);
    writeConfig(home, "workspace_HOME", "project_HOME");

    const binding = resolveRepoBinding(repo, home, { env: {} as NodeJS.ProcessEnv });

    expect(binding.state).toBe("unbound");
    expect(binding.reason).toBe("no-config-in-repo");
  });

  it("stops at a nested repository root instead of inheriting its bound parent", () => {
    const parent = join(home, "parent-repo");
    const child = join(parent, "packages", "child-repo");
    mkdirSync(child, { recursive: true });
    writeGitDir(parent);
    writeConfig(parent, "workspace_PARENT", "project_PARENT");
    writeGitDir(child);

    const binding = resolveRepoBinding(child, home, { env: {} as NodeJS.ProcessEnv });

    expect(binding.state).toBe("unbound");
    expect(binding.root).toBe(child);
    expect(binding.reason).toBe("no-config-in-repo");
  });

  it.each([
    ["explicit project", ["--project", "project_OLD"], { project: "project_OLD" }],
    ["explicit workspace", ["--workspace", "workspace_OLD"], { workspace: "workspace_OLD" }],
    ["global", ["--global"], { global: true }]
  ])("does not let %s flags escape an unbound production repo", (_name, argv, extraFlags) => {
    const repo = join(home, "flagged-unbound-repo");
    mkdirSync(repo, { recursive: true });
    writeGitDir(repo);
    process.argv = ["node", "hub", "context", ...argv];

    const decision = resolveScopeDecision(
      { workspace: "workspace_OLD", project: "project_OLD", projectRoot: repo, homeDir: home, ...extraFlags },
      repo,
      home,
      { env: {} as NodeJS.ProcessEnv }
    );

    expect(decision.kind).toBe("unbound");
    expect(decision.kind === "unbound" ? decision.unbound?.code : undefined).toBe("repo_unbound");
  });

  it("does not let a durable token promote an unbound git repo into token scope", async () => {
    const repo = join(home, "unbound-repo");
    mkdirSync(repo, { recursive: true });
    writeGitDir(repo);
    writeSurfaceToken(home);

    const binding = resolveRepoBinding(repo, home, { env: {} as NodeJS.ProcessEnv });
    expect(binding.state).toBe("unbound");
    expect(binding.reason).toBe("no-config-in-repo");
    expect(binding.tokenPresent).toBe(true);

    const decision = resolveScopeDecision({ workspace: "ws_demo", project: "proj_serai", projectRoot: repo, homeDir: home }, repo, home, { env: {} as NodeJS.ProcessEnv });
    expect(decision.kind).toBe("unbound");
    expect(decision.kind === "unbound" ? decision.unbound?.code : undefined).toBe("repo_unbound");
    expect(decision.kind === "unbound" ? decision.unbound?.reason : undefined).toBe("no-config-in-repo");

    const store = {
      capabilities: { backendKind: "memory" },
      resolveAgentEnrollment: () => {
        throw new Error("token scope should not be consulted for repo_unbound");
      }
    };
    const scope = await resolveAuthenticatedScope(store as never, "hook-pretool", {
      surface: "codex",
      workspace: "ws_demo",
      project: "proj_serai",
      projectRoot: repo,
      homeDir: home
    });
    expect(scope.repoUnbound?.code).toBe("repo_unbound");
    expect(scope.repoUnbound?.reason).toBe("no-config-in-repo");
    expect(scope.projectId).not.toBe("proj_TESTX");
  });

  it("keeps a bound repo config unchanged", () => {
    const repo = join(home, "bound-repo");
    mkdirSync(repo, { recursive: true });
    writeConfig(repo, "workspace_BOUND", "project_BOUND");
    writeGitDir(repo);

    const binding = resolveRepoBinding(repo, home, { env: {} as NodeJS.ProcessEnv });

    expect(binding.state).toBe("bound");
    expect(binding.reason).toBe("config");
    expect(binding.config).toEqual({ workspace: "workspace_BOUND", project: "project_BOUND", schemaVersion: 1 });
  });

  it("preserves the exact repo project after a token's actor becomes workspace-wide", async () => {
    const repo = join(home, "second-project");
    mkdirSync(repo, { recursive: true });
    writeGitDir(repo);
    writeConfig(repo, "ws_demo", "proj_avenoxos");
    writeSurfaceToken(home);
    const dataset = createDemoDataset();
    const tokenHash = hashSecret("sat_FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx");
    dataset.agentEnrollments.find((item) => item.agentId === "agent_codex")!.tokenHash = tokenHash;
    const store = new InMemoryHubStore(dataset);
    expect(await store.resolveAgentEnrollment(tokenHash)).toMatchObject({
      agentId: "agent_codex", ownerId: "user_avenox", projectId: "proj_serai"
    });
    // Model a later authoritative identity hydration promoting the same enrolled actor to the
    // workspace. The token's original project never supplies this second repo's project scope.
    store.snapshot().actors.find((actor) => actor.id === "agent_codex")!.projectId = undefined;

    const scope = await resolveAuthenticatedScope(store, "context", {
      surface: "codex",
      workspace: "ws_demo",
      project: "proj_avenoxos",
      projectRoot: repo,
      homeDir: home
    });

    expect(scope.workspaceId).toBe("ws_demo");
    expect(scope.projectId).toBe("proj_avenoxos");
    expect(scope.actorId).toBe("agent_codex");
    expect(scope.assertCurrentPrincipal).toBeTypeOf("function");
    expect(() => scope.assertCurrentPrincipal!(store.snapshot())).not.toThrow();
  });

  it("fails closed when the repo binding project is stale instead of falling back to token history", async () => {
    const repo = join(home, "stale-project");
    mkdirSync(repo, { recursive: true });
    writeGitDir(repo);
    writeConfig(repo, "workspace_SHARED", "project_STALE");
    writeSurfaceToken(home);
    const store = {
      capabilities: { backendKind: "memory" },
      resolveAgentEnrollment: async () => ({
        ownerId: "owner_SHARED",
        workspaceId: "workspace_SHARED",
        projectId: "project_OLD_TOKEN",
        agentId: "agent_TESTX",
        status: "claimed"
      }),
      scopeExists: async () => false,
      snapshot: () => ({ actors: [] })
    };

    await expect(resolveAuthenticatedScope(store as never, "context", {
      surface: "codex",
      workspace: "workspace_SHARED",
      project: "project_STALE",
      projectRoot: repo,
      homeDir: home
    })).rejects.toThrow(/stale or unavailable.*refusing to fall back.*hub connect/i);
  });

  // Issue #235: with no store configured the hook process runs on an empty in-memory store, where
  // every binding lookup fails. That is an unset store, not a stale binding; the refusal stays.
  describe("binding check on an unset store", () => {
    const staleStore = (backendKind: string) => ({
      capabilities: { backendKind },
      resolveAgentEnrollment: async () => ({
        ownerId: "owner_SHARED",
        workspaceId: "workspace_SHARED",
        projectId: "project_OLD_TOKEN",
        agentId: "agent_TESTX",
        status: "claimed"
      }),
      scopeExists: async () => false,
      snapshot: () => ({ actors: [] })
    });
    const resolveIn = (store: unknown, name: string) => {
      const repo = join(home, name);
      mkdirSync(repo, { recursive: true });
      writeGitDir(repo);
      writeConfig(repo, "workspace_SHARED", "project_BOUND");
      writeSurfaceToken(home);
      return resolveAuthenticatedScope(store as never, "context", {
        surface: "codex",
        workspace: "workspace_SHARED",
        project: "project_BOUND",
        projectRoot: repo,
        homeDir: home
      });
    };
    let previousMode: string | undefined;
    beforeEach(() => {
      previousMode = process.env.SERAI_RUNTIME_MODE;
    });
    afterEach(() => {
      if (previousMode === undefined) delete process.env.SERAI_RUNTIME_MODE;
      else process.env.SERAI_RUNTIME_MODE = previousMode;
    });

    it("names the unset store, still refuses, and does not send the operator to hub connect as the fix", async () => {
      delete process.env.SERAI_RUNTIME_MODE;
      const failure = await resolveIn(staleStore("in-memory"), "unset-store").then(() => undefined, (error: Error) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure?.message).toMatch(/^Repo binding project project_BOUND cannot be verified in workspace workspace_SHARED: no durable store is configured in this process/);
      expect(failure?.message).toMatch(/SERAI_STORE_PATH, SERAI_STORE_MODE and SUPABASE_\* are unset here/);
      expect(failure?.message).toMatch(/Refusing to fall back to the agent token's historical project/);
      expect(failure?.message).toMatch(/Re-running `hub connect` does not fix an unset store\.$/);
      expect(failure?.message).not.toMatch(/is stale or unavailable/);
    });

    it.each(["sqlite", "jsonl", "supabase", "mirror"])("keeps the stale-binding diagnosis on a configured %s store", async (backendKind) => {
      delete process.env.SERAI_RUNTIME_MODE;
      await expect(resolveIn(staleStore(backendKind), `stale-${backendKind}`))
        .rejects.toThrow(/project_BOUND is stale or unavailable in workspace workspace_SHARED\. Refusing to fall back.*re-run `hub connect` for this repo\.$/);
    });

    it("never blames an unset store in demo mode, where the in-memory store is the seeded backend", async () => {
      process.env.SERAI_RUNTIME_MODE = "demo";
      const failure = await resolveIn(staleStore("in-memory"), "demo-store").then(() => undefined, (error: Error) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure?.message).not.toMatch(/no durable store is configured/);
    });

    it("keeps the stale-binding diagnosis when the store reports no capabilities", async () => {
      delete process.env.SERAI_RUNTIME_MODE;
      const { capabilities: _capabilities, ...bare } = staleStore("in-memory");
      await expect(resolveIn(bare, "no-capabilities")).rejects.toThrow(/is stale or unavailable/);
    });
  });
});
