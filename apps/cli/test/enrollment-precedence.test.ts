import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  agentConfigPath,
  resolvePersistedAgentToken,
  writeAgentConfig,
  type AgentConfig
} from "../src/agent-config.js";
import { detectInvokingSurface, detectTrustedRuntimeSurface } from "../src/surface-detect.js";

function config(surface: string, agentId: string, createdAt: string, token = `sat_FAKE_${agentId}_xxxxxxxxxxxxxxxxxxxxx`): AgentConfig {
  return {
    token,
    agentId,
    enrollmentId: `enrollment-${agentId}`,
    surface,
    hubUrl: "https://app.serai.run",
    createdAt
  };
}

describe("per-surface enrollment precedence", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "serai-enrollment-precedence-"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  });

  it("keeps an explicit surface strict", () => {
    writeAgentConfig(home, config("codex", "codex-agent", "2026-06-10T00:00:00.000Z"));
    writeAgentConfig(home, config("claude-code", "claude-agent", "2026-06-11T00:00:00.000Z"));

    expect(resolvePersistedAgentToken(home, "codex")).toContain("codex-agent");
    expect(resolvePersistedAgentToken(home, "hermes")).toBeUndefined();
  });

  it("uses a detected surface's own enrollment", () => {
    writeAgentConfig(home, config("codex", "codex-agent", "2026-06-10T00:00:00.000Z"));
    writeAgentConfig(home, config("claude-code", "claude-agent", "2026-06-11T00:00:00.000Z"));
    const detected = detectInvokingSurface({ SERAI_INVOKING_SURFACE: "claude-code" });

    expect(detected).toBe("claude-code");
    expect(resolvePersistedAgentToken(home, detected)).toContain("claude-agent");
  });

  it("falls back to legacy when no per-surface enrollment exists", () => {
    mkdirSync(join(home, ".serai"), { recursive: true });
    writeFileSync(
      agentConfigPath(home),
      `${JSON.stringify(config("codex", "legacy-agent", "2026-06-05T00:00:00.000Z"))}\n`
    );

    expect(resolvePersistedAgentToken(home)).toContain("legacy-agent");
  });

  it("selects the newest per-surface enrollment when no surface is known", () => {
    writeAgentConfig(home, config("codex", "older-agent", "2026-06-10T00:00:00.000Z"));
    writeAgentConfig(home, config("hermes", "newer-agent", "2026-06-12T00:00:00.000Z"));

    expect(resolvePersistedAgentToken(home)).toContain("newer-agent");
  });

  it("warns once with file names but no tokens when legacy and selected agent ids diverge", () => {
    mkdirSync(join(home, ".serai"), { recursive: true });
    const legacy = config("codex", "legacy-agent", "2026-06-05T00:00:00.000Z");
    const selected = config("codex", "surface-agent", "2026-06-10T00:00:00.000Z");
    writeFileSync(agentConfigPath(home), `${JSON.stringify(legacy)}\n`);
    writeAgentConfig(home, selected);
    const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);

    expect(resolvePersistedAgentToken(home)).toBe(selected.token);
    expect(resolvePersistedAgentToken(home)).toBe(selected.token);
    expect(stderr).toHaveBeenCalledOnce();
    expect(stderr.mock.calls[0]?.[0]).toContain(agentConfigPath(home));
    expect(stderr.mock.calls[0]?.[0]).toContain(agentConfigPath(home, "codex"));
    expect(stderr.mock.calls[0]?.[0]).not.toContain(legacy.token);
    expect(stderr.mock.calls[0]?.[0]).not.toContain(selected.token);
  });

  it("treats SERAI_MCP_SURFACE as a declared signal and selects the Codex enrollment", () => {
    writeAgentConfig(home, config("codex", "codex-agent", "2026-06-10T00:00:00.000Z"));
    const runtime = detectTrustedRuntimeSurface({ SERAI_MCP_SURFACE: "codex" });

    expect(runtime).toMatchObject({ observedMedium: "codex", surface: "codex", signal: "declared" });
    expect(resolvePersistedAgentToken(home, runtime?.surface)).toContain("codex-agent");
  });
});
