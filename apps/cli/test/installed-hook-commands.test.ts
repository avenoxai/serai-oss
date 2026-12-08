import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  CLAUDE_CODE_POSTTOOL_MATCHER,
  CLAUDE_CODE_PRETOOL_MATCHER,
  ensureClaudeSettings,
  ensureCodexConfig,
  ensureHermesConfig
} from "../src/connect-config.js";

/**
 * The hook command strings the installer writes into ~/.claude/settings.json,
 * ~/.codex/hooks.json and ~/.hermes/serai.json are a FROZEN contract: hooks already installed on
 * users' machines must keep matching what `hub connect` / `hub update` / `hub doctor` expect, so a
 * refactor of the hook-command grammar (A-CLI-02) must leave every written string byte-identical.
 *
 * This pins the exact ordered (event, matcher, command) list per surface for two launcher shapes —
 * the installed slim bins and a dev launcher whose checkout path needs shell quoting — plus the
 * installer's transient-path guard, which tokenizes the rendered command with the shared
 * `splitShellWords` grammar and must see a quoted path as ONE token.
 */

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");

type Launcher = "hub" | "hook";
type ExpectedHook = readonly [event: string, matcher: string | undefined, launcher: Launcher, args: string];

const SESSION_MATCHER = "startup|resume|clear|compact";

const CODEX_HOOKS: readonly ExpectedHook[] = [
  ["SessionStart", SESSION_MATCHER, "hub", "session-start --surface codex --harness"],
  ["UserPromptSubmit", undefined, "hook", "hook-prompt --surface codex --harness"],
  ["PreToolUse", ".*", "hook", "hook-pretool --surface codex --harness"],
  ["PermissionRequest", ".*", "hook", "hook-permission-request --surface codex --harness"],
  ["PostToolUse", ".*", "hook", "hook-posttool --surface codex --harness"],
  ["Stop", undefined, "hook", "hook-stop --surface codex --harness"],
  ["SessionEnd", undefined, "hook", "hook-session-end --surface codex --harness"],
  ["PreCompact", undefined, "hook", "hook-precompact --surface codex --harness"],
  ["PostCompact", undefined, "hook", "hook-postcompact --surface codex --harness"],
  ["SubagentStart", undefined, "hook", "hook-subagent-start --surface codex --harness"],
  ["SubagentStop", undefined, "hook", "hook-subagent-stop --surface codex --harness"]
];

const CLAUDE_HOOKS: readonly ExpectedHook[] = [
  ["SessionStart", SESSION_MATCHER, "hub", "session-start --surface claude-code --harness"],
  ["UserPromptSubmit", undefined, "hook", "hook-prompt --surface claude-code --harness"],
  ["PreToolUse", CLAUDE_CODE_PRETOOL_MATCHER, "hook", "hook-pretool --surface claude-code --harness"],
  ["PostToolUse", CLAUDE_CODE_POSTTOOL_MATCHER, "hook", "hook-posttool --surface claude-code --harness"],
  ["Stop", undefined, "hook", "hook-stop --surface claude-code --harness"],
  ["PreCompact", undefined, "hook", "hook-precompact --surface claude-code --harness"],
  ["PostCompact", undefined, "hook", "hook-postcompact --surface claude-code --harness"]
];

const HERMES_HOOKS: readonly (readonly [key: string, launcher: Launcher, args: string])[] = [
  ["sessionStart", "hub", "session-start --surface hermes --harness --syncSkills"],
  ["userPromptSubmit", "hook", "hook-prompt --surface hermes --harness"],
  ["preToolUse", "hook", "hook-pretool --surface hermes --harness"],
  ["postToolUse", "hook", "hook-posttool --surface hermes --harness"],
  ["preCompact", "hook", "hook-precompact --surface hermes --harness"],
  ["postCompact", "hook", "hook-postcompact --surface hermes --harness"],
  ["stop", "hook", "hook-stop --surface hermes --harness"],
  ["heartbeat", "hub", "agent-heartbeat --surface hermes --presence online --json"]
];

const LAUNCHER_SHAPES = [
  { name: "installed slim bins", hub: "hub", hook: "hub-hook" },
  {
    name: "dev launcher in a checkout path that needs quoting",
    hub: "/usr/local/bin/node '/opt/Serai Hub/apps/cli/bin/dev-hook.mjs'",
    hook: "/usr/local/bin/node '/opt/Serai Hub/apps/cli/bin/dev-hook.mjs'"
  }
] as const;

interface WrittenHook {
  event: string;
  matcher: string | undefined;
  type: unknown;
  command: unknown;
}

function writtenHooks(path: string): WrittenHook[] {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { hooks?: Record<string, unknown> };
  return Object.entries(parsed.hooks ?? {}).flatMap(([event, entries]) =>
    (Array.isArray(entries) ? entries : []).flatMap((entry) => {
      const record = entry as { matcher?: unknown; hooks?: unknown };
      return (Array.isArray(record.hooks) ? record.hooks : []).map((hook) => ({
        event,
        matcher: typeof record.matcher === "string" ? record.matcher : undefined,
        type: (hook as Record<string, unknown>).type,
        command: (hook as Record<string, unknown>).command
      }));
    })
  );
}

describe("installer-written hook command strings (frozen contract)", () => {
  let homeDir: string;
  const saved: Record<string, string | undefined> = {};
  const ENV_KEYS = ["SERAI_HUB_INVOCATION", "SERAI_HUB_HOOK_INVOCATION"] as const;

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "serai-installed-hooks-"));
    for (const key of ENV_KEYS) saved[key] = process.env[key];
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(homeDir, { recursive: true, force: true });
  });

  function useLauncher(shape: { hub: string; hook: string }): (launcher: Launcher, args: string) => string {
    process.env.SERAI_HUB_INVOCATION = shape.hub;
    process.env.SERAI_HUB_HOOK_INVOCATION = shape.hook;
    return (launcher, args) => `${launcher === "hub" ? shape.hub : shape.hook} ${args}`;
  }

  it.each(LAUNCHER_SHAPES)("writes the exact Codex hook commands for $name", (shape) => {
    const command = useLauncher(shape);
    ensureCodexConfig(homeDir);
    expect(writtenHooks(join(homeDir, ".codex", "hooks.json"))).toEqual(
      CODEX_HOOKS.map(([event, matcher, launcher, args]) => ({ event, matcher, type: "command", command: command(launcher, args) }))
    );
  });

  it.each(LAUNCHER_SHAPES)("writes the exact Claude Code hook commands for $name", (shape) => {
    const command = useLauncher(shape);
    ensureClaudeSettings(homeDir);
    expect(writtenHooks(join(homeDir, ".claude", "settings.json"))).toEqual(
      CLAUDE_HOOKS.map(([event, matcher, launcher, args]) => ({ event, matcher, type: "command", command: command(launcher, args) }))
    );
  });

  it.each(LAUNCHER_SHAPES)("writes the exact Hermes runtime hook commands for $name", (shape) => {
    const command = useLauncher(shape);
    ensureHermesConfig(homeDir, {}, { repoRoot });
    const contract = JSON.parse(readFileSync(join(homeDir, ".hermes", "serai.json"), "utf8")) as { hooks?: Record<string, unknown> };
    expect(Object.entries(contract.hooks ?? {})).toEqual(HERMES_HOOKS.map(([key, launcher, args]) => [key, command(launcher, args)]));
  });

  it("spells the slim-bin Claude Code PreToolUse hook exactly as installed hooks carry it", () => {
    useLauncher(LAUNCHER_SHAPES[0]);
    ensureClaudeSettings(homeDir);
    const preTool = writtenHooks(join(homeDir, ".claude", "settings.json")).find((hook) => hook.event === "PreToolUse");
    expect(preTool?.command).toBe("hub-hook hook-pretool --surface claude-code --harness");
  });

  it("round-trips the real installer's current runtime when its executable has a nonstandard name", () => {
    // Run the installer and reader in an actual renamed Node process. No process/grammar mock:
    // hosted runners can launch node.real, and the installer records process.execPath verbatim.
    const runtime = join(homeDir, process.platform === "win32" ? "node.renamed.exe" : "node.real");
    copyFileSync(process.execPath, runtime);
    const probe = join(homeDir, "runtime-roundtrip.mjs");
    const installerUrl = pathToFileURL(resolve(here, "../src/connect-config.ts")).href;
    const grammarUrl = pathToFileURL(resolve(here, "../src/hook-command-grammar.ts")).href;
    const expected = [
      { path: join(homeDir, ".claude", "settings.json"), surface: "claude-code", hooks: CLAUDE_HOOKS },
      { path: join(homeDir, ".codex", "hooks.json"), surface: "codex", hooks: CODEX_HOOKS }
    ];
    writeFileSync(probe, `
      import { readFileSync } from "node:fs";
      import { dirname, join } from "node:path";
      import { ensureClaudeSettings, ensureCodexConfig } from ${JSON.stringify(installerUrl)};
      import { commandHasHookPrefix, isNodeLikeRuntime, splitShellWords } from ${JSON.stringify(grammarUrl)};
      const home = ${JSON.stringify(homeDir)};
      const options = { allowTransientPaths: true };
      ensureClaudeSettings(home, options);
      ensureCodexConfig(home, options);
      const matches = ${JSON.stringify(expected)}.flatMap(({ path, surface, hooks }) => {
        const settings = JSON.parse(readFileSync(path, "utf8"));
        return hooks.map(([event, , , args]) => {
          const command = settings.hooks[event][0].hooks[0].command;
          return { surface, event, runtime: splitShellWords(command)[0],
            recognized: commandHasHookPrefix(command, args.split(" ").slice(0, 3)) };
        });
      });
      const hook = "hook-stop --surface claude-code --harness";
      const prefix = ["hook-stop", "--surface", "claude-code"];
      const launcher = ${JSON.stringify(resolve(here, "../bin/dev-hook.mjs"))};
      const quote = (word) => JSON.stringify(word);
      const otherRuntime = join(dirname(process.execPath), "untrusted", process.execPath.split(/[\\\\/]/).pop());
      const negatives = [
        quote(otherRuntime) + " " + quote(launcher) + " " + hook,
        "node.real " + quote(launcher) + " " + hook,
        quote(process.execPath) + " unknown.js " + hook,
        "env " + quote(process.execPath) + " " + quote(launcher) + " " + hook
      ].map((command) => commandHasHookPrefix(command, prefix));
      const repeated = [...ensureClaudeSettings(home, options), ...ensureCodexConfig(home, options)];
      console.log(JSON.stringify({ runtime: process.execPath, currentRuntime: isNodeLikeRuntime(process.execPath),
        otherRuntime: isNodeLikeRuntime(otherRuntime), matches, negatives, repeated }));
    `);
    const run = spawnSync(runtime, ["--import", pathToFileURL(resolve(repoRoot, "node_modules/tsx/dist/loader.mjs")).href, probe], {
      cwd: resolve(here, ".."),
      encoding: "utf8",
      timeout: 25_000,
      env: { ...process.env, PATH: "", SERAI_HUB_INVOCATION: undefined, SERAI_HUB_HOOK_INVOCATION: undefined,
        TSX_TSCONFIG_PATH: resolve(here, "../tsconfig.source.json") }
    });
    expect(run.error, run.stderr).toBeUndefined();
    expect(run.status, run.stderr).toBe(0);
    const result = JSON.parse(run.stdout) as {
      runtime: string; currentRuntime: boolean; otherRuntime: boolean;
      matches: Array<{ surface: string; event: string; runtime: string; recognized: boolean }>;
      negatives: boolean[]; repeated: Array<{ action: string }>;
    };
    // process.execPath is the resolved path (macOS temp dirs sit behind the /var -> /private/var link).
    const installedRuntime = realpathSync(runtime);
    expect(result.runtime).toBe(installedRuntime);
    expect(result.otherRuntime).toBe(false);
    expect(result.matches).toHaveLength(CLAUDE_HOOKS.length + CODEX_HOOKS.length);
    for (const match of result.matches) {
      expect(match.runtime, `${match.surface}/${match.event}`).toBe(installedRuntime);
      expect(match.recognized, `${match.surface}/${match.event}`).toBe(true);
    }
    expect(result.currentRuntime).toBe(true);
    expect(result.negatives).toEqual([false, false, false, false]);
    expect(result.repeated.every((entry) => entry.action === "skip-unchanged")).toBe(true);
  });

  it.each([
    {
      name: "a single-quoted /tmp checkout path containing a space",
      hook: "/usr/local/bin/node '/tmp/serai checkout/apps/cli/bin/dev-hook.mjs'",
      token: "/tmp/serai checkout/apps/cli/bin/dev-hook.mjs"
    },
    {
      name: "a double-quoted /var/folders checkout path containing a space",
      hook: "/usr/local/bin/node \"/var/folders/xy/serai checkout/apps/cli/bin/dev-hook.mjs\"",
      token: "/var/folders/xy/serai checkout/apps/cli/bin/dev-hook.mjs"
    },
    {
      name: "an unquoted fleet-cache checkout path",
      hook: "node /Users/someone/.serai/cache/fleets/lane-1/apps/cli/bin/dev-hook.mjs",
      token: "/Users/someone/.serai/cache/fleets/lane-1/apps/cli/bin/dev-hook.mjs"
    }
  ])("refuses to install hooks whose launcher sits on $name, naming the whole unquoted token", ({ hook, token }) => {
    useLauncher({ hub: "hub", hook });
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    expect(() => ensureClaudeSettings(homeDir)).toThrowError(new RegExp(`resolved to transient path ${escaped}; refusing to write Serai hook/MCP wiring`));
    expect(() => ensureCodexConfig(homeDir)).toThrowError(new RegExp(`resolved to transient path ${escaped}; refusing`));
    expect(existsSync(join(homeDir, ".claude", "settings.json"))).toBe(false);
    expect(existsSync(join(homeDir, ".codex", "hooks.json"))).toBe(false);
  });
});
