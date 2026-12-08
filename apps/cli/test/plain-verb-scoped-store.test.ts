import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  agentConfigPath,
  applyPlainVerbScopedLocalStore,
  applyScopedLocalStore,
  plainVerbStoreSelectionMissedSurface,
  SCOPED_STORE_WORKSPACE_ENV
} from "../src/agent-config.js";

// Issue #330: hooks and `hub mcp serve` found a connected local store with no SERAI_STORE_* env,
// but a plain verb did not. The documented bootstrap command, `hub session-start --surface
// <surface> --json` from a bound repo, therefore failed with `unknown_workspace` on a local
// SQLite install unless the user exported the store env by hand. Plain verbs now use the hook's
// rule: no backend in the process, and the binding names the recorded workspace.

const NODE = process.argv[0]!;
const SCRIPT = "/opt/serai/dist/index.js";

function argv(...args: string[]): string[] {
  return [NODE, SCRIPT, ...args];
}

describe("applyPlainVerbScopedLocalStore", () => {
  let root: string;
  let home: string;
  let repo: string;
  let otherRepo: string;
  let storePath: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "serai-plain-verb-store-")));
    home = join(root, "home");
    repo = join(root, "repo");
    otherRepo = join(root, "other-repo");
    storePath = join(home, "store.sqlite");
    for (const dir of [join(home, ".serai"), join(repo, ".git"), join(repo, "src", "deep"), join(otherRepo, ".git")]) {
      mkdirSync(dir, { recursive: true });
    }
    // The function never opens the store; it only requires the recorded file to exist.
    writeFileSync(storePath, "");
    bind(repo, "ws_local");
    bind(otherRepo, "ws_hosted");
    writeIdentity("claude-code", { mode: "sqlite", path: storePath, workspaceId: "ws_local" });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function bind(target: string, workspace: string): void {
    mkdirSync(join(target, ".serai"), { recursive: true });
    writeFileSync(join(target, ".serai", "config.json"), `${JSON.stringify({ schemaVersion: 1, workspace, project: "proj_TEST" })}\n`);
  }

  function writeIdentity(surface: string, localStore?: unknown): void {
    writeFileSync(agentConfigPath(home, surface), `${JSON.stringify({
      token: ["sat", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("_"),
      agentId: "agent_TESTX",
      enrollmentId: "enroll_TESTX",
      surface,
      hubUrl: "http://127.0.0.1:1",
      createdAt: "2026-10-04T00:00:00.000Z",
      ...(localStore === undefined ? {} : { localStore })
    })}\n`);
  }

  function apply(args: string[], options: { env?: NodeJS.ProcessEnv; cwd?: string } = {}): { applied: boolean; env: NodeJS.ProcessEnv } {
    const env: NodeJS.ProcessEnv = { ...(options.env ?? {}) };
    const applied = applyPlainVerbScopedLocalStore({ env, argv: argv(...args), cwd: options.cwd ?? repo, homeDir: home });
    return { applied, env };
  }

  // The fill carries the launcher's marker so a later check can withdraw it (review finding B2).
  const SQLITE = () => ({ SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: storePath, [SCOPED_STORE_WORKSPACE_ENV]: "ws_local" });

  describe("selects the recorded store for a plain verb in a matching bound repo", () => {
    it.each([
      ["the documented bootstrap command", ["session-start", "--surface", "claude-code", "--json"]],
      ["doctor", ["doctor", "--surface", "claude-code", "--deep"]],
      ["a memory read", ["memory", "list", "--surface", "claude-code", "--json"]],
      ["receipts", ["receipts", "--surface", "claude-code"]],
      ["a vault verb", ["vault", "status", "--surface", "claude-code"]],
      // `vault connect` is the space form of `vault:connect`, a plain verb that writes to the store;
      // its subcommand only shares a name with the exempt top-level `connect`.
      ["the space form of vault:connect", ["vault", "connect", "/tmp/notes-vault", "--surface", "claude-code", "--json"]],
      ["the colon form of vault:connect", ["vault:connect", "/tmp/notes-vault", "--surface", "claude-code"]],
      ["the --surface=value form", ["context", "--surface=claude-code", "--json"]],
      ["a surface in any letter case", ["status", "--surface", "Claude-Code"]]
    ])("%s", (_label, args) => {
      const { applied, env } = apply(args);
      expect(applied).toBe(true);
      expect(env).toEqual(SQLITE());
    });

    it.each(["connect", "init", "join", "disconnect", "mcp"])(
      "does not classify --subject %s as the top-level command",
      (subject) => {
        expect(apply(["memory", "--subject", subject, "--surface", "claude-code"]))
          .toEqual({ applied: true, env: SQLITE() });
      }
    );

    it("keeps a vault argument named connect distinct from the top-level command", () => {
      expect(apply(["vault", "connect", "connect", "--surface", "claude-code"]))
        .toEqual({ applied: true, env: SQLITE() });
    });

    it("for --surface mcp, whose value only shares a name with the exempt mcp verb", () => {
      writeIdentity("mcp", { mode: "sqlite", path: storePath, workspaceId: "ws_local" });
      expect(apply(["session-start", "--surface", "mcp", "--json"])).toEqual({ applied: true, env: SQLITE() });
    });

    it("for a relative --projectRoot named like an exempt verb", () => {
      const named = join(root, "connect");
      mkdirSync(join(named, ".git"), { recursive: true });
      bind(named, "ws_local");
      expect(apply(["status", "--surface", "claude-code", "--projectRoot", "connect"], { cwd: root })).toEqual({ applied: true, env: SQLITE() });
    });

    it("selects a jsonl journal by path alone", () => {
      const journal = join(home, "store.jsonl");
      writeFileSync(journal, "");
      writeIdentity("claude-code", { mode: "jsonl", path: journal, workspaceId: "ws_local" });
      const { applied, env } = apply(["status", "--surface", "claude-code"]);
      expect(applied).toBe(true);
      expect(env).toEqual({ SERAI_STORE_PATH: journal, [SCOPED_STORE_WORKSPACE_ENV]: "ws_local" });
    });

    it("finds the binding from a nested working directory", () => {
      expect(apply(["status", "--surface", "claude-code"], { cwd: join(repo, "src", "deep") }).env).toEqual(SQLITE());
    });

    it("uses the surface the harness stamped on the process when no flag is passed", () => {
      const stamped = { SERAI_INVOKING_SURFACE: "claude-code" };
      expect(apply(["memory", "list", "--json"], { env: stamped }).env).toEqual({ ...stamped, ...SQLITE() });
    });

    it("lets an explicit --surface win over the stamped one", () => {
      const { applied, env } = apply(["status", "--surface", "codex"], { env: { SERAI_INVOKING_SURFACE: "claude-code" } });
      // codex has no identity file, so nothing is selected: another surface's record is never borrowed.
      expect(applied).toBe(false);
      expect(env).toEqual({ SERAI_INVOKING_SURFACE: "claude-code" });
    });

    it("resolves the binding from --projectRoot when the verb is run from elsewhere", () => {
      expect(apply(["status", "--surface", "claude-code", "--projectRoot", repo], { cwd: root }).env).toEqual(SQLITE());
      expect(apply(["status", "--surface", "claude-code", `--projectRoot=${repo}`], { cwd: otherRepo }).env).toEqual(SQLITE());
    });
  });

  describe("marks its fill the way the launcher does, so a later check can withdraw it", () => {
    it("is withdrawn by a hook check whose payload repo names another workspace", () => {
      const { env } = apply(["hook-pre-tool", "--surface", "claude-code"]);
      expect(env).toEqual(SQLITE());
      expect(applyScopedLocalStore(env, home, "claude-code", "ws_hosted")).toBe(false);
      expect(env).toEqual({});
    });

    it("is withdrawn by a hook check whose payload repo has no binding", () => {
      const { env } = apply(["hook-pre-tool", "--surface", "claude-code"]);
      expect(applyScopedLocalStore(env, home, "claude-code", undefined)).toBe(false);
      expect(env).toEqual({});
    });

    it("is kept, and the marker consumed, by a hook check for the same workspace", () => {
      const { env } = apply(["hook-pre-tool", "--surface", "claude-code"]);
      expect(applyScopedLocalStore(env, home, "claude-code", "ws_local")).toBe(true);
      expect(env).toEqual({ SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: storePath });
    });

    it("is withdrawn in a child verb started in a repo bound to another workspace", () => {
      const parent = apply(["status", "--surface", "claude-code"]);
      const child = apply(["status", "--surface", "claude-code"], { env: parent.env, cwd: otherRepo });
      expect(child).toEqual({ applied: false, env: {} });
    });

    it("is kept and re-marked in a child verb started in a repo on the same workspace", () => {
      const parent = apply(["status", "--surface", "claude-code"]);
      const child = apply(["memory", "list", "--surface", "claude-code"], { env: parent.env, cwd: join(repo, "src") });
      expect(child).toEqual({ applied: true, env: SQLITE() });
    });

    it("never marks a store the caller exported", () => {
      const own = { SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: storePath };
      expect(apply(["status", "--surface", "claude-code"], { env: own })).toEqual({ applied: false, env: own });
    });
  });

  describe("selects nothing and leaves the env untouched", () => {
    it.each([
      ["--surface twice", ["status", "--surface", "codex", "--surface", "claude-code"]],
      ["--surface twice with the same value", ["status", "--surface", "claude-code", "--surface", "claude-code"]],
      ["--surface in both spellings", ["status", "--surface=claude-code", "--surface", "claude-code"]],
      ["--projectRoot twice", ["status", "--surface", "claude-code", "--projectRoot", ".", "--projectRoot=."]]
    ])("with %s", (_label, args) => {
      expect(apply(args)).toEqual({ applied: false, env: {} });
    });

    it("with no surface at all (a bare terminal)", () => {
      expect(apply(["session-start", "--json"])).toEqual({ applied: false, env: {} });
    });

    // I330-2: no record is borrowed for a surface-less command; the process only remembers WHY
    // nothing was selected, so the unset-store problem can name --surface. Nothing is exported.
    it("remembers a missing surface for the unset-store problem, process-locally", () => {
      expect(apply(["session-start", "--json"])).toEqual({ applied: false, env: {} });
      expect(plainVerbStoreSelectionMissedSurface()).toBe(true);
      // A later selection attempt that names a surface clears it, selected or not.
      expect(apply(["session-start", "--surface", "claude-code", "--json"]).applied).toBe(true);
      expect(plainVerbStoreSelectionMissedSurface()).toBe(false);
      apply(["session-start", "--json"]);
      expect(apply(["status", "--surface", "codex", "--surface", "claude-code"]).applied).toBe(false);
      expect(plainVerbStoreSelectionMissedSurface()).toBe(false);
    });

    it.each([
      ["a harness-stamped surface", ["session-start", "--json"], { SERAI_INVOKING_SURFACE: "claude-code" }],
      ["a command after a bare --", ["--", "session-start", "--json"], {}],
      ["an exempt verb", ["connect", "--json"], {}],
      ["a process that already has a backend", ["session-start", "--json"], { SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: "/tmp/elsewhere.sqlite" }]
    ] as const)("does not report a missing surface for %s", (_label, args, env) => {
      apply(["session-start", "--json"]);
      expect(plainVerbStoreSelectionMissedSurface()).toBe(true);
      apply([...args], { env: { ...env } });
      expect(plainVerbStoreSelectionMissedSurface()).toBe(false);
    });

    it.each([
      ["a flag with no value", ["status", "--surface"]],
      ["a flag followed by another flag", ["status", "--surface", "--json"]],
      ["an empty --surface=", ["status", "--surface="]]
    ])("with %s, even when a surface is stamped", (_label, args) => {
      const stamped = { SERAI_INVOKING_SURFACE: "claude-code" };
      expect(apply(args, { env: stamped })).toEqual({ applied: false, env: stamped });
    });

    it("when the binding names another workspace", () => {
      expect(apply(["status", "--surface", "claude-code"], { cwd: otherRepo })).toEqual({ applied: false, env: {} });
      expect(apply(["status", "--surface", "claude-code", "--projectRoot", otherRepo])).toEqual({ applied: false, env: {} });
    });

    it("when the binding carries no workspace or no project", () => {
      writeFileSync(join(repo, ".serai", "config.json"), JSON.stringify({ project: "proj_TEST" }));
      expect(apply(["status", "--surface", "claude-code"])).toEqual({ applied: false, env: {} });
      writeFileSync(join(repo, ".serai", "config.json"), JSON.stringify({ workspace: "ws_local" }));
      expect(apply(["status", "--surface", "claude-code"])).toEqual({ applied: false, env: {} });
    });

    it("in a directory that is not bound", () => {
      expect(apply(["status", "--surface", "claude-code"], { cwd: root })).toEqual({ applied: false, env: {} });
    });

    it.each([
      ["an exported store path", { SERAI_STORE_PATH: "/tmp/mine.jsonl" }],
      ["an exported store mode", { SERAI_STORE_MODE: "mirror" }],
      ["a hosted backend", { SUPABASE_URL: "http://127.0.0.1:1", SUPABASE_SERVICE_ROLE_KEY: ["sb", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("_") }],
      ["demo mode", { SERAI_RUNTIME_MODE: "demo" }]
    ])("when the process already has %s", (_label, own) => {
      expect(apply(["status", "--surface", "claude-code"], { env: own })).toEqual({ applied: false, env: own });
    });

    it.each(["connect", "init", "join", "disconnect", "mcp"])("for `%s`, which selects its backend itself", (verb) => {
      expect(apply([verb, "--surface", "claude-code"])).toEqual({ applied: false, env: {} });
      expect(apply([verb, "serve"], { env: { SERAI_MCP_SURFACE: "claude-code" } }).applied).toBe(false);
    });

    // Only `vault connect` in command position is the vault verb. Anything else that puts `connect`
    // after a `vault` token is still the top-level connect, or ambiguous, and keeps the exemption.
    it.each([
      ["flags before the top-level connect", ["--json", "connect", "--surface", "claude-code"]],
      ["a flag value spelled vault before the top-level connect", ["--name", "vault", "connect", "--surface", "claude-code"]],
      ["a top-level connect whose argument is spelled vault", ["connect", "vault", "--surface", "claude-code"]],
      ["flags before the vault topic", ["--json", "vault", "connect", "/tmp/notes-vault", "--surface", "claude-code"]],
      ["an ambiguous leading flag before a vault topic", ["--name", "vault", "init", "--surface", "claude-code"]]
    ])("for %s", (_label, args) => {
      expect(apply(args)).toEqual({ applied: false, env: {} });
    });

    // The function parses --surface and --projectRoot itself, so their values are not verbs: `mcp`
    // is a valid surface, and a bound directory may be named like an exempt verb. Any other flag's
    // value spelled like an exempt verb keeps the context-free exemption.
    it.each([
      ["another flag's value spelled mcp", ["--name", "mcp", "status", "--surface", "claude-code"]],
      ["an exempt verb after --surface mcp", ["--surface", "mcp", "connect"]],
      ["the mcp verb itself", ["mcp", "serve", "--surface", "claude-code"]]
    ])("for %s, even with a record for the mcp surface", (_label, args) => {
      writeIdentity("mcp", { mode: "sqlite", path: storePath, workspaceId: "ws_local" });
      expect(apply(args)).toEqual({ applied: false, env: {} });
    });

    // oclif makes the first token after `--` the command (`hub --surface mcp -- connect` runs
    // connect), so an exempt verb there still selects nothing, even though flags after `--` are
    // never read as this process's surface or root.
    it.each([
      ["an exempt verb after `--`", ["--surface", "claude-code", "--", "connect"], {}],
      ["an exempt verb after `--` behind --surface mcp", ["--surface", "mcp", "--", "connect"], {}],
      ["an exempt verb after `--` with a stamped surface", ["--", "connect"], { SERAI_INVOKING_SURFACE: "claude-code" }],
      ["the mcp verb after an inline --surface", ["--surface=claude-code", "mcp", "serve"], {}]
    ])("for %s", (_label, args, env) => {
      writeIdentity("mcp", { mode: "sqlite", path: storePath, workspaceId: "ws_local" });
      expect(apply(args, { env })).toEqual({ applied: false, env });
    });

    it("for flags that belong to a forwarded command after `--`", () => {
      expect(apply(["fleet", "remote", "--host", "h", "--", "launch", "--surface", "claude-code"])).toEqual({ applied: false, env: {} });
    });

    it("when the recorded store file no longer exists", () => {
      rmSync(storePath);
      expect(apply(["status", "--surface", "claude-code"])).toEqual({ applied: false, env: {} });
    });

    it.each([
      ["a relative path", "store.sqlite"],
      ["a home-relative path", "~/store.sqlite"],
      ["a path with a parent segment", "/tmp/../tmp/store.sqlite"],
      ["a NUL byte", "/tmp/store\u0000.sqlite"]
    ])("when the record holds %s", (_label, path) => {
      writeIdentity("claude-code", { mode: "sqlite", path, workspaceId: "ws_local" });
      expect(apply(["status", "--surface", "claude-code"])).toEqual({ applied: false, env: {} });
    });

    it("when the identity file is not a valid identity", () => {
      writeFileSync(agentConfigPath(home, "claude-code"), JSON.stringify({ localStore: { mode: "sqlite", path: storePath, workspaceId: "ws_local" } }));
      expect(apply(["status", "--surface", "claude-code"])).toEqual({ applied: false, env: {} });
    });

    it("for a surface value that tries to leave the identity directory", () => {
      writeFileSync(join(root, "evil.json"), readFileSync(agentConfigPath(home, "claude-code"), "utf8"));
      expect(apply(["status", "--surface", "../../evil"])).toEqual({ applied: false, env: {} });
    });

    it("from the legacy machine-wide identity file", () => {
      rmSync(agentConfigPath(home, "claude-code"));
      writeFileSync(join(home, ".serai", "agent.json"), JSON.stringify({
        token: ["sat", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("_"),
        agentId: "agent_TESTX",
        enrollmentId: "enroll_TESTX",
        localStore: { mode: "sqlite", path: storePath, workspaceId: "ws_local" }
      }));
      expect(apply(["status", "--surface", "claude-code"])).toEqual({ applied: false, env: {} });
    });
  });
});

// The same rule end to end through the built CLI: connect a repo to a local store, then run the
// documented bootstrap command with none of the store env a terminal session would export.
const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const entry = join(cliRoot, "dist", "index.js");
const launcher = join(cliRoot, "dist", "hub-launcher.mjs");

describe.each(["sqlite", "jsonl"] as const)("built CLI plain verbs with no inherited store env (%s)", (mode) => {
  it("bootstraps a session from a bare environment after a local connect", async () => {
    expect(existsSync(entry), "Build core, MCP and CLI before this test").toBe(true);
    const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-plain-verb-e2e-")));
    const home = join(root, "home");
    const installerHome = join(root, "installer-home");
    const repo = join(root, "repo");
    const temp = join(root, "tmp");
    for (const dir of [home, installerHome, temp, join(repo, ".git")]) mkdirSync(dir, { recursive: true });
    const storePath = join(home, `store.${mode}`);
    const bare: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: temp, NO_COLOR: "1" };
    const shell: NodeJS.ProcessEnv = { ...bare, SERAI_SQLITE_CREATE_IF_MISSING: "1", SERAI_STORE_MODE: mode, SERAI_STORE_PATH: storePath };

    function hub(args: string[], env: NodeJS.ProcessEnv, script = entry): Promise<{ code: number; payload: Record<string, any> | undefined; text: string }> {
      return new Promise((resolveResult) => {
        execFile(process.execPath, [script, ...args, "--json"], {
          cwd: repo, env, encoding: "utf8", timeout: 60_000, maxBuffer: 4 * 1024 * 1024
        }, (error, stdout, stderr) => {
          // Never surface enrollment JSON in full: it includes the one-time claim code.
          const text = `${stderr}${stdout}`.replace(/sat_[A-Za-z0-9_-]+/g, "<token>").replace(/SERAI-[A-Za-z0-9-]+/g, "<code>").slice(0, 600);
          let payload: Record<string, any> | undefined;
          try {
            payload = JSON.parse(stdout) as Record<string, any>;
          } catch {
            payload = undefined;
          }
          const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
          resolveResult({ code, payload, text });
        });
      });
    }

    try {
      const connected = await hub(
        ["connect", "--homeDir", home, "--projectRoot", repo, "--surfaces", "codex"],
        { ...shell, HOME: installerHome, USERPROFILE: installerHome }
      );
      expect(connected.code, connected.text).toBe(0);
      const workspace = (JSON.parse(readFileSync(join(repo, ".serai", "config.json"), "utf8")) as { workspace: string }).workspace;
      expect(workspace).toBe(connected.payload?.enrollment?.workspaceId);

      // The documented bootstrap command, exactly: no scope flags, no store env.
      const started = await hub(["session-start", "--surface", "codex"], bare);
      expect(started.text).not.toMatch(/unknown_workspace|Unknown workspace|stale_binding/);
      expect(started.code, started.text).toBe(0);
      expect(JSON.stringify(started.payload)).toContain(workspace);

      // Issue #416: the same command through the installed launcher, which is what `hub` on PATH
      // runs. The launcher selects nothing for a plain verb; the one shared rule does.
      const launcher = join(cliRoot, "dist", "hub-launcher.mjs");
      expect(existsSync(launcher), "Build the CLI before this test").toBe(true);
      const launched = await hub(["session-start", "--surface", "codex"], bare, launcher);
      expect(launched.text).not.toMatch(/unknown_workspace|Unknown workspace|stale_binding|refusing ungoverned execution/);
      expect(launched.code, launched.text).toBe(0);
      expect(JSON.stringify(launched.payload)).toContain(workspace);

      // Control: a surface with no identity on this machine borrows nothing and fails as before.
      const other = await hub(["session-start", "--surface", "cursor"], bare);
      expect(other.code, other.text).not.toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);

  // `hub vault connect` in its documented space form, from the same bare environment, through the
  // installed launcher and the CLI entry: it writes a vault context source to the recorded store,
  // and a later bare `vault status` reads it back.
  it("connects a vault from a bare environment after a local connect", async () => {
    expect(existsSync(entry), "Build core, MCP and CLI before this test").toBe(true);
    expect(existsSync(launcher), "Build core, MCP and CLI before this test").toBe(true);
    const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-plain-verb-vault-")));
    const home = join(root, "home");
    const installerHome = join(root, "installer-home");
    const repo = join(root, "repo");
    const temp = join(root, "tmp");
    for (const dir of [home, installerHome, temp, join(repo, ".git")]) mkdirSync(dir, { recursive: true });
    const storePath = join(home, `store.${mode}`);
    const bare: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: temp, NO_COLOR: "1" };
    const shell: NodeJS.ProcessEnv = { ...bare, SERAI_SQLITE_CREATE_IF_MISSING: "1", SERAI_STORE_MODE: mode, SERAI_STORE_PATH: storePath };
    const shown = (text: string) => text.replace(/sat_[A-Za-z0-9_-]+/g, "<token>").replace(/SERAI-[A-Za-z0-9-]+/g, "<code>").slice(0, 400);

    function run(program: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
      return new Promise((resolveResult) => {
        execFile(process.execPath, [program, ...args, "--json"], {
          cwd: repo, env, encoding: "utf8", timeout: 60_000, maxBuffer: 4 * 1024 * 1024
        }, (error, stdout, stderr) => {
          resolveResult({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr });
        });
      });
    }

    try {
      const connected = await run(entry, ["connect", "--homeDir", home, "--projectRoot", repo, "--surfaces", "codex"], {
        ...shell, HOME: installerHome, USERPROFILE: installerHome
      });
      expect(connected.code, shown(connected.stderr)).toBe(0);

      for (const [program, label] of [[launcher, "launcher"], [entry, "CLI entry"]] as const) {
        const vault = join(root, `vault-${label.replace(/\W+/g, "-")}`);
        mkdirSync(vault, { recursive: true });
        writeFileSync(join(vault, "Alpha.md"), "# Alpha\n\nalpha marker\n");
        const linked = await run(program, ["vault", "connect", vault, "--surface", "codex"], bare);
        const output = shown(`${linked.stderr}${linked.stdout}`);
        expect(output, label).not.toMatch(/no_durable_backend/);
        expect(linked.code, `${label}: ${output}`).toBe(0);
        const sourceId = (JSON.parse(linked.stdout) as { source?: { id?: string } }).source?.id;
        expect(sourceId, label).toEqual(expect.any(String));

        const status = await run(program, ["vault", "status", "--contextSource", sourceId!, "--surface", "codex"], bare);
        expect(status.code, `${label}: ${shown(`${status.stderr}${status.stdout}`)}`).toBe(0);
        expect(status.stdout, label).toContain(sourceId!);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);

  // Ported from #390. The store opens at import, before the CLI can print an error envelope, so a
  // recorded sqlite store that was moved away must select nothing: opening the missing file would
  // crash the verb with a stack trace. A missing journal reads as empty and only appears on the
  // first append, so the jsonl row pins the envelope and "recreates nothing", not the existence
  // check itself. Checked through the installed launcher as well as the CLI entry.
  it("selects nothing and recreates nothing when the recorded store was moved away", async () => {
    expect(existsSync(entry), "Build core, MCP and CLI before this test").toBe(true);
    expect(existsSync(launcher), "Build core, MCP and CLI before this test").toBe(true);
    const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-plain-verb-moved-")));
    const home = join(root, "home");
    const installerHome = join(root, "installer-home");
    const repo = join(root, "repo");
    const temp = join(root, "tmp");
    for (const dir of [home, installerHome, temp, join(repo, ".git")]) mkdirSync(dir, { recursive: true });
    const storePath = join(home, `store.${mode}`);
    const bare: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: temp, NO_COLOR: "1" };
    const shell: NodeJS.ProcessEnv = { ...bare, SERAI_SQLITE_CREATE_IF_MISSING: "1", SERAI_STORE_MODE: mode, SERAI_STORE_PATH: storePath };

    // Never surface enrollment JSON in full: it includes the one-time claim code.
    const shown = (text: string) => text.replace(/sat_[A-Za-z0-9_-]+/g, "<token>").replace(/SERAI-[A-Za-z0-9-]+/g, "<code>").slice(0, 400);

    function run(program: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
      return new Promise((resolveResult) => {
        execFile(process.execPath, [program, ...args, "--json"], {
          cwd: repo, env, encoding: "utf8", timeout: 60_000, maxBuffer: 4 * 1024 * 1024
        }, (error, stdout, stderr) => {
          resolveResult({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr });
        });
      });
    }

    try {
      const connected = await run(entry, ["connect", "--homeDir", home, "--projectRoot", repo, "--surfaces", "codex"], {
        ...shell, HOME: installerHome, USERPROFILE: installerHome
      });
      expect(connected.code, shown(connected.stderr)).toBe(0);
      const record = JSON.parse(readFileSync(agentConfigPath(home, "codex"), "utf8")) as { localStore?: { path?: string } };
      expect(record.localStore?.path, "connect recorded the store this case moves").toBe(storePath);
      renameSync(storePath, `${storePath}.moved`);
      for (const suffix of ["-wal", "-shm"]) rmSync(`${storePath}${suffix}`, { force: true });

      for (const [program, label] of [[launcher, "launcher"], [entry, "CLI entry"]] as const) {
        const started = await run(program, ["session-start", "--surface", "codex"], bare);
        const output = shown(`${started.stderr}${started.stdout}`);
        expect(output, label).not.toMatch(/store file does not exist|^[ \t]+at .+[:(]\d+/m);
        expect(started.code, `${label}: ${output}`).not.toBe(0);
        let envelope: unknown;
        expect(() => { envelope = JSON.parse(started.stdout); }, `${label} printed a JSON envelope: ${output}`).not.toThrow();
        expect(envelope, label).toMatchObject({ error: { code: expect.any(String) } });
        if (mode === "sqlite") {
          expect(envelope, label).toMatchObject({ error: {
            code: "store_authority_failed",
            message: "The configured local SQLite ledger is unavailable. No replacement was created.",
            retryable: false
          } });
          expect(output, label).not.toContain(home);
        }
        expect(existsSync(storePath), `${label} recreated the moved store`).toBe(false);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);
});
