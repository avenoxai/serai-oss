import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { agentConfigPath, SCOPED_STORE_WORKSPACE_ENV } from "../src/agent-config.js";
import { findWorkspaceRoot, loadWorkspaceEnv, MCP_DIST_TIE_SETTLE_MS, mcpServerLaunchPlan, runMcpServe, warnIfMcpServerDistStale } from "../src/mcp-serve.js";

import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { cliNodeArgs } from "./cli-launch.js";

// This suite spawns `hub mcp serve` and completes a real MCP handshake;
// a single child costs seconds under fleet load, so the package's 30s default is an arithmetic
// false red here, not a hang signal. See spawn-suite-timeouts.ts.
useSpawnSuiteTimeouts();

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliEntry = resolve(cliRoot, "src/index.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));

describe("loadWorkspaceEnv", () => {
  let root: string;
  let entry: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "serai-mcp-env-"));
    const entryDir = join(root, "apps", "cli", "src");
    mkdirSync(entryDir, { recursive: true });
    entry = join(entryDir, "index.ts");
    writeFileSync(entry, "// entry marker\n", "utf8");
    writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n", "utf8");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("walks up from the entry to the workspace root and applies its .env", () => {
    writeFileSync(join(root, ".env"), 'SERAI_TEST_ALPHA=alpha\nexport SERAI_TEST_BETA="beta value"\n', "utf8");
    const env: NodeJS.ProcessEnv = {};
    expect(loadWorkspaceEnv(entry, env)).toBe(join(root, ".env"));
    expect(env.SERAI_TEST_ALPHA).toBe("alpha");
    expect(env.SERAI_TEST_BETA).toBe("beta value");
  });

  it("never overrides env the client already set (Node --env-file semantics)", () => {
    writeFileSync(join(root, ".env"), "SERAI_TEST_ALPHA=from-file\nSERAI_TEST_EMPTY=from-file\n", "utf8");
    const env: NodeJS.ProcessEnv = { SERAI_TEST_ALPHA: "from-client", SERAI_TEST_EMPTY: "" };
    loadWorkspaceEnv(entry, env);
    expect(env.SERAI_TEST_ALPHA).toBe("from-client");
    // An explicitly-empty client var is still "set" — the scrub idiom relies on this.
    expect(env.SERAI_TEST_EMPTY).toBe("");
  });

  it("skips comments and malformed lines without throwing", () => {
    writeFileSync(join(root, ".env"), "# comment\nnot a kv line\nSERAI_TEST_OK='quoted'\n", "utf8");
    const env: NodeJS.ProcessEnv = {};
    loadWorkspaceEnv(entry, env);
    expect(env.SERAI_TEST_OK).toBe("quoted");
    expect(Object.keys(env)).toEqual(["SERAI_TEST_OK"]);
  });

  it("returns undefined when the workspace root has no .env", () => {
    const env: NodeJS.ProcessEnv = {};
    expect(loadWorkspaceEnv(entry, env)).toBeUndefined();
    expect(Object.keys(env)).toEqual([]);
  });

  it("returns undefined for an entry outside any pnpm workspace (global install shape)", () => {
    const orphanRoot = mkdtempSync(join(tmpdir(), "serai-mcp-orphan-"));
    try {
      const orphan = join(orphanRoot, "bin", "hub.js");
      mkdirSync(dirname(orphan), { recursive: true });
      writeFileSync(orphan, "", "utf8");
      expect(loadWorkspaceEnv(orphan, {})).toBeUndefined();
    } finally {
      rmSync(orphanRoot, { recursive: true, force: true });
    }
  });

  it("returns undefined for a missing entry path", () => {
    expect(loadWorkspaceEnv(undefined, {})).toBeUndefined();
  });
});

describe("warnIfMcpServerDistStale", () => {
  let root: string;
  let warnings: string[];
  const warn = (message: string) => warnings.push(message);

  function touch(path: string, mtimeMs: number): void {
    utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "serai-mcp-dist-"));
    warnings = [];
    mkdirSync(join(root, "apps", "mcp-server", "src"), { recursive: true });
    writeFileSync(join(root, "apps", "mcp-server", "src", "index.ts"), "// src\n", "utf8");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("warns when dist is missing entirely", () => {
    expect(warnIfMcpServerDistStale(root, warn)).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/no dist build/);
  });

  it("warns when dist is older than src", () => {
    const distDir = join(root, "apps", "mcp-server", "dist");
    mkdirSync(distDir, { recursive: true });
    writeFileSync(join(distDir, "index.js"), "// dist\n", "utf8");
    touch(join(distDir, "index.js"), Date.now() - 60_000);
    touch(join(root, "apps", "mcp-server", "src", "index.ts"), Date.now());
    expect(warnIfMcpServerDistStale(root, warn)).toBe(true);
    expect(warnings[0]).toMatch(/dist is older than src/);
    expect(warnings[0]).toMatch(/using TypeScript source via tsx/);
    expect(warnings[0]).not.toMatch(/serving stale/);
  });

  it("stays quiet when dist is strictly newer than src", () => {
    const distDir = join(root, "apps", "mcp-server", "dist");
    mkdirSync(distDir, { recursive: true });
    writeFileSync(join(distDir, "index.js"), "// dist\n", "utf8");
    touch(join(root, "apps", "mcp-server", "src", "index.ts"), Date.now() - 60_000);
    touch(join(distDir, "index.js"), Date.now());
    expect(warnIfMcpServerDistStale(root, warn)).toBe(false);
    expect(warnings).toEqual([]);
  });

  it("warns while dist and src share a stamp that is still inside the settle window", () => {
    const distDir = join(root, "apps", "mcp-server", "dist");
    mkdirSync(distDir, { recursive: true });
    writeFileSync(join(distDir, "index.js"), "// dist\n", "utf8");
    const at = Date.parse("2026-08-27T12:00:00.000Z");
    touch(join(root, "apps", "mcp-server", "src", "index.ts"), at);
    touch(join(distDir, "index.js"), at);
    expect(warnIfMcpServerDistStale(root, warn, at)).toBe(true);
    expect(warnIfMcpServerDistStale(root, warn, at + MCP_DIST_TIE_SETTLE_MS - 1)).toBe(true);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/same timestamp as src/);
    expect(warnings[0]).toMatch(/using TypeScript source via tsx/);
    expect(warnings[0]).not.toMatch(/older than src/);

    // A dist that is strictly newer needs no window at all.
    touch(join(distDir, "index.js"), at + 1);
    expect(warnIfMcpServerDistStale(root, warn, at)).toBe(false);
    expect(warnings).toHaveLength(2);
  });

  it("trusts a shared stamp once the settle window has passed, so a tie is not stale forever", () => {
    const distDir = join(root, "apps", "mcp-server", "dist");
    mkdirSync(distDir, { recursive: true });
    writeFileSync(join(distDir, "index.js"), "// dist\n", "utf8");
    const at = Date.parse("2026-08-27T12:00:00.000Z");
    touch(join(root, "apps", "mcp-server", "src", "index.ts"), at);
    touch(join(distDir, "index.js"), at);
    expect(warnIfMcpServerDistStale(root, warn, at + MCP_DIST_TIE_SETTLE_MS)).toBe(false);
    expect(warnIfMcpServerDistStale(root, warn, at + 86_400_000)).toBe(false);
    expect(warnings).toEqual([]);
    // The settled verdict still yields to a later edit, which carries a newer stamp.
    touch(join(root, "apps", "mcp-server", "src", "index.ts"), at + 1_000);
    expect(warnIfMcpServerDistStale(root, warn, at + 86_400_000)).toBe(true);
    expect(warnings[0]).toMatch(/dist is older than src/);
  });

  it("does not trust a shared stamp that lies in the future", () => {
    const distDir = join(root, "apps", "mcp-server", "dist");
    mkdirSync(distDir, { recursive: true });
    writeFileSync(join(distDir, "index.js"), "// dist\n", "utf8");
    const at = Date.parse("2026-08-27T12:00:00.000Z");
    touch(join(root, "apps", "mcp-server", "src", "index.ts"), at);
    touch(join(distDir, "index.js"), at);
    expect(warnIfMcpServerDistStale(root, warn, at - 60_000)).toBe(true);
  });

  it("measures the tie against the newest nested source file, not the entry", () => {
    const srcDir = join(root, "apps", "mcp-server", "src");
    const distDir = join(root, "apps", "mcp-server", "dist");
    mkdirSync(join(srcDir, "tools"), { recursive: true });
    mkdirSync(distDir, { recursive: true });
    writeFileSync(join(srcDir, "tools", "late.ts"), "// late\n", "utf8");
    writeFileSync(join(distDir, "index.js"), "// dist\n", "utf8");
    const at = Date.parse("2026-08-27T12:00:00.000Z");
    touch(join(srcDir, "index.ts"), at - 60_000);
    touch(join(srcDir, "tools", "late.ts"), at);
    touch(join(distDir, "index.js"), at);
    expect(warnIfMcpServerDistStale(root, warn, at)).toBe(true);
  });

  it("stays quiet for a source tree with no files and no dist, where nothing can be newer", () => {
    rmSync(join(root, "apps", "mcp-server", "src", "index.ts"));
    expect(warnIfMcpServerDistStale(root, warn)).toBe(false);
    expect(warnings).toEqual([]);
  });

  it("skips the check for a global install (no workspace root or no src tree)", () => {
    expect(warnIfMcpServerDistStale(undefined, warn)).toBe(false);
    const bare = mkdtempSync(join(tmpdir(), "serai-mcp-nosrc-"));
    try {
      expect(warnIfMcpServerDistStale(bare, warn)).toBe(false);
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
    expect(warnings).toEqual([]);
  });
});

describe("mcpServerLaunchPlan", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "serai-mcp-launch-"));
    mkdirSync(join(root, "apps", "mcp-server", "src"), { recursive: true });
    writeFileSync(join(root, "apps", "mcp-server", "src", "index.ts"), "// source entry\n", "utf8");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("uses the tsx source loader for checkout fallback instead of raw Node importing TypeScript", () => {
    expect(mcpServerLaunchPlan(root)).toEqual({
      mode: "source-tsx",
      specifier: expect.stringMatching(/apps\/mcp-server\/src\/index\.ts$/)
    });
  });

  it("uses the tsx source loader when checkout dist is older than MCP source", () => {
    const distDir = join(root, "apps", "mcp-server", "dist");
    mkdirSync(distDir, { recursive: true });
    writeFileSync(join(distDir, "index.js"), "// dist entry\n", "utf8");
    utimesSync(join(distDir, "index.js"), (Date.now() - 60_000) / 1000, (Date.now() - 60_000) / 1000);
    utimesSync(join(root, "apps", "mcp-server", "src", "index.ts"), Date.now() / 1000, Date.now() / 1000);

    expect(mcpServerLaunchPlan(root)).toEqual({
      mode: "source-tsx",
      specifier: expect.stringMatching(/apps\/mcp-server\/src\/index\.ts$/)
    });
  });

  it.each([
    ["the same stamp as the newest source, just written,", "source-tsx", 0, 0],
    ["the same stamp as the newest source, one millisecond short of settled,", "source-tsx", 0, MCP_DIST_TIE_SETTLE_MS - 1],
    ["the same stamp as the newest source, in the future,", "source-tsx", 0, -60_000],
    ["the same stamp as the newest source, settled,", "package", 0, MCP_DIST_TIE_SETTLE_MS],
    ["one millisecond after the newest source, just written,", "package", 1, 0]
  ] as const)("a dist stamped %s launches in %s mode", (_name, mode, offsetMs, ageMs) => {
    const distDir = join(root, "apps", "mcp-server", "dist");
    mkdirSync(distDir, { recursive: true });
    writeFileSync(join(distDir, "index.js"), "// dist entry\n", "utf8");
    const at = Date.parse("2026-08-27T12:00:00.000Z");
    utimesSync(join(root, "apps", "mcp-server", "src", "index.ts"), at / 1000, at / 1000);
    utimesSync(join(distDir, "index.js"), (at + offsetMs) / 1000, (at + offsetMs) / 1000);
    expect(mcpServerLaunchPlan(root, at + ageMs).mode).toBe(mode);
  });

  it("uses the package entry when dist exists or no checkout root is available", () => {
    mkdirSync(join(root, "apps", "mcp-server", "dist"), { recursive: true });
    writeFileSync(join(root, "apps", "mcp-server", "dist", "index.js"), "// dist entry\n", "utf8");
    // Stamp the pair explicitly: two writes in a row can share one timestamp tick, and a fresh tie is stale.
    utimesSync(join(root, "apps", "mcp-server", "src", "index.ts"), (Date.now() - 60_000) / 1000, (Date.now() - 60_000) / 1000);
    expect(mcpServerLaunchPlan(root)).toEqual({ mode: "package", specifier: "@serai/mcp-server" });
    expect(mcpServerLaunchPlan(undefined)).toEqual({ mode: "package", specifier: "@serai/mcp-server" });
  });
});

describe("findWorkspaceRoot", () => {
  it("finds the pnpm workspace root from a nested entry and returns undefined outside one", () => {
    const root = mkdtempSync(join(tmpdir(), "serai-mcp-root-"));
    try {
      const entryDir = join(root, "apps", "cli", "src");
      mkdirSync(entryDir, { recursive: true });
      const entry = join(entryDir, "index.ts");
      writeFileSync(entry, "// entry\n", "utf8");
      writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n", "utf8");
      expect(findWorkspaceRoot(entry)).toBe(root);
      expect(findWorkspaceRoot(undefined)).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// T30-P7 (#235 follow-up): a harness started from the Dock launches `hub mcp serve` with no store
// env, exactly like its hooks. The server knows three things at launch: the home directory, the
// surface the registration stamped (SERAI_MCP_SURFACE) and the directory its repo binding is
// resolved from (SERAI_REPO_ROOT, else the git root of the process cwd; the same root
// apps/mcp-server/src/repo-binding.ts pins). Only with all three does the recorded store apply,
// under the hook's rules: nothing when the process has a backend, nothing unless the binding
// names the recorded workspace.
describe("hub mcp serve scoped local store", () => {
  const STORE = "/tmp/serai-mcp-serve/store.sqlite";
  const STORE_KEYS = ["SERAI_STORE_MODE", "SERAI_STORE_PATH", "SERAI_RUNTIME_MODE", "SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", SCOPED_STORE_WORKSPACE_ENV];
  let root: string;
  let home: string;
  let repo: string;
  let entry: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "serai-mcp-scoped-store-")));
    home = join(root, "home");
    repo = join(root, "repo");
    mkdirSync(join(home, ".serai"), { recursive: true });
    mkdirSync(join(repo, ".git"), { recursive: true });
    // A globally installed CLI: no pnpm workspace above the entry, so no workspace .env.
    entry = join(root, "global", "dist", "index.js");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function writeIdentity(surface: string, localStore?: unknown): void {
    writeFileSync(agentConfigPath(home, surface), `${JSON.stringify({
      token: ["sat", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("_"),
      agentId: "agent_TESTX",
      enrollmentId: "enroll_TESTX",
      surface,
      hubUrl: "https://app.serai.run",
      createdAt: "2026-10-04T00:00:00.000Z",
      ...(localStore === undefined ? {} : { localStore })
    })}\n`);
  }

  function bind(dir: string, binding: Record<string, unknown>): void {
    mkdirSync(join(dir, ".serai"), { recursive: true });
    writeFileSync(join(dir, ".serai", "config.json"), `${JSON.stringify({ schemaVersion: 1, ...binding })}\n`);
  }

  /** Launch with injected env/home/cwd and return the store-selecting env the server import saw. */
  async function launch(env: NodeJS.ProcessEnv, cwd: string = repo, launchEntry: string = entry): Promise<Record<string, string | undefined>> {
    let seen: Record<string, string | undefined> | undefined;
    await runMcpServe(launchEntry, {
      env,
      homeDir: home,
      cwd,
      inspectBundle: () => ({ path: join(root, "bundle.mjs"), embeddedCommit: null, builtAt: null, attestationStatus: "missing" }),
      importServer: async () => {
        seen = Object.fromEntries(STORE_KEYS.filter((key) => env[key] !== undefined).map((key) => [key, env[key]]));
      }
    });
    if (!seen) throw new Error("server import was not reached");
    return seen;
  }

  it("fills the store env before the server import for a bare env and a matching binding", async () => {
    writeIdentity("claude-code", { mode: "sqlite", path: STORE, workspaceId: "ws_A" });
    bind(repo, { workspace: "ws_A", project: "project_A" });
    expect(await launch({ SERAI_MCP_SURFACE: "claude-code" })).toEqual({ SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: STORE });
  });

  it("selects a jsonl journal by path alone", async () => {
    writeIdentity("codex", { mode: "jsonl", path: "/tmp/serai-mcp-serve/store.jsonl", workspaceId: "ws_A" });
    bind(repo, { workspace: "ws_A", project: "project_A" });
    expect(await launch({ SERAI_MCP_SURFACE: "codex" })).toEqual({ SERAI_STORE_PATH: "/tmp/serai-mcp-serve/store.jsonl" });
  });

  it("resolves the binding from the git root when the client starts the server in a subdirectory", async () => {
    writeIdentity("claude-code", { mode: "sqlite", path: STORE, workspaceId: "ws_A" });
    bind(repo, { workspace: "ws_A", project: "project_A" });
    mkdirSync(join(repo, "packages", "x"), { recursive: true });
    expect(await launch({ SERAI_MCP_SURFACE: "claude-code" }, join(repo, "packages", "x")))
      .toEqual({ SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: STORE });
  });

  it("follows the launcher-stamped SERAI_REPO_ROOT, the root the server pins, rather than the cwd", async () => {
    writeIdentity("claude-code", { mode: "sqlite", path: STORE, workspaceId: "ws_A" });
    bind(repo, { workspace: "ws_A", project: "project_A" });
    const other = join(root, "other");
    mkdirSync(join(other, ".git"), { recursive: true });
    bind(other, { workspace: "ws_B", project: "project_B" });
    expect(await launch({ SERAI_MCP_SURFACE: "claude-code", SERAI_REPO_ROOT: repo }, other))
      .toMatchObject({ SERAI_STORE_PATH: STORE });
    // And the reverse: a cwd in the matching repo does not win over a stamped root that names another workspace.
    expect(await launch({ SERAI_MCP_SURFACE: "claude-code", SERAI_REPO_ROOT: other }, repo)).toEqual({});
  });

  it.each([
    ["an exported SERAI_STORE_MODE", { SERAI_STORE_MODE: "sqlite" }],
    ["an exported mirror mode", { SERAI_STORE_MODE: "mirror" }],
    ["an exported SERAI_STORE_PATH", { SERAI_STORE_PATH: "/tmp/exported.jsonl" }],
    ["Supabase vars", { SUPABASE_URL: "https://x.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "k" }],
    ["the public Supabase url", { NEXT_PUBLIC_SUPABASE_URL: "https://x.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "k" }],
    ["demo mode", { SERAI_RUNTIME_MODE: "demo" }]
  ])("leaves a process that has %s untouched", async (_label, configured) => {
    writeIdentity("claude-code", { mode: "jsonl", path: "/tmp/serai-mcp-serve/store.jsonl", workspaceId: "ws_A" });
    bind(repo, { workspace: "ws_A", project: "project_A" });
    expect(await launch({ SERAI_MCP_SURFACE: "claude-code", ...configured })).toEqual(configured);
  });

  it("lets a backend named by the CLI checkout's own .env win over the record", async () => {
    writeIdentity("claude-code", { mode: "sqlite", path: STORE, workspaceId: "ws_A" });
    bind(repo, { workspace: "ws_A", project: "project_A" });
    const checkout = join(root, "checkout");
    mkdirSync(join(checkout, "apps", "cli", "dist"), { recursive: true });
    writeFileSync(join(checkout, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n", "utf8");
    writeFileSync(join(checkout, ".env"), "SERAI_STORE_PATH=/tmp/from-checkout-env.jsonl\n", "utf8");
    expect(await launch({ SERAI_MCP_SURFACE: "claude-code" }, repo, join(checkout, "apps", "cli", "dist", "index.js")))
      .toEqual({ SERAI_STORE_PATH: "/tmp/from-checkout-env.jsonl" });
  });

  it.each([
    ["another workspace", { workspace: "ws_B", project: "project_A" }],
    ["no workspace", { project: "project_A" }],
    ["a blank workspace", { workspace: "  ", project: "project_A" }],
    ["a workspace that only normalizes to the recorded one", { workspace: "ws_B/../ws_A", project: "project_A" }]
  ])("selects nothing when the binding names %s", async (_label, binding) => {
    writeIdentity("claude-code", { mode: "sqlite", path: STORE, workspaceId: "ws_A" });
    bind(repo, binding);
    expect(await launch({ SERAI_MCP_SURFACE: "claude-code" })).toEqual({});
  });

  it("ignores a store path, mode or scope the repository tries to supply", async () => {
    writeIdentity("claude-code");
    bind(repo, {
      workspace: "ws_A",
      project: "project_A",
      localStore: { mode: "sqlite", path: STORE, workspaceId: "ws_A" },
      SERAI_STORE_PATH: STORE
    });
    expect(await launch({ SERAI_MCP_SURFACE: "claude-code" })).toEqual({});
  });

  it.each([
    ["no surface stamp", {}],
    ["a blank surface stamp", { SERAI_MCP_SURFACE: "  " }],
    ["only an agent surface", { SERAI_AGENT_SURFACE: "claude-code" }],
    ["only a generic surface", { SERAI_SURFACE: "claude-code", SERAI_INVOKING_SURFACE: "claude-code" }],
    ["another surface's stamp", { SERAI_MCP_SURFACE: "codex" }],
    ["a path-shaped stamp", { SERAI_MCP_SURFACE: "../.serai/agent.claude-code" }]
  ])("does not guess the surface: %s selects nothing", async (_label, stamp) => {
    writeIdentity("claude-code", { mode: "sqlite", path: STORE, workspaceId: "ws_A" });
    // The legacy file must never stand in for a surface either.
    writeFileSync(agentConfigPath(home), `${JSON.stringify({ token: "t", agentId: "a", enrollmentId: "e", localStore: { mode: "sqlite", path: STORE, workspaceId: "ws_A" } })}\n`);
    bind(repo, { workspace: "ws_A", project: "project_A" });
    expect(await launch({ ...stamp })).toEqual({});
  });

  it("does not guess the binding: an unbound repo, a directory outside git and a nested config select nothing", async () => {
    writeIdentity("claude-code", { mode: "sqlite", path: STORE, workspaceId: "ws_A" });
    // Unbound repository.
    expect(await launch({ SERAI_MCP_SURFACE: "claude-code" })).toEqual({});
    // A directory outside git, even one that carries a config naming the recorded workspace.
    const loose = join(root, "loose");
    bind(loose, { workspace: "ws_A", project: "project_A" });
    expect(await launch({ SERAI_MCP_SURFACE: "claude-code" }, loose)).toEqual({});
    // A nested config below the git root: the server binds from the git root, which names ws_B.
    bind(repo, { workspace: "ws_B", project: "project_B" });
    bind(join(repo, "nested"), { workspace: "ws_A", project: "project_A" });
    expect(await launch({ SERAI_MCP_SURFACE: "claude-code" }, join(repo, "nested"))).toEqual({});
  });

  it("selects nothing in a bypassed repository", async () => {
    writeIdentity("claude-code", { mode: "sqlite", path: STORE, workspaceId: "ws_A" });
    bind(repo, { workspace: "ws_A", project: "project_A" });
    expect(await launch({ SERAI_MCP_SURFACE: "claude-code", SERAI_BYPASS: "1" })).toEqual({});
  });

  it.each([
    ["a relative path", "store.sqlite"],
    ["a parent traversal", "/tmp/serai/../../etc/store.sqlite"],
    ["a NUL byte", "/tmp/store.sqlite\0.jsonl"],
    ["a home-relative path", "~/store.sqlite"]
  ])("reads a record with %s as no record", async (_label, path) => {
    writeIdentity("claude-code", { mode: "sqlite", path, workspaceId: "ws_A" });
    bind(repo, { workspace: "ws_A", project: "project_A" });
    expect(await launch({ SERAI_MCP_SURFACE: "claude-code" })).toEqual({});
  });

  it("withdraws a store an outer launcher filled for another workspace", async () => {
    // A launcher fill is the surface's own record for the marker's workspace (rev-identity C-1).
    writeIdentity("claude-code", { mode: "sqlite", path: STORE, workspaceId: "ws_A" });
    bind(repo, { workspace: "ws_B", project: "project_B" });
    expect(await launch({
      SERAI_MCP_SURFACE: "claude-code",
      SERAI_STORE_MODE: "sqlite",
      SERAI_STORE_PATH: STORE,
      [SCOPED_STORE_WORKSPACE_ENV]: "ws_A"
    })).toEqual({});
  });

  it("keeps a store the caller exported even when a marker sits next to it", async () => {
    writeIdentity("claude-code", { mode: "sqlite", path: STORE, workspaceId: "ws_A" });
    bind(repo, { workspace: "ws_B", project: "project_B" });
    expect(await launch({
      SERAI_MCP_SURFACE: "claude-code",
      SERAI_STORE_MODE: "sqlite",
      SERAI_STORE_PATH: "/tmp/serai-mcp-serve/exported.sqlite",
      [SCOPED_STORE_WORKSPACE_ENV]: "ws_A"
    })).toEqual({ SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: "/tmp/serai-mcp-serve/exported.sqlite" });
  });
});

describe("hub mcp serve (end-to-end stdio)", () => {
  it("serves the Serai MCP server: initialize handshake succeeds and stdout stays protocol-clean", async () => {
    const { FORCE_COLOR: _fc, ...parentEnv } = process.env;
    const child = spawn(process.execPath, cliNodeArgs(["mcp", "serve"], [tsxCli, cliEntry]), {
      // cwd deliberately OUTSIDE the repo: the old `pnpm --filter @serai/mcp-server dev`
      // registration only launched when the client's cwd was the monorepo. The
      // self-contained entry must not care where the client starts it.
      cwd: tmpdir(),
      env: { ...parentEnv, NO_COLOR: "1", CLAUDECODE: "", CLAUDE_CODE_ENTRYPOINT: "" }
    });

    const firstLine = await new Promise<string>((resolvePromise, reject) => {
      let out = "";
      let err = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`mcp serve handshake timed out\nstderr: ${err.slice(0, 800)}`));
      }, SPAWN_CHILD_WATCHDOG_MS);
      child.stderr.on("data", (chunk: Buffer) => {
        err += chunk.toString();
      });
      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString();
        const newline = out.indexOf("\n");
        if (newline !== -1) {
          clearTimeout(timer);
          resolvePromise(out.slice(0, newline));
        }
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "serai-test", version: "0" } }
        })}\n`
      );
    });

    try {
      const parsed = JSON.parse(firstLine) as {
        jsonrpc?: string;
        id?: number;
        result?: { serverInfo?: { name?: string }; capabilities?: { tools?: unknown } };
      };
      expect(parsed.jsonrpc).toBe("2.0");
      expect(parsed.id).toBe(1);
      expect(parsed.result?.serverInfo?.name).toBe("serai-agent-hub");
      expect(parsed.result?.capabilities?.tools).toBeDefined();
    } finally {
      child.kill("SIGKILL");
    }
  });
});
