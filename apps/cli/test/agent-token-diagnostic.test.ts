import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "@oclif/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentConfigPath, writeAgentConfig } from "../src/agent-config.js";
import { unresolvedAgentTokenMessage } from "../src/agent-token-diagnostic.js";

const TOKEN = ["sat", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("_");
const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function fixtureHome(): string {
  const home = mkdtempSync(join(tmpdir(), "serai-agent-diagnostic-"));
  homes.push(home);
  return home;
}

describe("unresolved agent token diagnosis", () => {
  it("names the selected persisted file and surface without printing its bearer", () => {
    const homeDir = fixtureHome();
    writeAgentConfig(homeDir, {
      token: TOKEN,
      agentId: "agent_claude",
      enrollmentId: "enroll_fake_claude",
      surface: "claude-code",
      hubUrl: "https://example.invalid",
      createdAt: "2026-09-26T00:00:00.000Z"
    });

    const message = unresolvedAgentTokenMessage({ agentToken: TOKEN, homeDir, command: "context", env: {} });

    expect(message).toContain("agent.claude-code.json");
    expect(message).toContain("surface claude-code");
    expect(message).toMatch(/enrollment.*could not be resolved.*supabase/is);
    expect(message).toContain("--surface");
    expect(message).toContain("SERAI_AUTH_MODE=local");
    expect(message).not.toContain(TOKEN);
  });

  it("identifies the environment override instead of a persisted file", () => {
    const homeDir = fixtureHome();
    writeAgentConfig(homeDir, {
      token: TOKEN,
      agentId: "agent_codex",
      enrollmentId: "enroll_fake_codex",
      surface: "codex",
      hubUrl: "https://example.invalid",
      createdAt: "2026-09-26T00:00:00.000Z"
    });

    const message = unresolvedAgentTokenMessage({
      agentToken: TOKEN,
      homeDir,
      detectedSurface: "codex",
      command: "context",
      env: { SERAI_AGENT_TOKEN: TOKEN }
    });

    expect(message).toContain("SERAI_AGENT_TOKEN");
    expect(message).toContain("surface codex");
    expect(message).not.toContain("agent.codex.json");
    expect(message).toMatch(/unset or correct SERAI_AGENT_TOKEN/i);
    expect(message).not.toContain("pass --surface");
    expect(message).not.toContain(TOKEN);
  });

  it("names the legacy agent.json source", () => {
    const homeDir = fixtureHome();
    writeAgentConfig(homeDir, {
      token: TOKEN,
      agentId: "agent_codex",
      enrollmentId: "enroll_fake_codex",
      surface: "codex",
      hubUrl: "https://example.invalid",
      createdAt: "2026-09-26T00:00:00.000Z"
    });
    renameSync(agentConfigPath(homeDir, "codex"), agentConfigPath(homeDir));

    const message = unresolvedAgentTokenMessage({ agentToken: TOKEN, homeDir, command: "context", env: {} });

    expect(message).toContain("agent.json");
    expect(message).toContain("surface codex");
    expect(message).not.toContain(TOKEN);
  });

  it("states when an environment token has no selected surface", () => {
    const message = unresolvedAgentTokenMessage({
      agentToken: TOKEN,
      homeDir: fixtureHome(),
      command: "context",
      env: { SERAI_AGENT_TOKEN: TOKEN }
    });

    expect(message).toContain("SERAI_AGENT_TOKEN with no selected surface");
    expect(message).toMatch(/unset or correct SERAI_AGENT_TOKEN/i);
    expect(message).not.toContain("pass --surface");
    expect(message).not.toContain(TOKEN);
  });

  it("names the persisted source selected by connect despite an environment token", () => {
    const homeDir = fixtureHome();
    writeAgentConfig(homeDir, {
      token: TOKEN,
      agentId: "agent_codex",
      enrollmentId: "enroll_fake_codex",
      surface: "codex",
      hubUrl: "https://example.invalid",
      createdAt: "2026-09-26T00:00:00.000Z"
    });

    const message = unresolvedAgentTokenMessage({
      agentToken: TOKEN,
      homeDir,
      detectedSurface: "codex",
      command: "connect",
      persistedAgentToken: TOKEN,
      env: { SERAI_AGENT_TOKEN: "different-test-token" }
    });

    expect(message).toContain("agent.codex.json");
    expect(message).toContain("surface codex");
    expect(message).not.toContain("SERAI_AGENT_TOKEN");
    expect(message).not.toContain(TOKEN);
  });
});

describe("CLI authentication wiring", () => {
  it("diagnoses a present unresolved token on the supabase branch", async () => {
    const homeDir = fixtureHome();
    const originalArgv = process.argv;
    process.argv = ["node", "hub", "context", "--surface", "codex"];
    vi.stubEnv("SERAI_AGENT_TOKEN", TOKEN);
    vi.stubEnv("SERAI_HUB_TOKEN", "");
    vi.stubEnv("SERAI_REQUIRE_HUB_TOKEN", "1");
    vi.stubEnv("SERAI_AUTH_MODE", "");
    vi.stubEnv("SERAI_RUNTIME_MODE", "");
    vi.stubEnv("SERAI_ALLOW_UNAUTHENTICATED_HUB", "");
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    const autoRun = vi.spyOn(Command, "run").mockResolvedValue(undefined);
    try {
      const runtime = await import("../src/runtime-store.js");
      const resolve = vi.fn(async () => null);
      vi.doMock("../src/runtime-store.js", () => ({
        ...runtime,
        runtimeStore: { capabilities: { backendKind: "supabase" }, resolveAgentEnrollment: resolve }
      }));
      try {
        const { Hub } = await import("../src/index.js");
        const command = Object.create(Hub.prototype) as {
          authenticateRequest(command: string, flags: Record<string, unknown>, workspaceId: string, projectId: string, actorId: string, homeDir: string): Promise<unknown>;
        };
        await expect(command.authenticateRequest("context", { surface: "codex" }, "ws_demo", "proj_serai", "agent_codex", homeDir))
          .rejects.toThrow(/SERAI_AGENT_TOKEN.*surface codex.*enrollment could not be resolved.*Unset or correct SERAI_AGENT_TOKEN/is);
        expect(resolve).toHaveBeenCalledTimes(1);
      } finally {
        vi.doUnmock("../src/runtime-store.js");
      }
    } finally {
      autoRun.mockRestore();
      process.argv = originalArgv;
    }
  // Importing the full CLI can be slow while other worktrees run their suites.
  }, 180_000);
});
