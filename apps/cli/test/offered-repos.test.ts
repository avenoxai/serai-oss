import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveRepoBinding } from "../src/agent-config.js";
import { hermesHubSkillsRoot, inspectHermesManagedSkillsConfig } from "../src/connect-config.js";
import { applyConnectNever, applyConnectSuccessHygiene, hasBeenOffered, offeredReposPath, purgeSeraiGlobalHookRegistrations, recordOffered, repoBypassMarkerPath, sessionStartOfferForUnboundRepo, UNBOUND_REPO_SESSION_START_OFFER } from "../src/offered-repos.js";

// Every fixture this file writes (repos, `.serai`, `.claude`, `.codex`, `.hermes`,
// the materialized Hermes skills root, purge backups) lives under the fixture home,
// so tracking the mkdtemp roots and removing them after each test is enough to keep
// a full suite run from leaking home fixtures into TMPDIR.
const tempHomes: string[] = [];

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), "serai-offered-repos-"));
  tempHomes.push(home);
  return home;
}

afterEach(() => {
  for (const home of tempHomes.splice(0)) {
    rmSync(home, { recursive: true, force: true });
  }
});

describe("offered-repos", () => {
  it("round-trips offered repo roots and writes offered.json mode 0600", () => {
    const home = tempHome();
    const root = resolve(home, "repo");

    expect(hasBeenOffered(root, home)).toBe(false);
    recordOffered(root, home);
    recordOffered(root, home);

    expect(hasBeenOffered(root, home)).toBe(true);
    expect(JSON.parse(readFileSync(offeredReposPath(home), "utf8"))).toEqual([root]);
    expect(statSync(offeredReposPath(home)).mode & 0o777).toBe(0o600);
  });

  it("returns the SessionStart offer once and records the root", () => {
    const home = tempHome();
    const root = resolve(home, "repo");

    expect(sessionStartOfferForUnboundRepo(root, home)).toBe(UNBOUND_REPO_SESSION_START_OFFER);
    expect(sessionStartOfferForUnboundRepo(root, home)).toBeUndefined();
    expect(JSON.parse(readFileSync(offeredReposPath(home), "utf8"))).toEqual([root]);
  });

  it("connect --never helper writes the bypass marker, records offered, and does not mint a token", () => {
    const home = tempHome();
    const root = resolve(home, "repo");
    mkdirSync(join(root, ".git"), { recursive: true });

    const result = applyConnectNever(root, home);

    expect(result.root).toBe(root);
    expect(result.bypassMarker).toEqual({ path: repoBypassMarkerPath(root), action: "write" });
    expect(existsSync(repoBypassMarkerPath(root))).toBe(true);
    expect(hasBeenOffered(root, home)).toBe(true);
    expect(resolveRepoBinding(root, home, { env: {} as NodeJS.ProcessEnv }).state).toBe("bypassed");
    expect(existsSync(join(home, ".serai", "agent.json"))).toBe(false);
  });

  it("connect success hygiene clears an existing bypass marker and records offered", () => {
    const home = tempHome();
    const root = resolve(home, "repo");
    mkdirSync(root, { recursive: true });
    writeFileSync(repoBypassMarkerPath(root), "", "utf8");

    const result = applyConnectSuccessHygiene(root, home);

    expect(result.bypassMarker).toEqual({ path: repoBypassMarkerPath(root), action: "remove" });
    expect(existsSync(repoBypassMarkerPath(root))).toBe(false);
    expect(hasBeenOffered(root, home)).toBe(true);
  });

  it("disconnect purge helper removes Serai global hooks and keeps non-Serai hooks", () => {
    const home = tempHome();
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".codex"), { recursive: true });
    mkdirSync(join(home, ".hermes"), { recursive: true });
    const claudePath = join(home, ".claude", "settings.json");
    const codexPath = join(home, ".codex", "hooks.json");
    const hermesPath = join(home, ".hermes", "serai.json");
    const hermesPluginPath = join(home, ".hermes", "plugins", "serai-hermes");
    const hermesConfigPath = join(home, ".hermes", "config.yaml");
    mkdirSync(hermesPluginPath, { recursive: true });
    writeFileSync(join(hermesPluginPath, "plugin.yaml"), "name: serai-hermes\n", "utf8");
    writeFileSync(hermesConfigPath, [
      "# user comment stays",
      "theme: dark",
      "plugins:",
      "  enabled:",
      "    - user-plugin",
      "    - serai-hermes",
      "mcp_servers:",
      "  user-server:",
      "    command: user-mcp",
      "  serai:",
      "    command: hub",
      "    args: [\"mcp-serve\"]",
      "    env:",
      "      SERAI_MCP_SURFACE: hermes",
      ""
    ].join("\n"), "utf8");
    writeFileSync(claudePath, JSON.stringify({
      hooks: {
        SessionStart: [
          { matcher: "startup", hooks: [{ type: "command", command: "hub session-start --surface claude-code --harness" }] },
          { matcher: "startup", hooks: [{ type: "command", command: ".orca/agent-hooks start" }] }
        ],
        PostToolUse: [{ matcher: "Read", hooks: [{ type: "command", command: "hub-hook hook-posttool --surface claude-code --harness" }] }]

      }
    }, null, 2), "utf8");
    writeFileSync(codexPath, JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: ".*", hooks: [{ type: "command", command: "hub-hook hook-pretool --surface codex --harness" }] },
          { matcher: "Read", hooks: [{ type: "command", command: "custom-read-hook" }] }
        ]
      }
    }, null, 2), "utf8");
    writeFileSync(hermesPath, JSON.stringify({ hooks: { stop: "hub hook-stop --surface hermes --harness" } }, null, 2), "utf8");

    const results = purgeSeraiGlobalHookRegistrations(home);

    expect(results.map((item) => item.action).sort()).toEqual(["remove", "remove", "write", "write", "write"]);
    const claude = JSON.parse(readFileSync(claudePath, "utf8")) as { hooks: Record<string, unknown> };
    expect(JSON.stringify(claude)).not.toContain("hub session-start --surface claude-code --harness");
    expect(JSON.stringify(claude)).not.toContain("hook-posttool --surface claude-code --harness");
    expect(JSON.stringify(claude)).toContain(".orca/agent-hooks start");
    const codex = JSON.parse(readFileSync(codexPath, "utf8")) as { hooks: Record<string, unknown> };
    expect(JSON.stringify(codex)).not.toContain("hook-pretool --surface codex --harness");
    expect(JSON.stringify(codex)).toContain("custom-read-hook");
    expect(existsSync(hermesPath)).toBe(false);
    expect(existsSync(hermesPluginPath)).toBe(false);
    const hermesConfig = readFileSync(hermesConfigPath, "utf8");
    expect(hermesConfig).toContain("# user comment stays");
    expect(hermesConfig).toContain("theme: dark");
    expect(hermesConfig).toContain("user-plugin");
    expect(hermesConfig).toContain("user-server");
    expect(hermesConfig).not.toContain("serai-hermes");
    expect(hermesConfig).not.toContain("SERAI_MCP_SURFACE");
    for (const result of results) {
      if (result.backupPath) expect(existsSync(result.backupPath)).toBe(true);
    }
  });

  it("purge restores the operator write gate, unregisters only the Hub external root, and removes its owned cache", () => {
    const home = tempHome();
    const hermesDir = join(home, ".hermes");
    const pluginPath = join(hermesDir, "plugins", "serai-hermes");
    const configPath = join(hermesDir, "config.yaml");
    const contractPath = join(hermesDir, "serai.json");
    const externalRoot = hermesHubSkillsRoot(home);
    const userExternal = join(home, "operator-skills");
    mkdirSync(pluginPath, { recursive: true });
    mkdirSync(join(externalRoot, "owned-skill"), { recursive: true });
    writeFileSync(join(pluginPath, "plugin.yaml"), "name: serai-hermes\n", "utf8");
    writeFileSync(join(externalRoot, "owned-skill", "SKILL.md"), "# owned\n", "utf8");
    writeFileSync(configPath, [
      "plugins:",
      "  enabled: [serai-hermes]",
      "mcp_servers:",
      "  serai:",
      "    command: hub",
      "    args: [mcp-serve]",
      "skills:",
      "  write_approval: true",
      "  lifecycle_governor_required: true",
      "  external_dirs:",
      `    - ${JSON.stringify(userExternal)}`,
      `    - ${JSON.stringify(externalRoot)}`,
      ""
    ].join("\n"), "utf8");
    writeFileSync(contractPath, JSON.stringify({
      surface: "hermes",
      managedSkills: {
        previousWriteApproval: false,
        previousLifecycleGovernorRequired: false,
        externalRoot,
        externalRootPreexisting: false
      }
    }, null, 2), "utf8");

    const results = purgeSeraiGlobalHookRegistrations(home);

    expect(inspectHermesManagedSkillsConfig(readFileSync(configPath, "utf8"))).toEqual({
      writeApproval: false,
      lifecycleGovernorRequired: false,
      externalDirs: [userExternal]
    });
    expect(existsSync(externalRoot)).toBe(false);
    expect(existsSync(contractPath)).toBe(false);
    expect(results).toContainEqual(expect.objectContaining({
      surface: "hermes",
      path: externalRoot,
      action: "remove"
    }));
  });

  it("purge removes Serai-created managed booleans while preserving inline comments", () => {
    const home = tempHome();
    const hermesDir = join(home, ".hermes");
    const configPath = join(hermesDir, "config.yaml");
    const contractPath = join(hermesDir, "serai.json");
    const externalRoot = hermesHubSkillsRoot(home);
    mkdirSync(hermesDir, { recursive: true });
    writeFileSync(configPath, [
      "skills:",
      "  write_approval: true # keep write-gate context",
      "  lifecycle_governor_required: true # keep governor context",
      "  external_dirs:",
      `    - ${JSON.stringify(externalRoot)}`,
      ""
    ].join("\n"), "utf8");
    writeFileSync(contractPath, JSON.stringify({
      surface: "hermes",
      managedSkills: {
        previousWriteApproval: null,
        previousLifecycleGovernorRequired: null,
        externalRoot,
        externalRootPreexisting: false
      }
    }, null, 2), "utf8");

    purgeSeraiGlobalHookRegistrations(home);

    const purged = readFileSync(configPath, "utf8");
    expect(inspectHermesManagedSkillsConfig(purged)).toEqual({
      writeApproval: undefined,
      lifecycleGovernorRequired: undefined,
      externalDirs: []
    });
    expect(purged).toContain("# keep write-gate context");
    expect(purged).toContain("# keep governor context");
  });

  it("purge leaves a pre-existing external root and write gate operator-owned", () => {
    const home = tempHome();
    const hermesDir = join(home, ".hermes");
    const configPath = join(hermesDir, "config.yaml");
    const contractPath = join(hermesDir, "serai.json");
    const externalRoot = hermesHubSkillsRoot(home);
    mkdirSync(hermesDir, { recursive: true });
    mkdirSync(join(externalRoot, "operator-skill"), { recursive: true });
    writeFileSync(join(externalRoot, "operator-skill", "SKILL.md"), "# operator\n", "utf8");
    writeFileSync(configPath, [
      "skills:",
      "  write_approval: true",
      "  lifecycle_governor_required: true",
      "  external_dirs:",
      `    - ${JSON.stringify(externalRoot)}`,
      ""
    ].join("\n"), "utf8");
    writeFileSync(contractPath, JSON.stringify({
      surface: "hermes",
      managedSkills: {
        previousWriteApproval: true,
        previousLifecycleGovernorRequired: true,
        externalRoot,
        externalRootPreexisting: true
      }
    }, null, 2), "utf8");

    const results = purgeSeraiGlobalHookRegistrations(home);

    expect(inspectHermesManagedSkillsConfig(readFileSync(configPath, "utf8"))).toEqual({
      writeApproval: true,
      lifecycleGovernorRequired: true,
      externalDirs: [externalRoot]
    });
    expect(existsSync(join(externalRoot, "operator-skill", "SKILL.md"))).toBe(true);
    expect(results.some((result) => result.path === externalRoot && result.action === "remove")).toBe(false);
  });

  it("leaves every Hermes artifact intact when config.yaml cannot be safely rewritten", () => {
    const home = tempHome();
    const hermesDir = join(home, ".hermes");
    const pluginPath = join(hermesDir, "plugins", "serai-hermes");
    const configPath = join(hermesDir, "config.yaml");
    const contractPath = join(hermesDir, "serai.json");
    mkdirSync(pluginPath, { recursive: true });
    writeFileSync(join(pluginPath, "plugin.yaml"), "name: serai-hermes\n", "utf8");
    const unsupportedConfig = "plugins: {enabled: [serai-hermes]}\n";
    writeFileSync(configPath, unsupportedConfig, "utf8");
    writeFileSync(contractPath, JSON.stringify({ surface: "hermes" }), "utf8");

    const hermesResults = purgeSeraiGlobalHookRegistrations(home).filter((item) => item.surface === "hermes");

    expect(hermesResults).toHaveLength(3);
    expect(hermesResults.every((item) => item.action === "skip-invalid")).toBe(true);
    expect(hermesResults.every((item) => /all Hermes artifacts.*untouched/i.test(item.reason))).toBe(true);
    expect(existsSync(join(pluginPath, "plugin.yaml"))).toBe(true);
    expect(readFileSync(configPath, "utf8")).toBe(unsupportedConfig);
    expect(existsSync(contractPath)).toBe(true);
  });

  it.each([1, 2, 3, 4, 5])("rolls the complete Hermes ownership unit back after mutation failure step %i", (failureStep) => {
    const home = tempHome();
    const hermesDir = join(home, ".hermes");
    const pluginPath = join(hermesDir, "plugins", "serai-hermes");
    const configPath = join(hermesDir, "config.yaml");
    const contractPath = join(hermesDir, "serai.json");
    const externalRoot = hermesHubSkillsRoot(home);
    mkdirSync(pluginPath, { recursive: true });
    mkdirSync(join(externalRoot, "owned-skill"), { recursive: true });
    writeFileSync(join(pluginPath, "plugin.yaml"), "name: serai-hermes\n", "utf8");
    writeFileSync(join(externalRoot, "owned-skill", "SKILL.md"), "# owned\n", "utf8");
    const configBefore = [
      "theme: dark",
      "plugins:",
      "  enabled: [serai-hermes]",
      "mcp_servers:",
      "  serai:",
      "    command: hub",
      "skills:",
      "  write_approval: true",
      "  lifecycle_governor_required: true",
      "  external_dirs:",
      `    - ${JSON.stringify(externalRoot)}`,
      ""
    ].join("\n");
    const contractBefore = JSON.stringify({
      surface: "hermes",
      managedSkills: {
        previousWriteApproval: false,
        previousLifecycleGovernorRequired: false,
        externalRoot,
        externalRootPreexisting: false
      }
    }, null, 2);
    writeFileSync(configPath, configBefore, "utf8");
    writeFileSync(contractPath, contractBefore, "utf8");
    let step = 0;

    expect(() => purgeSeraiGlobalHookRegistrations(home, {
      onHermesMutation: () => {
        step += 1;
        if (step === failureStep) throw new Error(`injected purge failure ${failureStep}`);
      }
    })).toThrow(`injected purge failure ${failureStep}`);

    expect(readFileSync(join(pluginPath, "plugin.yaml"), "utf8")).toBe("name: serai-hermes\n");
    expect(readFileSync(configPath, "utf8")).toBe(configBefore);
    expect(readFileSync(contractPath, "utf8")).toBe(contractBefore);
    expect(readFileSync(join(externalRoot, "owned-skill", "SKILL.md"), "utf8")).toBe("# owned\n");
    expect(readdirSync(hermesDir).some((entry) => entry.startsWith(".serai-purge-"))).toBe(false);
  });

  it("tolerates missing and corrupt offered.json files", () => {
    const home = tempHome();
    const root = resolve(home, "repo");

    expect(existsSync(offeredReposPath(home))).toBe(false);
    expect(hasBeenOffered(root, home)).toBe(false);

    mkdirSync(join(home, ".serai"), { recursive: true });
    writeFileSync(offeredReposPath(home), "{not json", { encoding: "utf8", mode: 0o600 });
    expect(hasBeenOffered(root, home)).toBe(false);
    recordOffered(root, home);
    expect(JSON.parse(readFileSync(offeredReposPath(home), "utf8"))).toEqual([root]);
  });
});
