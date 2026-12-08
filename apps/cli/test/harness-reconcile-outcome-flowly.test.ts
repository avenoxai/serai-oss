import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applyConnectConfigs } from "../src/connect-config.js";
import { applyConnectMemoryBlocks } from "../src/memory-blocks.js";
import { harnessSessionStartNudge } from "../src/harness-session-start.js";
import { reconcileHarness, stampBaseline } from "../src/harness-reconcile.js";
import { applyOnboardPlan, flowlyHomeDir, planOnboard, skillsRootForSurface } from "../src/onboard.js";
import { inspectWiring, removeFlowlyMcpServer, seraiMcpServerEntry } from "../src/wire.js";
import { hostFlowlyPathOptions } from "../src/skill-roots.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const NOW = Date.parse("2026-08-21T12:00:00.000Z");

function connectFlowly(homeDir: string, projectRoot: string): void {
  applyOnboardPlan(planOnboard({ surface: "flowly", homeDir, repoRoot, force: true }));
  applyConnectConfigs(homeDir, ["flowly"]);
  stampBaseline({ homeDir, repoRoot, projectRoot, surfaces: ["flowly"], nowMs: NOW });
}

function connectClaude(homeDir: string, projectRoot: string): void {
  applyOnboardPlan(planOnboard({ surface: "claude-code", homeDir, repoRoot, force: true }));
  applyConnectConfigs(homeDir, ["claude-code"]);
  applyConnectMemoryBlocks(homeDir, projectRoot, ["claude-code"], repoRoot);
  stampBaseline({ homeDir, repoRoot, projectRoot, surfaces: ["claude-code"], nowMs: NOW });
}

function removeFlowlyMcpEntry(homeDir: string): string {
  const configPath = join(flowlyHomeDir(homeDir), "config.json");
  const config = JSON.parse(readFileSync(configPath, "utf8")) as {
    mcpServers: Record<string, unknown>;
  };
  delete config.mcpServers.serai;
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  return configPath;
}

describe("A49 harness reconcile outcomes and Flowly repair", () => {
  let homeDir: string;
  let projectRoot: string;
  const previousInvocation = process.env.SERAI_HUB_INVOCATION;
  const previousAutoUpdate = process.env.SERAI_HARNESS_AUTOUPDATE;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    process.env.SERAI_HARNESS_AUTOUPDATE = "1";
    process.env.SERAI_HUB_INVOCATION = "hub";
    homeDir = mkdtempSync(join(tmpdir(), "serai-a49-home-"));
    projectRoot = mkdtempSync(join(tmpdir(), "serai-a49-project-"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(projectRoot, { recursive: true, force: true });
    if (previousInvocation === undefined) delete process.env.SERAI_HUB_INVOCATION;
    else process.env.SERAI_HUB_INVOCATION = previousInvocation;
    if (previousAutoUpdate === undefined) delete process.env.SERAI_HARNESS_AUTOUPDATE;
    else process.env.SERAI_HARNESS_AUTOUPDATE = previousAutoUpdate;
  });

  it.each([false, true])("reconciles and inspects the selected host root without touching the default (dryRun=%s)", (dryRun) => {
    const selected = join(projectRoot, "selected-flowly");
    mkdirSync(selected);
    vi.stubEnv("FLOWLY_HOME", selected);
    const paths = hostFlowlyPathOptions();
    applyOnboardPlan(planOnboard({ surface: "flowly", homeDir, repoRoot, ...paths }));
    applyConnectConfigs(homeDir, ["flowly"], {}, paths);
    stampBaseline({ homeDir, repoRoot, projectRoot, surfaces: ["flowly"], nowMs: NOW, ...paths });
    const checks = inspectWiring(homeDir, ["flowly"], { cwd: projectRoot, ...paths }).surfaces[0]!.checks;
    for (const name of ["skill-installed", "sub-skills-present", "mcp-server-registered", "mcp-server-current"]) {
      expect(checks.find((check) => check.name === name)?.ok, name).toBe(true);
    }
    const routerPath = join(selected, "skills", "serai-agent-bootstrap", "SKILL.md");
    const original = readFileSync(routerPath, "utf8");
    unlinkSync(routerPath);
    const configPath = join(selected, "config.json");
    const userConfig = { userSetting: true, mcpServers: { fixture: { command: "fixture" } } };
    writeFileSync(configPath, JSON.stringify(userConfig));
    const result = reconcileHarness({ homeDir, repoRoot, projectRoot, surfaces: ["flowly"], auto: false, nowMs: NOW, rand: "selected-root", dryRun, ...paths });
    expect(existsSync(join(homeDir, ".flowly"))).toBe(false);
    if (dryRun) {
      expect(existsSync(routerPath)).toBe(false);
      expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual(userConfig);
    } else {
      expect(result.outcome).toBe("applied");
      expect(readFileSync(routerPath, "utf8")).toBe(original);
      expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({ ...userConfig, mcpServers: { ...userConfig.mcpServers, serai: seraiMcpServerEntry(undefined, "flowly") } });
      expect(result.backupDir).toBeDefined();
      expect(removeFlowlyMcpServer(homeDir, paths).path).toBe(configPath);
      expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual(userConfig);
    }
  });

  it("repairs an explicit home without reading or writing the ambient Flowly root", () => {
    const ambient = join(projectRoot, "ambient-flowly");
    mkdirSync(ambient);
    const ambientConfig = join(ambient, "config.json");
    const untouched = "{ malformed ambient config";
    writeFileSync(ambientConfig, untouched);
    vi.stubEnv("FLOWLY_HOME", ambient);
    connectFlowly(homeDir, projectRoot);
    const target = removeFlowlyMcpEntry(homeDir);
    const result = reconcileHarness({ homeDir, repoRoot, projectRoot, surfaces: ["flowly"], auto: false, nowMs: NOW, rand: "isolated-home" });
    expect(result.outcome).toBe("applied");
    expect(JSON.parse(readFileSync(target, "utf8")).mcpServers.serai).toEqual(seraiMcpServerEntry(undefined, "flowly"));
    expect(readFileSync(ambientConfig, "utf8")).toBe(untouched);
  });

  it("routes Flowly MCP drift through its installer and stays quiet once every surface is noop", () => {
    connectFlowly(homeDir, projectRoot);
    const configPath = removeFlowlyMcpEntry(homeDir);

    const repaired = harnessSessionStartNudge(homeDir, projectRoot, "flowly", "clear");

    expect(repaired).toMatch(/auto-updated/i);
    expect(repaired).toContain("Applied: flowly/mcp");
    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(config.mcpServers.serai).toEqual(seraiMcpServerEntry(undefined, "flowly"));
    expect(harnessSessionStartNudge(homeDir, projectRoot, "flowly", "clear")).toBeUndefined();
  });

  it("makes a total Flowly installer failure visible and names the failed runtime", () => {
    connectFlowly(homeDir, projectRoot);
    const configPath = join(flowlyHomeDir(homeDir), "config.json");
    writeFileSync(configPath, "{ malformed flowly config", "utf8");

    const message = harnessSessionStartNudge(homeDir, projectRoot, "flowly", "clear");

    expect(message).toMatch(/auto-update failed for flowly\/mcp/i);
    expect(message).toContain("No harness changes were applied");
    expect(message).toContain("hub update --surface flowly --surfaces flowly");
    expect(readFileSync(configPath, "utf8")).toBe("{ malformed flowly config");
  });

  it("reports a partial Flowly repair without hiding the later failed runtime", () => {
    connectFlowly(homeDir, projectRoot);
    const routerPath = join(skillsRootForSurface(homeDir, "flowly")!, "serai-agent-bootstrap", "SKILL.md");
    const canonicalRouter = readFileSync(routerPath, "utf8");
    unlinkSync(routerPath);
    const configPath = join(flowlyHomeDir(homeDir), "config.json");
    writeFileSync(configPath, "{ malformed flowly config", "utf8");

    const message = harnessSessionStartNudge(homeDir, projectRoot, "flowly", "clear");

    expect(message).toMatch(/auto-update partially applied for flowly/i);
    expect(message).toContain("Applied: flowly/skills");
    expect(message).toContain("Failed: flowly/mcp");
    expect(readFileSync(routerPath, "utf8")).toBe(canonicalRouter);
    expect(readFileSync(configPath, "utf8")).toBe("{ malformed flowly config");
  });

  it("downgrades Claude after a later MCP failure and does not mark MCP drift healed", () => {
    connectClaude(homeDir, projectRoot);
    const settingsPath = join(homeDir, ".claude", "settings.json");
    unlinkSync(settingsPath);
    const mcpPath = join(homeDir, ".claude.json");
    writeFileSync(mcpPath, "{ malformed claude config", "utf8");

    const result = reconcileHarness({
      homeDir,
      repoRoot,
      projectRoot,
      surfaces: ["claude-code"],
      auto: false,
      nowMs: NOW,
      rand: "claude-late-mcp-failure"
    });

    expect(result).toMatchObject({
      changed: true,
      outcome: "partial",
      restartRequired: true,
      surfaceResults: [{
        surface: "claude-code",
        status: "failed",
        steps: ["hooks"],
        error: { surface: "claude-code", step: "mcp" }
      }]
    });
    expect(result.healed.some((entry) => entry.class === "hook")).toBe(true);
    expect(result.healed.map((entry) => entry.id)).not.toContain("claude-code:mcp");
    expect(existsSync(settingsPath)).toBe(true);
    expect(readFileSync(mcpPath, "utf8")).toBe("{ malformed claude config");
  });
});
