import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureCodexConfig } from "../src/connect-config.js";
import { buildCanonicalSet, diffSurface, type ArtifactDiff } from "../src/harness-manifest.js";
import { reconcileHarness } from "../src/harness-reconcile.js";
import { loadInstalled } from "../src/harness-state.js";
import { applyConnectMemoryBlocks } from "../src/memory-blocks.js";
import { applyOnboardPlan, planOnboard } from "../src/onboard.js";
import { inspectWiring } from "../src/wire.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");

describe("Codex shell surface declaration", () => {
  let home: string;
  let projectRoot: string;

  beforeEach(() => {
    // This is a wiring fixture, not an invocation-resolver test. Vitest's worker
    // argv must not become the installed SessionStart executable.
    vi.stubEnv("SERAI_HUB_INVOCATION", "hub");
    vi.stubEnv("SERAI_HUB_HOOK_INVOCATION", "hub-hook");
    home = mkdtempSync(join(tmpdir(), "serai-codex-shell-surface-"));
    projectRoot = mkdtempSync(join(tmpdir(), "serai-codex-shell-project-"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
    rmSync(projectRoot, { recursive: true, force: true });
  });

  function config(): string {
    return readFileSync(join(home, ".codex", "config.toml"), "utf8");
  }

  function connectCodexHome(): void {
    applyOnboardPlan(planOnboard({ surface: "codex", homeDir: home, repoRoot, force: true }));
    ensureCodexConfig(home, { allowTransientPaths: true });
    applyConnectMemoryBlocks(home, projectRoot, ["codex"], repoRoot);
  }

  function removeShellPolicy(content: string): string {
    return content.replace(/\n\[shell_environment_policy\.set\]\n[^\[]*$/u, "\n");
  }

  function reconcile(includeLocalModified = false) {
    return reconcileHarness({
      homeDir: home,
      repoRoot,
      projectRoot,
      surfaces: ["codex"],
      auto: false,
      includeLocalModified,
      backup: true,
      nowMs: Date.UTC(2026, 7, 28, 12, 0, 0),
      rand: "cd6btest",
      projectConnected: true
    });
  }

  function backupRuns(): string[] {
    try {
      return readdirSync(join(home, ".serai", "backups", "harness"));
    } catch {
      return [];
    }
  }

  it("adds shell_environment_policy.set to a fresh config", () => {
    ensureCodexConfig(home, { allowTransientPaths: true });

    expect(config()).toContain("[shell_environment_policy.set]\nSERAI_INVOKING_SURFACE = \"codex\"");
  });

  it("preserves other shell environment keys while declaring Codex", () => {
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(
      join(home, ".codex", "config.toml"),
      "[shell_environment_policy.set]\nKEEP_ME = \"yes\"\n",
      "utf8"
    );

    ensureCodexConfig(home, { allowTransientPaths: true });

    expect(config()).toContain("KEEP_ME = \"yes\"");
    expect(config()).toContain("SERAI_INVOKING_SURFACE = \"codex\"");
  });

  it("is idempotent when the identical key already exists", () => {
    ensureCodexConfig(home, { allowTransientPaths: true });
    const before = config();

    const second = ensureCodexConfig(home, { allowTransientPaths: true });

    expect(config()).toBe(before);
    expect(second.every((result) => result.action === "skip-unchanged")).toBe(true);
  });

  it.each([
    ["declared", "[shell_environment_policy.set]\nSERAI_INVOKING_SURFACE = \"codex\"\n", true],
    ["missing", "[shell_environment_policy.set]\nKEEP_ME = \"yes\"\n", false]
  ] as const)("reports shellSurfaceDeclared for a %s policy", (_label, policy, expected) => {
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "config.toml"), policy, "utf8");

    const codex = inspectWiring(home, ["codex"]).surfaces[0];

    expect(codex?.shellSurfaceDeclared).toBe(expected);
  });

  it("repairs a missing shell surface artifact through the Codex hooks step without rewriting other config bytes", () => {
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(
      join(home, ".codex", "config.toml"),
      'operator_root = "keep"\n\n[operator.table]\nKEEP_ME = "yes"\n',
      "utf8"
    );
    connectCodexHome();
    const configPath = join(home, ".codex", "config.toml");
    const before = removeShellPolicy(config());
    writeFileSync(configPath, before, "utf8");

    const beforeDiffs = diffSurface(home, projectRoot, "codex", buildCanonicalSet(repoRoot), undefined);
    expect(beforeDiffs.filter((diff) => diff.status !== "up-to-date")).toEqual([
      expect.objectContaining({ id: "codex:runtime:shell-surface", class: "runtime", status: "missing" })
    ]);
    expect(beforeDiffs.filter((diff) => diff.class === "hook" || diff.class === "mcp"))
      .toSatisfy((artifacts: ArtifactDiff[]) => artifacts.every((artifact) => artifact.status === "up-to-date"));

    const repaired = reconcile();

    expect(repaired).toMatchObject({
      changed: true,
      healed: [expect.objectContaining({ id: "codex:runtime:shell-surface", class: "runtime", status: "missing" })],
      surfaceResults: [{ surface: "codex", status: "applied", steps: ["hooks"] }],
      restartRequired: true
    });
    expect(config()).toBe(`${before.trimEnd()}\n\n[shell_environment_policy.set]\nSERAI_INVOKING_SURFACE = \"codex\"\n`);
    expect(diffSurface(home, projectRoot, "codex", buildCanonicalSet(repoRoot), loadInstalled(home))
      .find((diff) => diff.id === "codex:runtime:shell-surface")?.status).toBe("up-to-date");

    const runsAfterRepair = backupRuns();
    const rerun = reconcile();

    expect(rerun).toMatchObject({ changed: false, healed: [], noop: true });
    expect(rerun.backupDir).toBeUndefined();
    expect(rerun.surfaceResults).toEqual([{ surface: "codex", status: "noop", steps: [] }]);
    expect(backupRuns()).toEqual(runsAfterRepair);
  });

  it("classifies an installed wrong shell surface value as locally modified and repairs it when adopted", () => {
    connectCodexHome();
    reconcile(); // stamp the connected baseline before simulating an operator-visible edit
    const configPath = join(home, ".codex", "config.toml");
    writeFileSync(configPath, config().replace(
      'SERAI_INVOKING_SURFACE = "codex"',
      'SERAI_INVOKING_SURFACE = "claude-code"'
    ), "utf8");

    const wrong = diffSurface(home, projectRoot, "codex", buildCanonicalSet(repoRoot), loadInstalled(home))
      .find((diff) => diff.id === "codex:runtime:shell-surface");
    expect(wrong?.status).toBe("locally-modified");

    const repaired = reconcile(true);

    expect(repaired.healed).toContainEqual(expect.objectContaining({
      id: "codex:runtime:shell-surface",
      class: "runtime",
      status: "locally-modified"
    }));
    expect(config()).toContain('SERAI_INVOKING_SURFACE = "codex"');
    expect(config()).not.toContain('SERAI_INVOKING_SURFACE = "claude-code"');
  });

  it("treats a present canonical shell surface artifact as up-to-date and performs no write", () => {
    connectCodexHome();
    reconcile(); // manifest-only baseline stamp
    const before = config();
    const runsBefore = backupRuns();

    const shellArtifact = diffSurface(home, projectRoot, "codex", buildCanonicalSet(repoRoot), loadInstalled(home))
      .find((diff) => diff.id === "codex:runtime:shell-surface");
    const rerun = reconcile();

    expect(shellArtifact?.status).toBe("up-to-date");
    expect(rerun).toMatchObject({ changed: false, healed: [], noop: true });
    expect(rerun.backupDir).toBeUndefined();
    expect(config()).toBe(before);
    expect(backupRuns()).toEqual(runsBefore);
  });
});
