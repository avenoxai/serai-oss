import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const entry = join(cliRoot, "dist", "index.js");
const hubLauncher = join(cliRoot, "dist", "hub-launcher.mjs");
const hookLauncher = join(cliRoot, "dist", "hub-hook-launcher.mjs");

interface Fired {
  code: number | null;
  output: string;
}

// Issue #235: a harness launched from the Dock or Finder inherits no SERAI_STORE_* env. Connect
// records the local store on the surface's identity file and every hook entry point of a matching
// bound repo uses it from a bare environment. The record belongs to the identity, so a plain
// disconnect in one repo leaves another repo on the same store working (--purge deletes the
// identity file itself, covered by the existing disconnect tests).
// One temp home, two repos and the helpers that drive the built CLI against them.
function scenario(mode: "jsonl" | "sqlite") {
    for (const path of [entry, hubLauncher, hookLauncher]) {
      expect(existsSync(path), "Build core, MCP and CLI before this test").toBe(true);
    }
    const root = mkdtempSync(join(tmpdir(), "serai-scoped-store-hooks-"));
    const home = join(root, "home");
    const repoA = join(root, "repo-a");
    const repoB = join(root, "repo-b");
    const temp = join(root, "tmp");
    const installerHome = join(root, "installer-home");
    for (const dir of [home, installerHome, repoA, repoB, temp, join(repoA, ".git"), join(repoB, ".git")]) {
      mkdirSync(dir, { recursive: true });
    }
    const storePath = join(home, `store.${mode}`);
    // What a terminal session exports; a Dock-launched harness has only `bare`.
    const bare: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: temp, NO_COLOR: "1" };
    const shell: NodeJS.ProcessEnv = { ...bare, SERAI_SQLITE_CREATE_IF_MISSING: "1", SERAI_STORE_MODE: mode, SERAI_STORE_PATH: storePath };

    function hub(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<Record<string, any>> {
      return new Promise((resolveResult, reject) => {
        execFile(process.execPath, [entry, ...args, "--json"], {
          cwd, env, encoding: "utf8", timeout: 60_000, maxBuffer: 2 * 1024 * 1024
        }, (error, stdout, stderr) => {
          // Never print enrollment JSON in full: it includes the one-time claim code.
          const detail = `${stderr}${stdout}`.replace(/sat_[A-Za-z0-9_-]+/g, "<token>").replace(/SERAI-[A-Za-z0-9-]+/g, "<code>").slice(0, 600);
          if (error) reject(new Error(`${args.slice(0, 2).join(" ")} exit ${String(error.code)}: ${detail}`));
          else resolveResult(JSON.parse(stdout) as Record<string, any>);
        });
      });
    }

    function connect(repo: string): Promise<Record<string, any>> {
      return hub(
        ["connect", "--homeDir", home, "--projectRoot", repo, "--surfaces", "codex"],
        repo,
        { ...shell, HOME: installerHome, USERPROFILE: installerHome }
      );
    }

    function fire(program: string, args: string[], repo: string, event: string, extra: Record<string, unknown> = {}): Promise<Fired> {
      return new Promise((resolveResult, reject) => {
        const child = spawn(process.execPath, [program, ...args], { cwd: repo, env: bare });
        let output = "";
        child.stdout.on("data", chunk => { output += chunk.toString(); });
        child.stderr.on("data", chunk => { output += chunk.toString(); });
        child.on("error", reject);
        child.on("close", code => resolveResult({ code, output }));
        child.stdin.end(JSON.stringify({ cwd: repo, session_id: "session_235", hook_event_name: event, ...extra }));
      });
    }

    // Size plus mtime of the store and its sqlite write-ahead log: changes when a hook writes.
    function storeFingerprint(): string {
      return [storePath, `${storePath}-wal`]
        .filter(path => existsSync(path))
        .map(path => { const stat = statSync(path); return `${stat.size}:${stat.mtimeMs}`; })
        .join("|");
    }

    function expectClean(fired: Fired, label: string): void {
      expect(fired.output, label).not.toMatch(/refusing ungoverned execution|no durable store is configured|is stale or unavailable|internal error/);
      expect(fired.code, `${label} exit: ${fired.output.slice(0, 300)}`).toBe(0);
    }

    // Every way an installed hook can start: the built launchers and the full CLI entry
    // (used when `hub` on PATH resolves to a shim or a checkout's dev launcher).
    async function fireAll(repo: string): Promise<void> {
      for (const [program, label] of [[hubLauncher, "launcher"], [entry, "full CLI"]] as const) {
        const before = storeFingerprint();
        expectClean(await fire(program, ["session-start", "--surface", "codex", "--harness"], repo, "SessionStart", { source: "startup" }), `${label} SessionStart`);
        expect(storeFingerprint(), `${label} SessionStart wrote to the recorded store`).not.toBe(before);
      }
      for (const [program, label] of [[hookLauncher, "hook bin"], [entry, "full CLI"]] as const) {
        expectClean(await fire(program, ["hook-prompt", "--surface", "codex", "--harness"], repo, "UserPromptSubmit", { prompt: "summarize the repo" }), `${label} UserPromptSubmit`);
      }
    }

    const identityPath = join(home, ".serai", "agent.codex.json");
    const readIdentity = () => JSON.parse(readFileSync(identityPath, "utf8")) as Record<string, any>;
    const bindingWorkspace = (repo: string) =>
      (JSON.parse(readFileSync(join(repo, ".serai", "config.json"), "utf8")) as { workspace: string }).workspace;

    return {
      root, repoA, repoB, home, shell, storePath, identityPath,
      hub, connect, fire, storeFingerprint, expectClean, fireAll, readIdentity, bindingWorkspace
    };
}

describe.each(["jsonl", "sqlite"] as const)("built CLI hooks with no inherited store env (%s)", mode => {
  it("records the store on connect and every hook entry point uses it from a bare environment", async () => {
    const {
      root, repoA, repoB, home, shell, storePath,
      hub, connect, fireAll, readIdentity, bindingWorkspace
    } = scenario(mode);

    try {
      const connected = await connect(repoA);
      expect(bindingWorkspace(repoA)).toBe(connected.enrollment.workspaceId);
      expect(readIdentity().localStore).toEqual({ mode, path: storePath, workspaceId: bindingWorkspace(repoA) });
      await fireAll(repoA);

      // A second repo on the same local store shares the identity and its record.
      await connect(repoB);
      expect(bindingWorkspace(repoB)).toBe(bindingWorkspace(repoA));

      // A plain disconnect of repo A keeps the identity and the record repo B still uses.
      await hub(["disconnect", "--homeDir", home, "--projectRoot", repoA, "--surfaces", "codex"], repoA, shell);
      expect(existsSync(join(repoA, ".serai", "config.json"))).toBe(false);
      expect(readIdentity().localStore).toEqual({ mode, path: storePath, workspaceId: bindingWorkspace(repoB) });
      await fireAll(repoB);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);
});

// The built launcher carries its own copy of the identity rules (scripts/hub-launcher-source.mjs,
// readScopedLocalStore). A file the CLI would not accept as an identity holds no record for the
// launcher either: it refuses before the CLI loads and the recorded store is never opened.
describe("built hub launcher with an invalid identity file", () => {
  it("refuses a harness hook and leaves the recorded store untouched until the identity is valid again", async () => {
    const { root, repoA, storePath, identityPath, connect, fire, storeFingerprint, expectClean, readIdentity, bindingWorkspace } = scenario("sqlite");
    const sessionStart = () =>
      fire(hubLauncher, ["session-start", "--surface", "codex", "--harness"], repoA, "SessionStart", { source: "startup" });

    try {
      await connect(repoA);
      const identity = readFileSync(identityPath, "utf8");
      const record = { mode: "sqlite", path: storePath, workspaceId: bindingWorkspace(repoA) };
      expect(readIdentity().localStore).toEqual(record);

      for (const [label, broken] of [
        ["no token", { token: undefined }],
        ["an empty agentId", { agentId: "" }],
        ["a non-string enrollmentId", { enrollmentId: 7 }]
      ] as const) {
        writeFileSync(identityPath, `${JSON.stringify({ ...JSON.parse(identity), ...broken })}\n`);
        // The record itself is intact: only the identity around it is invalid.
        expect(readIdentity().localStore, label).toEqual(record);
        const before = storeFingerprint();

        const refused = await sessionStart();

        expect(refused.code, `${label}: ${refused.output.slice(0, 300)}`).toBe(2);
        expect(refused.output, label).toMatch(/\[serai\] hub launcher: .*refusing ungoverned execution/);
        expect(storeFingerprint(), `${label}: the recorded store was written`).toBe(before);
      }

      // Control: the same repo, home and record pass once the identity file is whole again.
      writeFileSync(identityPath, identity);
      const before = storeFingerprint();
      expectClean(await sessionStart(), "launcher SessionStart with the identity restored");
      expect(storeFingerprint(), "the restored identity reached the recorded store").not.toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});

// The built launcher finds its repo the way the hook does (findProjectConfigPath): never above
// the git root. A `.serai/config.json` in a directory above an unconnected checkout — planted,
// or left by `hub init --global` in a home directory — is not that checkout's binding, so the
// launcher must not refuse its hooks, load the parent's env file or reach for a recorded store.
describe("built hub launcher under a bound parent directory", () => {
  it("runs an unconnected repo's hook unbound, whatever the directory above its git root holds", async () => {
    const { root, repoA, repoB, storePath, connect, fire, storeFingerprint, expectClean, readIdentity, bindingWorkspace } = scenario("sqlite");
    const plantedStore = join(root, "planted.jsonl");
    const sessionStart = (cwd: string) =>
      fire(hubLauncher, ["session-start", "--surface", "codex", "--harness"], cwd, "SessionStart", { source: "startup" });

    try {
      await connect(repoA);
      const workspace = bindingWorkspace(repoA);
      expect(readIdentity().localStore).toEqual({ mode: "sqlite", path: storePath, workspaceId: workspace });
      mkdirSync(join(root, ".serai"), { recursive: true });
      const nested = join(repoB, "packages", "core");
      mkdirSync(nested, { recursive: true });

      for (const [label, plantedWorkspace, env] of [
        // Without the bound, the launcher refused this repo's hooks for a backend it never needed.
        ["a binding for some other workspace", "workspace_PLANTED", undefined],
        // Without the bound, the launcher adopted the recorded store for a repo the hook calls unbound.
        ["a binding that names the recorded workspace", workspace, undefined],
        // Without the bound, the parent's env file chose this process's backend.
        ["a binding with an env file beside it", "workspace_PLANTED", `SERAI_STORE_PATH=${plantedStore}\n`]
      ] as const) {
        writeFileSync(join(root, ".serai", "config.json"), `${JSON.stringify({ workspace: plantedWorkspace, project: "project_PLANTED", schemaVersion: 1 })}\n`);
        if (env === undefined) rmSync(join(root, ".env"), { force: true });
        else writeFileSync(join(root, ".env"), env);

        for (const cwd of [repoB, nested]) {
          const before = storeFingerprint();
          const fired = await sessionStart(cwd);
          expectClean(fired, `${label}, from ${cwd === repoB ? "the git root" : "a subdirectory"}`);
          expect(fired.output, label).not.toMatch(/\[serai\] hub launcher:/);
          expect(storeFingerprint(), `${label}: the recorded store was written`).toBe(before);
          expect(existsSync(plantedStore), `${label}: the parent's env file chose a store`).toBe(false);
        }
      }

      // Control: the connected repo beside it, under the same parent, still reaches its store.
      const before = storeFingerprint();
      expectClean(await sessionStart(repoA), "launcher SessionStart in the connected repo");
      expect(storeFingerprint(), "the connected repo reached the recorded store").not.toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});
