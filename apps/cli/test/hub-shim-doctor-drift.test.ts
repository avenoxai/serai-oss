import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { classifyHubShimRepoRoot, ensureLocalHubShims } from "../src/hub-shim.js";
import { cliNodeArgs } from "./cli-launch.js";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");
const cliEntry = resolve(cliRoot, "src/index.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));

const FLEET_REPO_ROOT = "/Users/tester/vegrun/.serai/cache/fleets/demo-group/worktrees/lane-1";

/**
 * A PATH that can still launch the CLI (tsx's `#!/usr/bin/env node` shebang needs node) but
 * carries no `~/.local/bin`, so the fixture shim is installed and unreachable at once. Each
 * test using it asserts `resolvable === false` first, so a host that does ship a `hub` in
 * one of these directories fails loudly instead of asserting nothing.
 */
const PATH_WITHOUT_LOCAL_BIN = [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter);

interface RunResult { stdout: string; stderr: string; code: number | null }

function runHub(args: string[], env: Record<string, string>): Promise<RunResult> {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return new Promise((resolveResult, reject) => {
    const child = spawn(process.execPath, cliNodeArgs(args, [tsxCli, cliEntry]), {
      cwd: workspaceRoot,
      env: {
        ...parentEnv,
        NO_COLOR: "1",
        SERAI_RUNTIME_MODE: "demo",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        SERAI_CONTEXT_CACHE_PATH: "off",
        SERAI_ENFORCEMENT: "",
        SERAI_DOCTOR_PROCESS_TABLE: "[]",
        CLAUDECODE: "",
        CLAUDE_CODE_ENTRYPOINT: "",
        // A fleet lane running this suite would otherwise leak its own scope/surface
        // markers into the spawned doctor. The invocation resolver is what this file
        // asserts on, so the SERAI_HUB_INVOCATION / SERAI_HUB_HOOK_INVOCATION overrides are
        // cleared rather than merely left alone: they take priority over every other branch
        // of the resolver (hub-invocation.ts), so an ambient `SERAI_HUB_INVOCATION=hub`
        // would hand doctor the bare token and route the repair straight back through the
        // drifted shim — the exact failure this file exists to catch. The point is that
        // doctor must resolve away from a drifted `hub` on PATH by itself.
        SERAI_HUB_INVOCATION: "",
        SERAI_HUB_HOOK_INVOCATION: "",
        SERAI_INVOKING_SURFACE: "",
        SERAI_MCP_SURFACE: "",
        SERAI_TASK_ID: "",
        SERAI_FLEET_MANIFEST: "",
        SERAI_LANE_ROLE: "",
        ...env
      }
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", (code) => resolveResult({ stdout, stderr, code }));
    child.stdin.end("");
  });
}

/**
 * A repoRoot that classifies as a real primary checkout. `mkdtempSync(tmpdir())` cannot
 * serve: the classifier denies `/tmp` and `/var/folders`, and every in-repo path is denied
 * too when this suite runs from a fleet-lane worktree. `/var/tmp` cannot serve either — it
 * is world-writable with the sticky bit, so a fixed name there is a predictable path
 * another uid can already own. The operator's own cache directory is user-owned and
 * persistent, and this run's base under it is a per-run `mkdtemp` so two suites can never
 * collide on a name.
 */
const FIXTURE_CACHE_PARENT = join(
  process.platform === "darwin" ? join(homedir(), "Library", "Caches") : join(homedir(), ".cache"),
  "serai-hub-shim-tests"
);

function createPersistentFixtureBase(): string {
  mkdirSync(FIXTURE_CACHE_PARENT, { recursive: true, mode: 0o700 });
  return mkdtempSync(join(FIXTURE_CACHE_PARENT, "doctor-"));
}

const PERSISTENT_FIXTURE_BASE = createPersistentFixtureBase();

function makePersistentFixtureRoot(): string {
  const root = mkdtempSync(join(PERSISTENT_FIXTURE_BASE, "primary-"));
  expect(classifyHubShimRepoRoot(root)).toBe("persistent");
  return root;
}

afterAll(() => {
  rmSync(PERSISTENT_FIXTURE_BASE, { recursive: true, force: true });
  try {
    rmdirSync(FIXTURE_CACHE_PARENT);
  } catch {
    // Still in use by a parallel run, or never created.
  }
});

/**
 * Every fix doctor emits must be a command the shim write guard would accept: no absolute
 * path in it may live in a transient checkout. Asserted by classifying the tokens instead
 * of by checking that the string is not `hub ...`, because BOTH failure shapes matter —
 * a fix routed through the drifted shim, and a fix rooted in the drifted checkout itself.
 */
function expectExecutableFix(fix: string | undefined, forbiddenRepoRoot: string): void {
  expect(fix).toContain(" connect --surfaces claude-code");
  expect(fix).not.toContain(forbiddenRepoRoot);
  for (const raw of (fix ?? "").split(" ")) {
    const token = raw.replace(/^'|'$/g, "");
    if (!token.startsWith("/")) continue;
    expect(classifyHubShimRepoRoot(token), `fix names a non-persistent path: ${token}`).toBe("persistent");
  }
}

interface DoctorPayload {
  cliCommand?: {
    hub?: { installed?: boolean; resolvable?: boolean; shim?: { managed?: boolean; repoRootClass?: string; drifted?: boolean } };
    hubHook?: { shim?: { drifted?: boolean } };
    remediation?: string[];
  };
  surfaces?: { surface: string; fix?: string }[];
}

describe("hub doctor and a drifted machine-wide shim", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const path of tempDirs.splice(0)) rmSync(path, { recursive: true, force: true });
  });

  function homeWithShim(repoRoot: string, transient: boolean): { home: string; localBin: string } {
    const home = mkdtempSync(join(tmpdir(), "serai-shim-drift-home-"));
    tempDirs.push(home);
    mkdirSync(join(home, ".claude"), { recursive: true });
    ensureLocalHubShims(home, repoRoot, transient ? { allowTransientPaths: true } : {});
    return { home, localBin: join(home, ".local", "bin") };
  }

  it("reports drift by class and keeps its own fix commands off the drifted shim", async () => {
    // The pre-guard machine state DB31-7 recorded: ~/.local/bin/hub is installed, on PATH,
    // and executable, but its baked REPO_ROOT names a fleet lane. Doctor used to call that
    // healthy and then hand back `hub ...` repair commands routed through it.
    const { home, localBin } = homeWithShim(FLEET_REPO_ROOT, true);

    const result = await runHub(
      ["doctor", "--homeDir", home, "--surfaces", "claude-code", "--json"],
      { HOME: home, PATH: `${localBin}${delimiter}${process.env.PATH ?? ""}` }
    );
    expect(result.code, result.stderr).toBe(0);
    const payload = JSON.parse(result.stdout) as DoctorPayload;

    expect(payload.cliCommand?.hub?.installed).toBe(true);
    expect(payload.cliCommand?.hub?.resolvable).toBe(true);
    expect(payload.cliCommand?.hub?.shim).toEqual({
      managed: true,
      repoRootClass: "fleet-cache",
      drifted: true
    });
    expect(payload.cliCommand?.hubHook?.shim?.drifted).toBe(true);
    expect(payload.cliCommand?.remediation?.join("\n"))
      .toContain("Managed hub shim points at a fleet lane worktree");

    const claudeCode = payload.surfaces?.find((surface) => surface.surface === "claude-code");
    // The load-bearing assertion: the repair must neither be dispatched through the shim
    // doctor just declared broken, nor be rooted in a checkout the write guard refuses.
    // FLEET_REPO_ROOT has no derivable primary, so `hub ...` survives whenever doctor is
    // itself running from a transient checkout — and only then.
    expectExecutableFix(claudeCode?.fix, FLEET_REPO_ROOT);
    if (claudeCode?.fix?.startsWith("hub ")) {
      expect(classifyHubShimRepoRoot(workspaceRoot)).not.toBe("persistent");
    }
  });

  it("never emits a bare hub fix while the drifted shim is not on PATH at all", async () => {
    // Drifted AND unresolvable AND no derivable primary: the narrowest corner, and the one
    // where hardcoding `hub ...` is worst — `hub` is not a command here, so the emitted fix
    // is a command-not-found carrying no information at all. The prefix ladder has to be
    // reached in that case, exactly as it is when nothing is drifted.
    const { home, localBin } = homeWithShim(FLEET_REPO_ROOT, true);

    const result = await runHub(
      ["doctor", "--homeDir", home, "--surfaces", "claude-code", "--json"],
      { HOME: home, PATH: PATH_WITHOUT_LOCAL_BIN }
    );
    expect(result.code, result.stderr).toBe(0);
    const payload = JSON.parse(result.stdout) as DoctorPayload;

    // Premise of the case: installed, drifted, and unreachable through PATH.
    expect(payload.cliCommand?.hub?.installed).toBe(true);
    expect(payload.cliCommand?.hub?.resolvable).toBe(false);
    expect(payload.cliCommand?.hub?.shim?.drifted).toBe(true);

    const claudeCode = payload.surfaces?.find((surface) => surface.surface === "claude-code");
    expect(claudeCode?.fix).toContain(" connect --surfaces claude-code");
    expect(claudeCode?.fix?.startsWith("hub ")).toBe(false);
    if (classifyHubShimRepoRoot(workspaceRoot) === "persistent") {
      // Doctor's own checkout can repair, so the ladder is never reached; the fix is still
      // an absolute invocation rather than the bare token.
      expect(claudeCode?.fix?.startsWith("/")).toBe(true);
    } else {
      // The ladder's own answer: the installed file, which at least exists and reports why.
      expect(claudeCode?.fix).toBe(`${join(localBin, "hub")} connect --surfaces claude-code`);
    }
  });

  it("resolves the fix invocation itself instead of inheriting SERAI_HUB_INVOCATION", async () => {
    // The whole file rests on the spawned doctor resolving its own invocation. That
    // override wins over every other branch of the resolver, so a lane, hook, or shell that
    // exports it would silently supply the answer these tests claim to be asserting — with
    // `hub` as the exported value, the repair goes straight back through the drifted shim.
    // Proven on the no-shim ladder rung, where the resolver's result IS the emitted fix.
    const home = mkdtempSync(join(tmpdir(), "serai-shim-noshim-home-"));
    tempDirs.push(home);
    mkdirSync(join(home, ".claude"), { recursive: true });
    const previous = process.env.SERAI_HUB_INVOCATION;
    process.env.SERAI_HUB_INVOCATION = "poisoned-invocation";
    let result: RunResult;
    try {
      result = await runHub(
        ["doctor", "--homeDir", home, "--surfaces", "claude-code", "--json"],
        { HOME: home, PATH: PATH_WITHOUT_LOCAL_BIN }
      );
    } finally {
      if (previous === undefined) delete process.env.SERAI_HUB_INVOCATION;
      else process.env.SERAI_HUB_INVOCATION = previous;
    }
    expect(result.code, result.stderr).toBe(0);
    const payload = JSON.parse(result.stdout) as DoctorPayload;

    // Premise: nothing is installed, so the fix comes from the resolver's last rung.
    expect(payload.cliCommand?.hub?.installed).toBe(false);
    expect(payload.cliCommand?.hub?.resolvable).toBe(false);

    const claudeCode = payload.surfaces?.find((surface) => surface.surface === "claude-code");
    expect(claudeCode?.fix).toContain(" connect --surfaces claude-code");
    expect(claudeCode?.fix).not.toContain("poisoned-invocation");
    // What the resolver actually produced: an absolute launcher, not a bare token.
    expect(claudeCode?.fix?.startsWith("/")).toBe(true);
  });

  it("routes its fixes through the checkout the drifted lane was cut from", async () => {
    // Doctor reached THROUGH a drifted shim runs from the lane, so neither `hub ...` nor its
    // own path can repair anything. The lane's primary checkout can, and doctor knows it from
    // the baked REPO_ROOT.
    const primary = makePersistentFixtureRoot();
    tempDirs.push(primary);
    const lane = join(primary, ".serai", "cache", "fleets", "demo-group", "worktrees", "lane-1");
    mkdirSync(lane, { recursive: true });
    mkdirSync(join(primary, "apps", "cli", "bin"), { recursive: true });
    writeFileSync(join(primary, "apps", "cli", "bin", "dev-hook.mjs"), "// fixture launcher\n");
    const { home, localBin } = homeWithShim(lane, true);

    const result = await runHub(
      ["doctor", "--homeDir", home, "--surfaces", "claude-code", "--json"],
      { HOME: home, PATH: `${localBin}${delimiter}${process.env.PATH ?? ""}` }
    );
    expect(result.code, result.stderr).toBe(0);
    const payload = JSON.parse(result.stdout) as DoctorPayload;

    expect(payload.cliCommand?.hub?.shim?.repoRootClass).toBe("fleet-cache");
    const claudeCode = payload.surfaces?.find((surface) => surface.surface === "claude-code");
    expectExecutableFix(claudeCode?.fix, lane);
    // A persistent checkout is now derivable, so the fixes must be executable commands.
    expect(claudeCode?.fix?.startsWith("hub ")).toBe(false);
    if (classifyHubShimRepoRoot(workspaceRoot) !== "persistent") {
      expect(claudeCode?.fix).toContain(join(primary, "apps", "cli", "bin", "dev-hook.mjs"));
    }
    expect(payload.cliCommand?.remediation?.join("\n"))
      .toContain(`${join(primary, "apps", "cli", "bin", "dev-hook.mjs")} connect`);
  });

  it("routes fix commands through hub again once the shim points at a persistent checkout", async () => {
    const repoRoot = makePersistentFixtureRoot();
    tempDirs.push(repoRoot);
    const { home, localBin } = homeWithShim(repoRoot, false);

    const result = await runHub(
      ["doctor", "--homeDir", home, "--surfaces", "claude-code", "--json"],
      { HOME: home, PATH: `${localBin}${delimiter}${process.env.PATH ?? ""}` }
    );
    expect(result.code, result.stderr).toBe(0);
    const payload = JSON.parse(result.stdout) as DoctorPayload;

    expect(payload.cliCommand?.hub?.shim).toEqual({
      managed: true,
      repoRootClass: "persistent",
      drifted: false
    });
    expect(payload.cliCommand?.remediation?.join("\n") ?? "")
      .not.toContain("Managed hub shim points at");
    expect(payload.surfaces?.find((surface) => surface.surface === "claude-code")?.fix)
      .toBe("hub connect --surfaces claude-code");
  });

  it("names the drift class in the human readout instead of calling the CLI ok", async () => {
    const { home, localBin } = homeWithShim(FLEET_REPO_ROOT, true);

    const result = await runHub(
      ["doctor", "--homeDir", home, "--surfaces", "claude-code"],
      { HOME: home, PATH: `${localBin}${delimiter}${process.env.PATH ?? ""}` }
    );
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("CLI command:");
    // Drift is the verdict, not a suffix on "ok": an operator scanning the readout reads the
    // first word, and a CLI whose every call lands in the wrong checkout is not ok.
    expect(result.stdout).toContain(`hub: drifted (${join(localBin, "hub")}) — points at fleet-cache`);
    expect(result.stdout).not.toContain(`hub: ok (${join(localBin, "hub")})`);
    expect(result.stdout).toContain("Managed hub shim points at a fleet lane worktree");
    // The lane path itself is never printed — the class is the reportable fact.
    expect(result.stdout).not.toContain(FLEET_REPO_ROOT);
  });
});
