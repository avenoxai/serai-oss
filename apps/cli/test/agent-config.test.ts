import { execFile } from "node:child_process";
import { chmodSync, linkSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, mkdirSync, existsSync, statSync, utimesSync } from "node:fs";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveTsxLoaderUrl } from "./tsx-loader-url.js";
import { PRIVATE_STAGING_FILE_PATTERN, sweepPrivateStagingFiles } from "../src/private-config-file.js";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import type { ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { execFileSync } from "node:child_process";
import {
  bypassGitInvocation,
  grantCodebaseBypass,
  OWNER_BYPASS_REPORTED_ENV,
  POSIX_TRUSTED_GIT_CANDIDATES,
  resolveCodebaseBypass
} from "../src/bypass-marker.js";
// Read-only import of the MCP surface's verifier: the contract below is shared by both files.
import { createOwnerBypassGrantVerifier } from "../../mcp-server/src/bypass-grant.js";
import {
  AgentConfig,
  ALLOW_DEMO_SCOPE_IN_BOUND_REPO_ENV,
  applyProjectBindingDefault,
  applyScopedLocalStore,
  actorFlagWasProvided,
  agentConfigFileName,
  agentConfigMode,
  agentConfigPath,
  defaultHubUrl,
  deleteAgentConfig,
  findGitRoot,
  hubUrlForEnvOnlyToken,
  listAgentConfigs,
  projectFlagWasProvided,
  purgeAgentConfigStaging,
  resolveMachineLabel,
  readAgentConfig,
  readHubInitConfig,
  readAgentTokenFromConfig,
  recordScopedLocalStore,
  repoUnboundCopy,
  resolveAgentToken,
  shouldIgnoreBindingInDemoMode,
  surfaceFlagWasProvided,
  workspaceFlagWasProvided,
  writeAgentConfig
} from "../src/agent-config.js";

function makeConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    token: "sat_FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
    agentId: "agent-123",
    enrollmentId: "enr-123",
    surface: "codex",
    hubUrl: "https://app.serai.run",
    createdAt: "2026-06-09T00:00:00.000Z",
    machineLabel: "test-box",
    ...overrides
  };
}

describe("sweepPrivateStagingFiles", () => {
  let home: string;
  let parent: string;
  const now = 1_800_000_000_000;
  const age = 10 * 60_000;
  const name = "agent.json.00000000-0000-0000-0000-000000000001.tmp";
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "serai-staging-sweep-"));
    parent = join(home, ".serai");
    mkdirSync(parent);
  });
  afterEach(() => { rmSync(home, { recursive: true, force: true }); });

  it.each([age + 1_000, age, age - 1_000])("removes only stale regular staging files (age=%s)", (elapsed) => {
    const target = join(parent, name);
    writeFileSync(target, "FAKE_STAGING_CREDENTIAL");
    utimesSync(target, (now - elapsed) / 1000, (now - elapsed) / 1000);
    expect(sweepPrivateStagingFiles(parent, { olderThanMs: age, now })).toEqual(elapsed >= age ? [target] : []);
    expect(existsSync(target)).toBe(elapsed < age);
  });

  it.skipIf(process.platform === "win32").each(["symlink", "directory", "hardlink"] as const)(
    "leaves matching-name %s entries and their targets untouched", (kind) => {
      const target = join(parent, name);
      const canary = join(home, "canary");
      writeFileSync(canary, "UNTOUCHED");
      utimesSync(canary, 0, 0);
      if (kind === "symlink") symlinkSync(canary, target);
      else if (kind === "hardlink") linkSync(canary, target);
      else { mkdirSync(target); utimesSync(target, 0, 0); }
      expect(sweepPrivateStagingFiles(parent, { olderThanMs: 0, now })).toEqual([]);
      expect(lstatSync(target).isSymbolicLink()).toBe(kind === "symlink");
      expect(readFileSync(canary, "utf8")).toBe("UNTOUCHED");
      if (kind === "hardlink") expect(lstatSync(target).nlink).toBe(2);
      if (kind === "directory") expect(readdirSync(target)).toEqual([]);
    }
  );

  it.each(["agent.json", "agent.codex.json", "agent.json.tmp", "agent.json.bak",
    "agent.json.00000000-0000-0000-0000-00000000000g.tmp", `${name}.bak`, `prefix-${name}`])(
    "leaves non-matching name %s untouched", (basename) => {
      const target = join(parent, basename);
      writeFileSync(target, "UNTOUCHED");
      utimesSync(target, 0, 0);
      expect(PRIVATE_STAGING_FILE_PATTERN.test(basename)).toBe(false);
      expect(sweepPrivateStagingFiles(parent, { olderThanMs: 0, now })).toEqual([]);
      expect(readFileSync(target, "utf8")).toBe("UNTOUCHED");
    }
  );

  it("returns an empty list for a missing directory", () => {
    expect(sweepPrivateStagingFiles(join(home, "missing"), { olderThanMs: age, now })).toEqual([]);
  });

  it("sweeps stale staging files as a side effect of writing", () => {
    const target = join(parent, name);
    writeFileSync(target, "FAKE_STAGING_CREDENTIAL");
    utimesSync(target, 0, 0);
    writeAgentConfig(home, makeConfig());
    expect(existsSync(target)).toBe(false);
    expect(readAgentConfig(home, "codex")).toEqual(makeConfig());
  });

  // `~/.serai` is also writeInstalled's staging directory (PRLAND-FU1), and this sweep reaps
  // regardless of age, so a stem-blind purge would unlink another writer's IN-FLIGHT staging
  // file mid-write and would report an agent credential removed when none was.
  it("leaves a sibling writer's staging file alone and out of the purge report", () => {
    const agentStage = join(parent, name);
    const harnessStage = join(parent, name.replace(/^agent\.json\./, "harness.json."));
    const disconnectedStage = join(parent, name.replace(/^agent\.json\./, "disconnected.json."));
    for (const path of [agentStage, harnessStage, disconnectedStage]) {
      writeFileSync(path, "FAKE_STAGING_CREDENTIAL");
      const freshTime = (Date.now() - 1_000) / 1000;
      utimesSync(path, freshTime, freshTime);
    }
    expect(purgeAgentConfigStaging(home)).toEqual([agentStage]);
    expect(existsSync(agentStage)).toBe(false);
    expect(readFileSync(harnessStage, "utf8")).toBe("FAKE_STAGING_CREDENTIAL");
    expect(readFileSync(disconnectedStage, "utf8")).toBe("FAKE_STAGING_CREDENTIAL");
  });

  it("purges fresh staging files with zero minimum age", () => {
    const target = join(parent, name);
    writeFileSync(target, "FAKE_STAGING_CREDENTIAL");
    // Keep it fresh but below Date.now()'s millisecond precision on APFS.
    const freshTime = (Date.now() - 1_000) / 1000;
    utimesSync(target, freshTime, freshTime);
    expect(purgeAgentConfigStaging(home)).toEqual([target]);
    expect(existsSync(target)).toBe(false);
  });
});

describe("agent-config surface-aware identity", () => {
  let home: string;
  const savedEnv = process.env.SERAI_AGENT_TOKEN;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "serai-agent-config-"));
    delete process.env.SERAI_AGENT_TOKEN;
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    if (savedEnv === undefined) delete process.env.SERAI_AGENT_TOKEN;
    else process.env.SERAI_AGENT_TOKEN = savedEnv;
  });

  describe("agentConfigFileName", () => {
    it("returns the legacy filename with no surface", () => {
      expect(agentConfigFileName()).toBe("agent.json");
      expect(agentConfigFileName("")).toBe("agent.json");
      expect(agentConfigFileName("   ")).toBe("agent.json");
    });

    it.each([
      ["codex", "agent.codex.json"],
      ["claude-code", "agent.claude-code.json"],
      ["Claude-Code", "agent.claude-code.json"],
      ["chatgpt-desktop", "agent.chatgpt-desktop.json"]
    ])("slugs %s to %s", (surface, expected) => {
      expect(agentConfigFileName(surface)).toBe(expected);
    });

    it("neutralizes path-traversal attempts in the surface", () => {
      const name = agentConfigFileName("../../etc/passwd");
      expect(name).not.toContain("/");
      expect(name).not.toContain("..");
      expect(name.startsWith("agent.")).toBe(true);
      expect(name.endsWith(".json")).toBe(true);
    });
  });

  describe("agentConfigPath", () => {
    it("maps surface to a per-surface path under .serai", () => {
      expect(agentConfigPath(home)).toBe(join(home, ".serai", "agent.json"));
      expect(agentConfigPath(home, "claude-code")).toBe(join(home, ".serai", "agent.claude-code.json"));
    });
  });

  describe("writeAgentConfig", () => {
    it("writes to a per-surface file derived from the record surface, not legacy", () => {
      writeAgentConfig(home, makeConfig({ surface: "claude-code" }));
      expect(existsSync(agentConfigPath(home, "claude-code"))).toBe(true);
      expect(existsSync(agentConfigPath(home))).toBe(false);
    });

    it("honors an explicit surface argument over the record surface", () => {
      writeAgentConfig(home, makeConfig({ surface: "codex" }), "claude-code");
      expect(existsSync(agentConfigPath(home, "claude-code"))).toBe(true);
      expect(existsSync(agentConfigPath(home, "codex"))).toBe(false);
    });

    it("creates the token file 0600 and the parent dir 0700", () => {
      writeAgentConfig(home, makeConfig({ surface: "codex" }));
      // Skip strict perm assertions on filesystems that don't support them.
      const fileMode = statSync(agentConfigPath(home, "codex")).mode & 0o777;
      const dirMode = statSync(join(home, ".serai")).mode & 0o777;
      if (process.platform !== "win32") {
        expect(fileMode).toBe(0o600);
        expect(dirMode).toBe(0o700);
        expect(agentConfigMode(home, "codex")).toBe(0o600);
      }
    });
  });

  describe("readAgentConfig resolution + the cross-surface no-bleed invariant", () => {
    it("reads a surface's own file", () => {
      writeAgentConfig(home, makeConfig({ surface: "claude-code", agentId: "cc-agent" }));
      expect(readAgentConfig(home, "claude-code")?.agentId).toBe("cc-agent");
    });

    it("falls back to legacy agent.json only when it belongs to the requested surface", () => {
      // Legacy file written by a pre-surface-aware codex enrollment.
      mkdirSync(join(home, ".serai"), { recursive: true });
      writeFileSync(agentConfigPath(home), JSON.stringify(makeConfig({ surface: "codex", agentId: "legacy-codex" })));
      expect(readAgentConfig(home, "codex")?.agentId).toBe("legacy-codex");
    });

    it("does NOT hand a different surface the legacy identity (the original bug)", () => {
      mkdirSync(join(home, ".serai"), { recursive: true });
      writeFileSync(agentConfigPath(home), JSON.stringify(makeConfig({ surface: "codex", agentId: "legacy-codex" })));
      // Claude Code must not resolve Codex's legacy token.
      expect(readAgentConfig(home, "claude-code")).toBeUndefined();
    });

    it("treats an unlabeled legacy file as usable by any surface", () => {
      mkdirSync(join(home, ".serai"), { recursive: true });
      const { surface: _omit, ...noSurface } = makeConfig();
      writeFileSync(agentConfigPath(home), JSON.stringify(noSurface));
      expect(readAgentConfig(home, "claude-code")?.agentId).toBe("agent-123");
    });

    it("prefers the surface-specific file over a matching legacy file", () => {
      mkdirSync(join(home, ".serai"), { recursive: true });
      writeFileSync(agentConfigPath(home), JSON.stringify(makeConfig({ surface: "codex", agentId: "legacy-codex" })));
      writeAgentConfig(home, makeConfig({ surface: "codex", agentId: "fresh-codex" }));
      expect(readAgentConfig(home, "codex")?.agentId).toBe("fresh-codex");
    });

    it("keeps two surfaces fully isolated on the same machine", () => {
      writeAgentConfig(home, makeConfig({ surface: "codex", agentId: "codex-agent", token: "sat_FAKE_codex_xxxxxxxxxxxxxxxxxxxxx" }));
      writeAgentConfig(home, makeConfig({ surface: "claude-code", agentId: "cc-agent", token: "sat_FAKE_cc_xxxxxxxxxxxxxxxxxxxxxxxx" }));
      expect(readAgentConfig(home, "codex")?.agentId).toBe("codex-agent");
      expect(readAgentConfig(home, "claude-code")?.agentId).toBe("cc-agent");
    });

    it("reads the legacy file directly when no surface is supplied", () => {
      mkdirSync(join(home, ".serai"), { recursive: true });
      writeFileSync(agentConfigPath(home), JSON.stringify(makeConfig({ agentId: "legacy" })));
      expect(readAgentConfig(home)?.agentId).toBe("legacy");
    });

    it("returns undefined for malformed JSON", () => {
      mkdirSync(join(home, ".serai"), { recursive: true });
      writeFileSync(agentConfigPath(home, "codex"), "{ not json");
      expect(readAgentConfig(home, "codex")).toBeUndefined();
    });

    it("returns undefined when required fields are missing", () => {
      mkdirSync(join(home, ".serai"), { recursive: true });
      writeFileSync(agentConfigPath(home, "codex"), JSON.stringify({ token: "x", surface: "codex" }));
      expect(readAgentConfig(home, "codex")).toBeUndefined();
    });
  });

  describe("resolveAgentToken", () => {
    it("prefers SERAI_AGENT_TOKEN over any file", () => {
      writeAgentConfig(home, makeConfig({ surface: "codex", token: "sat_FROM_FILE_xxxxxxxxxxxxxxxxxxxxx" }));
      process.env.SERAI_AGENT_TOKEN = "sat_FROM_ENV_xxxxxxxxxxxxxxxxxxxxxx";
      expect(resolveAgentToken(home, "codex")).toBe("sat_FROM_ENV_xxxxxxxxxxxxxxxxxxxxxx");
    });

    it("falls back to the per-surface file token", () => {
      writeAgentConfig(home, makeConfig({ surface: "claude-code", token: "sat_FAKE_cc_xxxxxxxxxxxxxxxxxxxxxxxx" }));
      expect(resolveAgentToken(home, "claude-code")).toBe("sat_FAKE_cc_xxxxxxxxxxxxxxxxxxxxxxxx");
    });

    it("returns undefined when neither env nor a matching file resolves", () => {
      writeAgentConfig(home, makeConfig({ surface: "codex" }));
      expect(resolveAgentToken(home, "claude-code")).toBeUndefined();
    });

    it("readAgentTokenFromConfig mirrors readAgentConfig resolution", () => {
      writeAgentConfig(home, makeConfig({ surface: "codex", token: "sat_FAKE_codex_xxxxxxxxxxxxxxxxxxxxx" }));
      expect(readAgentTokenFromConfig(home, "codex")).toBe("sat_FAKE_codex_xxxxxxxxxxxxxxxxxxxxx");
      expect(readAgentTokenFromConfig(home, "claude-code")).toBeUndefined();
    });
  });

  describe("listAgentConfigs", () => {
    it("returns [] when the .serai dir is absent", () => {
      expect(listAgentConfigs(home)).toEqual([]);
    });

    it("enumerates legacy and per-surface configs with their surfaces", () => {
      mkdirSync(join(home, ".serai"), { recursive: true });
      writeFileSync(agentConfigPath(home), JSON.stringify(makeConfig({ surface: "codex" })));
      writeAgentConfig(home, makeConfig({ surface: "claude-code" }));
      const found = listAgentConfigs(home);
      const surfaces = found.map((entry) => entry.surface);
      expect(found).toHaveLength(2);
      expect(surfaces).toContain(undefined);
      expect(surfaces).toContain("claude-code");
      expect(found.every((entry) => Boolean(entry.config.token))).toBe(true);
    });

    it("ignores unrelated files and malformed configs", () => {
      mkdirSync(join(home, ".serai"), { recursive: true });
      writeFileSync(join(home, ".serai", "config.json"), JSON.stringify({ workspace: "ws" }));
      writeFileSync(join(home, ".serai", "notes.txt"), "hi");
      writeFileSync(agentConfigPath(home, "codex"), "{ broken");
      writeAgentConfig(home, makeConfig({ surface: "claude-code" }));
      const found = listAgentConfigs(home);
      expect(found.map((entry) => entry.surface)).toEqual(["claude-code"]);
    });
  });

  describe("deleteAgentConfig", () => {
    it("removes a specific surface's file and leaves others intact", () => {
      writeAgentConfig(home, makeConfig({ surface: "codex" }));
      writeAgentConfig(home, makeConfig({ surface: "claude-code" }));
      expect(deleteAgentConfig(home, "codex")).toBe(true);
      expect(existsSync(agentConfigPath(home, "codex"))).toBe(false);
      expect(existsSync(agentConfigPath(home, "claude-code"))).toBe(true);
    });

    it("removes the legacy file when no surface is given", () => {
      mkdirSync(join(home, ".serai"), { recursive: true });
      writeFileSync(agentConfigPath(home), JSON.stringify(makeConfig()));
      expect(deleteAgentConfig(home)).toBe(true);
      expect(existsSync(agentConfigPath(home))).toBe(false);
    });

    it("returns false when there is nothing to delete", () => {
      expect(deleteAgentConfig(home, "codex")).toBe(false);
    });
  });
});

// Dogfood F1: project-level writes must land at the git root, not wherever the
// process started (pnpm --filter runs with cwd inside the package).
describe("findGitRoot", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "serai-git-root-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("walks up from a nested package dir to the checkout root (.git directory)", () => {
    mkdirSync(join(root, "repo", ".git"), { recursive: true });
    mkdirSync(join(root, "repo", "apps", "cli"), { recursive: true });
    expect(findGitRoot(join(root, "repo", "apps", "cli"))).toBe(join(root, "repo"));
  });

  it("treats a .git file (worktree/submodule checkout) as a root marker", () => {
    mkdirSync(join(root, "wt", "packages", "core"), { recursive: true });
    writeFileSync(join(root, "wt", ".git"), "gitdir: /elsewhere/.git/worktrees/wt\n");
    expect(findGitRoot(join(root, "wt", "packages", "core"))).toBe(join(root, "wt"));
  });

  it("returns the nearest root when checkouts nest (submodule-style)", () => {
    mkdirSync(join(root, "outer", ".git"), { recursive: true });
    mkdirSync(join(root, "outer", "vendor", "inner", ".git"), { recursive: true });
    mkdirSync(join(root, "outer", "vendor", "inner", "src"), { recursive: true });
    expect(findGitRoot(join(root, "outer", "vendor", "inner", "src"))).toBe(join(root, "outer", "vendor", "inner"));
  });

  it("returns undefined outside any git checkout", () => {
    mkdirSync(join(root, "plain", "dir"), { recursive: true });
    expect(findGitRoot(join(root, "plain", "dir"))).toBeUndefined();
  });

  it("returns the start dir itself when it is the checkout root", () => {
    mkdirSync(join(root, "repo", ".git"), { recursive: true });
    expect(findGitRoot(join(root, "repo"))).toBe(join(root, "repo"));
  });
});

// Dogfood F5: hostname() can resolve to the DHCP LAN IP — the enrollment label
// must stay human-recognizable.
describe("resolveMachineLabel", () => {
  it("keeps a real hostname as-is", () => {
    expect(resolveMachineLabel("dev-MacBook-Pro.local")).toBe("dev-MacBook-Pro.local");
    expect(resolveMachineLabel("build-box-7")).toBe("build-box-7");
  });

  it.each(["192.168.0.10", "10.0.0.2", "255.255.255.255"])("falls back for the IPv4-shaped hostname %s", (ip) => {
    const label = resolveMachineLabel(ip);
    expect(label).not.toBe(ip);
    expect(label).toMatch(/^.+-(darwin|linux|win32|freebsd|openbsd|sunos|aix)$/);
  });

  it("falls back for IPv6-shaped and empty hostnames", () => {
    expect(resolveMachineLabel("fe80::1")).toMatch(/-.+$/);
    expect(resolveMachineLabel("fe80::1")).not.toContain(":");
    expect(resolveMachineLabel("")).toMatch(/-.+$/);
    expect(resolveMachineLabel("   ")).toMatch(/-.+$/);
  });

  it("does not treat a hostname with embedded digits-and-dots words as an IP", () => {
    expect(resolveMachineLabel("host.192.example")).toBe("host.192.example");
  });
});

describe("repo project binding config", () => {
  let root: string;
  let savedArgv: string[];
  let savedEnv: Record<string, string | undefined>;

  const liveBinding = {
    workspace: "5e1a0000-0000-4000-8000-00000000a001",
    project: "5e1a0000-0000-4000-8000-00000000b002",
    schemaVersion: 1
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "serai-binding-config-"));
    mkdirSync(join(root, ".git"), { recursive: true });
    savedArgv = process.argv;
    savedEnv = {
      SERAI_RUNTIME_MODE: process.env.SERAI_RUNTIME_MODE,
      NODE_ENV: process.env.NODE_ENV,
      [ALLOW_DEMO_SCOPE_IN_BOUND_REPO_ENV]: process.env[ALLOW_DEMO_SCOPE_IN_BOUND_REPO_ENV]
    };
  });

  afterEach(() => {
    process.argv = savedArgv;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  it("ignores whitespace-only workspace/project values instead of binding hooks to blank scope ids", () => {
    const configDir = join(root, ".serai");
    mkdirSync(configDir, { recursive: true });
    const configPath = join(configDir, "config.json");
    writeFileSync(configPath, JSON.stringify({ workspace: "   ", project: "   ", schemaVersion: 1 }), "utf8");

    expect(readHubInitConfig(configPath)).toBeUndefined();

    process.argv = ["node", "hub-hook", "hook-start", "--surface", "codex", "--harness"];
    const flags = applyProjectBindingDefault({
      workspace: "ws_demo",
      project: "proj_serai",
      projectRoot: root
    });

    expect(flags.workspace).toBe("ws_demo");
    expect(flags.project).toBe("proj_serai");
  });

  it("does not ignore a live repo binding in demo mode unless fixture scope is explicitly allowed", () => {
    expect(shouldIgnoreBindingInDemoMode(liveBinding, {
      SERAI_RUNTIME_MODE: "demo",
      NODE_ENV: "production"
    } as NodeJS.ProcessEnv)).toBe(false);
    expect(shouldIgnoreBindingInDemoMode(liveBinding, {
      SERAI_RUNTIME_MODE: "demo",
      NODE_ENV: "production",
      [ALLOW_DEMO_SCOPE_IN_BOUND_REPO_ENV]: "1"
    } as NodeJS.ProcessEnv)).toBe(true);
    expect(shouldIgnoreBindingInDemoMode(liveBinding, {
      SERAI_RUNTIME_MODE: "demo",
      NODE_ENV: "test"
    } as NodeJS.ProcessEnv)).toBe(true);
    expect(shouldIgnoreBindingInDemoMode({
      workspace: "ws_demo",
      project: "proj_serai",
      schemaVersion: 1
    }, {
      SERAI_RUNTIME_MODE: "demo",
      NODE_ENV: "production"
    } as NodeJS.ProcessEnv)).toBe(false);
  });

  it("applies a live repo binding over ws_demo defaults in demo mode", () => {
    const configDir = join(root, ".serai");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "config.json"), JSON.stringify(liveBinding), "utf8");
    process.env.SERAI_RUNTIME_MODE = "demo";
    process.env.NODE_ENV = "production";
    delete process.env[ALLOW_DEMO_SCOPE_IN_BOUND_REPO_ENV];
    process.argv = ["node", "hub-hook", "hook-start", "--surface", "codex", "--harness"];

    const flags = applyProjectBindingDefault({
      workspace: "ws_demo",
      project: "proj_serai",
      projectRoot: root
    });

    expect(flags.workspace).toBe(liveBinding.workspace);
    expect(flags.project).toBe(liveBinding.project);
  });

  it("rejects explicit ws_demo scope in a live-bound repo unless fixture scope is allowed", () => {
    const configDir = join(root, ".serai");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "config.json"), JSON.stringify(liveBinding), "utf8");
    process.env.SERAI_RUNTIME_MODE = "demo";
    process.env.NODE_ENV = "production";
    delete process.env[ALLOW_DEMO_SCOPE_IN_BOUND_REPO_ENV];
    process.argv = [
      "node",
      "hub-hook",
      "hook-start",
      "--workspace",
      "ws_demo",
      "--project",
      "proj_serai",
      "--surface",
      "codex",
      "--harness"
    ];

    expect(() => applyProjectBindingDefault({
      workspace: "ws_demo",
      project: "proj_serai",
      projectRoot: root
    })).toThrow(/Refusing demo scope in a repo bound to a live Serai workspace\/project/);

    process.env[ALLOW_DEMO_SCOPE_IN_BOUND_REPO_ENV] = "1";
    const flags = applyProjectBindingDefault({
      workspace: "ws_demo",
      project: "proj_serai",
      projectRoot: root
    });

    expect(flags.workspace).toBe("ws_demo");
    expect(flags.project).toBe("proj_serai");
  });

  // The hook path and the binding default read flag provenance from this module, not from
  // dispatch/helpers.ts: both copies must stop at the argv terminator.
  it.each([
    ["surface", surfaceFlagWasProvided],
    ["project", projectFlagWasProvided],
    ["workspace", workspaceFlagWasProvided],
    ["actor", actorFlagWasProvided]
  ] as const)("reports --%s as provided only before a bare --", (name, wasProvided) => {
    for (const spelling of [`--${name}`, `--${name}=value`]) {
      process.argv = ["node", "hub-hook", "hook-start", spelling, "--harness"];
      expect(wasProvided()).toBe(true);

      process.argv = ["node", "hub-hook", "hook-start", "--harness", "--", spelling];
      expect(wasProvided()).toBe(false);
    }
  });

  it("keeps the repo binding when scope-shaped operands follow a bare --", () => {
    const configDir = join(root, ".serai");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "config.json"), JSON.stringify(liveBinding), "utf8");
    process.env.SERAI_RUNTIME_MODE = "demo";
    process.env.NODE_ENV = "production";
    delete process.env[ALLOW_DEMO_SCOPE_IN_BOUND_REPO_ENV];
    // The parser never reads these as flags, so `workspace`/`project` below are its defaults.
    process.argv = ["node", "hub", "status", "--", "--workspace", "ws_demo", "--project=proj_serai"];

    const flags = applyProjectBindingDefault({
      workspace: "ws_demo",
      project: "proj_serai",
      projectRoot: root
    });

    expect(flags.workspace).toBe(liveBinding.workspace);
    expect(flags.project).toBe(liveBinding.project);
  });
});

// Issue 40 / X1. All filesystem mutations are confined to disposable homes.
// Windows does not provide POSIX modes and symlink creation may require a
// privileged account; these cases exercise the deployed Linux filesystem contract.
describe("agent credential persistence security", () => {
  let home: string;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "serai-private-config-")); });
  afterEach(() => { rmSync(home, { recursive: true, force: true }); });

  it.skipIf(process.platform === "win32").each(["symlink", "hardlink"] as const)(
    "does not follow an attacker-created predictable temporary %s",
    (kind) => {
      const parent = join(home, ".serai");
      mkdirSync(parent);
      const target = agentConfigPath(home, "codex");
      const canary = join(home, "canary");
      writeFileSync(canary, "UNTOUCHED");
      if (kind === "symlink") symlinkSync(canary, `${target}.tmp`);
      else linkSync(canary, `${target}.tmp`);
      writeAgentConfig(home, makeConfig());
      expect(readFileSync(canary, "utf8")).toBe("UNTOUCHED");
      expect(readAgentConfig(home, "codex")).toEqual(makeConfig());
      expect(readdirSync(parent).sort()).toEqual(["agent.codex.json", "agent.codex.json.tmp"]);
      if (kind === "symlink") expect(lstatSync(`${target}.tmp`).isSymbolicLink()).toBe(true);
      else expect(lstatSync(`${target}.tmp`).nlink).toBe(2);
    }
  );

  it.skipIf(process.platform === "win32").each([false, true])(
    "refuses an existing or dangling destination symlink (dangling=%s)",
    (dangling) => {
      mkdirSync(join(home, ".serai"));
      const target = agentConfigPath(home, "codex");
      const canary = join(home, "canary");
      if (!dangling) writeFileSync(canary, "UNTOUCHED");
      symlinkSync(canary, target);
      expect(() => writeAgentConfig(home, makeConfig())).toThrow(/Unsafe private config file/);
      expect(() => writeAgentConfig(home, makeConfig())).toThrow(target);
      expect(() => writeAgentConfig(home, makeConfig())).toThrow(/Remove it and run the command again\.$/);
      expect(lstatSync(target).isSymbolicLink()).toBe(true);
      expect(existsSync(canary)).toBe(!dangling);
      if (!dangling) expect(readFileSync(canary, "utf8")).toBe("UNTOUCHED");
      expect(readdirSync(join(home, ".serai"))).toEqual(["agent.codex.json"]);
    }
  );

  it.skipIf(process.platform === "win32")("refuses a symlinked parent before changing its target", () => {
    const elsewhere = join(home, "elsewhere");
    mkdirSync(elsewhere, { mode: 0o755 });
    symlinkSync(elsewhere, join(home, ".serai"));
    const previousMode = statSync(elsewhere).mode;
    expect(() => writeAgentConfig(home, makeConfig())).toThrow(/Unsafe private config directory/);
    expect(() => writeAgentConfig(home, makeConfig())).toThrow(join(home, ".serai"));
    expect(() => writeAgentConfig(home, makeConfig())).toThrow(/Replace it with a real directory you own\.$/);
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(statSync(elsewhere).mode).toBe(previousMode);
  });

  it.skipIf(process.platform === "win32")("refuses a hardlinked destination without modifying either link", () => {
    mkdirSync(join(home, ".serai"));
    const target = agentConfigPath(home, "codex");
    const canary = join(home, "canary");
    writeFileSync(canary, "UNTOUCHED");
    linkSync(canary, target);
    expect(() => writeAgentConfig(home, makeConfig())).toThrow(/Unsafe private config file/);
    expect(() => writeAgentConfig(home, makeConfig())).toThrow(target);
    expect(() => writeAgentConfig(home, makeConfig())).toThrow(/Remove it and run the command again\.$/);
    expect(readFileSync(canary, "utf8")).toBe("UNTOUCHED");
    expect(readFileSync(target, "utf8")).toBe("UNTOUCHED");
    expect(lstatSync(target).nlink).toBe(2);
    expect(readdirSync(join(home, ".serai"))).toEqual(["agent.codex.json"]);
  });

  it("rejects a directory destination without leaving plaintext staging files", () => {
    mkdirSync(agentConfigPath(home, "codex"), { recursive: true });
    expect(() => writeAgentConfig(home, makeConfig())).toThrow(/Unsafe private config file/);
    expect(() => writeAgentConfig(home, makeConfig())).toThrow(agentConfigPath(home, "codex"));
    expect(() => writeAgentConfig(home, makeConfig())).toThrow(/Remove it and run the command again\.$/);
    expect(readdirSync(join(home, ".serai"))).toEqual(["agent.codex.json"]);
  });

  it("preserves the existing record on a serialization error", () => {
    writeAgentConfig(home, makeConfig());
    const target = agentConfigPath(home, "codex");
    const previous = readFileSync(target, "utf8");
    const invalid: AgentConfig & { circular?: unknown } = makeConfig();
    invalid.circular = invalid;
    expect(() => writeAgentConfig(home, invalid)).toThrow(/circular/i);
    expect(readFileSync(target, "utf8")).toBe(previous);
    expect(readdirSync(join(home, ".serai"))).toEqual(["agent.codex.json"]);
  });

  it("refuses a non-directory parent with its path and remedy", () => {
    const parent = join(home, ".serai");
    writeFileSync(parent, "UNTOUCHED");
    expect(() => writeAgentConfig(home, makeConfig())).toThrow(/Unsafe private config directory/);
    expect(() => writeAgentConfig(home, makeConfig())).toThrow(parent);
    expect(() => writeAgentConfig(home, makeConfig())).toThrow(/Replace it with a real directory you own\.$/);
    expect(readFileSync(parent, "utf8")).toBe("UNTOUCHED");
  });

  it("supports long surface filenames without appending a nonce to the destination basename", () => {
    const surface = "s".repeat(220);
    writeAgentConfig(home, makeConfig({ surface }));
    expect(readAgentConfig(home, surface)).toEqual(makeConfig({ surface }));
    expect(readdirSync(join(home, ".serai"))).toEqual([agentConfigFileName(surface)]);
  });

  it.skipIf(process.platform === "win32")("tightens existing permissions without changing another surface", () => {
    writeAgentConfig(home, makeConfig({ surface: "claude-code", agentId: "other" }));
    const parent = join(home, ".serai");
    chmodSync(parent, 0o755);
    writeAgentConfig(home, makeConfig());
    writeAgentConfig(home, makeConfig({ agentId: "replacement" }));
    expect(readAgentConfig(home, "claude-code")?.agentId).toBe("other");
    expect(readAgentConfig(home, "codex")?.agentId).toBe("replacement");
    expect(statSync(parent).mode & 0o777).toBe(0o700);
    expect(agentConfigMode(home, "codex")).toBe(0o600);
    expect(readdirSync(parent).sort()).toEqual(["agent.claude-code.json", "agent.codex.json"]);
  });

  it.skipIf(process.platform === "win32")("keeps concurrent process replacements complete and private", async () => {
    const sourceUrl = new URL("../src/agent-config.ts", import.meta.url).href;
    const processes = 3;
    const writes = 10;
    // Wait for EVERY child even on failure, otherwise teardown deletes a fixture
    // while surviving children are still writing and masks the original failure.
    const outcomes = await Promise.allSettled(Array.from({ length: processes }, (_, worker) =>
      promisify(execFile)(process.execPath, ["--import", resolveTsxLoaderUrl(), "--input-type=module", "-e", `
        import { writeAgentConfig } from ${JSON.stringify(sourceUrl)};
        const record = ${JSON.stringify(makeConfig())};
        for (let i = 0; i < ${writes}; i += 1) {
          writeAgentConfig(${JSON.stringify(home)}, { ...record, agentId: "worker-${worker}-" + i });
        }
      `], { env: { ...process.env, HOME: home }, timeout: 25000 })
    ));
    const failures = outcomes.flatMap((outcome) => outcome.status === "rejected" ? [String(outcome.reason)] : []);
    expect(failures).toEqual([]);
    const final = readAgentConfig(home, "codex");
    expect(Array.from({ length: processes }, (_, worker) => `worker-${worker}-${writes - 1}`)).toContain(final?.agentId);
    expect(final?.token).toBe(makeConfig().token);
    expect(agentConfigMode(home, "codex")).toBe(0o600);
    expect(readdirSync(join(home, ".serai"))).toEqual(["agent.codex.json"]);
  }, 60_000);
});

// T30-P1 (#235 follow-up): identity writers other than `hub connect` build a fresh record without
// `localStore`. The store record must survive those rewrites, and nothing else may change: this
// path never creates a record, never copies an invalid one, and never outlives a hosted connect.
describe("writeAgentConfig keeps the scoped local store record across identity rewrites", () => {
  let home: string;
  const STORE = "/tmp/serai-keep-record/store.sqlite";
  const RECORD = { mode: "sqlite", path: STORE, workspaceId: "ws_local" } as const;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "serai-keep-record-"));
    mkdirSync(join(home, ".serai"), { recursive: true });
  });
  afterEach(() => { rmSync(home, { recursive: true, force: true }); });

  function plantIdentity(surface: string | undefined, extra: Record<string, unknown> = {}): void {
    writeFileSync(agentConfigPath(home, surface), `${JSON.stringify({ ...makeConfig({ surface: surface ?? "codex" }), ...extra })}\n`);
  }

  function rawIdentity(surface: string): Record<string, unknown> {
    return JSON.parse(readFileSync(agentConfigPath(home, surface), "utf8")) as Record<string, unknown>;
  }

  it("carries a valid record forward when the new identity object has no localStore key", () => {
    plantIdentity("codex", { localStore: RECORD });
    writeAgentConfig(home, makeConfig({ token: ["sat", "FAKE_TEST_TOKEN_rotated_xxxxxxxxxxxx"].join("_") }));
    expect(rawIdentity("codex")).toEqual({
      ...makeConfig({ token: ["sat", "FAKE_TEST_TOKEN_rotated_xxxxxxxxxxxx"].join("_") }),
      localStore: RECORD
    });
    expect(statSync(agentConfigPath(home, "codex")).mode & 0o777).toBe(0o600);
  });

  it("keeps the record when the agent identity changes on the same hub, and still only for the recorded workspace", () => {
    plantIdentity("codex", { localStore: RECORD });
    writeAgentConfig(home, makeConfig({ agentId: "agent-reenrolled", enrollmentId: "enr-reenrolled" }));
    expect(rawIdentity("codex").localStore).toEqual(RECORD);
    const matching: NodeJS.ProcessEnv = {};
    expect(applyScopedLocalStore(matching, home, "codex", "ws_local")).toBe(true);
    expect(matching).toEqual({ SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: STORE });
    const other: NodeJS.ProcessEnv = {};
    expect(applyScopedLocalStore(other, home, "codex", "ws_hosted")).toBe(false);
    expect(other).toEqual({});
  });

  it("drops the record when the rewrite names another hub", () => {
    plantIdentity("codex", { localStore: RECORD });
    writeAgentConfig(home, makeConfig({ hubUrl: "https://hub.example.test" }));
    expect(rawIdentity("codex")).toEqual(makeConfig({ hubUrl: "https://hub.example.test" }));
    expect("localStore" in rawIdentity("codex")).toBe(false);
  });

  it("treats an explicit localStore key as the writer's own decision, including undefined", () => {
    plantIdentity("codex", { localStore: RECORD });
    writeAgentConfig(home, { ...makeConfig(), localStore: undefined });
    expect("localStore" in rawIdentity("codex")).toBe(false);
  });

  it("a hosted connect still ends without a record: the drop after the identity write wins", () => {
    plantIdentity("codex", { localStore: RECORD });
    plantIdentity("claude-code", { localStore: RECORD });
    for (const surface of ["codex", "claude-code"]) writeAgentConfig(home, makeConfig({ surface, agentId: "agent-hosted" }), surface);
    recordScopedLocalStore(home, ["codex", "claude-code"], undefined);
    for (const surface of ["codex", "claude-code"]) {
      expect(rawIdentity(surface)).toEqual(makeConfig({ surface, agentId: "agent-hosted" }));
      const env: NodeJS.ProcessEnv = {};
      expect(applyScopedLocalStore(env, home, surface, "ws_local")).toBe(false);
      expect(env).toEqual({});
    }
    // A later token rewrite must not bring it back from anywhere.
    writeAgentConfig(home, makeConfig({ agentId: "agent-hosted-2" }));
    expect("localStore" in rawIdentity("codex")).toBe(false);
  });

  it("--purge still removes it: a deleted identity leaves nothing to carry into the next enrollment", () => {
    plantIdentity("codex", { localStore: RECORD });
    expect(deleteAgentConfig(home, "codex")).toBe(true);
    expect(purgeAgentConfigStaging(home)).toEqual([]);
    writeAgentConfig(home, makeConfig());
    expect(rawIdentity("codex")).toEqual(makeConfig());
  });

  it.each([
    ["a relative path", { mode: "sqlite", path: "store.sqlite", workspaceId: "ws_local" }],
    ["a parent traversal", { mode: "sqlite", path: "/tmp/serai/../../etc/store.sqlite", workspaceId: "ws_local" }],
    ["a dot segment", { mode: "jsonl", path: "/tmp/./store.jsonl", workspaceId: "ws_local" }],
    ["a doubled separator", { mode: "jsonl", path: "/tmp//store.jsonl", workspaceId: "ws_local" }],
    ["a trailing separator", { mode: "sqlite", path: "/tmp/store.sqlite/", workspaceId: "ws_local" }],
    ["a NUL byte", { mode: "sqlite", path: "/tmp/store.sqlite\0.jsonl", workspaceId: "ws_local" }],
    ["a home-relative path", { mode: "sqlite", path: "~/store.sqlite", workspaceId: "ws_local" }],
    ["an unexpanded variable", { mode: "sqlite", path: "$HOME/store.sqlite", workspaceId: "ws_local" }],
    ["a hosted mode", { mode: "supabase", path: STORE, workspaceId: "ws_local" }],
    ["a blank workspace", { mode: "sqlite", path: STORE, workspaceId: "  " }],
    ["a missing workspace", { mode: "sqlite", path: STORE }],
    ["an array", [RECORD]],
    ["a string", STORE],
    ["null", null]
  ])("drops an invalid stored record instead of copying it: %s", (_label, stored) => {
    plantIdentity("codex", { localStore: stored });
    writeAgentConfig(home, makeConfig({ agentId: "agent-next" }));
    expect(rawIdentity("codex")).toEqual(makeConfig({ agentId: "agent-next" }));
    expect("localStore" in rawIdentity("codex")).toBe(false);
  });

  it("copies only the three record fields, never a scope, token or env-shaped key stored beside them", () => {
    plantIdentity("codex", { localStore: { ...RECORD, projectId: "project_X", SERAI_HUB_TOKEN: "x", NODE_OPTIONS: "--inspect" } });
    writeAgentConfig(home, makeConfig({ agentId: "agent-next" }));
    expect(rawIdentity("codex").localStore).toEqual(RECORD);
  });

  it.each([
    ["no identity file", undefined],
    ["an identity file without a record", {}]
  ])("never creates a record: %s", (_label, existing) => {
    if (existing) plantIdentity("codex", existing);
    writeAgentConfig(home, makeConfig({ agentId: "agent-next" }));
    expect(rawIdentity("codex")).toEqual(makeConfig({ agentId: "agent-next" }));
  });

  it("never takes the record from another surface's file or from the legacy agent.json", () => {
    plantIdentity("claude-code", { localStore: RECORD });
    plantIdentity(undefined, { localStore: RECORD });
    writeAgentConfig(home, makeConfig({ surface: "codex" }));
    expect(rawIdentity("codex")).toEqual(makeConfig({ surface: "codex" }));
    // The explicit target surface decides which file is consulted, not the record's own surface.
    writeAgentConfig(home, makeConfig({ surface: "claude-code" }), "hermes");
    expect("localStore" in rawIdentity("hermes")).toBe(false);
  });

  it("does not carry a record out of a file that is not a valid identity", () => {
    writeFileSync(agentConfigPath(home, "codex"), `${JSON.stringify({ hubUrl: makeConfig().hubUrl, localStore: RECORD })}\n`);
    writeAgentConfig(home, makeConfig());
    expect(rawIdentity("codex")).toEqual(makeConfig());
  });

  it.each([
    ["a traversal", { mode: "sqlite", path: "/tmp/a/../store.sqlite", workspaceId: "ws_local" }],
    ["a relative path", { mode: "jsonl", path: "store.jsonl", workspaceId: "ws_local" }],
    ["a NUL byte", { mode: "jsonl", path: "/tmp/store\0.jsonl", workspaceId: "ws_local" }],
    ["a hosted mode", { mode: "supabase", path: STORE, workspaceId: "ws_local" }]
  ])("refuses to write an invalid record handed to it (%s), and does not fall back to the stored one", (_label, given) => {
    plantIdentity("codex", { localStore: RECORD });
    writeAgentConfig(home, { ...makeConfig(), localStore: given as unknown as AgentConfig["localStore"] });
    expect(rawIdentity("codex")).toEqual(makeConfig());
  });

  it("writes a valid record handed to it, reduced to the three record fields", () => {
    const given = { ...RECORD, projectId: "project_X" } as unknown as AgentConfig["localStore"];
    writeAgentConfig(home, { ...makeConfig(), localStore: given });
    expect(rawIdentity("codex")).toEqual({ ...makeConfig(), localStore: RECORD });
  });

  it.skipIf(process.platform === "win32")("carries a symlinked store path verbatim and never resolves it to its target", () => {
    const real = join(home, "real-store.sqlite");
    const link = join(home, "linked-store.sqlite");
    writeFileSync(real, "");
    symlinkSync(real, link);
    plantIdentity("codex", { localStore: { mode: "sqlite", path: link, workspaceId: "ws_local" } });
    writeAgentConfig(home, makeConfig({ agentId: "agent-next" }));
    expect(rawIdentity("codex").localStore).toEqual({ mode: "sqlite", path: link, workspaceId: "ws_local" });
  });

  it.skipIf(process.platform === "win32")("does not carry a record through a symlinked identity file: the write is refused and the target is untouched", () => {
    const elsewhere = join(home, "elsewhere.json");
    const planted = `${JSON.stringify({ ...makeConfig(), localStore: RECORD })}\n`;
    writeFileSync(elsewhere, planted);
    symlinkSync(elsewhere, agentConfigPath(home, "codex"));
    expect(() => writeAgentConfig(home, makeConfig({ agentId: "agent-next" }))).toThrow(/Unsafe private config file/);
    expect(readFileSync(elsewhere, "utf8")).toBe(planted);
    expect(lstatSync(agentConfigPath(home, "codex")).isSymbolicLink()).toBe(true);
  });
});

describe("hubUrlForEnvOnlyToken", () => {
  const DEFAULT_HUB = "https://app.serai.run";
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each<[string, string | undefined, NodeJS.ProcessEnv, string]>([
    ["nothing is set and no enrollment hub is known", undefined, {}, DEFAULT_HUB],
    ["only SERAI_HUB_URL is set", undefined, { SERAI_HUB_URL: "https://hub.example.test" }, "https://hub.example.test"],
    ["SERAI_HUB_URL carries surrounding whitespace", undefined, { SERAI_HUB_URL: "  https://hub.example.test \n" }, "https://hub.example.test"],
    ["SERAI_HUB_URL is blank", undefined, { SERAI_HUB_URL: "   " }, DEFAULT_HUB],
    ["only NEXT_PUBLIC_APP_URL is set", undefined, { NEXT_PUBLIC_APP_URL: "https://ambient.example.test" }, DEFAULT_HUB],
    ["both are set and no enrollment hub is known", undefined, { SERAI_HUB_URL: "https://hub.example.test", NEXT_PUBLIC_APP_URL: "https://ambient.example.test" }, "https://hub.example.test"],
    ["the enrollment hub is the default and nothing is set", DEFAULT_HUB, {}, DEFAULT_HUB],
    ["the enrollment hub is its own value and nothing names it", "https://hub.example.test", {}, "https://hub.example.test"],
    ["the enrollment hub is blank", "   ", { SERAI_HUB_URL: "https://hub.example.test" }, "https://hub.example.test"],
    ["the enrollment hub is the one SERAI_HUB_URL names", "https://hub.example.test", { SERAI_HUB_URL: "https://hub.example.test", NEXT_PUBLIC_APP_URL: "https://ambient.example.test" }, "https://hub.example.test"],
    ["the enrollment hub is the one NEXT_PUBLIC_APP_URL names", "https://ambient.example.test", { NEXT_PUBLIC_APP_URL: "https://ambient.example.test" }, DEFAULT_HUB],
    ["the enrollment hub is the ambient origin with another path, port spelling and casing", "https://AMBIENT.example.test:443/agents", { NEXT_PUBLIC_APP_URL: "https://ambient.example.test/" }, DEFAULT_HUB],
    ["the ambient value is not a URL and the enrollment hub is that same text", "ambient.example.test", { NEXT_PUBLIC_APP_URL: "ambient.example.test" }, DEFAULT_HUB],
    ["the ambient value names the enrollment hub but SERAI_HUB_URL names another", "https://ambient.example.test", { SERAI_HUB_URL: "https://hub.example.test", NEXT_PUBLIC_APP_URL: "https://ambient.example.test" }, "https://hub.example.test"],
    ["both variables name the same hub", "https://hub.example.test", { SERAI_HUB_URL: "https://hub.example.test", NEXT_PUBLIC_APP_URL: "https://hub.example.test" }, "https://hub.example.test"],
    ["the ambient value is another port of the enrollment host", "https://hub.example.test:8443", { NEXT_PUBLIC_APP_URL: "https://hub.example.test" }, "https://hub.example.test:8443"],
    ["the ambient value is another scheme of the enrollment host", "https://hub.example.test", { NEXT_PUBLIC_APP_URL: "http://hub.example.test" }, "https://hub.example.test"]
  ])("when %s", (_label, enrollmentHubUrl, env, expected) => {
    expect(hubUrlForEnvOnlyToken(enrollmentHubUrl, env)).toBe(expected);
  });

  it("reads the live environment by default and never returns what only NEXT_PUBLIC_APP_URL names", () => {
    vi.stubEnv("SERAI_HUB_URL", "");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://ambient.example.test");
    // The shared resolver is unchanged: every other caller still gets the web variable.
    expect(defaultHubUrl()).toBe("https://ambient.example.test");
    expect(hubUrlForEnvOnlyToken(defaultHubUrl())).toBe(DEFAULT_HUB);
    expect(hubUrlForEnvOnlyToken()).toBe(DEFAULT_HUB);

    vi.stubEnv("SERAI_HUB_URL", "https://hub.example.test");
    expect(defaultHubUrl()).toBe("https://hub.example.test");
    expect(hubUrlForEnvOnlyToken(defaultHubUrl())).toBe("https://hub.example.test");
  });

  it("agrees with the shared resolver whenever NEXT_PUBLIC_APP_URL is not involved", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "");
    for (const hub of ["", "https://hub.example.test", "http://127.0.0.1:3000"]) {
      vi.stubEnv("SERAI_HUB_URL", hub);
      expect(hubUrlForEnvOnlyToken()).toBe(defaultHubUrl());
      expect(hubUrlForEnvOnlyToken(defaultHubUrl())).toBe(defaultHubUrl());
    }
  });
});

describe("repoUnboundCopy bypass hint", () => {
  const { message, hint } = repoUnboundCopy("bypass-marker");

  it("names what to inspect: the environment variable, the marker file and where its grant is recorded", () => {
    expect(message).toBe("Serai is bypassed for this directory.");
    expect(hint).toMatch(/whether SERAI_BYPASS is set/);
    expect(hint).toMatch(/\.serai-bypass file in this directory or a parent directory up to your home directory/);
    expect(hint).toContain("~/.serai/bypass.json");
    expect(hint).toMatch(/Remove the marker or unset SERAI_BYPASS to restore governance\.$/);
  });

  it("does not answer `hub doctor` with nothing but `hub doctor`", () => {
    // The hint is part of doctor's own output. It may say which doctor field holds the answer,
    // but only after naming the things to look at, and never as the bare "inspect it with" advice.
    expect(hint).not.toMatch(/inspect it with `hub doctor`/i);
    const doctorAt = hint.indexOf("`hub doctor --json`");
    expect(doctorAt).toBeGreaterThan(hint.indexOf(".serai-bypass file"));
    expect(doctorAt).toBeGreaterThan(hint.indexOf("SERAI_BYPASS is set"));
    expect(hint.slice(doctorAt)).toMatch(/^`hub doctor --json` reports the active source and marker path under `bypass`/);
    expect(hint.match(/hub doctor/g)).toHaveLength(1);
  });

  it("never suggests connecting a bypassed directory, and leaves the ordinary unbound copy alone", () => {
    expect(`${message} ${hint}`).not.toMatch(/hub connect/);
    for (const reason of ["config", "no-config-in-repo", "no-binding"] as const) {
      expect(repoUnboundCopy(reason)).toEqual({
        message: "This directory isn't a Serai project.",
        hint: "This directory isn't a Serai project. Run `hub connect` to govern it, or `hub connect --never` to silence Serai here."
      });
    }
  });
});

// The owner-consent rule is implemented twice: apps/cli/src/bypass-marker.ts decides it for the CLI
// and hooks (and is the only writer of the registry), apps/mcp-server/src/bypass-grant.ts decides it
// for the MCP server. Nothing links the two at build time, so this suite is the link: the same
// fixture is put to both and they must return the same answer, the registry the CLI writes must be
// the one the MCP reader accepts, and both must ask Git the same question in the same environment.
// A change to either file that the other does not follow fails here.
describe.skipIf(process.platform === "win32")("bypass consent contract shared by the CLI marker resolver and the MCP grant verifier", () => {
  const ORIGIN = "https://example.invalid/owner/repo.git";
  let home: string;
  beforeEach(() => { home = realpathSync(mkdtempSync(join(tmpdir(), "serai-bypass-contract-"))); });
  afterEach(() => {
    // Restore modes first so the tree can be removed whatever a case did to it.
    try { chmodSync(join(home, ".serai"), 0o700); } catch { /* the case never created it */ }
    rmSync(home, { recursive: true, force: true });
  });

  function repo(name: string, config = `[remote "origin"]\nurl = ${ORIGIN}\n`): string {
    const root = join(home, name);
    mkdirSync(join(root, ".git"), { recursive: true });
    writeFileSync(join(root, ".git", "config"), config);
    writeFileSync(join(root, ".serai-bypass"), "repository requests bypass\n");
    return root;
  }
  const registryPath = () => join(home, ".serai", "bypass.json");
  const readRegistry = () => JSON.parse(readFileSync(registryPath(), "utf8")) as {
    version: number; grants: Record<string, { root: string; remoteFingerprint: string }>;
  };
  const writeRegistry = (registry: unknown) => writeFileSync(registryPath(), `${JSON.stringify(registry, null, 2)}\n`, { mode: 0o600 });
  const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

  /** The CLI's answer. The rejection notice is marked as already reported so no case writes to stderr. */
  const cliGrants = (root: string) => resolveCodebaseBypass(root, { [OWNER_BYPASS_REPORTED_ENV]: "1" }, home).active;
  /** The MCP surface's answer for the same repository, marker and home. */
  const mcpGrants = (root: string) => createOwnerBypassGrantVerifier()(root, join(root, ".serai-bypass"), home);
  function expectBoth(root: string, granted: boolean): void {
    expect({ cli: cliGrants(root), mcp: mcpGrants(root) }).toEqual({ cli: granted, mcp: granted });
  }

  it("both honour a grant the CLI wrote, and neither honours a marker without one", () => {
    const granted = repo("granted");
    const requested = repo("requested-only", `[remote "origin"]\nurl = https://example.invalid/other/repo.git\n`);
    expectBoth(granted, false);
    expectBoth(requested, false);

    expect(grantCodebaseBypass(granted, home)).toEqual({ root: granted, registryPath: registryPath() });

    expectBoth(granted, true);
    // Consent is per repository: the other marker stays a request.
    expectBoth(requested, false);
  });

  it("the registry the CLI writes is exactly the shape and protection the MCP reader requires", () => {
    const root = repo("granted");
    grantCodebaseBypass(root, home);

    const registry = readRegistry();
    expect(Object.keys(registry)).toEqual(["version", "grants"]);
    expect(registry.version).toBe(1);
    const entries = Object.entries(registry.grants);
    expect(entries).toHaveLength(1);
    const [key, grant] = entries[0]!;
    expect(grant).toEqual({ root, remoteFingerprint: sha256(ORIGIN) });
    expect(grant.remoteFingerprint).toMatch(/^[a-f0-9]{64}$/);
    // The key formula the MCP verifier recomputes before it reads any repository metadata.
    expect(key).toBe(sha256(`${root}\0${grant.remoteFingerprint}`));
    expect(statSync(registryPath()).mode & 0o777).toBe(0o600);
    expect(statSync(registryPath()).nlink).toBe(1);
    expect(statSync(join(home, ".serai")).mode & 0o022).toBe(0);
  });

  it.each<[string, (root: string) => void]>([
    ["the remote URL changes after the grant", (root) => writeFileSync(join(root, ".git", "config"), `[remote "origin"]\nurl = https://example.invalid/moved/repo.git\n`)],
    ["another remote is listed before the granted one", (root) => writeFileSync(join(root, ".git", "config"), `[remote "first"]\nurl = https://example.invalid/first/repo.git\n[remote "origin"]\nurl = ${ORIGIN}\n`)],
    ["the remote is removed", (root) => writeFileSync(join(root, ".git", "config"), "")],
    ["the registry becomes group-readable", () => chmodSync(registryPath(), 0o640)],
    ["the registry becomes world-readable", () => chmodSync(registryPath(), 0o644)],
    ["the registry gains a second hard link", () => linkSync(registryPath(), join(home, "bypass-second-link.json"))],
    ["the registry directory becomes group-writable", () => chmodSync(join(home, ".serai"), 0o770)],
    ["the registry is replaced by a symlink to a copy", () => {
      const copy = join(home, "bypass-copy.json");
      writeFileSync(copy, readFileSync(registryPath()), { mode: 0o600 });
      rmSync(registryPath());
      symlinkSync(copy, registryPath());
    }],
    ["the registry declares another version", () => writeRegistry({ ...readRegistry(), version: 2 })],
    ["the registry holds an array of grants", () => writeRegistry({ version: 1, grants: Object.values(readRegistry().grants) })],
    ["the registry is not JSON", () => writeFileSync(registryPath(), "{ not json", { mode: 0o600 })],
    ["the registry is removed", () => rmSync(registryPath())],
    ["the grant is filed under a key that is not its own", () => {
      const registry = readRegistry();
      writeRegistry({ version: 1, grants: { [sha256("some other repository")]: Object.values(registry.grants)[0] } });
    }],
    ["the grant names another root under the right key", () => {
      const registry = readRegistry();
      const [key, grant] = Object.entries(registry.grants)[0]!;
      writeRegistry({ version: 1, grants: { [key]: { ...grant, root: join(home, "elsewhere") } } });
    }],
    ["the grant records another fingerprint under the right key", () => {
      const registry = readRegistry();
      const [key, grant] = Object.entries(registry.grants)[0]!;
      writeRegistry({ version: 1, grants: { [key]: { ...grant, remoteFingerprint: sha256("https://example.invalid/moved/repo.git") } } });
    }],
    ["the marker is removed", (root) => rmSync(join(root, ".serai-bypass"))]
  ])("both stop honouring a grant when %s", (_label, change) => {
    const root = repo("granted");
    grantCodebaseBypass(root, home);
    expectBoth(root, true);

    change(root);

    expectBoth(root, false);
  });

  it("both keep honouring a grant across changes that are not part of the consent identity", () => {
    const root = repo("granted");
    grantCodebaseBypass(root, home);
    // A second remote AFTER the granted one, a new branch name and new marker text change nothing.
    writeFileSync(join(root, ".git", "config"), `[remote "origin"]\nurl = ${ORIGIN}\n[remote "backup"]\nurl = https://example.invalid/backup/repo.git\n`);
    writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/topic\n");
    writeFileSync(join(root, ".serai-bypass"), "different marker text\n");
    expectBoth(root, true);
    // A second grant for another repository leaves the first one valid, and is itself honoured.
    const second = repo("second", `[remote "origin"]\nurl = https://example.invalid/second/repo.git\n`);
    grantCodebaseBypass(second, home);
    expect(Object.keys(readRegistry().grants)).toHaveLength(2);
    expectBoth(root, true);
    expectBoth(second, true);
  });

  it("both ask Git the same question in the same scrubbed environment", () => {
    const root = repo("granted");
    grantCodebaseBypass(root, home);
    const calls: Array<{ args: string[]; options: ExecFileSyncOptionsWithStringEncoding }> = [];
    const cli = bypassGitInvocation(home);
    const verify = createOwnerBypassGrantVerifier((args, options) => {
      calls.push({ args, options });
      return execFileSync(cli.executable, args, options);
    });

    expect(verify(root, join(root, ".serai-bypass"), home)).toBe(true);

    // The CLI's pinned binary answers the MCP's query: same executable contract on POSIX.
    expect(cli.executable).toBe("/usr/bin/git");
    expect(POSIX_TRUSTED_GIT_CANDIDATES[0]).toBe(cli.executable);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual([
      "--git-dir", join(root, ".git"), "config", "--file", join(root, ".git", "config"), "--includes",
      "--null", "--get-regexp", "^remote\\..*\\.url$"
    ]);
    // Literal environment, identical on both surfaces: no PATH lookup, no host configuration.
    expect(calls[0]!.options.env).toEqual(cli.env);
    expect(cli.env).toEqual({ PATH: "/usr/bin:/bin", HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" });
    expect(calls[0]!.options).toMatchObject({ encoding: "utf8", maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  });

  it("the environment override belongs to the CLI alone: the MCP verifier decides on consent only", () => {
    const root = repo("requested-only");
    expect(resolveCodebaseBypass(root, { SERAI_BYPASS: "1" }, home)).toEqual({ active: true, source: "env" });
    expect(mcpGrants(root)).toBe(false);
  });
});
