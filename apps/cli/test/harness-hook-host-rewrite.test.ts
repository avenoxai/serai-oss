import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { parseHarnessHookPayload } from "../src/harness-hook.js";
import {
  resetHarnessHostCommandProfilesForTest,
  resolveAuthenticatedScope,
  resolveHarnessHookOutput,
  type HookStore
} from "../src/harness-hook-core.js";
import { harnessRefreshSections } from "../src/harness-sections.js";
import { secureFixtureBase } from "./helpers/secure-fixture-base.js";

// Integration wiring for governed-host-command v0 recognizers (teach-only): the hook
// loads resolver profiles from the SECURE runtime config into HarnessEnforcementConfig
// so classifyHarnessPreTool can render an exact `hub_invoke_host_command` rewrite.
// The pure recognizer itself is pinned in packages/core/test/harness-host-rewrite.test.ts;
// THIS suite pins the CLI wiring: gate on + valid config => rewrite present; gate off or
// config unavailable => no rewrite and no behavior change. Fail-closed in the teach
// direction only — the profiles value can never alter an enforcement decision.

const FLAGS = {
  surface: "codex",
  workspace: "ws_demo",
  project: "proj_serai",
  actor: "agent_codex"
} as const;

// ssh is the proven inspection-flagged shape: bare `gh api` classifies clean (no
// inspector fires, so there is no decision to attach a rewrite to), while an ssh
// remote command trips egress inspection and carries the teach-at-bypass rewrite.
const SSH_PROFILE_CONFIG = {
  version: 0,
  hostId: "test-host",
  profiles: [
    {
      resolverId: "ssh-v1",
      executablePath: "/usr/bin/ssh",
      executableSha256: "0".repeat(64),
      allowedDestinations: ["deploy@example.test"],
      credentialSlots: [
        {
          slot: "ssh-auth-sock",
          targetEnv: "SSH_AUTH_SOCK",
          allowedSourceKinds: ["host-env"],
          allowedHostEnvNames: ["SSH_AUTH_SOCK"]
        }
      ]
    }
  ]
};

describe("harness hook host-command rewrite wiring", () => {
  let baseDir: string;
  let configPath: string;
  let fixtureHome: string;
  let previousRuntimeMode: string | undefined;
  let previousEnabled: string | undefined;
  let previousConfigPath: string | undefined;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  const consoleError = vi.spyOn(console, "error");

  beforeAll(() => {
    // NOT tmpdir(): macOS $TMPDIR lives under /var, which is itself a symlink
    // (-> /private/var), so the secure loader's parent-chain walk rejects it by
    // design. A standalone base under HOME has a clean owner-writable-only chain
    // that does not depend on where the checkout happens to live.
    baseDir = mkdtempSync(join(secureFixtureBase(), "host-rewrite-"));
    fixtureHome = join(baseDir, "home");
    mkdirSync(fixtureHome, { mode: 0o700 });
    const configDir = join(baseDir, "secure");
    mkdirSync(configDir, { mode: 0o700 });
    configPath = join(configDir, "host-command.json");
    writeFileSync(configPath, JSON.stringify(SSH_PROFILE_CONFIG), { mode: 0o600 });
    chmodSync(configPath, 0o600);
    previousRuntimeMode = process.env.SERAI_RUNTIME_MODE;
    previousEnabled = process.env.SERAI_HOST_COMMAND_ENABLED;
    previousConfigPath = process.env.SERAI_HOST_COMMAND_CONFIG_PATH;
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = fixtureHome;
    process.env.USERPROFILE = fixtureHome;
    process.env.SERAI_RUNTIME_MODE = "demo";
  });

  afterAll(() => {
    if (previousRuntimeMode === undefined) delete process.env.SERAI_RUNTIME_MODE;
    else process.env.SERAI_RUNTIME_MODE = previousRuntimeMode;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    consoleError.mockRestore();
    rmSync(baseDir, { recursive: true, force: true });
  });

  afterEach(() => {
    const renderedErrors = consoleError.mock.calls
      .flatMap((args) => args.map((value) => String(value)))
      .join("\n");
    expect(renderedErrors).not.toContain("divergent agent enrollments");
    consoleError.mockClear();
    if (previousEnabled === undefined) delete process.env.SERAI_HOST_COMMAND_ENABLED;
    else process.env.SERAI_HOST_COMMAND_ENABLED = previousEnabled;
    if (previousConfigPath === undefined) delete process.env.SERAI_HOST_COMMAND_CONFIG_PATH;
    else process.env.SERAI_HOST_COMMAND_CONFIG_PATH = previousConfigPath;
    resetHarnessHostCommandProfilesForTest();
  });

  async function dispatchBash(command: string, allowHostExecution = true) {
    const dataset = createDemoDataset();
    const workspace = dataset.workspaces.find((candidate) => candidate.id === FLAGS.workspace);
    if (!workspace) throw new Error("missing workspace fixture");
    workspace.settings = { ...workspace.settings, allowHostExecution };
    const store = new InMemoryHubStore(dataset) as HookStore;
    const flags = { ...FLAGS };
    const scope = await resolveAuthenticatedScope(store, "hook-pretool", flags, {
      sections: harnessRefreshSections("PreToolUse"),
      bestEffort: true
    });
    return resolveHarnessHookOutput(store, {
      command: "hook-pretool",
      surface: "codex",
      scope,
      payload: parseHarnessHookPayload(
        JSON.stringify({ tool_name: "Bash", tool_input: { command } })
      ),
      flags
    });
  }

  it("renders an exact hub_invoke_host_command rewrite when the gate is on and the config loads", async () => {
    process.env.SERAI_HOST_COMMAND_ENABLED = "1";
    process.env.SERAI_HOST_COMMAND_CONFIG_PATH = configPath;
    resetHarnessHostCommandProfilesForTest();

    const out = await dispatchBash("ssh deploy@example.test uptime");
    const serialized = JSON.stringify(out);
    // The rewrite must reach the agent-visible render, not just an internal field.
    expect(serialized).toContain("hub_invoke_host_command");
    expect(serialized).not.toContain("No governed route exists for this call yet");
  });

  it("renders no host rewrite when the process gate is off", async () => {
    delete process.env.SERAI_HOST_COMMAND_ENABLED;
    process.env.SERAI_HOST_COMMAND_CONFIG_PATH = configPath;
    resetHarnessHostCommandProfilesForTest();

    const out = await dispatchBash("ssh deploy@example.test uptime");
    expect(JSON.stringify(out)).not.toContain("hub_invoke_host_command");
  });

  it("renders no host rewrite when the workspace has not opted into host execution", async () => {
    process.env.SERAI_HOST_COMMAND_ENABLED = "1";
    process.env.SERAI_HOST_COMMAND_CONFIG_PATH = configPath;
    resetHarnessHostCommandProfilesForTest();

    const out = await dispatchBash("ssh deploy@example.test uptime", false);
    expect(JSON.stringify(out)).not.toContain("hub_invoke_host_command");
  });

  it("fails closed to no rewrite when the config is unavailable", async () => {
    process.env.SERAI_HOST_COMMAND_ENABLED = "1";
    process.env.SERAI_HOST_COMMAND_CONFIG_PATH = join(baseDir, "missing.json");
    resetHarnessHostCommandProfilesForTest();

    const out = await dispatchBash("ssh deploy@example.test uptime");
    expect(JSON.stringify(out)).not.toContain("hub_invoke_host_command");
  });

  // Both failure modes hand core the same `hostCommandProfiles: undefined`. The hook knows
  // which one applied, so the agent-visible capability gap must name the real cause.
  it("names the runtime process gate when SERAI_HOST_COMMAND_ENABLED is off", async () => {
    delete process.env.SERAI_HOST_COMMAND_ENABLED;
    process.env.SERAI_HOST_COMMAND_CONFIG_PATH = configPath;
    resetHarnessHostCommandProfilesForTest();

    const serialized = JSON.stringify(await dispatchBash("ssh deploy@example.test uptime"));
    expect(serialized).toContain("A governed route exists (ssh-v1)");
    expect(serialized).toContain("the host-command runtime is disabled or its secure resolver config is unavailable");
    expect(serialized).not.toContain("the secure host-command resolver profile is unavailable");
  });

  it("names the secure config when the runtime is on but the config does not load", async () => {
    process.env.SERAI_HOST_COMMAND_ENABLED = "1";
    process.env.SERAI_HOST_COMMAND_CONFIG_PATH = join(baseDir, "missing.json");
    resetHarnessHostCommandProfilesForTest();

    const serialized = JSON.stringify(await dispatchBash("ssh deploy@example.test uptime"));
    expect(serialized).toContain("A governed route exists (ssh-v1)");
    expect(serialized).toContain("the secure host-command resolver profile is unavailable");
    expect(serialized).not.toContain("the host-command runtime is disabled");
  });
});
