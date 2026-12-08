import { execFile, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { boundedTaskBrief } from "../src/task-brief.js";
import { HOOK_FLAG_SCHEMA } from "../src/hook-flag-schema.js";
import { workspaceBuildCommand } from "./helpers/workspace-build-command.js";
import { useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { requireExportedPath } from "./helpers/public-export-absent.js";
import { cliNodeArgs } from "./cli-launch.js";

useSpawnSuiteTimeouts();

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");
const cliEntry = resolve(cliRoot, "src/index.ts");
const tsxLoader = pathToFileURL(fileURLToPath(new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url))).href;

async function runHub(args: string[], env: Record<string, string> = {}): Promise<{ status: number; stdout: string; stderr: string }> {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return await new Promise((resolveRun, rejectRun) => {
    execFile(process.execPath, cliNodeArgs(args, ["--import", tsxLoader, cliEntry]), {
      cwd: workspaceRoot,
      encoding: "utf8",
      env: {
        ...parentEnv,
        NO_COLOR: "1",
        SERAI_RUNTIME_MODE: "demo",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        SERAI_CONTEXT_CACHE_PATH: "off",
        SERAI_ENFORCEMENT: "",
        CLAUDECODE: "",
        CLAUDE_CODE_ENTRYPOINT: "",
        ...env
      },
      // Report a hung child before the unchanged 30s case watchdog.
      timeout: 29_000,
      killSignal: "SIGKILL"
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") rejectRun(error);
      else resolveRun({ status: error && typeof error.code === "number" ? error.code : 0, stdout, stderr });
    });
  });
}

// These four assertions inspect the same immutable command catalog. Keep the real
// source-mode CLI probe, but pay its startup once; strings cannot leak mutable fixtures.
let manifest: ReturnType<typeof runHub> | undefined;
function commandsManifest() { return manifest ??= runHub(["commands", "--json"]); }

function parseJson(stdout: string) {
  return JSON.parse(stdout) as Record<string, any>;
}

function isBriefTimeoutPayload(value: unknown): value is { error: { code: string }; brief: string } {
  return Boolean(value && typeof value === "object" && "error" in value && "brief" in value);
}

function requiredFlagNameCapture(match: RegExpMatchArray): string {
  const name = match[1];
  if (name === undefined) throw new Error("CLI flag parser matched without a flag-name capture.");
  return name;
}

function declaredCliFlags(source: string): Set<string> {
  const declared = new Set([...source.matchAll(/\b([A-Za-z][A-Za-z0-9_]*)\s*:\s*Flags\./g)].map(requiredFlagNameCapture));
  for (const aliasBlock of source.matchAll(/aliases:\s*\[([^\]]*)\]/g)) {
    for (const alias of (aliasBlock[1] ?? "").matchAll(/["']([^"']+)["']/g)) {
      if (alias[1]) declared.add(alias[1]);
    }
  }
  // Only schema aliases actually referenced by the CLI are registered aliases.
  for (const reference of source.matchAll(/aliases:\s*\[\s*\.\.\.\(HOOK_FLAG_SCHEMA\.([A-Za-z][A-Za-z0-9_]*)\.aliases\s*\?\?\s*\[\s*\]\)\s*\]/g)) {
    const entry = HOOK_FLAG_SCHEMA[reference[1] as keyof typeof HOOK_FLAG_SCHEMA];
    if (entry && "aliases" in entry) for (const alias of entry.aliases) declared.add(alias);
  }
  return declared;
}

describe("CLI contract integrity fixes", () => {
  it("keeps the generated CLI reference byte-for-byte current", () => {
    const generator = resolve(workspaceRoot, "scripts/gen-cli-reference.mjs");
    const check = spawnSync(process.execPath, [generator, "--check"], {
      cwd: workspaceRoot,
      encoding: "utf8"
    });
    expect(check.status, `${check.stdout}\n${check.stderr}`).toBe(0);

    const reference = readFileSync(resolve(workspaceRoot, "docs/CLI_REFERENCE.md"), "utf8");
    expect(reference).toContain("| `whoami` | `hub whoami` |");
  });

  /**
   * PR #291 made `--check` tolerate a CRLF checkout of the generated reference (git writes one on
   * Windows with `core.autocrlf`). Tolerating a line-ending spelling must not turn the guard into
   * one that accepts drift, so this runs the real generator against a private copy of its inputs
   * and feeds it both spellings of a current document and of several drifted ones.
   */
  it("accepts a CRLF checkout of the CLI reference and still fails on every real drift", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "serai-cli-reference-drift-"));
    try {
      for (const file of [
        "scripts/gen-cli-reference.mjs",
        "apps/cli/src/cli-help.ts",
        "apps/cli/src/index.ts",
        "apps/cli/src/hook-flag-schema.ts",
        "apps/cli/src/cli-required-flags.ts"
      ]) {
        mkdirSync(dirname(join(sandbox, file)), { recursive: true });
        copyFileSync(resolve(workspaceRoot, file), join(sandbox, file));
      }
      mkdirSync(join(sandbox, "docs"));
      const check = (reference: string) => {
        writeFileSync(join(sandbox, "docs/CLI_REFERENCE.md"), reference, "utf8");
        return spawnSync(process.execPath, [join(sandbox, "scripts/gen-cli-reference.mjs"), "--check"], {
          cwd: sandbox,
          encoding: "utf8"
        });
      };
      const toCrlf = (text: string): string => text.replace(/\n/g, "\r\n");

      const current = readFileSync(resolve(workspaceRoot, "docs/CLI_REFERENCE.md"), "utf8").replace(/\r\n/g, "\n");
      expect(current.split("\n").length).toBeGreaterThan(100);
      const lf = check(current);
      expect(lf.status, `${lf.stdout}\n${lf.stderr}`).toBe(0);
      const crlf = check(toCrlf(current));
      expect(crlf.status, `${crlf.stdout}\n${crlf.stderr}`).toBe(0);
      expect(crlf.stdout).toMatch(/^Verified docs[\\/]CLI_REFERENCE\.md from \d+ verbs/);

      const whoamiRow = "| `whoami` | `hub whoami` |";
      const whoamiLine = current.split("\n").find((line) => line.startsWith(whoamiRow));
      expect(whoamiLine).toBeDefined();
      const drifts: Array<[string, string]> = [
        ["an edited row", current.replace(whoamiRow, "| `whoami` | `hub whoami --stale` |")],
        ["a deleted row", current.replace(`${whoamiLine}\n`, "")],
        ["an appended line", `${current}stale\n`],
        ["an extra trailing newline", `${current}\n`],
        ["an empty document", ""]
      ];
      for (const [label, drifted] of drifts) {
        expect(drifted, label).not.toBe(current);
        for (const [spelling, text] of [["LF", drifted], ["CRLF", toCrlf(drifted)]] as const) {
          const result = check(text);
          expect(result.status, `${label} (${spelling}) must fail the check`).not.toBe(0);
          expect(result.stderr, `${label} (${spelling})`).toMatch(/docs[\\/]CLI_REFERENCE\.md is stale/);
        }
      }
      // Only the CRLF pair is a line ending. A bare CR is content and still drifts.
      const bareCr = check(current.replace("\n", "\r"));
      expect(bareCr.status).not.toBe(0);
      expect(bareCr.stderr).toMatch(/docs[\\/]CLI_REFERENCE\.md is stale/);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("generates canonical hook metadata and rejects unsupported dynamic flag expressions", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "serai-cli-reference-schema-"));
    try {
      for (const file of [
        "scripts/gen-cli-reference.mjs", "apps/cli/src/cli-help.ts", "apps/cli/src/index.ts",
        "apps/cli/src/cli-required-flags.ts", "apps/cli/src/hook-flag-schema.ts"
      ]) {
        mkdirSync(dirname(join(sandbox, file)), { recursive: true });
        copyFileSync(resolve(workspaceRoot, file), join(sandbox, file));
      }
      mkdirSync(join(sandbox, "docs"));
      const schemaPath = join(sandbox, "apps/cli/src/hook-flag-schema.ts");
      const schema = readFileSync(schemaPath, "utf8");
      writeFileSync(schemaPath, schema
        .replace('aliases: ["goalId", "goal-id"]', 'aliases: ["maintainerGoal", "maintainer-goal"]')
        .replace('description: "Goal id/name to bind, or null to explicitly clear the active context lens."', 'description: "Canonical goal fixture."')
        .replace('char: "h"', 'char: "?"'), "utf8");
      const generate = () => spawnSync(process.execPath, [join(sandbox, "scripts/gen-cli-reference.mjs")], {
        cwd: sandbox, encoding: "utf8"
      });
      const result = generate();
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      const reference = readFileSync(join(sandbox, "docs/CLI_REFERENCE.md"), "utf8");
      expect(reference).toContain("| `--goal` | string | `--maintainerGoal`, `--maintainer-goal` | Canonical goal fixture. |");
      expect(reference).toContain("| `--help` | boolean | `-?` | Show command help and exit. |");

      const cliPath = join(sandbox, "apps/cli/src/index.ts");
      const cli = readFileSync(cliPath, "utf8");
      for (const expression of ["[...runtimeAliases()]", "[...(HOOK_FLAG_SCHEMA.missing.aliases ?? [])]", '["goalId" + suffix]']) {
        writeFileSync(cliPath, cli.replace("[...(HOOK_FLAG_SCHEMA.goal.aliases ?? [])]", expression), "utf8");
        const rejected = generate();
        expect(rejected.status, expression).not.toBe(0);
        expect(rejected.stderr, expression).toContain("CLI reference generation failed:");
      }
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("rebuilds bundle workspace dependencies even when dist already exists", () => {
    const source = readFileSync(resolve(cliRoot, "test", "cli-bundle.test.ts"), "utf8");
    const start = source.indexOf("beforeAll(async () => {");
    // The setup hook ends at its own ceiling argument, whatever form the teardown hook takes.
    const end = source.indexOf("}, BUNDLE_SETUP_TIMEOUT_MS);", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const setup = source.slice(start, end);

    // Both workspaces, every run, awaited, through the portable build argv — and no dist probe of
    // any kind that could turn the rebuild into a conditional one.
    expect(setup).toContain('for (const workspace of ["@serai/core", "@serai/bench"] as const) {');
    expect(setup).toContain("const build = await workspaceBuildCommand(workspace, { env: baseEnv() });");
    expect(setup).toContain("await execFileAsync(build.command, build.args, {");
    expect(setup).not.toContain("if (existsSync(distPath)) continue");
    expect(setup).not.toContain("existsSync(");
    expect(setup).not.toContain("continue");
  });

  describe("workspaceBuildCommand", () => {
    const pnpmEntry = "C:\\Users\\dev\\AppData\\Local\\pnpm\\pnpm.cjs";
    const nodeExe = "C:\\Program Files\\nodejs\\node.exe";

    it.each(["linux", "darwin"] as const)("keeps `corepack pnpm --filter <workspace> build` on %s", async (platform) => {
      await expect(workspaceBuildCommand("@serai/core", { platform, env: { npm_execpath: "/opt/pnpm/pnpm.cjs" } }))
        .resolves.toEqual({ command: "corepack", args: ["pnpm", "--filter", "@serai/core", "build"] });
    });

    it("uses the host's own platform when none is injected", async () => {
      const build = await workspaceBuildCommand("@serai/bench", { env: process.env });
      expect(build.args.slice(-3)).toEqual(["--filter", "@serai/bench", "build"]);
      if (process.platform !== "win32") expect(build).toEqual({ command: "corepack", args: ["pnpm", "--filter", "@serai/bench", "build"] });
    });

    it("runs the invoking pnpm's Node entry point on Windows instead of a .cmd shim", async () => {
      await expect(workspaceBuildCommand("@serai/core", { platform: "win32", env: { npm_execpath: pnpmEntry }, execPath: nodeExe }))
        .resolves.toEqual({ command: nodeExe, args: [pnpmEntry, "--filter", "@serai/core", "build"] });
    });

    it("finds Corepack's pnpm entry point on PATH on Windows when not launched through pnpm", async () => {
      const corepackPnpm = "C:\\Program Files\\nodejs\\node_modules\\corepack\\dist\\pnpm.js";
      const build = await workspaceBuildCommand("@serai/bench", {
        platform: "win32",
        env: { Path: "C:\\Windows\\System32;C:\\Program Files\\nodejs" },
        execPath: nodeExe,
        fileExists: (file) => file === corepackPnpm
      });
      expect(build).toEqual({ command: nodeExe, args: [corepackPnpm, "--filter", "@serai/bench", "build"] });
    });

    it("never resolves to a .cmd shim or a shell on Windows", async () => {
      const build = await workspaceBuildCommand("@serai/core", { platform: "win32", env: { npm_execpath: pnpmEntry }, execPath: nodeExe });
      expect(build.command).not.toMatch(/\.cmd$|cmd\.exe$|^corepack$/i);
    });

    it("fails loudly on Windows when pnpm cannot be resolved rather than spawning a missing command", async () => {
      await expect(workspaceBuildCommand("@serai/core", { platform: "win32", env: { Path: "C:\\Windows\\System32" }, execPath: nodeExe, fileExists: () => false }))
        .rejects.toThrow(/^Cannot resolve pnpm on Windows: /);
    });
  });

  it("renders help for direct --help and hub help forms", async () => {
    const [direct, nested] = await Promise.all([
      runHub(["approval", "--help"]), runHub(["help", "approval"])
    ]);
    expect(direct.status).toBe(0);
    expect(direct.stdout).toContain("Usage: hub approval");
    expect(direct.stdout).toContain("--risk");

    expect(nested.status).toBe(0);
    expect(nested.stdout).toContain("Usage: hub approval");
    expect(nested.stdout).toContain("--tool");
  });

  it("routes nested scratchpad write help through the public multi-subcommand contract", async () => {
    const human = await runHub(["scratchpad", "write", "--help"]);
    expect(human.status).toBe(0);
    expect(human.stdout).toContain("Usage: hub scratchpad [flags]");
    expect(human.stdout).toMatch(/write\s+Log a note\. Requires exactly one of --content\/--contentFile\.[^\n]*--kind/);
    expect(human.stdout).not.toContain("Unknown command");
    expect(human.stdout).not.toContain("--apiKey");

    const json = await runHub(["scratchpad", "write", "--help", "--json"]);
    expect(json.status).toBe(0);
    const payload = parseJson(json.stdout) as {
      command?: string;
      known?: boolean;
      detail?: { subcommands?: Array<{ name: string; description: string }> };
    };
    expect(payload.command).toBe("scratchpad");
    expect(payload.known).toBe(true);
    expect(payload.detail?.subcommands).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "write", description: expect.stringContaining("--content") })
    ]));
  });

  it("top-level `hub --help` and `hub help` list the verbs (not status-specific flag dump)", async () => {
    for (const args of [["--help"], ["help"]]) {
      const result = await runHub(args);
      expect(result.status).toBe(0);
      // The cited bug: bare --help printed `Usage: hub status` + a 350-flag glossary, no verb list.
      expect(result.stdout).not.toContain("Usage: hub status");
      expect(result.stdout).toContain("Usage: hub <command> [flags]");
      expect(result.stdout).toContain("Commands:");
      expect(result.stdout).toContain("session-start");
      // Verbs are discoverable BEFORE the shared flag glossary.
      expect(result.stdout.indexOf("Commands:")).toBeLessThan(result.stdout.indexOf("Global flags"));
    }
  });

  it("treats flags after `hub help` as help flags, not command targets", async () => {
    const result = await runHub(["help", "--json"]);
    expect(result.status).toBe(0);
    const parsed = parseJson(result.stdout) as { known?: boolean; usage?: string; command?: string; commands?: string[] };
    expect(parsed.known).toBe(false);
    expect(parsed.usage).toBe("hub <command> [flags]");
    expect(parsed.command).toBeUndefined();
    expect(parsed.commands).toContain("session-start");
  });

  it("rejects looks-like-a-getter-but-writes misuse instead of silently mutating", async () => {
    const fakeId = "00000000-0000-4000-8000-000000000000";
    // A bare positional id to a write verb (the agent thinks it's reading) is refused with a
    // pointer to the real reader — never a silent version/receipt/goal write (dogfood C3/X5/X6).
    const probes = [
      { args: ["version", fakeId, "--json"], reader: /hub versions/ },
      { args: ["goal", fakeId, "--json"], reader: /hub goals/ },
      { args: ["receipt", fakeId, "--json"], reader: /hub receipts/ },
      // `approval --decision` would create a NEW pending row; redirect to the resolver.
      { args: ["approval", "--approval", fakeId, "--decision", "deny", "--json"], reader: /approval:decide/ }
    ];
    // Independent refusals use fresh demo processes; at most two children share the CPU.
    for (let start = 0; start < probes.length; start += 2) {
      const batch = probes.slice(start, start + 2);
      const results = await Promise.all(batch.map(probe => runHub(probe.args)));
      for (const [index, result] of results.entries()) {
        expect(result.status).not.toBe(0);
        expect(result.stdout + result.stderr).toMatch(batch[index]!.reader);
      }
    }
  });

  it("does not block the real readers or the approval:decide resolver", async () => {
    // The plural reader still works...
    const goals = await runHub(["goals", "--json"]);
    expect(goals.status).toBe(0);
    // ...and `approval decide` (the resolver) is never caught by the create-verb --decision guard.
    const decide = await runHub(["approval", "decide", "--json", "--approval", "00000000-0000-4000-8000-000000000000", "--decision", "deny", "--reason", "x", "--ownerOverride"]);
    expect(decide.stdout + decide.stderr).not.toMatch(/REQUESTS a new approval/);
  });

  it("accepts recipes list in dash, space, and colon forms (grammar parity)", async () => {
    // Every recipes verb had both dash and colon aliases EXCEPT `recipes:list`, so
    // `hub recipes list` (which commandVariantFor maps to `recipes:list`) hit Unknown command
    // while `hub recipes-list` worked (dogfood 2026-06-25 X6).
    const aliases = [["recipes-list"], ["recipes", "list"], ["recipes:list"]];
    for (let start = 0; start < aliases.length; start += 2) {
      const results = await Promise.all(aliases.slice(start, start + 2).map(args => runHub([...args, "--json"])));
      for (const result of results) {
        expect(result.status).toBe(0);
        const parsed = parseJson(result.stdout) as { recipes?: unknown[] };
        expect(Array.isArray(parsed.recipes)).toBe(true);
      }
    }
  });

  it("lists skill synchronization and embedding backfill with their command flags", async () => {
    const result = await commandsManifest();
    expect(result.status).toBe(0);
    const parsed = parseJson(result.stdout) as { commands: Array<{ name: string }>; flags: Array<{ name: string }> };
    expect(parsed.commands.find((command) => command.name === "sync-skills")).toBeDefined();
    expect(parsed.commands.find((command) => command.name === "skill-embed-backfill")).toBeDefined();
    expect(parsed.flags.some((flag) => flag.name === "apply")).toBe(true);
    expect(parsed.flags.some((flag) => flag.name === "acceptLocal")).toBe(true);
    expect(parsed.flags.some((flag) => flag.name === "pull")).toBe(true);
    expect(parsed.flags.some((flag) => flag.name === "spaceUnify")).toBe(true);
    expect(parsed.flags.some((flag) => flag.name === "yes")).toBe(true);
    expect(parsed.flags.some((flag) => flag.name === "noSkillReason")).toBe(true);
  });

  it("describes disconnect --purge as removing every disconnected surface's identity, not one file", async () => {
    const result = await commandsManifest();
    expect(result.status).toBe(0);
    const parsed = parseJson(result.stdout) as { flags: Array<{ name: string; description?: string }> };
    const description = parsed.flags.find((flag) => flag.name === "purge")?.description;

    expect(description).toContain("each disconnected surface's identity file once its enrollment is revoked");
    expect(description).toContain("global hook registrations");
    expect(description).not.toContain("agent.json");
  });

  it("describes shared --summary as a free-text summary, with the 400-character cap scoped to hub log", async () => {
    const result = await commandsManifest();
    expect(result.status).toBe(0);
    const parsed = parseJson(result.stdout) as { flags: Array<{ name: string; description?: string }> };
    const description = parsed.flags.find((flag) => flag.name === "summary")?.description;

    // Only `hub log` enforces WORKLOG_SUMMARY_MAX; handoff-open, delegation, run and operation
    // verbs read the same flag with no length cap, so an unscoped "maximum 400 characters" misleads.
    expect(description).toContain("`hub log`");
    expect(description).toContain("400 characters");
    expect(description).not.toContain("Cross-agent handoff summary (maximum 400 characters)");
  });

  it("describes shared --stdin without denying hub encrypt's supported --content path (N3 review)", async () => {
    const result = await commandsManifest();
    expect(result.status).toBe(0);
    const parsed = parseJson(result.stdout) as { flags: Array<{ name: string; description?: string }> };
    const description = parsed.flags.find((flag) => flag.name === "stdin")?.description;

    expect(description).toContain("`hub secret set`");
    expect(description).toContain("never `--value`");
    expect(description).toContain("`hub encrypt`");
    expect(description).toContain("supports `--content`");
    expect(description).not.toContain("raw secret values are never accepted as argv flags");
  });

  it("keeps the hook-spawned sync daemon verbs registered so respawns cannot die on unknown_command", async () => {
    // Regression: ensureSyncDaemon spawns `hub sync-daemon` children; when the verb
    // fell out of the command registry, every respawn exited instantly with
    // unknown_command and the wedged daemon could never be replaced (2026-07-14
    // outbox-cap telemetry outage). The dispatch cases exist in index.ts — this
    // pins their registry entries.
    const result = await commandsManifest();
    expect(result.status).toBe(0);
    const parsed = parseJson(result.stdout) as { commands: Array<{ name: string }> };
    for (const verb of ["sync-daemon", "sync-tick"]) {
      expect(parsed.commands.find((command) => command.name === verb), `${verb} must stay registered`).toBeDefined();
    }
  });

  it("rejects malformed task watch --sinceTime values before polling", async () => {
    const result = await runHub([
      "task",
      "watch",
      "--json",
      "--actor",
      "agent_codex",
      "--ttlMinutes",
      "0.001",
      "--sinceTime",
      "2026-06-11T19:14:45.3NZ"
    ]);
    expect(result.status).toBe(1);
    const parsed = parseJson(result.stdout);
    expect(parsed.error.message).toContain('--sinceTime must be a strict ISO-8601 UTC timestamp (got "2026-06-11T19:14:45.3NZ")');
  });

  it("bounds task brief rendering with a structured timeout payload", async () => {
    const result = await boundedTaskBrief({
      taskId: "task_slow",
      timeoutMs: 1,
      render: () => new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 50))
    });
    expect(isBriefTimeoutPayload(result)).toBe(true);
    if (!isBriefTimeoutPayload(result)) throw new Error("expected timeout payload");
    expect(result.error.code).toBe("task_brief_timeout");
    expect(result.brief).toContain("task_slow");
  });

  it("records explicit no-skill closeout reasons and keeps compact output default", async () => {
    // Both probes have independent demo stores; compact/verbose are output variants.
    const [compact, verbose] = await Promise.all([
      runHub(["skill-forge", "--json", "--actor", "agent_codex", "--noSkillReason", "one-off investigation"]),
      runHub(["skill-forge", "--json", "--verbose", "--actor", "agent_codex", "--noSkillReason", "one-off investigation"])
    ]);
    expect(compact.status).toBe(0);
    const compactPayload = parseJson(compact.stdout);
    expect(compactPayload.decision.action).toBe("record-no-skill");
    expect(compactPayload.decision.noSkillReason).toBe("one-off investigation");
    expect(compactPayload.receipt.metadata).toBeUndefined();
    expect(compactPayload.decision.sourceReceiptIds.count).toBeGreaterThanOrEqual(0);

    expect(verbose.status).toBe(0);
    const verbosePayload = parseJson(verbose.stdout);
    expect(verbosePayload.receipt.metadata.noSkillReason).toBe("one-off investigation");
  });

  it("persists an explicit no-skill closeout without stale update intent or a candidate", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-forge-no-skill-"));
    try {
      const storePath = join(dir, "store.jsonl");
      const env = { SERAI_STORE_PATH: storePath };
      const sessionId = "00000000-0000-4000-8000-000000000731";
      const reason = "This was a one-off validation and should not change procedural memory.";
      const forge = await runHub([
        "skill-forge",
        "--json",
        "--verbose",
        "--actor",
        "agent_codex",
        "--surface",
        "codex",
        "--session",
        sessionId,
        "--task",
        "close a loaded Skill Forge workflow",
        "--loadedSkill",
        "serai-skill-forge",
        "--noSkillReason",
        reason
      ], env);

      expect(forge.status).toBe(0);
      const response = parseJson(forge.stdout);
      expect(response.decision).toMatchObject({
        action: "record-no-skill",
        shouldCreateCandidate: false,
        noSkillReason: reason
      });
      expect(response.recommendation).toMatchObject({
        suggestedAction: "record-no-skill",
        noSkillReason: reason
      });
      expect(response.candidate).toBeUndefined();
      expect(response.candidateRef).toBeUndefined();
      expect(response.skill).toBeUndefined();

      const receiptsResult = await runHub(["receipts", "--json", "--actor", "agent_codex"], env);
      expect(receiptsResult.status).toBe(0);
      const persisted = (parseJson(receiptsResult.stdout).receipts as Array<Record<string, any>>)
        .find((receipt) => receipt.id === response.receipt.id);
      expect(persisted).toBeDefined();
      expect(persisted?.sessionId).toBe(sessionId);
      expect(persisted?.metadata?.skillForgeCloseout).toEqual({
        action: "record-no-skill",
        shouldCreateCandidate: false,
        noSkillReason: reason,
        recommendation: {
          tier: response.recommendation.tier,
          suggestedAction: "record-no-skill",
          confidence: response.recommendation.confidence,
          noSkillReason: reason
        }
      });
      expect(persisted?.metadata?.skillForgeCloseout).not.toHaveProperty("targetSkillId");
      expect(persisted?.metadata?.skillForgeCloseout).not.toHaveProperty("targetSkillName");
      expect(persisted?.metadata?.skillForgeCloseout).not.toHaveProperty("candidateName");
      expect(persisted?.metadata?.skillForgeCloseout?.recommendation).not.toHaveProperty("candidateName");

      const journal = readFileSync(storePath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { type?: string });
      expect(journal.some((event) => event.type === "skill")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("emits compact aggregate output by default and restores full payload with --verbose", async () => {
    const compact = await runHub(["skill-forge-aggregate", "--json", "--actor", "agent_codex"]);
    expect(compact.status).toBe(0);
    const compactPayload = parseJson(compact.stdout);
    expect(compactPayload.clusterCount).toBeGreaterThanOrEqual(0);
    expect(compactPayload.persisted).toBeGreaterThanOrEqual(0);

    const verbose = await runHub(["skill-forge-aggregate", "--json", "--verbose", "--actor", "agent_codex"]);
    expect(verbose.status).toBe(0);
    const verbosePayload = parseJson(verbose.stdout);
    expect(Array.isArray(verbosePayload.clusters)).toBe(true);
    expect(verbosePayload.clusterCount).toBeUndefined();
  });

  it("marks war-room idempotent replays", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-warroom-replay-"));
    try {
      const env = { SERAI_STORE_PATH: join(dir, "store.jsonl") };
      const args = [
        "war-room-emit",
        "--json",
        "--warEventType",
        "workflow_state_changed",
        "--title",
        "planning",
        "--actor",
        "agent_codex",
        "--idempotencyKey",
        "war-room-test-key"
      ];
      const first = await runHub(args, env);
      expect(first.status).toBe(0);
      expect(parseJson(first.stdout).idempotent).toBe(false);

      const second = await runHub(args, env);
      expect(second.status).toBe(0);
      expect(parseJson(second.stdout).idempotent).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("generated skill documentation drift guard", () => {
  function walkMarkdown(root: string): string[] {
    if (!statSync(root, { throwIfNoEntry: false })) return [];
    return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
      const path = join(root, entry.name);
      if (entry.isDirectory()) return walkMarkdown(path);
      return entry.isFile() && entry.name.endsWith(".md") ? [path] : [];
    });
  }

  it("keeps documented hub flags registered in the CLI", () => {
    const source = readFileSync(resolve(workspaceRoot, "apps/cli/src/index.ts"), "utf8");
    const declared = declaredCliFlags(source);

    const failures: string[] = [];
    for (const file of [...walkMarkdown(resolve(workspaceRoot, ".agents/skills")), ...walkMarkdown(resolve(workspaceRoot, ".claude/skills"))]) {
      const relative = file.slice(workspaceRoot.length + 1).replace(/\\/g, "/");
      const text = readFileSync(file, "utf8");
      for (const command of text.matchAll(/hub\s+[^`\n]*/g)) {
        for (const flag of command[0].matchAll(/--([A-Za-z][A-Za-z0-9_-]*)/g)) {
          const name = requiredFlagNameCapture(flag);
          if (!declared.has(name)) failures.push(`${relative}: --${name} in \`${command[0].trim()}\``);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("counts canonical aliases only while their CLI registration remains present", () => {
    const source = readFileSync(resolve(workspaceRoot, "apps/cli/src/index.ts"), "utf8");
    const registration = "aliases: [...(HOOK_FLAG_SCHEMA.goal.aliases ?? [])]";
    expect(source).toContain(registration);
    const registered = declaredCliFlags(source);
    expect(registered.has("goalId")).toBe(true);
    expect(registered.has("goal-id")).toBe(true);
    const withoutAliases = declaredCliFlags(source.replace(registration, "aliases: []"));
    expect(withoutAliases.has("goalId")).toBe(false);
    expect(withoutAliases.has("goal-id")).toBe(false);
    expect(withoutAliases.has("goal")).toBe(true);
  });

  it("keeps an executable no-skill CLI example in the Skill Forge closeout contract", () => {
    const text = readFileSync(resolve(workspaceRoot, ".agents/skills/serai-skill-forge/SKILL.md"), "utf8");
    expect(text).toContain("hub skill-forge \\");
    expect(text).toContain('--noSkillReason "One-off scoped work; no reusable procedure emerged."');
    expect(text).toContain("hub hook-stop --surface <surface> --noSkillReason");
  });

  it("keeps the commit skill from pushing delegated or explicit no-push lanes", (context) => {
    // A private-repo source-command wrapper; the public export does not carry it.
    requireExportedPath(context, ".agents/skills/source-command-commit/SKILL.md");
    const text = readFileSync(resolve(workspaceRoot, ".agents/skills/source-command-commit/SKILL.md"), "utf8");
    expect(text).toContain("delegated/review lane");
    expect(text).toContain("no-push intent");
    expect(text).toContain("Do not push");
    expect(text).toContain("report the commit SHAs for the integrator");
    expect(text).toContain("operator publish intent");
  });

  // The sibling guard above only inspects flags that appear inside a literal `hub ...`
  // command string. A skill that names a flag in prose — "pass `--goalId <id>` to
  // context-frame" — slipped through it, and the documented spelling hard-failed at the
  // oclif parser for anyone who followed the docs (serai-goals/SKILL.md vs the `goal`
  // flag). Inline code spans that are *just* a flag are documentation of a flag no matter
  // what sentence surrounds them, so they get checked too.
  it("keeps flags documented as bare inline code spans registered in the CLI", () => {
    // Flags belonging to other CLIs the skills legitimately instruct agents to run.
    // Anything not on this list must be a real hub flag or an alias of one.
    const foreignCliFlags = new Set([
      // `codex exec` sandbox/trust switches quoted verbatim in the fleet runbook.
      "dangerously-bypass-approvals-and-sandbox",
      "dangerously-bypass-hook-trust",
      "enable",
      "ignore-user-config"
    ]);

    // SKR-9 lane F: `.agents/skills/serai-omp-fleet/SKILL.md` (with its references/) is a runbook
    // for the `omp` CLI and quotes its switches verbatim. Scoped PER FILE rather than dropped into
    // the global set above, because names like `--print`, `--export`, and `--cwd` are generic
    // enough that a global allowlist would stop the guard catching them in a skill that meant a
    // hub flag.
    const ompRunbookFlags = new Set([
      "add-dir",
      "advisor",
      "approval-mode",
      "cwd",
      "export",
      "from-claude",
      "max-time",
      "no-extensions",
      "no-lsp",
      "no-session",
      "no-skills",
      "no-tools",
      "plan-yolo",
      "plan-yolo-into",
      "prewalk",
      "prewalk-into",
      "print",
      "print-thoughts",
      "session-dir",
      "thinking"
    ]);
    const foreignCliFlagsByFile = new Map<string, ReadonlySet<string>>([
      [".agents/skills/serai-omp-fleet/SKILL.md", ompRunbookFlags],
      // B-SKILL-DOCS-HYGIENE moved the runbook's dated evidence into references/; the omp switches
      // it quotes moved with it, so the same per-file allowlist follows each moved file by name.
      [".agents/skills/serai-omp-fleet/references/fleet-sizing.md", ompRunbookFlags],
      [".agents/skills/serai-omp-fleet/references/last-verified.md", ompRunbookFlags],
      // The delegation-policy skill names omp's lane budget switch when it explains the runtime split.
      [".agents/skills/fable-orchestration/SKILL.md", new Set(["max-time"])]
    ]);

    const source = readFileSync(resolve(workspaceRoot, "apps/cli/src/index.ts"), "utf8");
    const declared = declaredCliFlags(source);

    const failures: string[] = [];
    for (const file of [...walkMarkdown(resolve(workspaceRoot, ".agents/skills")), ...walkMarkdown(resolve(workspaceRoot, ".claude/skills"))]) {
      const relative = file.slice(workspaceRoot.length + 1).replace(/\\/g, "/");
      const text = readFileSync(file, "utf8");
      for (const span of text.matchAll(/`--([A-Za-z][A-Za-z0-9_-]*)[^`]*`/g)) {
        const flag = span[1];
        if (!flag || declared.has(flag) || foreignCliFlags.has(flag)) continue;
        if (foreignCliFlagsByFile.get(relative)?.has(flag)) continue;
        failures.push(`${relative}: --${flag} in \`${span[0].trim()}\``);
      }
    }
    expect(failures).toEqual([]);
  });

  it("keeps documented run-event and inbound-status literals aligned to source enums", () => {
    const runEventsSource = readFileSync(resolve(workspaceRoot, "packages/core/src/run-events.ts"), "utf8");
    const runEventBlock = runEventsSource.match(/export const runEventKinds:[\s\S]*?\];/)?.[0] ?? "";
    const runEvents = new Set([...runEventBlock.matchAll(/"([^"]+)"/g)].map((match) => match[1]));
    const workflowSkill = readFileSync(resolve(workspaceRoot, ".agents/skills/serai-workflows/SKILL.md"), "utf8");
    const documentedEvents = [...(workflowSkill.match(/Event types include ([^.]+)\./)?.[1] ?? "").matchAll(/`([^`]+)`/g)].map((match) => match[1]);
    expect(documentedEvents.length).toBeGreaterThan(0);
    expect(documentedEvents.filter((event) => !runEvents.has(event))).toEqual([]);

    const enumSource = readFileSync(resolve(workspaceRoot, "apps/cli/src/cli-enums.ts"), "utf8");
    const inboundBlock = enumSource.match(/inboundEventStatuses = \[([^\]]+)\]/)?.[1] ?? "";
    const inboundStatuses = new Set([...inboundBlock.matchAll(/"([^"]+)"/g)].map((match) => match[1]));
    const triggerSkill = readFileSync(resolve(workspaceRoot, ".agents/skills/serai-triggers-events/SKILL.md"), "utf8");
    const documentedStatuses = new Set<string>();
    for (const angle of triggerSkill.matchAll(/--inboundStatus <([^>]+)>/g)) {
      const values = angle[1];
      if (!values) continue;
      for (const value of values.split("|")) documentedStatuses.add(value);
    }
    for (const backtickList of triggerSkill.matchAll(/status`? \(([^)]+)\)/g)) {
      const values = backtickList[1];
      if (!values) continue;
      for (const value of values.matchAll(/`([^`]+)`/g)) {
        if (value[1]) documentedStatuses.add(value[1]);
      }
    }
    expect([...documentedStatuses].filter((status) => !inboundStatuses.has(status))).toEqual([]);
  });
});
