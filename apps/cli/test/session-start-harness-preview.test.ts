import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { CANONICAL_HOOKS } from "../src/harness-canonical.js";
import { HARNESS_PREVIEW_OUT_ENV } from "../src/harness-preview.js";
import { offeredReposPath, UNBOUND_REPO_SESSION_START_OFFER } from "../src/offered-repos.js";
import { harnessSessionStartUpdate, hermesPendingOutboxSummary, renderSessionStartHousekeepingPointer } from "../src/harness-session-start.js";
import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { cliNodeArgs } from "./cli-launch.js";
import { fileURLToPath } from "node:url";

// HUBREV-P1 F1: `session-start --harness --harnessPreview` is the installed SessionStart hook with
// every write removed. Each case spawns the real CLI against a file-backed demo store, so the proof
// covers the whole process (dispatch, auth, handler, adapter), not one function.
useSpawnSuiteTimeouts();

const workspaceRoot = resolve(import.meta.dirname, "../../..");
const cliEntry = resolve(workspaceRoot, "apps", "cli", "src", "index.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));
const sourceTsconfig = resolve(workspaceRoot, "apps", "cli", "tsconfig.source.json");
const WORKSPACE = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

interface Fixture {
  home: string;
  workdir: string;
  storePath: string;
}

/** A bound git repo, an empty scratch home, and a JSONL store path that does not exist yet. */
function fixture(): Fixture {
  const home = tempDir("serai-preview-home-");
  const workdir = tempDir("serai-preview-work-");
  mkdirSync(join(workdir, ".serai"), { recursive: true });
  writeFileSync(join(workdir, ".serai", "config.json"), `${JSON.stringify({ workspace: WORKSPACE, project: PROJECT, schemaVersion: 1 }, null, 2)}\n`);
  spawnSync("git", ["init", "--quiet"], { cwd: workdir, stdio: "ignore" });
  const storePath = join(tempDir("serai-preview-store-"), "store.jsonl");
  return { home, workdir, storePath };
}

/**
 * Every file under `root` with its content hash. A preview that writes anything, anywhere in the
 * home or the repo (a cache, a mirror, a harness install, a housekeeping record), changes this map.
 */
function treeDigest(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const stats = statSync(full);
      if (stats.isDirectory()) {
        out[`${relative(root, full)}/`] = "dir";
        walk(full);
      } else {
        out[relative(root, full)] = createHash("sha256").update(readFileSync(full)).digest("hex");
      }
    }
  };
  walk(root);
  return out;
}

function storeDigest(storePath: string): string {
  return existsSync(storePath) ? createHash("sha256").update(readFileSync(storePath)).digest("hex") : "absent";
}

function childEnv(fx: Fixture, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return {
    ...parentEnv,
    HOME: fx.home,
    USERPROFILE: fx.home,
    NO_COLOR: "1",
    SERAI_AUTH_MODE: "local",
    SERAI_RUNTIME_MODE: "demo",
    SERAI_STORE_PATH: fx.storePath,
    SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO: "1",
    SERAI_BENCH_TRACE: "1",
    SUPABASE_URL: "",
    NEXT_PUBLIC_SUPABASE_URL: "",
    SUPABASE_SERVICE_ROLE_KEY: "",
    CLAUDECODE: "",
    CLAUDE_CODE_ENTRYPOINT: "",
    TSX_TSCONFIG_PATH: sourceTsconfig,
    ...extra
  };
}

function codexSessionStartCommand(): string[] {
  const command = CANONICAL_HOOKS.codex?.find((hook) => hook.event === "SessionStart")?.command;
  if (!command) throw new Error("codex has no canonical SessionStart hook");
  return command.split(/\s+/).filter(Boolean);
}

interface HookRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runSessionStartHook(fx: Fixture, input: { preview: boolean; env?: NodeJS.ProcessEnv; sessionId: string }): Promise<HookRun> {
  const args = [
    ...codexSessionStartCommand(),
    ...(input.preview ? ["--harnessPreview"] : []),
    "--workspace", WORKSPACE,
    "--project", PROJECT,
    "--actor", ACTOR,
    "--homeDir", fx.home,
    "--task", "Resolve the quartz lighthouse recovery procedure.",
    "--intent", "preview read-only proof"
  ];
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, cliNodeArgs(args, [tsxCli, cliEntry]), { cwd: fx.workdir, env: childEnv(fx, input.env), stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`session-start hook timed out: ${stderr.slice(0, 2000)}`));
    }, SPAWN_CHILD_WATCHDOG_MS);
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => { clearTimeout(timer); resolveRun({ code, stdout, stderr }); });
    child.stdin.end(JSON.stringify({ hook_event_name: "SessionStart", session_id: input.sessionId, cwd: fx.workdir, source: "startup" }));
  });
}

function additionalContext(run: HookRun): string {
  expect(run.code, run.stderr.slice(0, 2000)).toBe(0);
  const envelope = JSON.parse(run.stdout) as { hookSpecificOutput?: { hookEventName?: string; additionalContext?: unknown } };
  expect(envelope.hookSpecificOutput?.hookEventName).toBe("SessionStart");
  const context = envelope.hookSpecificOutput?.additionalContext;
  if (typeof context !== "string") throw new Error(`hook envelope carried no additionalContext: ${run.stdout.slice(0, 500)}`);
  return context;
}

/**
 * The adapter's housekeeping pointer for this home (HUBREV-P4): the one line its detect-only
 * self-update verdict earns, computed exactly as the preview computes it.
 */
function detectOnlyPointer(fx: Fixture): string | undefined {
  const previous = process.env.SERAI_HARNESS_AUTOUPDATE;
  process.env.SERAI_HARNESS_AUTOUPDATE = "0";
  try {
    return renderSessionStartHousekeepingPointer(harnessSessionStartUpdate(fx.home, fx.workdir, "codex", undefined).attention, {
      hermesOutboxAlarm: hermesPendingOutboxSummary(fx.home) !== undefined
    });
  } finally {
    if (previous === undefined) delete process.env.SERAI_HARNESS_AUTOUPDATE;
    else process.env.SERAI_HARNESS_AUTOUPDATE = previous;
  }
}

describe("hub session-start --harness --harnessPreview (HUBREV-P1 F1)", () => {
  it("writes nothing to the store, the home, or the repo, and renders the same bytes twice", async () => {
    const fx = fixture();
    const before = { store: storeDigest(fx.storePath), home: treeDigest(fx.home), workdir: treeDigest(fx.workdir) };

    // Auto-update is left ON (the default): the preview must still never install into the home.
    const first = additionalContext(await runSessionStartHook(fx, { preview: true, sessionId: "preview-proof:r0" }));
    const second = additionalContext(await runSessionStartHook(fx, { preview: true, sessionId: "preview-proof:r1" }));

    expect(first.length).toBeGreaterThan(0);
    expect(storeDigest(fx.storePath)).toBe(before.store);
    expect(treeDigest(fx.home)).toEqual(before.home);
    expect(treeDigest(fx.workdir)).toEqual(before.workdir);
    // No skill view mark, exposure, or adoption row from the first run can reach the second.
    expect(second).toBe(first);
  });

  it("renders exactly what the installed hook injects, and only the installed hook writes", async () => {
    // Positive control for the digest checks above: the same command without the flag writes.
    const fx = fixture();
    const preview = additionalContext(await runSessionStartHook(fx, { preview: true, sessionId: "preview-control:r0" }));
    expect(storeDigest(fx.storePath)).toBe("absent");

    const installed = additionalContext(await runSessionStartHook(fx, {
      preview: false,
      sessionId: "preview-control:r0",
      env: { SERAI_HARNESS_AUTOUPDATE: "0" }
    }));

    expect(installed).toBe(preview);
    expect(storeDigest(fx.storePath)).not.toBe("absent");
    const events = readFileSync(fx.storePath, "utf8");
    expect(events).toContain("SessionStart");
  });

  it("writes the handler result to SERAI_HARNESS_PREVIEW_OUT, and the envelope is that render plus the adapter's housekeeping pointer", async () => {
    const fx = fixture();
    const outPath = join(tempDir("serai-preview-out-"), "result.json");
    const run = await runSessionStartHook(fx, { preview: true, sessionId: "preview-sidecar:r0", env: { [HARNESS_PREVIEW_OUT_ENV]: outPath } });
    const injected = additionalContext(run);

    const result = JSON.parse(readFileSync(outPath, "utf8")) as {
      sessionStart?: { harnessAdditionalContext?: unknown; contextSnapshotId?: unknown; readRecipe?: unknown };
      frame?: { retrieval?: { items?: unknown[] } };
    };
    const handlerContext = result.sessionStart?.harnessAdditionalContext;
    expect(typeof handlerContext).toBe("string");
    expect(typeof result.sessionStart?.contextSnapshotId).toBe("string");
    expect(result.sessionStart?.readRecipe).toEqual({ status: "unavailable", reason: "harness-preview" });
    expect(Array.isArray(result.frame?.retrieval?.items)).toBe(true);

    // The scratch home has no Serai harness installed, so the adapter's detect-only verdict is
    // "stale", which earns exactly one pointer line (HUBREV-P4), never the full self-update report.
    const pointer = detectOnlyPointer(fx);
    expect(pointer).toBe("Serai harness is stale (auto-update is off) — run `hub doctor`.");
    expect(injected).toBe([handlerContext, pointer].join("\n\n"));
    expect(injected).not.toMatch(/Serai harness is stale vs this CLI's/);
  });

  it("does not consume the one-time connect offer in an unbound repo; the installed hook does", async () => {
    const fx = fixture();
    rmSync(join(fx.workdir, ".serai"), { recursive: true, force: true });
    const before = { store: storeDigest(fx.storePath), home: treeDigest(fx.home), workdir: treeDigest(fx.workdir) };

    const first = additionalContext(await runSessionStartHook(fx, { preview: true, sessionId: "preview-unbound:r0" }));
    const second = additionalContext(await runSessionStartHook(fx, { preview: true, sessionId: "preview-unbound:r1" }));
    expect(first).toBe(UNBOUND_REPO_SESSION_START_OFFER);
    expect(second).toBe(first);
    expect(storeDigest(fx.storePath)).toBe(before.store);
    expect(treeDigest(fx.home)).toEqual(before.home);
    expect(treeDigest(fx.workdir)).toEqual(before.workdir);

    // Positive control: the installed hook makes the offer once and records it.
    const installed = additionalContext(await runSessionStartHook(fx, { preview: false, sessionId: "preview-unbound:r2", env: { SERAI_HARNESS_AUTOUPDATE: "0" } }));
    expect(installed).toBe(UNBOUND_REPO_SESSION_START_OFFER);
    expect(existsSync(offeredReposPath(fx.home))).toBe(true);
  });

  it("fails loudly when the requested result file cannot be written", async () => {
    const fx = fixture();
    const outPath = join(tempDir("serai-preview-out-"), "missing-dir", "result.json");
    const run = await runSessionStartHook(fx, { preview: true, sessionId: "preview-sidecar:bad", env: { [HARNESS_PREVIEW_OUT_ENV]: outPath } });

    expect(run.code).not.toBe(0);
    expect(run.stdout).not.toContain("hookSpecificOutput");
    expect(existsSync(outPath)).toBe(false);
  });
});
