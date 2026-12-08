import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applyConnectConfigs } from "../src/connect-config.js";
import { HOOK_SURFACES } from "../src/harness-canonical.js";
import { MCP_SURFACES, RUNTIME_SURFACES } from "../src/harness-manifest.js";
import { reconcileHarness, stampBaseline } from "../src/harness-reconcile.js";
import { loadInstalled } from "../src/harness-state.js";
import { applyOnboardPlan, flowlyHomeDir, planOnboard } from "../src/onboard.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const NOW = Date.parse("2026-09-22T12:00:00.000Z");

/** The two surfaces whose installers `reconcileHarness` can run for the `hooks` step. */
const HOOK_INSTALLER_SURFACES = ["claude-code", "codex"] as const;

function connectFlowly(homeDir: string, projectRoot: string): void {
  applyOnboardPlan(planOnboard({ surface: "flowly", homeDir, repoRoot, force: true }));
  applyConnectConfigs(homeDir, ["flowly"]);
  stampBaseline({ homeDir, repoRoot, projectRoot, surfaces: ["flowly"], nowMs: NOW });
}

function removeFlowlyMcpEntry(homeDir: string): string {
  const configPath = join(flowlyHomeDir(homeDir), "config.json");
  const config = JSON.parse(readFileSync(configPath, "utf8")) as { mcpServers: Record<string, unknown> };
  delete config.mcpServers.serai;
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  return configPath;
}

describe("reconcile hook-surface gate", () => {
  let homeDir: string;
  let projectRoot: string;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    homeDir = mkdtempSync(join(tmpdir(), "serai-hookgate-home-"));
    projectRoot = mkdtempSync(join(tmpdir(), "serai-hookgate-project-"));
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(projectRoot, { recursive: true, force: true });
  });

  // reconcileHarness gates the hooks installer on `surface === "claude-code" || surface === "codex"`
  // so a surface with no hook installer can never mint an "applied" step it did not perform
  // (guards landed in 128ff826). That branch is only dead while the three routers that can put a
  // surface into `hookSurfaces` cannot reach past those two. This pins the premise: add a third
  // surface to any of these sets without teaching the installer about it and this test fires,
  // pointing at the gate that would otherwise silently drop that surface's work on the floor.
  //
  // Mutation-checked 2026-09-22: reverting 128ff826's two guards (dropping the
  // `&& (surface === "claude-code" || surface === "codex")` conjunct and restoring the flat
  // `status: "applied"`) leaves all three tests GREEN, because no router can put a non-installer
  // surface into `hookSurfaces` today. That is why the premise assertion below carries the
  // regression weight: widening `HOOK_SURFACES` to a third surface fails it (proven by mutation).
  it("keeps every router into the hooks step inside the surfaces the hooks installer can run", () => {
    // `hook`-class diffs exist only for HOOK_SURFACES, and every one of them is routed to hooks.
    expect([...HOOK_SURFACES].sort()).toEqual([...HOOK_INSTALLER_SURFACES].sort());
    // `mcp`-class diffs: claude-code is split off earlier, hermes goes to runtime, flowly to mcp;
    // everything left falls through to the hooks step.
    expect(MCP_SURFACES.filter((surface) => !["claude-code", "hermes", "flowly"].includes(surface)))
      .toEqual(["codex"]);
    // `runtime`-class diffs: codex goes to hooks, everything else to the runtime installer.
    expect(RUNTIME_SURFACES.filter((surface) => surface === "codex")).toEqual(["codex"]);
    expect(RUNTIME_SURFACES.filter((surface) => surface !== "codex")).toEqual(["hermes"]);
  });

  it("records no hooks step and writes no hook config when a non-installer surface has real work", () => {
    connectFlowly(homeDir, projectRoot);
    const configPath = removeFlowlyMcpEntry(homeDir);

    const result = reconcileHarness({
      homeDir, repoRoot, projectRoot, surfaces: ["flowly"], auto: false, nowMs: NOW, rand: "flowly-hook-gate"
    });

    // The surface really did have work, so this is not a vacuous pass.
    expect(result.surfaceResults).toEqual([{ surface: "flowly", status: "applied", steps: ["mcp"] }]);
    expect(result.surfaceResults[0]!.steps).not.toContain("hooks");
    expect(JSON.parse(readFileSync(configPath, "utf8"))).toHaveProperty("mcpServers.serai");
    // Nothing hook-shaped was healed, recorded, or written on a surface with no hook installer.
    expect(result.healed.filter((diff) => diff.class === "hook")).toEqual([]);
    expect(Object.keys(loadInstalled(homeDir)?.perSurface.flowly ?? {}).filter((id) => id.includes(":hook")))
      .toEqual([]);
    expect(existsSync(join(homeDir, ".claude", "settings.json"))).toBe(false);
    expect(existsSync(join(homeDir, ".codex", "config.toml"))).toBe(false);
  });

  it("records a converged non-installer surface as noop with no steps", () => {
    connectFlowly(homeDir, projectRoot);

    const result = reconcileHarness({
      homeDir, repoRoot, projectRoot, surfaces: ["flowly"], auto: false, nowMs: NOW, rand: "flowly-converged"
    });

    expect(result.surfaceResults).toEqual([{ surface: "flowly", status: "noop", steps: [] }]);
    expect(result).toMatchObject({ noop: true, changed: false });
    expect(result.healed).toEqual([]);
    expect(existsSync(join(homeDir, ".claude", "settings.json"))).toBe(false);
    expect(existsSync(join(homeDir, ".codex", "config.toml"))).toBe(false);
  });
});
