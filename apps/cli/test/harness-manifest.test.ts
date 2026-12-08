import { appendFileSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ALL_SKILLS, nestedSubSkills } from "@serai/core";

import {
  applyConnectMemoryBlocks
} from "../src/memory-blocks.js";
import { applyConnectConfigs } from "../src/connect-config.js";
import { applyOnboardPlan, onboardSurfaces, planOnboard, skillsRootForSurface, type OnboardSurface } from "../src/onboard.js";
import { CANONICAL_HOOKS, HOOK_SURFACES } from "../src/harness-canonical.js";
import { resolveHubHookInvocation, resolveHubInvocation } from "../src/hub-invocation.js";
import {
  buildCanonicalSet,
  computeBundleVersion,
  collectCrossSurfaceSkillForks,
  diffSurface,
  isSurfaceHarnessInstalled,
  MCP_SURFACES,
  renderCrossSurfaceForkLines,
  reconcileRecords,
  RUNTIME_SURFACES,
  SKILL_SURFACES,
  summarizeDrift,
  surfaceHasHooksOnDisk,
  type ArtifactDiff,
  type CanonicalSet
} from "../src/harness-manifest.js";
import { loadInstalled, writeInstalled } from "../src/harness-state.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");

function makeTempHome(): string {
  return mkdtempSync(join(tmpdir(), "serai-manifest-home-"));
}
function makeTempProject(): string {
  return mkdtempSync(join(tmpdir(), "serai-manifest-proj-"));
}

const SURFACES: OnboardSurface[] = ["claude-code", "codex"];

/** Install skills + hooks + mcp + memory into a temp home, mirroring `hub connect`. */
function connectHome(homeDir: string, projectRoot: string): void {
  for (const surface of SURFACES) {
    applyOnboardPlan(planOnboard({ surface, homeDir, repoRoot, force: true }));
  }
  applyConnectConfigs(homeDir, SURFACES);
  // projectRoot owns the on-disk memory targets; the real repo only supplies the template body.
  applyConnectMemoryBlocks(homeDir, projectRoot, SURFACES, repoRoot);
}

describe("buildCanonicalSet + computeBundleVersion", () => {
  it("ships each nested sub-skill's Codex agents/openai.yaml in both layouts", () => {
    // The implicit-invocation opt-out only reaches a user's machine if the installer copies it.
    for (const layout of ["flat", "nested"] as const) {
      const set = buildCanonicalSet(repoRoot, layout);
      for (const slug of nestedSubSkills()) {
        const file = set.skillFiles.find((entry) => entry.slug === slug && entry.relPath === "agents/openai.yaml");
        expect(file, `${layout}: ${slug}/agents/openai.yaml`).toBeDefined();
        expect(file!.bytes).toMatch(/allow_implicit_invocation:\s*false/);
      }
    }
  });

  it("keeps the supported surface matrix explicit across skills, hooks, MCP, runtime, and memory", () => {
    expect(onboardSurfaces).toEqual(["claude-code", "codex", "hermes", "flowly", "mcp"]);
    expect(SKILL_SURFACES).toEqual(["claude-code", "codex", "hermes", "flowly"]);
    expect(HOOK_SURFACES).toEqual(["claude-code", "codex"]);
    expect(MCP_SURFACES).toEqual(["claude-code", "codex", "hermes", "flowly"]);
    expect(RUNTIME_SURFACES).toEqual(["codex", "hermes"]);

    const set = buildCanonicalSet(repoRoot);
    expect([...new Set(set.hooks.map((hook) => hook.surface))].sort()).toEqual([...HOOK_SURFACES].sort());
    expect([...new Set(set.mcp.map((entry) => entry.surface))].sort()).toEqual([...MCP_SURFACES].sort());
    expect([...new Set(set.runtimes.map((entry) => entry.surface))].sort()).toEqual([...RUNTIME_SURFACES].sort());
  });

  it("diffs every supported installable surface without collapsing Hermes/MCP into Codex-only assumptions", () => {
    const homeDir = makeTempHome();
    const projectRoot = makeTempProject();
    try {
      const canonical = buildCanonicalSet(repoRoot);
      const expectedClasses: Record<OnboardSurface, string[]> = {
        "claude-code": ["hook", "mcp", "memory", "skill"],
        codex: ["hook", "mcp", "memory", "runtime", "skill"],
        hermes: ["mcp", "memory", "runtime", "skill"],
        flowly: ["mcp", "skill"],
        mcp: []
      };

      for (const surface of onboardSurfaces) {
        const diffs = diffSurface(homeDir, projectRoot, surface, canonical, undefined);
        const classes = [...new Set(diffs.map((diff) => diff.class))].sort();
        expect(classes, `${surface} artifact classes`).toEqual(expectedClasses[surface]);
      }
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  describe("collectCrossSurfaceSkillForks", () => {
    const makeDiff = (
      surface: OnboardSurface,
      path: string,
      diskHash: string,
      status: ArtifactDiff["status"] = "unmanaged",
      extra: Partial<ArtifactDiff> = {}
    ): ArtifactDiff => ({
      id: `${surface}:skill:serai-memory/SKILL.md`,
      surface,
      class: "skill",
      label: "serai-memory/SKILL.md",
      path,
      canonicalHash: "canonical",
      diskHash,
      installedHash: undefined,
      status,
      ...extra
    });
    const CLAUDE_PATH = "/home/.claude/skills/serai-memory/SKILL.md";
    const CODEX_PATH = "/home/.agents/skills/serai-memory/SKILL.md";

    it("names every participating copy without rewriting any copy's own status", () => {
      const diffs: Record<string, ArtifactDiff[]> = {
        "claude-code": [makeDiff("claude-code", CLAUDE_PATH, "canonical", "up-to-date")],
        codex: [makeDiff("codex", CODEX_PATH, "hash-b", "stale")]
      };

      const forks = collectCrossSurfaceSkillForks(diffs);

      expect(forks).toHaveLength(1);
      expect(forks[0]!.label).toBe("serai-memory/SKILL.md");
      expect(forks[0]!.copies).toEqual([
        { surface: "codex", path: CODEX_PATH, hash: "hash-b", status: "stale", remedy: "hub update --surface codex --surfaces codex" },
        { surface: "claude-code", path: CLAUDE_PATH, hash: "canonical", status: "up-to-date" }
      ]);
      // The wedge this replaces: the old pass overwrote BOTH statuses with "diverged".
      expect(diffs["claude-code"]![0]!.status).toBe("up-to-date");
      expect(diffs.codex![0]!.status).toBe("stale");
    });

    it("gives a locally-modified copy the adoption command and an up-to-date copy no remedy", () => {
      const forks = collectCrossSurfaceSkillForks({
        "claude-code": [makeDiff("claude-code", CLAUDE_PATH, "hash-a", "locally-modified")],
        codex: [makeDiff("codex", CODEX_PATH, "canonical", "up-to-date")]
      });

      const bySurface = new Map(forks[0]!.copies.map((copy) => [copy.surface, copy]));
      expect(bySurface.get("claude-code")!.remedy)
        .toBe("hub update --surface claude-code --surfaces claude-code --include-local-modified");
      expect(bySurface.get("codex")!.remedy).toBeUndefined();
    });

    it("gives an up-to-date copy with no provenance stamp the plain update command", () => {
      const forks = collectCrossSurfaceSkillForks({
        "claude-code": [makeDiff("claude-code", CLAUDE_PATH, "canonical", "up-to-date", { needsProvenance: true })],
        codex: [makeDiff("codex", CODEX_PATH, "hash-b", "stale")]
      });

      const claude = forks[0]!.copies.find((copy) => copy.surface === "claude-code")!;
      expect(claude.remedy).toBe("hub update --surface claude-code --surfaces claude-code");
    });

    it("reports nothing when every copy agrees, or when only one copy exists", () => {
      expect(collectCrossSurfaceSkillForks({
        "claude-code": [makeDiff("claude-code", CLAUDE_PATH, "same", "up-to-date")],
        codex: [makeDiff("codex", CODEX_PATH, "same", "up-to-date")]
      })).toEqual([]);
      expect(collectCrossSurfaceSkillForks({
        "claude-code": [makeDiff("claude-code", CLAUDE_PATH, "only", "up-to-date")]
      })).toEqual([]);
      expect(collectCrossSurfaceSkillForks({})).toEqual([]);
    });

    it("treats the known other-layout rendering as the same identity, not a fork", () => {
      expect(collectCrossSurfaceSkillForks({
        "claude-code": [makeDiff("claude-code", CLAUDE_PATH, "canonical", "up-to-date")],
        codex: [makeDiff("codex", CODEX_PATH, "legacy", "stale", { previousLayoutHash: "legacy" })]
      })).toEqual([]);
    });

    it("ignores absent copies and non-skill artifacts", () => {
      expect(collectCrossSurfaceSkillForks({
        "claude-code": [makeDiff("claude-code", CLAUDE_PATH, "hash-a", "unmanaged")],
        codex: [{ ...makeDiff("codex", CODEX_PATH, "hash-b"), diskHash: null, status: "missing" }]
      })).toEqual([]);
      expect(collectCrossSurfaceSkillForks({
        "claude-code": [{ ...makeDiff("claude-code", "/home/.claude/settings.json", "hash-a"), class: "hook" }],
        codex: [{ ...makeDiff("codex", "/home/.codex/config.toml", "hash-b"), class: "hook" }]
      })).toEqual([]);
    });

    it("renders one line per fork naming the exact remedy for every copy", () => {
      const lines = renderCrossSurfaceForkLines(collectCrossSurfaceSkillForks({
        "claude-code": [makeDiff("claude-code", CLAUDE_PATH, "canonical", "up-to-date")],
        codex: [makeDiff("codex", CODEX_PATH, "hash-b", "locally-modified")]
      }));

      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("serai-memory/SKILL.md differs across 2 installed copies");
      expect(lines[0]).toContain(`codex ${CODEX_PATH} (locally-modified; hub update --surface codex --surfaces codex --include-local-modified)`);
      expect(lines[0]).toContain(`claude-code ${CLAUDE_PATH} (up-to-date; no action needed)`);
      expect(renderCrossSurfaceForkLines([])).toEqual([]);
    });
  });

  it("enumerates every declared skill and a stable bundleVersion", () => {
    const set = buildCanonicalSet(repoRoot);
    expect(set.bundleVersion).toMatch(/^[0-9a-f]{64}$/);
    // Every ALL_SKILLS slug appears in at least one canonical skill file.
    const slugs = new Set(set.skillFiles.map((f) => f.slug));
    for (const slug of ALL_SKILLS) expect(slugs.has(slug), `missing canonical files for ${slug}`).toBe(true);
    // Hooks for both hook surfaces + MCP for all three native clients + granular
    // Hermes contract/plugin/enabled runtime artifacts + a memory body.
    expect(set.hooks.some((h) => h.surface === "claude-code")).toBe(true);
    expect(set.hooks.some((h) => h.surface === "codex")).toBe(true);
    expect(set.mcp).toHaveLength(4);
    expect(set.mcp.find((entry) => entry.surface === "hermes")?.entry.env).toEqual({ SERAI_MCP_SURFACE: "hermes" });
    expect(set.mcp.find((entry) => entry.surface === "flowly")?.entry.env).toEqual({ SERAI_MCP_SURFACE: "flowly" });
    expect(set.runtimes).toHaveLength(5);
    expect(set.runtimes.filter((entry) => entry.surface === "codex")).toEqual([
      expect.objectContaining({ contentKey: "runtime:codex:shell-surface" })
    ]);
    expect(set.memoryBody.length).toBeGreaterThan(0);
  });

  it("is deterministic and order-independent", () => {
    const a = buildCanonicalSet(repoRoot);
    const b = buildCanonicalSet(repoRoot);
    expect(a.bundleVersion).toBe(b.bundleVersion);
    // Re-hashing the same artifact set in shuffled order yields the same bundle.
    const shuffled = computeBundleVersion({
      skillFiles: [...a.skillFiles].reverse(),
      hooks: [...a.hooks].reverse(),
      mcp: [...a.mcp].reverse(),
      runtimes: [...a.runtimes].reverse(),
      memoryHash: a.memoryHash
    });
    expect(shuffled).toBe(a.bundleVersion);
  });

  it("changes the bundle when a skill or runtime artifact hash changes", () => {
    const a = buildCanonicalSet(repoRoot);
    const skillBumped = computeBundleVersion({
      skillFiles: a.skillFiles.map((f, i) => (i === 0 ? { ...f, hash: "deadbeef" } : f)),
      hooks: a.hooks,
      mcp: a.mcp,
      runtimes: a.runtimes,
      memoryHash: a.memoryHash
    });
    const runtimeBumped = computeBundleVersion({
      skillFiles: a.skillFiles,
      hooks: a.hooks,
      mcp: a.mcp,
      runtimes: a.runtimes.map((runtime, index) => index === 0 ? { ...runtime, hash: "deadbeef" } : runtime),
      memoryHash: a.memoryHash
    });
    expect(skillBumped).not.toBe(a.bundleVersion);
    expect(runtimeBumped).not.toBe(a.bundleVersion);
  });
});

describe("diffSurface against a freshly connected home", () => {
  let homeDir: string;
  let projectRoot: string;
  let canonical: CanonicalSet;
  const prior = process.env.SERAI_HUB_INVOCATION;

  beforeEach(() => {
    process.env.SERAI_HUB_INVOCATION = "hub";
    homeDir = makeTempHome();
    projectRoot = makeTempProject();
    connectHome(homeDir, projectRoot);
    canonical = buildCanonicalSet(repoRoot);
  });
  afterEach(() => {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(projectRoot, { recursive: true, force: true });
    if (prior === undefined) delete process.env.SERAI_HUB_INVOCATION;
    else process.env.SERAI_HUB_INVOCATION = prior;
  });

  it("reports every artifact up-to-date right after connect (skills, hooks, mcp, memory)", () => {
    for (const surface of SURFACES) {
      const diffs = diffSurface(homeDir, projectRoot, surface, canonical, undefined);
      const classes = new Set(diffs.map((d) => d.class));
      expect(classes.has("skill")).toBe(true);
      expect(classes.has("hook")).toBe(true);
      expect(classes.has("mcp")).toBe(true);
      expect(classes.has("memory")).toBe(true);
      const notCurrent = diffs.filter((d) => d.status !== "up-to-date");
      expect(notCurrent, `${surface} should be fully up-to-date: ${notCurrent.map((d) => `${d.label}=${d.status}`).join(", ")}`).toEqual([]);
      expect(summarizeDrift(surface, diffs).current).toBe(true);
    }
  });

  it("flags a skill edited with no install record as unmanaged (present, differs, unprovable)", () => {
    const root = skillsRootForSurface(homeDir, "claude-code")!;
    appendFileSync(join(root, "serai-agent-bootstrap", "SKILL.md"), "\n<!-- drift -->\n");
    const diffs = diffSurface(homeDir, projectRoot, "claude-code", canonical, undefined);
    const edited = diffs.find((d) => d.label === "serai-agent-bootstrap/SKILL.md");
    expect(edited?.status).toBe("unmanaged");
    expect(summarizeDrift("claude-code", diffs).current).toBe(false);
  });

  it("flags a stale skill (disk == record, canonical advanced) and never reports wired-when-stale", () => {
    // Stamp records to match the current (V1) disk.
    const v1 = diffSurface(homeDir, projectRoot, "claude-code", canonical, undefined);
    const installed = reconcileRecords(undefined, canonical.release, canonical.bundleVersion, undefined, "2026-06-05T00:00:00.000Z", { "claude-code": v1 });
    // Simulate the hub advancing: canonical for one skill file now hashes differently.
    const targetLabel = "serai-agent-bootstrap/SKILL.md";
    const v2: CanonicalSet = {
      ...canonical,
      skillFiles: canonical.skillFiles.map((f) =>
        `${f.slug}/${f.relPath}` === targetLabel ? { ...f, hash: "advanced_canonical_hash", bytes: `${f.bytes}\n// v2` } : f
      )
    };
    const diffs = diffSurface(homeDir, projectRoot, "claude-code", v2, installed);
    const target = diffs.find((d) => d.label === targetLabel);
    expect(target?.status).toBe("stale");
    expect(summarizeDrift("claude-code", diffs).current).toBe(false);
    expect(summarizeDrift("claude-code", diffs).staleArtifacts).toContain(targetLabel);
  });

  it("flags a hand-edited hub skill (disk != record, != canonical) as locally-modified", () => {
    const v1 = diffSurface(homeDir, projectRoot, "claude-code", canonical, undefined);
    const installed = reconcileRecords(undefined, canonical.release, canonical.bundleVersion, undefined, "2026-06-05T00:00:00.000Z", { "claude-code": v1 });
    // Human edits the installed file after the baseline was stamped.
    appendFileSync(join(skillsRootForSurface(homeDir, "claude-code")!, "serai-memory", "SKILL.md"), "\n<!-- my local tweak -->\n");
    const diffs = diffSurface(homeDir, projectRoot, "claude-code", canonical, installed);
    const edited = diffs.find((d) => d.label === "serai-memory/SKILL.md");
    expect(edited?.status).toBe("locally-modified");
    expect(summarizeDrift("claude-code", diffs).locallyModified).toContain("serai-memory/SKILL.md");
  });

  it("detects hook drift when an installed hook flag is downgraded on disk", () => {
    const settingsPath = join(homeDir, ".claude", "settings.json");
    const raw = readFileSync(settingsPath, "utf8").replace("hook-stop --surface claude-code --harness", "hook-stop --surface claude-code --json");
    writeFileSync(settingsPath, raw, "utf8");
    const diffs = diffSurface(homeDir, projectRoot, "claude-code", canonical, undefined);
    const stop = diffs.find((d) => d.label === "hook:Stop");
    expect(stop?.status).not.toBe("up-to-date");
  });

  it("isolates a missing Codex shell surface declaration from current hooks and MCP", () => {
    const configPath = join(homeDir, ".codex", "config.toml");
    const withoutShellPolicy = readFileSync(configPath, "utf8")
      .replace(/\n\[shell_environment_policy\.set\]\n[^\[]*$/u, "\n");
    writeFileSync(configPath, withoutShellPolicy, "utf8");

    const diffs = diffSurface(homeDir, projectRoot, "codex", canonical, undefined);
    const nonCurrent = diffs.filter((diff) => diff.status !== "up-to-date");

    expect(nonCurrent).toEqual([
      expect.objectContaining({
        id: "codex:runtime:shell-surface",
        class: "runtime",
        label: "runtime:shell-surface",
        path: configPath,
        diskHash: null,
        status: "missing"
      })
    ]);
    expect(diffs.filter((diff) => diff.class === "hook" || diff.class === "mcp"))
      .toSatisfy((artifacts: ArtifactDiff[]) => artifacts.every((artifact) => artifact.status === "up-to-date"));
    expect(summarizeDrift("codex", diffs)).toMatchObject({
      current: false,
      missing: ["runtime:shell-surface"]
    });
  });

  it("does not treat a shell command that only echoes a hook as an installed hook", () => {
    const settingsPath = join(homeDir, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as { hooks: Record<string, unknown[]> };
    settings.hooks.Stop = [{ hooks: [{ type: "command", command: "echo hub hook-stop --surface claude-code --harness" }] }];
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");

    const diffs = diffSurface(homeDir, projectRoot, "claude-code", canonical, undefined);
    const stop = diffs.find((d) => d.label === "hook:Stop");
    expect(stop?.status).toBe("missing");
    expect(summarizeDrift("claude-code", diffs).current).toBe(false);

    settings.hooks.Stop = [{ hooks: [{ type: "command", command: "echo hook-stop --surface claude-code --harness" }] }];
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");

    const directEchoDiffs = diffSurface(homeDir, projectRoot, "claude-code", canonical, undefined);
    const directEchoStop = directEchoDiffs.find((d) => d.label === "hook:Stop");
    expect(directEchoStop?.status).toBe("missing");
    expect(summarizeDrift("claude-code", directEchoDiffs).current).toBe(false);
  });

  it("accepts real slim-bin and dev-launcher hook commands as installed hooks", () => {
    const settingsPath = join(homeDir, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as { hooks: Record<string, unknown[]> };
    // Only the launcher prefix varies in this test. Since HUBREV-P4 the canonical Claude Code hook
    // carries its host `timeout`, and the hook hash covers it, so each hand-written entry carries the
    // canonical one. Without it the entry differs from canonical for a reason that has nothing to do
    // with the launcher (the control below).
    const stopTimeout = CANONICAL_HOOKS["claude-code"]?.find((hook) => hook.event === "Stop")?.timeoutSec;
    expect(stopTimeout).toEqual(expect.any(Number));
    const stopEntry = (command: string, { withTimeout = true }: { withTimeout?: boolean } = {}) =>
      [{ hooks: [{ type: "command", command, ...(withTimeout ? { timeout: stopTimeout } : {}) }] }];

    settings.hooks.Stop = stopEntry("hub-hook hook-stop --surface claude-code --harness");
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");

    const slimDiffs = diffSurface(homeDir, projectRoot, "claude-code", canonical, undefined);
    expect(slimDiffs.find((d) => d.label === "hook:Stop")?.status).toBe("up-to-date");

    settings.hooks.Stop = stopEntry("node /repo/apps/cli/bin/dev-hook.mjs hook-stop --surface claude-code --harness");
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");

    const devDiffs = diffSurface(homeDir, projectRoot, "claude-code", canonical, undefined);
    expect(devDiffs.find((d) => d.label === "hook:Stop")?.status).toBe("up-to-date");

    // Control: the same slim-bin command without the host timeout is not the canonical hook.
    settings.hooks.Stop = stopEntry("hub-hook hook-stop --surface claude-code --harness", { withTimeout: false });
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");

    const timeoutlessDiffs = diffSurface(homeDir, projectRoot, "claude-code", canonical, undefined);
    expect(timeoutlessDiffs.find((d) => d.label === "hook:Stop")?.status).not.toBe("up-to-date");
  });

  it.each([
    ["plain", "/repo"],
    ["spaces", "/repo with spaces"],
    ["apostrophe", "/repo's path"]
  ])("accepts built-mode launchers in a %s checkout path", (_kind, checkout) => {
    // The drift report must agree with the resolver: a hook `hub connect` just wrote from a built
    // checkout (`node <dist>/hub-launcher.mjs` / `node <dist>/hub-hook-launcher.mjs`) is installed,
    // not missing. Reporting it missing is what surfaced as `hook-bundle-stale` on a fresh connect.
    const builtEnv = {
      argv: ["/usr/bin/node", join(checkout, "apps", "cli", "dist", "index.js")],
      execPath: "/usr/bin/node",
      env: {},
      fileExists: () => true,
      whichHub: () => null
    };
    const fullPrefix = resolveHubInvocation(builtEnv);
    const slimPrefix = resolveHubHookInvocation(builtEnv);
    expect(fullPrefix).not.toBe("hub");
    expect(slimPrefix).not.toBe("hub-hook");

    const settingsPath = join(homeDir, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as { hooks: Record<string, unknown[]> };
    const stopTimeout = CANONICAL_HOOKS["claude-code"]?.find((hook) => hook.event === "Stop")?.timeoutSec;
    expect(stopTimeout).toEqual(expect.any(Number));
    const stopEntry = (command: string) => [{ hooks: [{ type: "command", command, timeout: stopTimeout }] }];

    for (const prefix of [fullPrefix, slimPrefix]) {
      settings.hooks.Stop = stopEntry(`${prefix} hook-stop --surface claude-code --harness`);
      writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
      const diffs = diffSurface(homeDir, projectRoot, "claude-code", canonical, undefined);
      expect(diffs.find((d) => d.label === "hook:Stop")?.status, prefix).toBe("up-to-date");
    }

    // Control: a Node script that is not a Serai launcher is still not an installed hook.
    settings.hooks.Stop = stopEntry("/usr/bin/node /repo/apps/cli/dist/not-a-launcher.mjs hook-stop --surface claude-code --harness");
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
    const impostorDiffs = diffSurface(homeDir, projectRoot, "claude-code", canonical, undefined);
    expect(impostorDiffs.find((d) => d.label === "hook:Stop")?.status).toBe("missing");
  });

  it("flags a stale duplicate hook entry sitting beside the canonical one (independent of up-to-date status)", () => {
    // The original blind spot: a canonical `--harness` Stop hook with a lingering stale
    // `--json` duplicate. The winning entry hashes up-to-date, so a status-only check
    // (and the old first-match-wins doctor) reported the surface current and the dup
    // survived forever. Duplication is its own drift axis now.
    const settingsPath = join(homeDir, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as { hooks: Record<string, unknown[]> };
    settings.hooks.Stop = [
      ...(settings.hooks.Stop ?? []),
      { hooks: [{ type: "command", command: "hub hook-stop --surface claude-code --json" }] }
    ];
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");

    const diffs = diffSurface(homeDir, projectRoot, "claude-code", canonical, undefined);
    const stop = diffs.find((d) => d.label === "hook:Stop");
    expect(stop?.status).toBe("up-to-date"); // winning entry is still canonical
    expect(stop?.duplicated).toBe(true); // …but a redundant copy lingers
    const summary = summarizeDrift("claude-code", diffs);
    expect(summary.current).toBe(false);
    expect(summary.duplicated).toContain("hook:Stop");
  });

  it("reconcileRecords self-heals: stamps installedHash=canonical for every up-to-date artifact", () => {
    const diffs = diffSurface(homeDir, projectRoot, "claude-code", canonical, undefined);
    const installed = reconcileRecords(undefined, canonical.release, canonical.bundleVersion, "https://app.serai.run", "2026-06-05T00:00:00.000Z", { "claude-code": diffs });
    writeInstalled(homeDir, installed);
    const loaded = loadInstalled(homeDir);
    expect(loaded?.bundleVersion).toBe(canonical.bundleVersion);
    // Every claude-code artifact got a record whose hash equals canonical.
    for (const diff of diffs) {
      expect(loaded?.perSurface["claude-code"]?.[diff.id]?.installedHash).toBe(diff.canonicalHash);
    }
  });

  it("fingerprints the Hermes plugin tree, plugins.enabled membership, and native MCP entry", () => {
    const hermesHome = makeTempHome();
    const hermesProject = makeTempProject();
    try {
      applyOnboardPlan(planOnboard({ surface: "hermes", homeDir: hermesHome, repoRoot, force: true }));
      applyConnectConfigs(hermesHome, ["hermes"], { actorId: "agent_hermes_manifest" }, { repoRoot });
      applyConnectMemoryBlocks(hermesHome, hermesProject, ["hermes"], repoRoot);

      const fresh = diffSurface(hermesHome, hermesProject, "hermes", canonical, undefined);
      for (const id of ["hermes:runtime", "hermes:runtime:plugin", "hermes:runtime:plugin-enabled", "hermes:mcp"]) {
        expect(fresh.find((diff) => diff.id === id)?.status, id).toBe("up-to-date");
      }

      const runtimePath = join(hermesHome, ".hermes", "serai.json");
      const runtime = JSON.parse(readFileSync(runtimePath, "utf8")) as Record<string, unknown>;
      writeFileSync(runtimePath, `${JSON.stringify({ ...runtime, runtimeAttestationKey: "invalid" }, null, 2)}\n`);
      const invalidAttestation = diffSurface(hermesHome, hermesProject, "hermes", canonical, undefined);
      expect(invalidAttestation.find((diff) => diff.id === "hermes:runtime")?.status).toBe("unmanaged");
      writeFileSync(runtimePath, `${JSON.stringify(runtime, null, 2)}\n`);

      const installed = reconcileRecords(undefined, canonical.release, canonical.bundleVersion, undefined, "2026-07-19T00:00:00.000Z", { hermes: fresh });
      appendFileSync(join(hermesHome, ".hermes", "plugins", "serai-hermes", "serai_bridge.py"), "\n# tampered\n");
      const tampered = diffSurface(hermesHome, hermesProject, "hermes", canonical, installed);
      expect(tampered.find((diff) => diff.id === "hermes:runtime:plugin")?.status).toBe("locally-modified");
      expect(tampered.find((diff) => diff.id === "hermes:mcp")?.status).toBe("up-to-date");
      expect(tampered.find((diff) => diff.id === "hermes:runtime:plugin-enabled")?.status).toBe("up-to-date");
    } finally {
      rmSync(hermesHome, { recursive: true, force: true });
      rmSync(hermesProject, { recursive: true, force: true });
    }
  });
});

describe("surfaceHasHooksOnDisk", () => {
  const diff = (overrides: Partial<ArtifactDiff>): ArtifactDiff => ({
    id: "claude-code:hook:SessionStart",
    surface: "claude-code",
    class: "hook",
    label: "hook:SessionStart",
    path: "/fixture/.claude/settings.json",
    canonicalHash: "canonical",
    diskHash: "disk",
    installedHash: undefined,
    status: "unmanaged",
    ...overrides
  });

  it("is false for no artifacts at all", () => {
    expect(surfaceHasHooksOnDisk([])).toBe(false);
  });

  it("is false when every hook is missing from disk", () => {
    expect(surfaceHasHooksOnDisk([
      diff({ status: "missing", diskHash: null }),
      diff({ id: "claude-code:hook:Stop", label: "hook:Stop", status: "missing", diskHash: null })
    ])).toBe(false);
  });

  it.each(["up-to-date", "stale", "locally-modified", "unmanaged"] as const)(
    "is true for a hook that is on disk with status %s",
    (status) => {
      expect(surfaceHasHooksOnDisk([
        diff({ status: "missing", diskHash: null }),
        diff({ id: "claude-code:hook:Stop", label: "hook:Stop", status })
      ])).toBe(true);
    }
  );

  it("is true for a duplicated hook entry", () => {
    expect(surfaceHasHooksOnDisk([diff({ status: "up-to-date", duplicated: true })])).toBe(true);
  });

  it.each(["skill", "mcp", "memory", "runtime"] as const)(
    "ignores a present %s artifact: only hooks are evidence that the client loads Serai hooks",
    (artifactClass) => {
      expect(surfaceHasHooksOnDisk([diff({ class: artifactClass, status: "stale" })])).toBe(false);
    }
  );
});

describe("isSurfaceHarnessInstalled", () => {
  it.each([
    [false, false, false],
    [true, false, true],
    [false, true, true],
    [true, true, true]
  ])("record=%s hooksOnDisk=%s -> installed=%s", (hasInstallRecord, hooksOnDisk, installed) => {
    expect(isSurfaceHarnessInstalled({ hasInstallRecord, hooksOnDisk })).toBe(installed);
  });
});
