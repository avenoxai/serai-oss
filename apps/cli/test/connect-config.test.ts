import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  CLAUDE_CODE_POSTTOOL_MATCHER,
  CLAUDE_CODE_PRETOOL_MATCHER,
  ensureClaudeSettings,
  ensureCodexConfig,
  ensureHermesConfig,
  forbiddenGeneratedPath,
  hermesHubSkillsRoot,
  inspectHermesManagedConfig,
  inspectHermesManagedSkillsConfig,
  updateHermesManagedConfig,
  upsertTomlTableKey,
  upsertTomlRootKey
} from "../src/connect-config.js";
import { seraiMcpServerEntry } from "../src/wire.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");

function makeTempHome(): string {
  return mkdtempSync(join(tmpdir(), "serai-connect-config-"));
}

function commandFor(entries: unknown, expectedSubcommand: string): { matcher?: string; command: string; type: unknown } {
  if (!Array.isArray(entries)) throw new Error("expected hook entries array");
  for (const entry of entries) {
    const record = entry as Record<string, unknown>;
    const hooks = record.hooks;
    if (!Array.isArray(hooks)) continue;
    for (const hook of hooks) {
      const hookRecord = hook as Record<string, unknown>;
      const command = hookRecord.command;
      if (typeof command === "string" && command.includes(expectedSubcommand)) {
        return {
          matcher: typeof record.matcher === "string" ? record.matcher : undefined,
          command,
          type: hookRecord.type
        };
      }
    }
  }
  throw new Error(`missing command ${expectedSubcommand}`);
}

describe("connect-config writers", () => {
  let homeDir: string;
  let previousHubInvocation: string | undefined;
  let previousHubHookInvocation: string | undefined;
  let previousPath: string | undefined;

  beforeEach(() => {
    homeDir = makeTempHome();
    previousHubInvocation = process.env.SERAI_HUB_INVOCATION;
    previousHubHookInvocation = process.env.SERAI_HUB_HOOK_INVOCATION;
    previousPath = process.env.PATH;
    const binDir = join(homeDir, "bin");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, "hub"), "#!/bin/sh\nexit 0\n", "utf8");
    writeFileSync(join(binDir, "hub-hook"), "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(join(binDir, "hub"), 0o755);
    chmodSync(join(binDir, "hub-hook"), 0o755);
    process.env.PATH = `${binDir}${delimiter}${previousPath ?? ""}`;
    process.env.SERAI_HUB_INVOCATION = "hub";
    process.env.SERAI_HUB_HOOK_INVOCATION = "hub-hook";
  });

  afterEach(() => {
    if (previousHubInvocation === undefined) delete process.env.SERAI_HUB_INVOCATION;
    else process.env.SERAI_HUB_INVOCATION = previousHubInvocation;
    if (previousHubHookInvocation === undefined) delete process.env.SERAI_HUB_HOOK_INVOCATION;
    else process.env.SERAI_HUB_HOOK_INVOCATION = previousHubHookInvocation;
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    rmSync(homeDir, { recursive: true, force: true });
  });

  it("matches only the requested TOML header and keeps hashes inside quoted table names", () => {
    const original = [
      '# [features] # commented-out table',
      '[features.extra] # different table',
      'hooks = false',
      '[[features]] # array of tables',
      'hooks = false',
      '["features#owner"] # quoted hash',
      'hooks = false',
      '  [features]\t# real target',
      'hooks = false',
      ''
    ].join("\n");
    const updated = upsertTomlTableKey(original, "features", "hooks", "true");
    expect(updated).toBe(original.replace('  [features]\t# real target\nhooks = false', '  [features]\t# real target\nhooks = true'));
    expect(upsertTomlTableKey(updated, '"features#owner"', "hooks", "true"))
      .toBe(updated.replace('["features#owner"] # quoted hash\nhooks = false', '["features#owner"] # quoted hash\nhooks = true'));
  });

  it.each(['"""', "'''"])("ignores commented header examples inside multiline strings (%s)", (delimiter) => {
    const original = [
      `instructions = ${delimiter}`,
      '[features] # example in documentation',
      'hooks = false',
      delimiter,
      '[features] # real settings',
      'hooks = false',
      ''
    ].join("\n");
    expect(upsertTomlTableKey(original, "features", "hooks", "true"))
      .toBe(original.replace('[features] # real settings\nhooks = false', '[features] # real settings\nhooks = true'));
  });

  it.each([
    'title = "# and \'\'\' stay inside a basic string"',
    "title = 'a literal string with \"\"\" inside'",
    '# ignored triple quotes: """',
    'title = """a one-line multiline string"""',
    'title = """an escaped delimiter \\""" stays in the string\n[features] # example\nhooks = false\n"""'
  ])("ignores string/comment delimiters when finding a real header: %s", (prefix) => {
    const original = `${prefix}\n[features] # actual\nhooks = false\n`;
    expect(upsertTomlTableKey(original, "features", "hooks", "true"))
      .toBe(`${prefix}\n[features] # actual\nhooks = true\n`);
  });

  it("preserves multiline examples inside the target table", () => {
    const original = '[features] # actual\nnotes = """\n[features] # example\nhooks = false\n"""\nhooks = false\n';
    expect(upsertTomlTableKey(original, "features", "hooks", "true"))
      .toBe('[features] # actual\nnotes = """\n[features] # example\nhooks = false\n"""\nhooks = true\n');
  });

  it.each(['"', "'"])("consumes closing multiline quote runs before trailing comments (%s)", (quote) => {
    for (const length of [4, 5]) {
      const instructions = `instructions = ${quote.repeat(3)}\nexample\n${quote.repeat(length)} # ${quote.repeat(4)}\n`;
      const original = `${instructions}[features] # real\nhooks = false\n`;
      expect(upsertTomlTableKey(original, "features", "hooks", "true"))
        .toBe(`${instructions}[features] # real\nhooks = true\n`);
      expect(upsertTomlRootKey(original, "approval_policy", '"on-request"'))
        .toBe(`${instructions}approval_policy = "on-request"\n[features] # real\nhooks = false\n`);
    }
  });

  it.each(['"""', "'''"])("preserves multiline root instructions through full Codex config updates (%s)", (delimiter) => {
    const instructions = `instructions = ${delimiter}\n[features] # example\napproval_policy = "never"\n\n\nhooks = false\n${delimiter}\n`;
    expect(upsertTomlRootKey(instructions, "approval_policy", '"on-request"'))
      .toBe(`${instructions}approval_policy = "on-request"\n`);
    const configPath = join(homeDir, ".codex", "config.toml");
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, instructions + '[features] # actual\nhooks = false\n');
    ensureCodexConfig(homeDir);
    const written = readFileSync(configPath, "utf8");
    expect(written).toContain(instructions);
    expect(written).toContain('approval_policy = "on-request"\n[features] # actual\nhooks = true');
    expect(ensureCodexConfig(homeDir).every((result) => result.action === "skip-unchanged")).toBe(true);
  });

  it("updates commented Codex TOML tables without duplicating them", () => {
    const configPath = join(homeDir, ".codex", "config.toml");
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, [
      '[features] # operator feature settings',
      'hooks = false',
      'custom_feature = true',
      '[mcp_servers.serai]# keep server tuning',
      'command = "old-hub"',
      'args = []',
      'startup_timeout_sec = 42',
      '[mcp_servers.serai.env] \t# keep extra env',
      'SERAI_MCP_SURFACE = "old-surface"',
      'EXTRA_SETTING = "keep-me"',
      '[shell_environment_policy.set] # shell settings',
      'SERAI_INVOKING_SURFACE = "old-surface"',
      'OWNER_SETTING = "unchanged"',
      ''
    ].join("\n"));

    ensureCodexConfig(homeDir);
    const written = readFileSync(configPath, "utf8");
    for (const table of ["features", "mcp_servers.serai", "mcp_servers.serai.env", "shell_environment_policy.set"]) {
      expect(written.split("\n").filter((line) => line.trimStart().startsWith(`[${table}]`))).toHaveLength(1);
    }
    expect(written).toContain('[features] # operator feature settings\nhooks = true');
    expect(written).toContain('[mcp_servers.serai]# keep server tuning');
    expect(written).toContain('custom_feature = true');
    expect(written).toContain('startup_timeout_sec = 42');
    expect(written).toContain('EXTRA_SETTING = "keep-me"');
    expect(written).toContain('OWNER_SETTING = "unchanged"');
    expect(written).toContain('SERAI_MCP_SURFACE = "codex"');
    expect(written).toContain('SERAI_INVOKING_SURFACE = "codex"');
    expect(written).not.toContain('old-hub');
    expect(written).not.toContain('old-surface');
    expect(ensureCodexConfig(homeDir).every((result) => result.action === "skip-unchanged")).toBe(true);
    expect(readFileSync(configPath, "utf8")).toBe(written);
  });

  it("renders Codex hooks for every supported 2026 event with command hook shapes", () => {
    ensureCodexConfig(homeDir);
    const raw = JSON.parse(readFileSync(join(homeDir, ".codex", "hooks.json"), "utf8")) as {
      hooks?: Record<string, unknown>;
    };
    const hooks = raw.hooks ?? {};

    const expectedHooks = [
      ["SessionStart", "session-start --surface codex --harness", "startup|resume|clear|compact"],
      ["UserPromptSubmit", "hook-prompt --surface codex --harness", undefined],
      ["PreToolUse", "hook-pretool --surface codex --harness", ".*"],
      ["PermissionRequest", "hook-permission-request --surface codex --harness", ".*"],
      ["PostToolUse", "hook-posttool --surface codex --harness", ".*"],
      ["Stop", "hook-stop --surface codex --harness", undefined],
      ["SessionEnd", "hook-session-end --surface codex --harness", undefined],
      ["PreCompact", "hook-precompact --surface codex --harness", undefined],
      ["PostCompact", "hook-postcompact --surface codex --harness", undefined],
      ["SubagentStart", "hook-subagent-start --surface codex --harness", undefined],
      ["SubagentStop", "hook-subagent-stop --surface codex --harness", undefined]
    ] as const;

    expect(Object.keys(hooks).sort()).toEqual(expectedHooks.map(([eventName]) => eventName).sort());
    for (const [eventName, subcommand, matcher] of expectedHooks) {
      const hook = commandFor(hooks[eventName], subcommand);
      expect(hook.type).toBe("command");
      expect(hook.matcher).toBe(matcher);
      expect(hook.command).not.toContain("--json");
    }
  });

  it("refuses to write hook or MCP wiring that points at transient checkout paths", () => {
    process.env.SERAI_HUB_INVOCATION = "/tmp/deleted-serai/apps/cli/bin/dev-hook.mjs";
    process.env.SERAI_HUB_HOOK_INVOCATION = "/tmp/deleted-serai/apps/cli/bin/dev-hook.mjs";
    expect(() => ensureCodexConfig(homeDir)).toThrowError(/transient path .*refusing to write Serai hook\/MCP wiring/);
  });

  // READMEFU-10: macOS realpaths /tmp to /private/tmp and /var/folders to /private/var/folders, so
  // a checkout reached through `pwd -P`, a git worktree or a physical TMPDIR arrives in the
  // physical spelling. Every spelling of a temp root must hit the same refusal. The invocation
  // strings are literal on purpose: the ambient TMPDIR spelling must not decide what is covered.
  it.each([
    "/private/tmp/deleted-serai/apps/cli/bin/dev-hook.mjs",
    "/private/var/folders/ab/cd0000gn/T/deleted-serai/apps/cli/bin/dev-hook.mjs",
    "/var/tmp/deleted-serai/apps/cli/bin/dev-hook.mjs",
    "/private/var/tmp/deleted-serai/apps/cli/bin/dev-hook.mjs",
    "/dev/shm/deleted-serai/apps/cli/bin/dev-hook.mjs",
    "/Users/someone/../../private/tmp/deleted-serai/apps/cli/bin/dev-hook.mjs"
  ])("refuses hook and MCP wiring whose hub command resolves under %s", (invocation) => {
    process.env.SERAI_HUB_INVOCATION = invocation;
    process.env.SERAI_HUB_HOOK_INVOCATION = invocation;
    expect(() => ensureCodexConfig(homeDir)).toThrowError(/transient path .*refusing to write Serai hook\/MCP wiring/);
    expect(() => ensureClaudeSettings(homeDir)).toThrowError(/transient path .*refusing to write Serai hook\/MCP wiring/);
    expect(existsSync(join(homeDir, ".codex", "hooks.json"))).toBe(false);
    expect(existsSync(join(homeDir, ".claude", "settings.json"))).toBe(false);
  });

  it("still writes a physical temp spelling when the caller opts into transient paths", () => {
    const invocation = "/private/tmp/deleted-serai/apps/cli/bin/dev-hook.mjs";
    process.env.SERAI_HUB_INVOCATION = invocation;
    process.env.SERAI_HUB_HOOK_INVOCATION = invocation;
    ensureCodexConfig(homeDir, { allowTransientPaths: true });
    const raw = JSON.parse(readFileSync(join(homeDir, ".codex", "hooks.json"), "utf8")) as { hooks?: Record<string, unknown> };
    expect(commandFor(raw.hooks?.Stop, "hook-stop --surface codex --harness").command).toContain(invocation);
  });

  // A persistent-looking spelling that is only a symlink into a temp directory is the same hazard
  // one indirection later: the durable hook would execute whatever lands in the temp directory.
  describe("symlinks into a temp root", () => {
    // The link has to live OUTSIDE every temp root, so it goes under the package's ignored
    // node_modules rather than under the OS temp dir.
    const linkParent = join(repoRoot, "apps", "cli", "node_modules", ".serai-connect-config-links");
    let link: string;

    beforeEach(() => {
      mkdirSync(linkParent, { recursive: true });
      link = join(mkdtempSync(join(linkParent, "case-")), "hub-link");
    });

    afterEach(() => {
      rmSync(dirname(link), { recursive: true, force: true });
    });

    // The target is created under a literal temp root: the suite's own home follows TMPDIR, which a
    // gate or CI run may point at a persistent directory.
    it.skipIf(process.platform === "win32")("refuses a command whose path is a symlink into a temp directory", () => {
      const tempTarget = mkdtempSync("/tmp/serai-connect-config-target-");
      writeFileSync(join(tempTarget, "hub"), "#!/bin/sh\nexit 0\n", "utf8");
      chmodSync(join(tempTarget, "hub"), 0o755);
      symlinkSync(join(tempTarget, "hub"), link);
      process.env.SERAI_HUB_INVOCATION = link;
      process.env.SERAI_HUB_HOOK_INVOCATION = link;
      expect(() => ensureCodexConfig(homeDir)).toThrowError(/transient path .*refusing to write Serai hook\/MCP wiring/);
      expect(existsSync(join(homeDir, ".codex", "hooks.json"))).toBe(false);
      rmSync(tempTarget, { recursive: true, force: true });
    });

    it.skipIf(forbiddenGeneratedPath(repoRoot))("accepts a symlink whose target is persistent", () => {
      const target = join(dirname(link), "hub-target");
      writeFileSync(target, "#!/bin/sh\nexit 0\n", "utf8");
      chmodSync(target, 0o755);
      symlinkSync(target, link);
      process.env.SERAI_HUB_INVOCATION = link;
      process.env.SERAI_HUB_HOOK_INVOCATION = link;
      ensureCodexConfig(homeDir);
      const raw = JSON.parse(readFileSync(join(homeDir, ".codex", "hooks.json"), "utf8")) as { hooks?: Record<string, unknown> };
      expect(commandFor(raw.hooks?.Stop, "hook-stop --surface codex --harness").command).toContain(link);
    });
  });

  it("renders Codex and Claude Code hook parity with resolvable launchers", () => {
    ensureCodexConfig(homeDir);
    ensureClaudeSettings(homeDir);
    const codex = JSON.parse(readFileSync(join(homeDir, ".codex", "hooks.json"), "utf8")) as {
      hooks?: Record<string, unknown>;
    };
    const claude = JSON.parse(readFileSync(join(homeDir, ".claude", "settings.json"), "utf8")) as {
      hooks?: Record<string, unknown>;
    };

    const commonEvents = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "PreCompact", "PostCompact"];
    expect(Object.keys(claude.hooks ?? {}).sort()).toEqual([...commonEvents].sort());
    expect(Object.keys(codex.hooks ?? {}).sort()).toEqual([...commonEvents, "SessionEnd", "PermissionRequest", "SubagentStart", "SubagentStop"].sort());
    expect(commandFor(claude.hooks?.PreToolUse, "hook-pretool --surface claude-code --harness").matcher).toBe(CLAUDE_CODE_PRETOOL_MATCHER);
    expect(commandFor(claude.hooks?.PostToolUse, "hook-posttool --surface claude-code --harness").matcher).toBe(CLAUDE_CODE_POSTTOOL_MATCHER);
    expect(commandFor(codex.hooks?.PreToolUse, "hook-pretool --surface codex --harness").matcher).toBe(".*");
    expect(commandFor(codex.hooks?.PostToolUse, "hook-posttool --surface codex --harness").matcher).toBe(".*");

    const commands = [
      ...Object.values(codex.hooks ?? {}).flatMap((entries) => Array.isArray(entries) ? entries : []),
      ...Object.values(claude.hooks ?? {}).flatMap((entries) => Array.isArray(entries) ? entries : [])
    ].flatMap((entry) => {
      const hooks = (entry as Record<string, unknown>).hooks;
      return Array.isArray(hooks) ? hooks.map((hook) => (hook as Record<string, unknown>).command).filter((value): value is string => typeof value === "string") : [];
    });
    for (const command of commands) {
      const launcher = command.split(/\s+/)[0] ?? "";
      expect(
        (process.env.PATH ?? "").split(delimiter).some((entry) => existsSync(join(entry, launcher))),
        `launcher for ${command} should exist on PATH`
      ).toBe(true);
    }
  });

  it("stamps Claude Code as the declared runtime medium without replacing existing env", () => {
    const settingsDir = join(homeDir, ".claude");
    mkdirSync(settingsDir, { recursive: true });
    writeFileSync(join(settingsDir, "settings.json"), JSON.stringify({ env: { EXISTING_SETTING: "kept" } }), "utf8");

    ensureClaudeSettings(homeDir);

    const settings = JSON.parse(readFileSync(join(settingsDir, "settings.json"), "utf8")) as {
      env?: Record<string, string>;
    };
    expect(settings.env).toEqual({
      EXISTING_SETTING: "kept",
      SERAI_RUNTIME_MEDIUM: "claude-code"
    });
  });

  it("renders project-neutral Hermes middleware contract entries", () => {
    ensureHermesConfig(homeDir, { actorId: "agent_hermes_test" }, { repoRoot });
    const raw = readFileSync(join(homeDir, ".hermes", "serai.json"), "utf8");
    const contract = JSON.parse(raw) as {
      authoritativeBoundary?: string;
      identityHint?: { actorId?: string };
      hooks?: Record<string, string>;
      runtimeAttestationKey?: string;
    };

    expect(contract.authoritativeBoundary).toBe("runtime-cwd-repo-config");
    expect(contract.identityHint).toEqual({ actorId: "agent_hermes_test" });
    expect(contract.runtimeAttestationKey).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(join(homeDir, ".hermes", "serai.json")).mode & 0o777).toBe(0o600);
    expect(raw).not.toContain("workspaceId");
    expect(raw).not.toContain("projectId");
    expect(contract.hooks).toMatchObject({
      sessionStart: expect.stringContaining("session-start --surface hermes --harness"),
      userPromptSubmit: expect.stringContaining("hook-prompt --surface hermes --harness"),
      preToolUse: expect.stringContaining("hook-pretool --surface hermes --harness"),
      postToolUse: expect.stringContaining("hook-posttool --surface hermes --harness"),
      preCompact: expect.stringContaining("hook-precompact --surface hermes --harness"),
      postCompact: expect.stringContaining("hook-postcompact --surface hermes --harness"),
      stop: expect.stringContaining("hook-stop --surface hermes --harness"),
      heartbeat: expect.stringContaining("agent-heartbeat --surface hermes")
    });
    expect(contract.hooks?.sessionStart).toContain("--syncSkills");
  });

  it("fails before writing when an installed Hermes host lacks governed lifecycle seams", () => {
    const hostRoot = join(homeDir, ".hermes", "hermes-agent");
    mkdirSync(join(hostRoot, "tools"), { recursive: true });
    writeFileSync(join(hostRoot, "tools", "skill_manager_tool.py"), "def apply_skill_pending(payload):\n    return ''\n", "utf8");

    expect(() => ensureHermesConfig(homeDir, {}, { repoRoot })).toThrow(/lacks required Serai capabilities/i);
    expect(existsSync(join(homeDir, ".hermes", "config.yaml"))).toBe(false);
    expect(existsSync(join(homeDir, ".hermes", "serai.json"))).toBe(false);
    expect(existsSync(join(homeDir, ".hermes", "plugins", "serai-hermes"))).toBe(false);
  });

  it("installs and idempotently enables the managed Hermes plugin + surface-stamped MCP without rewriting user YAML", () => {
    const configPath = join(homeDir, ".hermes", "config.yaml");
    mkdirSync(dirname(configPath), { recursive: true });
    const userPrefix = [
      "# operator comment must remain byte-stable",
      "theme: dark",
      "plugins:",
      "  enabled: [\"user-plugin\"] # keep inline comment",
      "mcp_servers:",
      "  user-server:",
      "    command: \"user-mcp\"",
      ""
    ].join("\n");
    writeFileSync(configPath, userPrefix, "utf8");

    const first = ensureHermesConfig(homeDir, { actorId: "agent_hermes_test" }, { repoRoot });
    expect(first.map((result) => result.action)).toEqual(["write", "write", "write"]);

    const pluginDir = join(homeDir, ".hermes", "plugins", "serai-hermes");
    for (const file of ["plugin.yaml", "__init__.py", "serai_bridge.py", "heartbeat.py"]) {
      expect(existsSync(join(pluginDir, file)), file).toBe(true);
    }
    expect(existsSync(join(pluginDir, "tests"))).toBe(false);
    expect(existsSync(join(pluginDir, "__pycache__"))).toBe(false);

    const configAfterFirst = readFileSync(configPath, "utf8");
    expect(configAfterFirst).toContain("# operator comment must remain byte-stable");
    expect(configAfterFirst).toContain("theme: dark");
    expect(configAfterFirst).toContain("user-plugin");
    expect(configAfterFirst).toContain("user-server");
    const managed = inspectHermesManagedConfig(configAfterFirst);
    expect(managed.pluginEnabled).toBe(true);
    expect(managed.mcpEntry).toEqual(seraiMcpServerEntry(undefined, "hermes"));
    expect(inspectHermesManagedSkillsConfig(configAfterFirst)).toEqual({
      writeApproval: true,
      lifecycleGovernorRequired: true,
      externalDirs: [hermesHubSkillsRoot(homeDir)]
    });
    const contract = JSON.parse(readFileSync(join(homeDir, ".hermes", "serai.json"), "utf8")) as {
      skills?: { sessionStartGlobalPull?: boolean; externalRoot?: string };
      managedSkills?: { previousWriteApproval?: boolean | null; previousLifecycleGovernorRequired?: boolean | null; externalRoot?: string; externalRootPreexisting?: boolean };
    };
    expect(contract.skills).toEqual({
      sessionStartGlobalPull: true,
      externalRoot: hermesHubSkillsRoot(homeDir),
      projectSkills: "fetch-only"
    });
    expect(contract.managedSkills).toEqual({
      previousWriteApproval: null,
      previousLifecycleGovernorRequired: null,
      externalRoot: hermesHubSkillsRoot(homeDir),
      externalRootPreexisting: false
    });

    const second = ensureHermesConfig(homeDir, { actorId: "agent_hermes_test" }, { repoRoot });
    expect(second.map((result) => result.action)).toEqual(["skip-unchanged", "skip-unchanged", "skip-unchanged"]);
    expect(readFileSync(configPath, "utf8")).toBe(configAfterFirst);
    expect((configAfterFirst.match(/serai-hermes/g) ?? [])).toHaveLength(1);
    expect((configAfterFirst.match(/SERAI_MCP_SURFACE/g) ?? [])).toHaveLength(1);
  });

  it("expands an empty root flow mapping without producing invalid YAML", () => {
    const configPath = join(homeDir, ".hermes", "config.yaml");
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, "# operator comment\n{}\n", "utf8");

    ensureHermesConfig(homeDir, {}, { repoRoot });
    const first = readFileSync(configPath, "utf8");
    expect(first).toContain("# operator comment\n");
    expect(first.split(/\r?\n/)).not.toContain("{}");
    expect(inspectHermesManagedConfig(first)).toMatchObject({ pluginEnabled: true });
    expect(inspectHermesManagedSkillsConfig(first)).toEqual({
      writeApproval: true,
      lifecycleGovernorRequired: true,
      externalDirs: [hermesHubSkillsRoot(homeDir)]
    });

    ensureHermesConfig(homeDir, {}, { repoRoot });
    expect(readFileSync(configPath, "utf8")).toBe(first);
  });

  it("accepts an exact newline-free empty root document", () => {
    const input = "{}";
    expect(input.endsWith("\n")).toBe(false);

    const updated = updateHermesManagedConfig(
      input,
      seraiMcpServerEntry(undefined, "hermes"),
      hermesHubSkillsRoot(homeDir)
    );

    expect(updated.split(/\r?\n/)).not.toContain("{}");
    expect(inspectHermesManagedConfig(updated)).toMatchObject({ pluginEnabled: true });
    expect(inspectHermesManagedSkillsConfig(updated)).toEqual({
      writeApproval: true,
      lifecycleGovernorRequired: true,
      externalDirs: [hermesHubSkillsRoot(homeDir)]
    });
  });

  it("preserves CRLF and operator comments while adding managed skill config", () => {
    const input = "# operator\r\nskills:\r\n  write_approval: false # keep";
    const updated = updateHermesManagedConfig(
      input,
      seraiMcpServerEntry(undefined, "hermes"),
      hermesHubSkillsRoot(homeDir)
    );

    expect(updated).toContain("# operator\r\n");
    expect(updated).toContain("write_approval: true # keep\r\n");
    expect(updated.split("\r\n").join("")).not.toContain("\n");
    expect(updated.endsWith("\r\n")).toBe(true);
  });

  it("preserves user external directories and records the original write gate across updates", () => {
    const configPath = join(homeDir, ".hermes", "config.yaml");
    mkdirSync(dirname(configPath), { recursive: true });
    const userExternal = join(homeDir, "user-owned-skills");
    writeFileSync(configPath, [
      "skills:",
      "  write_approval: false # operator default",
      "  external_dirs:",
      `    - ${JSON.stringify(userExternal)}`,
      ""
    ].join("\n"), "utf8");

    ensureHermesConfig(homeDir, {}, { repoRoot });
    const first = readFileSync(configPath, "utf8");
    expect(inspectHermesManagedSkillsConfig(first)).toEqual({
      writeApproval: true,
      lifecycleGovernorRequired: true,
      externalDirs: [userExternal, hermesHubSkillsRoot(homeDir)]
    });
    const firstContract = JSON.parse(readFileSync(join(homeDir, ".hermes", "serai.json"), "utf8")) as {
      managedSkills?: { previousWriteApproval?: boolean | null; previousLifecycleGovernorRequired?: boolean | null; externalRoot?: string; externalRootPreexisting?: boolean };
    };
    expect(firstContract.managedSkills).toEqual({
      previousWriteApproval: false,
      previousLifecycleGovernorRequired: null,
      externalRoot: hermesHubSkillsRoot(homeDir),
      externalRootPreexisting: false
    });

    ensureHermesConfig(homeDir, {}, { repoRoot });
    expect(readFileSync(configPath, "utf8")).toBe(first);
    const secondContract = JSON.parse(readFileSync(join(homeDir, ".hermes", "serai.json"), "utf8")) as typeof firstContract;
    expect(secondContract.managedSkills).toEqual(firstContract.managedSkills);
  });

  it("fails atomically instead of rewriting unsupported flow-style Hermes skills config", () => {
    const configPath = join(homeDir, ".hermes", "config.yaml");
    const original = "skills: {write_approval: false, external_dirs: []}\n";
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, original, "utf8");

    expect(() => ensureHermesConfig(homeDir, {}, { repoRoot })).toThrow(/flow-style Hermes skills config/i);
    expect(readFileSync(configPath, "utf8")).toBe(original);
    expect(existsSync(join(homeDir, ".hermes", "plugins", "serai-hermes"))).toBe(false);
    expect(existsSync(join(homeDir, ".hermes", "serai.json"))).toBe(false);
  });

  it.each([
    ["top-level skills", "skills:\n  write_approval: false\nskills:\n  write_approval: false\n", /duplicate managed YAML keys \(skills\)/i],
    ["write approval", "skills:\n  write_approval: false\n  write_approval: false\n", /skills\.write_approval/i],
    ["managed MCP", "mcp_servers:\n  serai:\n    command: first\n  serai:\n    command: second\n", /mcp_servers\.serai/i]
  ])("fails atomically on duplicate Hermes %s keys", (_label, original, errorPattern) => {
    const configPath = join(homeDir, ".hermes", "config.yaml");
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, original, "utf8");

    expect(() => ensureHermesConfig(homeDir, {}, { repoRoot })).toThrow(errorPattern);
    expect(readFileSync(configPath, "utf8")).toBe(original);
    expect(existsSync(join(homeDir, ".hermes", "plugins", "serai-hermes"))).toBe(false);
    expect(existsSync(join(homeDir, ".hermes", "serai.json"))).toBe(false);
    expect(inspectHermesManagedConfig(original).pluginEnabled).toBe(false);
    expect(inspectHermesManagedSkillsConfig(original)).toEqual({
      writeApproval: undefined,
      lifecycleGovernorRequired: undefined,
      externalDirs: []
    });
  });

  it("treats only column-0 plugins and mcp_servers mappings as Hermes top-level config", () => {
    const configPath = join(homeDir, ".hermes", "config.yaml");
    mkdirSync(dirname(configPath), { recursive: true });
    const nestedOnly = [
      "profiles:",
      "  dev:",
      "    plugins:",
      "      enabled: [\"serai-hermes\"]",
      "    mcp_servers:",
      "      serai:",
      "        command: nested-hub",
      "",
    ].join("\n");
    writeFileSync(configPath, nestedOnly, "utf8");

    expect(inspectHermesManagedConfig(nestedOnly)).toEqual({ pluginEnabled: false, mcpEntry: undefined });
    ensureHermesConfig(homeDir, {}, { repoRoot });

    const updated = readFileSync(configPath, "utf8");
    expect(updated).toContain(nestedOnly.trimEnd());
    expect(updated).toMatch(/^plugins:\s*$/m);
    expect(updated).toMatch(/^mcp_servers:\s*$/m);
    expect(inspectHermesManagedConfig(updated).pluginEnabled).toBe(true);
  });

  it("deduplicates existing serai-hermes entries in flow-style plugins.enabled", () => {
    const configPath = join(homeDir, ".hermes", "config.yaml");
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, [
      "plugins:",
      "  enabled: [\"serai-hermes\", \"user-plugin\", \"serai-hermes\"] # preserve",
      "",
    ].join("\n"), "utf8");

    ensureHermesConfig(homeDir, {}, { repoRoot });

    const updated = readFileSync(configPath, "utf8");
    expect((updated.match(/serai-hermes/g) ?? [])).toHaveLength(1);
    expect(updated).toContain('enabled: ["user-plugin", "serai-hermes"] # preserve');
  });

  it("backs up and whole-directory replaces an existing Hermes plugin", () => {
    const pluginDir = join(homeDir, ".hermes", "plugins", "serai-hermes");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, "plugin.yaml"), "name: old-plugin\n", "utf8");
    writeFileSync(join(pluginDir, "user-extra.bin"), Buffer.from([0, 1, 2, 255]));

    const results = ensureHermesConfig(homeDir, {}, { repoRoot });
    expect(results[0]).toMatchObject({ path: pluginDir, action: "write" });
    expect(readFileSync(join(pluginDir, "plugin.yaml"), "utf8")).not.toContain("old-plugin");
    expect(existsSync(join(pluginDir, "user-extra.bin"))).toBe(false);

    const backupRoot = join(homeDir, ".serai", "backups", "harness");
    const runs = readdirSync(backupRoot);
    expect(runs).toHaveLength(1);
    const backupPlugin = join(backupRoot, runs[0]!, "hermes", "plugin_serai-hermes");
    expect(readFileSync(join(backupPlugin, "plugin.yaml"), "utf8")).toContain("old-plugin");
    expect(readFileSync(join(backupPlugin, "user-extra.bin"))).toEqual(Buffer.from([0, 1, 2, 255]));
  });
});

describe("forbiddenGeneratedPath", () => {
  it.each([
    // Pre-existing coverage: the short spellings and the fleet cache.
    ["/tmp/x/hub"],
    ["/var/folders/ab/cd0000gn/T/x"],
    ["/Users/a/.serai/cache/fleets/lane-1/apps/cli/bin/dev-hook.mjs"],
    // macOS physical spellings of the same directories.
    ["/private/tmp/x/hub"],
    ["/private/var/folders/ab/cd/T/x"],
    // Temp roots the denylist never named.
    ["/var/tmp/x"],
    ["/private/var/tmp/x"],
    ["/dev/shm/x"],
    // The roots themselves, with and without a trailing slash.
    ["/tmp"],
    ["/tmp/"],
    ["/private/tmp"],
    ["/private/tmp/"],
    ["/var/tmp"],
    ["/private/var/tmp"],
    ["/var/folders"],
    ["/private/var/folders"],
    ["/private/var/folders/"],
    ["/dev/shm"],
    ["/Users/a/.serai/cache/fleets"],
    ["/Users/a/.serai/cache/fleets/"],
    // Spellings that only reach a temp root after lexical normalisation.
    ["//tmp/x"],
    ["/tmp//x"],
    ["/private//tmp/x"],
    ["/./tmp/x"],
    ["/tmp/../tmp/x"],
    ["/Users/a/../../tmp/x"],
    ["/Users/a/../../private/var/folders/ab/x"],
    ["/Users/a/.serai/cache/./fleets/lane/x"],
    // Collapsing `..` is unsound across a symlink (`/tmp/..` is physically `/private`), so a
    // spelling that passes THROUGH a temp root stays refused, as it was before.
    ["/tmp/../Users/a/repo/apps/cli/bin/dev-hook.mjs"],
    ["/private/tmp/../../Users/a/repo"]
  ])("refuses %s", (path) => {
    expect(forbiddenGeneratedPath(path)).toBe(true);
  });

  it.each([
    ["/Users/a/tmp/x"],
    ["/home/a/private/tmp/x"],
    ["/opt/tmpfoo/x"],
    ["/tmpfoo/x"],
    ["/private/tmpfoo/x"],
    ["/var/foldersfoo/x"],
    ["/var/tmpfoo/x"],
    ["/dev/shmfoo/x"],
    ["/private"],
    ["/private/var"],
    ["/private/var/db/x"],
    ["/var/lib/x"],
    ["/dev/null"],
    ["relative/tmp/x"],
    ["tmp/x"],
    ["./tmp/x"],
    ["private/tmp/x"],
    ["/Users/a/.serai/cache/other"],
    ["/Users/a/.serai/cache/fleetsfoo/x"],
    ["/Users/a/.serai/cache"],
    ["/Users/a/serai/apps/cli/bin/dev-hook.mjs"],
    ["hub"],
    ["--surface"],
    [""]
  ])("accepts %j", (path) => {
    expect(forbiddenGeneratedPath(path)).toBe(false);
  });

  // APFS and HFS+ are case-insensitive by default, so on macOS `/TMP/x` and `/Private/tmp/x` ARE
  // the temp directory. Linux file systems are case-sensitive: `/TMP` there is an ordinary,
  // unrelated directory and must not be refused.
  it.each([
    ["/TMP/x"],
    ["/Private/tmp/x"],
    ["/private/TMP/x"],
    ["/PRIVATE/VAR/FOLDERS/ab/x"],
    ["/Var/Tmp/x"],
    ["/Users/a/.Serai/Cache/Fleets/lane/x"]
  ])("treats the case variant %s as the temp root on macOS only", (path) => {
    expect(forbiddenGeneratedPath(path, "darwin")).toBe(true);
    expect(forbiddenGeneratedPath(path, "linux")).toBe(false);
  });

  // Windows temp roots. The rules are exercised only through the platform parameter, so the cases
  // read the same on every host; nothing here proves how a real Windows host behaves end to end.
  describe("win32 temp roots (injected platform)", () => {
    const WINDOWS_TEMP_PATHS: string[] = [
      // The per-user temp directory, its children, and the root itself with and without a separator.
      "C:\\Users\\me\\AppData\\Local\\Temp\\serai\\hub.cmd",
      "C:\\Users\\me\\AppData\\Local\\Temp",
      "C:\\Users\\me\\AppData\\Local\\Temp\\",
      // The system temp directory.
      "C:\\Windows\\Temp\\serai\\hub.cmd",
      "C:\\Windows\\Temp",
      "C:\\Windows\\Temp\\",
      // Windows is case-insensitive.
      "c:\\users\\me\\appdata\\local\\temp\\x",
      "C:\\USERS\\ME\\APPDATA\\LOCAL\\TEMP\\X",
      "C:\\Users\\me\\appData\\LOCAL\\tEmP\\x",
      "c:\\windows\\temp\\x",
      "C:\\WINDOWS\\TEMP\\x",
      "C:\\WinDows\\tEMP",
      // Either separator, mixed, and repeated.
      "C:/Users/me/AppData/Local/Temp/x",
      "C:/Windows/Temp/x",
      "C:\\Users/me\\AppData/Local\\Temp/x",
      "C:\\Users\\me\\AppData\\\\Local\\\\Temp\\x",
      "C:\\Windows\\\\Temp\\x",
      // Another drive, a relocated profile, a service profile.
      "D:\\Users\\me\\AppData\\Local\\Temp\\x",
      "E:\\Windows\\Temp\\x",
      "D:\\Profiles\\me\\AppData\\Local\\Temp\\x",
      "C:\\Windows\\ServiceProfiles\\LocalService\\AppData\\Local\\Temp\\x",
      // Spellings that only reach a temp root after dot segments are collapsed.
      "C:\\Users\\me\\AppData\\Local\\.\\Temp\\x",
      "C:\\Users\\me\\AppData\\Local\\Programs\\..\\Temp\\x",
      "C:\\Users\\me\\..\\..\\Windows\\Temp\\x",
      "C:\\Windows\\System32\\..\\Temp\\x",
      // `..` cannot climb above a drive root on Windows: these are C:\\Windows\\Temp too.
      "C:\\..\\Windows\\Temp\\x",
      "C:\\Users\\..\\..\\Windows\\Temp\\x",
      "c:/../../windows/temp",
      "C:\\..\\Users\\me\\AppData\\Local\\Temp\\x",
      // A spelling that passes THROUGH a temp root stays refused, as on POSIX.
      "C:\\Windows\\Temp\\..\\..\\Users\\me\\repo\\hub.cmd",
      "C:\\Users\\me\\AppData\\Local\\Temp\\..\\Programs\\serai\\hub.cmd",
      // Windows drops a trailing dot or space from a name.
      "C:\\Windows\\Temp.\\x",
      "C:\\Windows\\Temp \\x",
      "C:\\Users\\me\\AppData\\Local\\Temp.",
      "C:\\Users\\me\\AppData.\\Local \\Temp\\x",
      // Device-prefixed spellings of the same directories.
      "\\\\?\\C:\\Windows\\Temp\\x",
      "\\\\.\\C:\\Windows\\Temp\\x",
      "\\\\?\\C:\\Users\\me\\AppData\\Local\\Temp\\x"
    ];

    it.each(WINDOWS_TEMP_PATHS)("refuses %j on win32", (path) => {
      expect(forbiddenGeneratedPath(path, "win32")).toBe(true);
    });

    it.each(WINDOWS_TEMP_PATHS)("%j is not a temp path to the POSIX rules, which are unchanged", (path) => {
      expect(forbiddenGeneratedPath(path, "linux")).toBe(false);
      expect(forbiddenGeneratedPath(path, "darwin")).toBe(false);
    });

    it.each([
      // Persistent locations next to the temp roots.
      ["C:\\Users\\me\\AppData\\Local\\Programs\\serai\\hub.cmd"],
      ["C:\\Users\\me\\AppData\\Local\\serai\\bin\\hub.cmd"],
      ["C:\\Users\\me\\AppData\\Roaming\\npm\\hub.cmd"],
      ["C:\\Users\\me\\AppData\\Local"],
      ["C:\\Program Files\\serai\\hub.cmd"],
      ["C:\\Windows\\System32\\cmd.exe"],
      ["C:\\Windows"],
      ["C:\\Users\\me\\repo\\apps\\cli\\bin\\dev-hook.mjs"],
      // Names that only start like a temp root.
      ["C:\\Users\\me\\AppData\\Local\\Tempfoo\\x"],
      ["C:\\Users\\me\\AppData\\Local\\Temporary\\x"],
      ["C:\\Users\\me\\AppData\\LocalLow\\Temp\\x"],
      ["C:\\Users\\me\\MyAppData\\Local\\Temp2\\x"],
      ["C:\\Windows\\Tempfoo\\x"],
      ["C:\\WindowsOld\\Temp\\x"],
      // The segment order matters, and `Windows\Temp` only counts at the drive root.
      ["C:\\Users\\me\\Local\\AppData\\Temp\\x"],
      ["C:\\Users\\me\\Temp\\AppData\\Local\\x"],
      ["D:\\work\\Windows\\Temp\\x"],
      ["\\\\server\\share\\Windows\\Temp\\x"],
      ["\\\\server\\share\\..\\Windows\\Temp\\x"],
      ["C:\\..\\work\\Windows\\Temp\\x"],
      ["C:\\..\\Windows\\Tempfoo\\x"],
      // Not absolute: relative and drive-relative spellings are never judged, as on POSIX.
      ["AppData\\Local\\Temp\\x"],
      ["Windows\\Temp\\x"],
      [".\\AppData\\Local\\Temp\\x"],
      ["C:AppData\\Local\\Temp\\x"],
      ["hub"],
      ["--surface"],
      [""]
    ])("accepts %j on win32", (path) => {
      expect(forbiddenGeneratedPath(path, "win32")).toBe(false);
    });

    it("leaves every POSIX verdict as it was when the platform is win32", () => {
      for (const path of ["/tmp/x", "/private/tmp/x", "/var/folders/a/x", "/var/tmp/x", "/dev/shm/x", "/Users/a/.serai/cache/fleets/lane/x", "/tmp/../Users/a/repo"]) {
        expect(forbiddenGeneratedPath(path, "win32")).toBe(forbiddenGeneratedPath(path, "linux"));
        expect(forbiddenGeneratedPath(path, "win32")).toBe(true);
      }
      for (const path of ["/Users/a/tmp/x", "/opt/tmpfoo/x", "/private/var/db/x", "/Users/a/.serai/cache/other", "relative/tmp/x", "/TMP/x"]) {
        expect(forbiddenGeneratedPath(path, "win32")).toBe(forbiddenGeneratedPath(path, "linux"));
        expect(forbiddenGeneratedPath(path, "win32")).toBe(false);
      }
    });

    it.skipIf(process.platform === "win32")("the win32 rules apply only when the platform is win32, never by default on a POSIX host", () => {
      for (const path of WINDOWS_TEMP_PATHS) expect(forbiddenGeneratedPath(path)).toBe(false);
    });
  });

  it.each(["darwin", "linux"] as const)("refuses the canonical spellings on %s", (platform) => {
    for (const path of ["/tmp/x", "/private/tmp/x", "/var/folders/a/x", "/private/var/folders/a/x", "/var/tmp/x", "/dev/shm/x"]) {
      expect(forbiddenGeneratedPath(path, platform)).toBe(true);
    }
    expect(forbiddenGeneratedPath("/Users/a/tmp/x", platform)).toBe(false);
  });
});
