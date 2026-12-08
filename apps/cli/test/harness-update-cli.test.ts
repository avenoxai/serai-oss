import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stableHookShape } from "../src/harness-canonical.js";
import { loadInstalled, writeInstalled } from "../src/harness-state.js";
import { parseSkillMarkdown, skillCanonicalBody } from "@serai/core";
import { HERMETIC_DOCTOR_SPAWN_ENV } from "./helpers/doctor-hermetic-env.js";
import { cliNodeArgs } from "./cli-launch.js";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");
const cliEntry = resolve(cliRoot, "src/index.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));

interface RunResult { stdout: string; stderr: string; code: number | null }

function sha256Text(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function run(args: string[], env: Record<string, string>, stdin = "", built = false): Promise<RunResult> {
  const { FORCE_COLOR: _fc, ...parentEnv } = process.env;
  return new Promise((resolveResult, reject) => {
    const child = spawn(process.execPath, built ? [join(cliRoot, "dist/index.js"), ...args] : cliNodeArgs(args, [tsxCli, cliEntry]), {
      cwd: workspaceRoot,
      // Lane markers are neutralized so a fleet lane running this suite doesn't flip
      // the spawned CLI's repo-doc suppression; the lane-context test sets them back.
      // The surface carriers go with them: a codex lane shell declares
      // SERAI_INVOKING_SURFACE and a wired MCP client declares SERAI_MCP_SURFACE, either
      // of which would scope the bare `doctor`/`update` verbs below to the ambient
      // surface instead of the CLI default. Cases that want a surface pass `--surface`
      // (or `--surfaces`) explicitly, so nothing here depends on inheritance.
      // HERMETIC_DOCTOR_SPAWN_ENV holds the rest of the host still for the `doctor` spawns: an
      // empty process table (no operator MCP server reaches the census) and blank session markers.
      env: { ...parentEnv, ...HERMETIC_DOCTOR_SPAWN_ENV, NO_COLOR: "1", SERAI_RUNTIME_MODE: "demo", SUPABASE_URL: "", NEXT_PUBLIC_SUPABASE_URL: "", SUPABASE_SERVICE_ROLE_KEY: "", SERAI_CONTEXT_CACHE_PATH: "off", SERAI_ENFORCEMENT: "", CLAUDECODE: "", CLAUDE_CODE_ENTRYPOINT: "", SERAI_INVOKING_SURFACE: "", SERAI_MCP_SURFACE: "", SERAI_TASK_ID: "", SERAI_FLEET_MANIFEST: "", SERAI_LANE_ROLE: "", ...env }
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", (c: Buffer) => { stdout += c.toString(); });
    child.stderr.on("data", (c: Buffer) => { stderr += c.toString(); });
    child.on("error", reject);
    child.on("close", (code) => resolveResult({ stdout, stderr, code }));
    // Close stdin so stream-reading hooks (session-start --harness / hook-start --harness) don't block.
    child.stdin.end(stdin);
  });
}

// End-to-end through the spawned CLI: connect -> harness-version -> doctor (current)
// -> drift -> doctor (stale) -> update -> doctor (current again).
describe("hub harness self-update (end-to-end CLI)", () => {
  let home: string;
  let projectRoot: string;
  let storeDir: string;
  let storePath: string;
  let env: Record<string, string>;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "serai-hsu-home-"));
    projectRoot = mkdtempSync(join(tmpdir(), "serai-hsu-proj-"));
    mkdirSync(join(projectRoot, ".git"), { recursive: true });
    storeDir = mkdtempSync(join(tmpdir(), "serai-hsu-store-"));
    storePath = join(storeDir, "store.jsonl");
    const binDir = join(home, "bin");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, "hub"), "#!/bin/sh\nexit 0\n", "utf8");
    writeFileSync(join(binDir, "hub-hook"), "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(join(binDir, "hub"), 0o755);
    chmodSync(join(binDir, "hub-hook"), 0o755);
    env = {
      // Every spawn resolves `~` to this per-test fixture home — the same directory the
      // CLI is told to install into via `--homeDir`. Verbs invoked without that flag
      // (harness-version) would otherwise read the operator's real `~/.serai`, where a
      // divergent legacy enrollment prints a warning and couples the empty-stderr
      // assertion below to machine state.
      HOME: home,
      USERPROFILE: home,
      SERAI_STORE_PATH: storePath,
      SERAI_HUB_INVOCATION: "hub",
      SERAI_HUB_HOOK_INVOCATION: "hub-hook",
      PATH: `${binDir}:${process.env.PATH ?? ""}`
    };
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(projectRoot, { recursive: true, force: true });
    rmSync(storeDir, { recursive: true, force: true });
  });

  function subSkill(): string {
    return join(home, ".claude", "skills", "serai-memory", "SKILL.md");
  }
  function routerSkill(): string {
    return join(home, ".claude", "skills", "serai-agent-bootstrap", "SKILL.md");
  }
  function codexHooks(): string {
    return join(home, ".codex", "hooks.json");
  }
  const base = () => ["--homeDir", home, "--projectRoot", projectRoot, "--json"];

  // HUBREV-P4 (wave-vq-0924 V4-hookdiet) split the SessionStart self-update output in two. The
  // session context carries at most one pointer line, and only when someone must act; the full
  // report (applied/failed steps, restart advice, the snooze command) goes to `hub doctor`, which
  // reads it back from ~/.serai/session-start-housekeeping.json. The SessionStart cases below
  // therefore check the injected pointer AND the report the user reaches through doctor.
  function sessionContext(stdout: string): string {
    return (JSON.parse(stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
  }
  async function doctorHousekeepingReport(): Promise<string> {
    const doctor = await run(["doctor", ...base()], env);
    expect(doctor.code, doctor.stderr).toBe(0);
    const payload = JSON.parse(doctor.stdout) as { sessionStartHousekeeping?: { surfaces?: Record<string, { report?: string }> } };
    return payload.sessionStartHousekeeping?.surfaces?.["claude-code"]?.report ?? "";
  }

  it.each(["flat", "nested"])("keeps the selected layout %s current through actual connect, doctor, version and repeated update", async (layout) => {
    const connected = await run(["connect", "--surfaces", "codex", "--skillLayout", layout, ...base()], { ...env, SERAI_SKILL_LAYOUT_PREVIEW: "" }, "", true);
    expect(connected.code, connected.stderr).toBe(0);
    const directory = layout === "nested" ? "serai-agent-bootstrap/references/skills/serai-memory" : "serai-memory";
    const path = join(home, ".agents/skills", directory, "SKILL.md");
    const before = readFileSync(path, "utf8");
    const mtime = statSync(path).mtimeMs;
    expect(parseSkillMarkdown(before).provenance).toMatchObject({ origin: "shipped-bundle", trust: "first-party" });
    const version = await run(["harness-version", "--json"], env, "", true);
    expect(version.code).toBe(0);
    const doctor = await run(["doctor", "--surfaces", "codex", ...base()], env, "", true);
    expect(doctor.code).toBe(0);
    expect(JSON.parse(doctor.stdout)).toMatchObject({ harnessCurrent: true, harness: { bundleCurrent: true, bundleVersion: JSON.parse(version.stdout).bundleVersion } });
    for (let round = 0; round < 2; round += 1) {
      const updated = await run(["update", "--surfaces", "codex", ...base()], env, "", true);
      expect(updated.code, updated.stderr).toBe(0);
      expect(JSON.parse(updated.stdout)).toMatchObject({ changed: false, noop: true, skipped: [] });
    }
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(statSync(path).mtimeMs).toBe(mtime);
    if (layout === "nested") expect(existsSync(join(home, ".agents/skills/serai-memory/SKILL.md"))).toBe(false);
  }, 60_000);

  it("reports current after connect, detects drift, and heals it", async () => {
    const connect = await run(["connect", "--surfaces", "claude-code", ...base()], env);
    expect(connect.code).toBe(0);

    // harness-version exposes a content-addressed bundle.
    const hv = JSON.parse((await run(["harness-version", "--json"], env)).stdout) as { bundleVersion: string };
    expect(hv.bundleVersion).toMatch(/^[0-9a-f]{64}$/);

    // doctor: fresh connect is current.
    const doctor1 = JSON.parse((await run(["doctor", ...base()], env)).stdout) as {
      harnessCurrent?: boolean;
      harness?: { bundleCurrent?: boolean; bundleVersion?: string };
    };
    expect(doctor1.harnessCurrent).toBe(true);
    expect(doctor1.harness?.bundleCurrent).toBe(true);
    expect(doctor1.harness?.bundleVersion).toBe(hv.bundleVersion);

    // update with nothing to do is a clean no-op.
    const update1 = JSON.parse((await run(["update", ...base()], env)).stdout) as { changed: boolean; noop: boolean };
    expect(update1.changed).toBe(false);

    // Realistic drift: an installed hub skill goes missing (the post-`git pull`
    // / partial-install shape). This is auto-healable — no override needed.
    unlinkSync(subSkill());
    const doctor2 = JSON.parse((await run(["doctor", ...base()], env)).stdout) as {
      harnessCurrent?: boolean;
      surfaces?: { surface: string; wired: boolean }[];
    };
    expect(doctor2.harnessCurrent).toBe(false);
    expect(doctor2.surfaces?.find((s) => s.surface === "claude-code")?.wired).toBe(false);

    // `hub update` heals the missing artifact and asks for a restart.
    const update2 = JSON.parse((await run(["update", ...base()], env)).stdout) as {
      changed: boolean;
      restart: { required: boolean };
    };
    expect(update2.changed).toBe(true);
    expect(update2.restart.required).toBe(true);

    // doctor is current again.
    const doctor3 = JSON.parse((await run(["doctor", ...base()], env)).stdout) as { harnessCurrent?: boolean };
    expect(doctor3.harnessCurrent).toBe(true);

    // A hand-edit is classified locally-modified: it is reported, but never
    // auto-overwritten without the explicit override.
    appendFileSync(routerSkill(), "\n<!-- deliberate local edit -->\n");
    const update3 = JSON.parse((await run(["update", ...base()], env)).stdout) as {
      changed: boolean;
      skipped: { id: string }[];
    };
    expect(update3.changed).toBe(false);
    expect(update3.skipped.some((s) => s.id.includes("serai-agent-bootstrap/SKILL.md"))).toBe(true);
  }, 60_000);

  it("doctor reports a same-slug cross-surface fork per copy and update reconciles it", async () => {
    const connect = await run(["connect", "--surfaces", "claude-code,codex", ...base()], env);
    expect(connect.code).toBe(0);
    const claudePath = subSkill();
    const codexPath = join(home, ".agents", "skills", "serai-memory", "SKILL.md");
    appendFileSync(claudePath, "\n<!-- divergent claude copy -->\n");

    const doctorResult = await run(["doctor", "--surfaces", "claude-code,codex", ...base()], env);
    expect(doctorResult.code).toBe(0);
    const doctor = JSON.parse(doctorResult.stdout) as {
      harness?: {
        crossSurfaceForkNotes?: string[];
        crossSurfaceForks?: Array<{ label: string; copies: Array<{ surface: string; path: string; status: string; remedy?: string }> }>;
        surfaces?: Array<{ surface: string; crossSurfaceForks: Array<{ label: string }> }>;
      };
    };
    const fork = doctor.harness?.crossSurfaceForks?.find((item) => item.label === "serai-memory/SKILL.md");
    expect(fork?.copies.map((copy) => copy.path).sort()).toEqual([codexPath, claudePath].sort());
    // Each copy carries its OWN status and the command that reconciles exactly that copy.
    expect(fork?.copies.find((copy) => copy.path === claudePath)).toMatchObject({
      status: "locally-modified",
      remedy: "hub update --surface claude-code --surfaces claude-code --include-local-modified"
    });
    expect(fork?.copies.find((copy) => copy.path === codexPath)?.remedy).toBeUndefined();
    expect(doctor.harness?.crossSurfaceForkNotes?.some((line) => line.includes("serai-memory/SKILL.md"))).toBe(true);
    expect(doctor.harness?.surfaces?.find((surface) => surface.surface === "codex")?.crossSurfaceForks)
      .toEqual([expect.objectContaining({ label: "serai-memory/SKILL.md" })]);

    // Human (non-JSON) doctor must keep the signal: a fork never fails a surface's currency, so
    // without its own line it would be invisible outside `--json` (this exact `{up-to-date,
    // locally-modified}` shape reports `all surfaces wired`).
    const humanDoctor = await run(
      ["doctor", "--surfaces", "claude-code,codex", "--homeDir", home, "--projectRoot", projectRoot],
      env
    );
    expect(humanDoctor.code).toBe(0);
    // Reported as its own informational section, never disguised as a per-surface wiring defect
    // (main pushed `diverged:<artifact>:<pathA><><pathB>` into `missing` and overrode `fix`).
    expect(humanDoctor.stdout).not.toContain("diverged:");
    expect(humanDoctor.stdout).toContain("Cross-surface skill copies that disagree (informational):");
    expect(humanDoctor.stdout).toContain("serai-memory/SKILL.md differs across 2 installed copies");
    expect(humanDoctor.stdout).toContain(
      `claude-code ${claudePath} (locally-modified; hub update --surface claude-code --surfaces claude-code --include-local-modified)`
    );
    expect(humanDoctor.stdout).toContain(`codex ${codexPath} (up-to-date; no action needed)`);

    // The fork used to make `--include-local-modified` a guaranteed no-op (SKR-33). It now adopts.
    const updateResult = await run(["update", "--surfaces", "claude-code,codex", "--include-local-modified", ...base()], env);
    expect(updateResult.code).toBe(0);
    const update = JSON.parse(updateResult.stdout) as {
      skipped: Array<{ status: string; reason: string }>;
      crossSurfaceForks: Array<{ label: string }>;
    };
    expect(update.skipped.filter((item) => item.status === "diverged")).toEqual([]);
    expect(update.crossSurfaceForks).toEqual([]);
    expect(readFileSync(claudePath, "utf8")).not.toContain("divergent claude copy");

    // ...and the human doctor line disappears with it.
    const healedDoctor = await run(
      ["doctor", "--surfaces", "claude-code,codex", "--homeDir", home, "--projectRoot", projectRoot],
      env
    );
    expect(healedDoctor.stdout).not.toContain("Cross-surface skill copies that disagree");
  }, 60_000);

  it("computes harness-version without hub auth even when token mode is required", async () => {
    const result = await run(["harness-version", "--json"], {
      ...env,
      SERAI_HUB_TOKEN: "",
      SERAI_HUB_TOKEN_SECRET: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
      SERAI_REQUIRE_HUB_TOKEN: "1"
    });

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const parsed = JSON.parse(result.stdout) as { bundleVersion?: string; error?: string };
    expect(parsed.error).toBeUndefined();
    expect(parsed.bundleVersion).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each(["--includeLocalModified", "--include-local-modified"])("%s overwrites locally-modified hub files", async (flag) => {
    const connect = await run(["connect", "--surfaces", "claude-code", ...base()], env);
    expect(connect.code).toBe(0);

    const path = routerSkill();
    const canonical = readFileSync(path, "utf8");
    appendFileSync(path, "\n<!-- local operator edit -->\n");

    const updateResult = await run(["update", flag, ...base()], env);
    expect(updateResult.code).toBe(0);
    const update = JSON.parse(updateResult.stdout) as {
      changed: boolean;
      healed: { id: string }[];
      skipped: { id: string }[];
    };
    expect(update.changed).toBe(true);
    expect(update.healed.some((item) => item.id.includes("serai-agent-bootstrap/SKILL.md"))).toBe(true);
    expect(update.skipped.some((item) => item.id.includes("serai-agent-bootstrap/SKILL.md"))).toBe(false);
    expect(skillCanonicalBody(readFileSync(path, "utf8"))).toBe(skillCanonicalBody(canonical));
    expect(parseSkillMarkdown(readFileSync(path, "utf8")).provenance?.origin).toBe("shipped-bundle");
  }, 60_000);

  it("accepts the documented --dry-run alias for update plans", async () => {
    const connect = await run(["connect", "--surfaces", "claude-code", ...base()], env);
    expect(connect.code).toBe(0);
    const missing = subSkill();
    unlinkSync(missing);

    const updateResult = await run(["update", "--dry-run", ...base()], env);
    expect(updateResult.code).toBe(0);
    const update = JSON.parse(updateResult.stdout) as {
      mode: string;
      changed: boolean;
      healed: { id: string; status: string }[];
    };
    expect(update.mode).toBe("plan");
    expect(update.changed).toBe(false);
    expect(update.healed.some((item) => item.id.includes("serai-memory/SKILL.md") && item.status === "missing")).toBe(true);
    expect(existsSync(missing)).toBe(false);
  }, 60_000);

  it("doctor fails closed when Codex hook presence passes but the installed baseline is stale", async () => {
    const connect = await run(["connect", "--surfaces", "codex", ...base()], env);
    expect(connect.code).toBe(0);

    const hooksPath = codexHooks();
    const hooks = JSON.parse(readFileSync(hooksPath, "utf8")) as {
      hooks: Record<string, { matcher?: string; hooks: { type: string; command: string }[] }[]>;
    };
    const sessionStart = hooks.hooks.SessionStart?.[0];
    expect(sessionStart?.hooks[0]?.command).toContain("session-start --surface codex --harness");

    // Presence still passes: the command is the current --harness command. Only the
    // drift-relevant matcher is an old generated shape.
    sessionStart!.matcher = "startup|resume";
    writeFileSync(hooksPath, `${JSON.stringify(hooks, null, 2)}\n`, "utf8");

    const installed = loadInstalled(home);
    expect(installed?.perSurface.codex?.["codex:hook:SessionStart"]).toBeTruthy();
    installed!.bundleVersion = "stale-test-bundle";
    installed!.perSurface.codex!["codex:hook:SessionStart"]!.installedHash = sha256Text(
      stableHookShape({
        event: "SessionStart",
        matcher: "startup|resume",
        command: "hub session-start --surface codex --harness"
      })
    );
    writeInstalled(home, installed!);

    const doctor = JSON.parse((await run(["doctor", "--surfaces", "codex", ...base()], env)).stdout) as {
      allWired?: boolean;
      harnessCurrent?: boolean;
      harness?: { surfaces?: { surface: string; staleArtifacts: string[] }[] };
      surfaces?: { surface: string; wired: boolean; missing: string[]; fix?: string }[];
    };
    const codex = doctor.surfaces?.find((surface) => surface.surface === "codex");
    expect(doctor.harnessCurrent).toBe(false);
    expect(doctor.allWired).toBe(false);
    expect(codex?.wired).toBe(false);
    expect(codex?.missing).toContain("stale:hook:SessionStart");
    expect(codex?.fix).toBe("hub update --surface codex --surfaces codex");
    expect(doctor.harness?.surfaces?.find((surface) => surface.surface === "codex")?.staleArtifacts).toContain("hook:SessionStart");
  }, 60_000);

  it("doctor requires an authenticated adoption decision for unmanaged Codex MCP drift", async () => {
    expect((await run(["connect", "--surfaces", "codex", ...base()], env)).code).toBe(0);
    const configPath = join(home, ".codex", "config.toml");
    const config = readFileSync(configPath, "utf8");
    const custom = config.replace(/(\[mcp_servers\.serai\][\s\S]*?\n)command\s*=\s*[^\n]+/, "$1command = \"custom-serai\"");
    expect(custom).not.toBe(config);
    writeFileSync(configPath, custom, "utf8");
    const installed = loadInstalled(home)!;
    delete installed.perSurface.codex!["codex:mcp"];
    writeInstalled(home, installed);

    const doctor = JSON.parse((await run(["doctor", "--surface", "codex", ...base()], env)).stdout) as {
      surfaces?: { surface: string; fix?: string; missing: string[] }[];
    };
    const codex = doctor.surfaces?.find((surface) => surface.surface === "codex");
    expect(codex?.missing).toContain("drifted:mcp:serai");
    expect(codex?.fix).toBe("hub update --surface codex --surfaces codex --include-local-modified");
  }, 60_000);

  it("explicit update repairs a missing Claude MCP registration and memory block in one command", async () => {
    const connect = await run(["connect", "--surfaces", "claude-code", ...base()], env);
    expect(connect.code).toBe(0);

    const claudeJsonPath = join(home, ".claude.json");
    const claudeJson = JSON.parse(readFileSync(claudeJsonPath, "utf8")) as { mcpServers?: Record<string, unknown> };
    delete claudeJson.mcpServers?.serai;
    writeFileSync(claudeJsonPath, `${JSON.stringify(claudeJson, null, 2)}\n`, "utf8");

    const projectMemory = join(projectRoot, "CLAUDE.md");
    unlinkSync(projectMemory);

    const doctorBefore = JSON.parse((await run(["doctor", ...base()], env)).stdout) as {
      harnessCurrent?: boolean;
      surfaces?: { surface: string; wired: boolean; missing: string[]; fix?: string }[];
    };
    const claudeBefore = doctorBefore.surfaces?.find((surface) => surface.surface === "claude-code");
    expect(doctorBefore.harnessCurrent).toBe(false);
    expect(claudeBefore?.wired).toBe(false);
    expect(claudeBefore?.missing).toContain("mcp-server-registered");
    expect(claudeBefore?.fix).toBe("hub update --surface claude-code --surfaces claude-code");

    const update = JSON.parse((await run(["update", ...base()], env)).stdout) as {
      changed: boolean;
      healed: { id: string }[];
      restart: { required: boolean };
    };
    expect(update.changed).toBe(true);
    expect(update.restart.required).toBe(true);
    expect(update.healed.map((item) => item.id)).toEqual(expect.arrayContaining([
      "claude-code:mcp",
      "claude-code:memory:claude-code:project"
    ]));

    const repairedClaudeJson = JSON.parse(readFileSync(claudeJsonPath, "utf8")) as {
      mcpServers?: Record<string, { command?: string; args?: string[] }>;
    };
    expect(repairedClaudeJson.mcpServers?.serai?.command).toBeTruthy();
    expect(repairedClaudeJson.mcpServers?.serai?.args?.slice(-2)).toEqual(["mcp", "serve"]);
    expect(readFileSync(projectMemory, "utf8")).toContain("<!-- serai:start -->");

    const doctorAfter = JSON.parse((await run(["doctor", ...base()], env)).stdout) as { harnessCurrent?: boolean; allWired?: boolean };
    expect(doctorAfter.harnessCurrent).toBe(true);
    expect(doctorAfter.allWired).toBe(true);
    expect(existsSync(projectMemory)).toBe(true);
  }, 60_000);

  it("update in a fleet lane does not plant repo-local docs and does not demand a restart", async () => {
    expect((await run(["connect", "--surfaces", "claude-code", ...base()], env)).code).toBe(0);

    const projectMemory = join(projectRoot, "CLAUDE.md");
    unlinkSync(projectMemory);
    if (existsSync(`${projectMemory}.serai-created`)) unlinkSync(`${projectMemory}.serai-created`);

    const update = JSON.parse((await run(["update", ...base()], { ...env, SERAI_TASK_ID: "11111111-2222-3333-4444-555555555555" })).stdout) as {
      changed: boolean;
      skipped: { id: string; reason: string }[];
      restart: { required: boolean };
    };
    expect(update.changed).toBe(false);
    expect(update.restart.required).toBe(false);
    const skip = update.skipped.find((s) => s.id === "claude-code:memory:claude-code:project");
    expect(skip?.reason).toMatch(/fleet-lane\/detached-worktree/);
    expect(existsSync(projectMemory)).toBe(false);
    expect(existsSync(`${projectMemory}.serai-created`)).toBe(false);
  }, 60_000);

  it("SessionStart auto-heals a missing skill with zero user action and announces a restart", async () => {
    expect((await run(["connect", "--surfaces", "claude-code", ...base()], env)).code).toBe(0);
    const missing = subSkill();
    unlinkSync(missing); // a missing hub artifact is auto-healable

    // Fire the SessionStart hook the way Claude Code does (--harness, JSON event on stdin).
    const event = JSON.stringify({ hook_event_name: "SessionStart", cwd: projectRoot, source: "startup" });
    const hook = await run(["session-start", "--surface", "claude-code", "--harness", "--homeDir", home, "--projectRoot", projectRoot], env, event);

    // The deleted skill is restored without the user running anything.
    const { existsSync } = await import("node:fs");
    expect(existsSync(missing)).toBe(true);
    // ...the injected context tells the user to restart to load it, in one pointer line...
    const context = sessionContext(hook.stdout);
    expect(context).toContain("restart this client at a natural break (`hub doctor` for details)");
    expect(context.toLowerCase()).not.toContain("auto-updated");
    // ...and `hub doctor` carries the full report the session no longer does.
    const report = await doctorHousekeepingReport();
    expect(report.toLowerCase()).toContain("auto-updated");
    expect(report.toLowerCase()).toContain("applied: claude-code/skills");
    expect(report.toLowerCase()).toContain("already-loaded skills remain valid for this session");
    expect(report.toLowerCase()).toContain("restart this client at a natural break");
    expect(report).toContain("hub update --snooze 24h");
  }, 60_000);

  it("SessionStart reports a skill written before the harness manifest later fails", async () => {
    expect((await run(["connect", "--surfaces", "claude-code", ...base()], env)).code).toBe(0);
    const missing = subSkill();
    unlinkSync(missing);

    // Force only the final atomic manifest write to fail. The skill write succeeds first,
    // then writeInstalled() refuses the manifest target and retains steps:["skills"].
    // The injection is a symlinked target rather than a squatted staging pathname: staging now
    // runs through writePrivateConfigFile under an unpredictable `harness.json.<uuid>.tmp`
    // name (PRLAND-FU1), so there is no guessable temporary file left to squat. The symlink
    // still reads back as the real record — loadInstalled follows it, so everything upstream of
    // the manifest write behaves exactly as before — while the writer's refusal to follow a
    // final symlink makes only that last step fail.
    const manifest = join(home, ".serai", "harness.json");
    const manifestShadow = join(home, ".serai", "harness-shadow.json");
    renameSync(manifest, manifestShadow);
    symlinkSync(manifestShadow, manifest);
    const event = JSON.stringify({ hook_event_name: "SessionStart", cwd: projectRoot, source: "startup" });
    const hook = await run(
      ["session-start", "--surface", "claude-code", "--harness", "--homeDir", home, "--projectRoot", projectRoot],
      env,
      event
    );

    expect(existsSync(missing)).toBe(true);
    // A49: a partial application must not claim "auto-updated". The session pointer names the
    // failure and that the skill write landed (INT2 residual: not "failed" as if nothing was
    // applied); the doctor report names the applied and failed steps explicitly.
    const context = sessionContext(hook.stdout);
    expect(context).toContain("Serai harness auto-update partially applied for claude-code/skills; failed for claude-code/manifest — run `hub doctor` for the fix.");
    expect(context).not.toContain("auto-update failed for");
    expect(context.toLowerCase()).not.toContain("auto-updated");
    const report = (await doctorHousekeepingReport()).toLowerCase();
    expect(report).toContain("partially applied");
    expect(report).toContain("applied: claude-code/skills");
    expect(report).toContain("failed: claude-code/manifest");
    expect(report).not.toContain("auto-updated");
  }, 60_000);

  it("SessionStart honors a snooze window: no auto-write, a terse doctor line and a silent session, then resumes once it lapses", async () => {
    expect((await run(["connect", "--surfaces", "claude-code", ...base()], env)).code).toBe(0);
    const missing = subSkill();
    unlinkSync(missing); // auto-healable drift

    // Snooze the nudge for 24h via the real writer path.
    const snooze = JSON.parse((await run(["update", "--snooze", "24h", ...base()], env)).stdout) as { mode: string; snoozedUntil?: string };
    expect(snooze.mode).toBe("snooze");
    expect(snooze.snoozedUntil).toBeDefined();

    const event = JSON.stringify({ hook_event_name: "SessionStart", cwd: projectRoot, source: "startup" });
    const snoozed = await run(["session-start", "--surface", "claude-code", "--harness", "--homeDir", home, "--projectRoot", projectRoot], env, event);
    const { existsSync, readFileSync, writeFileSync } = await import("node:fs");
    // (a) snoozed => the auto-write reconcile is suppressed: the missing skill is NOT restored.
    expect(existsSync(missing)).toBe(false);
    // (b) the nudge degrades to one terse line, not the full auto-update announcement. It is the
    // operator's own deferral, so it lives in `hub doctor` and the session context stays silent.
    const snoozedContext = sessionContext(snoozed.stdout);
    expect(snoozedContext).not.toContain("Serai harness");
    expect(snoozedContext.toLowerCase()).not.toContain("auto-updated");
    const snoozedReport = (await doctorHousekeepingReport()).toLowerCase();
    expect(snoozedReport).toContain("snoozed");
    expect(snoozedReport).not.toContain("auto-updated");

    // Expire the snooze and fire again: full auto-heal behavior resumes.
    const statePath = join(home, ".serai", "harness.json");
    const state = JSON.parse(readFileSync(statePath, "utf8")) as { snoozedUntil?: string };
    state.snoozedUntil = "2000-01-01T00:00:00.000Z";
    writeFileSync(statePath, JSON.stringify(state, null, 2));
    const resumed = await run(["session-start", "--surface", "claude-code", "--harness", "--homeDir", home, "--projectRoot", projectRoot], env, event);
    expect(existsSync(missing)).toBe(true); // auto-heal resumed
    expect(sessionContext(resumed.stdout)).toContain("restart this client at a natural break");
    expect((await doctorHousekeepingReport()).toLowerCase()).toContain("auto-updated");
  }, 60_000);

  it("SERAI_HARNESS_AUTOUPDATE=0 detects drift but does not auto-write", async () => {
    expect((await run(["connect", "--surfaces", "claude-code", ...base()], env)).code).toBe(0);
    const missing = subSkill();
    unlinkSync(missing);
    const event = JSON.stringify({ hook_event_name: "SessionStart", cwd: projectRoot, source: "startup" });
    const hook = await run(
      ["session-start", "--surface", "claude-code", "--harness", "--homeDir", home, "--projectRoot", projectRoot],
      { ...env, SERAI_HARNESS_AUTOUPDATE: "0" },
      event
    );
    const { existsSync } = await import("node:fs");
    expect(existsSync(missing)).toBe(false); // opt-out: not written
    // Drift is still detected: the session gets a stale pointer, and doctor names the command.
    expect(sessionContext(hook.stdout)).toContain("Serai harness is stale (auto-update is off) — run `hub doctor`.");
    const report = await doctorHousekeepingReport();
    expect(report).toContain("auto-update is off");
    expect(report).toContain("hub update");
  }, 60_000);

  it("pendingRestart: a startup heal arms it, doctor surfaces it (json + human), and only a real startup clears it", async () => {
    expect((await run(["connect", "--surfaces", "claude-code", ...base()], env)).code).toBe(0);

    // Auto-healable drift + a real startup SessionStart -> reconcile heals and arms pendingRestart.
    unlinkSync(subSkill());
    const startup = JSON.stringify({ hook_event_name: "SessionStart", cwd: projectRoot, source: "startup" });
    const lifecycleArgs = ["session-start", "--surface", "claude-code", "--harness", "--homeDir", home, "--projectRoot", projectRoot];
    const heal = await run(lifecycleArgs, env, startup);
    expect(sessionContext(heal.stdout)).toContain("restart this client at a natural break");
    expect((await doctorHousekeepingReport()).toLowerCase()).toContain("auto-updated");

    const readPending = async (): Promise<boolean | undefined> =>
      (JSON.parse((await run(["doctor", ...base()], env)).stdout) as { harness?: { pendingRestart?: boolean } }).harness?.pendingRestart;

    // doctor --json exposes it AND the human render surfaces it (previously dead, JSON-only state).
    expect(await readPending()).toBe(true);
    const human = await run(["doctor", "--homeDir", home, "--projectRoot", projectRoot], env);
    expect(`${human.stdout}`.toLowerCase()).toContain("restart this client");

    // An in-process clear/compact does NOT reload config, so it must NOT clear the flag.
    const clear = JSON.stringify({ hook_event_name: "SessionStart", cwd: projectRoot, source: "clear" });
    await run(lifecycleArgs, env, clear);
    expect(await readPending()).toBe(true);

    // A genuine startup with no remaining drift = the requested restart happened -> cleared.
    await run(lifecycleArgs, env, startup);
    expect(await readPending()).toBeFalsy();
  }, 90_000);
  // Issue #208: update refreshes harness files and never touches the store, so it must run with
  // no backend at all: no demo seed, no store path, no store mode, no hosted credentials.
  it.each(["--dryRun", "--dry-run"])("update %s exits 0 with no store configured", async (flag) => {
    const result = await run(["update", flag, ...base()], {
      ...env,
      SERAI_RUNTIME_MODE: "",
      SERAI_STORE_PATH: "",
      SERAI_STORE_MODE: ""
    });
    expect(result.code, result.stderr).toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).not.toMatch(/no_durable_backend|No durable store is configured/);
    const payload = JSON.parse(result.stdout) as { mode?: string; error?: unknown };
    expect(payload.error).toBeUndefined();
    expect(payload.mode).toBe("plan");
  });
});
