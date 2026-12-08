import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset, InMemoryHubStore, type SkillCandidate } from "@serai/core";
import { parseHarnessHookPayload } from "../src/harness-hook.js";
import { resolveHarnessHookOutput, type HookStore } from "../src/harness-hook-core.js";
import * as importScan from "../src/import-scan.js";

/**
 * C-OPT-prompt-hook-import-scan pins. The installed-skill probe runs on every UserPromptSubmit,
 * SessionStart, PostCompact and SubagentStart fire to turn a hinted skill into the SKILL.md
 * pointer the model is told to open. These cases pin its observable output — the scan root per
 * surface, the slug→SKILL.md map (flat and nested layouts, the override order, what is skipped)
 * and the pointer the installed hook persists — so the probe can move off the `@serai/core`
 * barrel without a single pointer changing.
 */

const tempDirs: string[] = [];

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), "serai-installed-skill-paths-"));
  tempDirs.push(home);
  return home;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeSkillMd(dir: string, title = "fixture"): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "SKILL.md");
  writeFileSync(path, `# ${title}\n`, "utf8");
  return path;
}

function writeLayout(home: string, body: string): void {
  mkdirSync(join(home, ".serai"), { recursive: true });
  writeFileSync(join(home, ".serai", "skill-layout.json"), body, "utf8");
}

function sortedEntries(paths: Map<string, string>): Array<[string, string]> {
  return [...paths.entries()].sort(([left], [right]) => left.localeCompare(right));
}

const SURFACE_ROOTS = [
  ["claude-code", [".claude", "skills"]],
  ["codex", [".agents", "skills"]],
  ["hermes", [".hermes", "skills"]],
  ["flowly", [".flowly", "skills"]],
  ["openclaw", [".openclaw", "workspace", "skills"]]
] as const;

describe("skillScanRootForSurface", () => {
  it.each(SURFACE_ROOTS)("roots %s under the injected home", (surface, segments) => {
    const home = tempHome();
    expect(importScan.skillScanRootForSurface(home, surface)).toBe(join(home, ...segments));
  });

  it("follows the sticky Flowly active profile", () => {
    const home = tempHome();
    mkdirSync(join(home, ".flowly"), { recursive: true });
    writeFileSync(join(home, ".flowly", "active_profile"), "work\n", "utf8");
    expect(importScan.skillScanRootForSurface(home, "flowly")).toBe(join(home, ".flowly", "profiles", "work", "skills"));
  });

  it("treats the default Flowly profile name as the default root", () => {
    const home = tempHome();
    mkdirSync(join(home, ".flowly"), { recursive: true });
    writeFileSync(join(home, ".flowly", "active_profile"), "default\n", "utf8");
    expect(importScan.skillScanRootForSurface(home, "flowly")).toBe(join(home, ".flowly", "skills"));
  });

  it("refuses an invalid Flowly profile name with the exact message", () => {
    const home = tempHome();
    mkdirSync(join(home, ".flowly"), { recursive: true });
    writeFileSync(join(home, ".flowly", "active_profile"), "../escape\n", "utf8");
    expect(() => importScan.skillScanRootForSurface(home, "flowly")).toThrow(
      /^Invalid Flowly active profile name "\.\.\/escape"; refusing to write a different profile\.$/
    );
  });
});

describe("listInstalledSkillPathsForSurface", () => {
  it("returns an empty map for a home with no skill roots", () => {
    const home = tempHome();
    for (const [surface] of SURFACE_ROOTS) {
      expect(importScan.listInstalledSkillPathsForSurface(home, surface).size).toBe(0);
    }
    expect(importScan.listInstalledSkillPathsForSurface(home).size).toBe(0);
  });

  it.each(SURFACE_ROOTS)("maps slugs to SKILL.md paths under the %s root and skips non-skills", (surface, segments) => {
    const home = tempHome();
    const root = join(home, ...segments);
    const plain = writeSkillMd(join(root, "queue-retry-ops"));
    const spaced = writeSkillMd(join(root, "My Fancy_Skill"));
    // Skipped: a dot entry even with a body, a directory with no SKILL.md, and a loose file.
    writeSkillMd(join(root, ".hidden-skill"));
    mkdirSync(join(root, "not-a-skill"), { recursive: true });
    writeFileSync(join(root, "README.md"), "# not a skill\n", "utf8");
    // Presence follows a symlinked skill directory; the reported path is the link, not its target.
    const outside = join(home, "elsewhere", "linked-body");
    writeSkillMd(outside);
    symlinkSync(outside, join(root, "linked-skill"), "dir");

    const paths = importScan.listInstalledSkillPathsForSurface(home, surface);
    expect(sortedEntries(paths)).toEqual([
      ["linked-skill", join(root, "linked-skill", "SKILL.md")],
      ["my-fancy-skill", spaced],
      ["queue-retry-ops", plain]
    ]);
    expect(importScan.listInstalledSkillSlugsForSurface(home, surface)).toEqual(new Set(paths.keys()));
  });

  it("adds nested sub-skills under the router and lets them win over a flat leftover", () => {
    const home = tempHome();
    writeLayout(home, JSON.stringify({ layout: "nested" }));
    const root = join(home, ".claude", "skills");
    const router = writeSkillMd(join(root, "serai-agent-bootstrap"));
    writeSkillMd(join(root, "serai-approvals"));
    const nestedApprovals = writeSkillMd(join(root, "serai-agent-bootstrap", "references", "skills", "serai-approvals"));
    const nestedMemory = writeSkillMd(join(root, "serai-agent-bootstrap", "references", "skills", "serai-memory"));
    // A top-level install skill is never probed under the router, even when a stray copy sits there.
    writeSkillMd(join(root, "serai-agent-bootstrap", "references", "skills", "serai-skill-forge"));

    const paths = importScan.listInstalledSkillPathsForSurface(home, "claude-code");
    expect(sortedEntries(paths)).toEqual([
      ["serai-agent-bootstrap", router],
      ["serai-approvals", nestedApprovals],
      ["serai-memory", nestedMemory]
    ]);
    // Insertion order: the flat scan first, then the nested overrides in manifest order.
    expect([...paths.keys()].slice(-2)).toEqual(["serai-approvals", "serai-memory"]);
  });

  it.each([
    ["flat", JSON.stringify({ layout: "flat" })],
    ["malformed JSON", "{ not json"],
    ["unknown layout", JSON.stringify({ layout: "sideways" })],
    ["non-object", JSON.stringify(["nested"])]
  ])("ignores nested sub-skills when the layout state is %s", (_label, body) => {
    const home = tempHome();
    writeLayout(home, body);
    const root = join(home, ".agents", "skills");
    const router = writeSkillMd(join(root, "serai-agent-bootstrap"));
    writeSkillMd(join(root, "serai-agent-bootstrap", "references", "skills", "serai-approvals"));
    expect(sortedEntries(importScan.listInstalledSkillPathsForSurface(home, "codex"))).toEqual([
      ["serai-agent-bootstrap", router]
    ]);
  });

  it("never probes the nested layout under the openclaw root", () => {
    const home = tempHome();
    writeLayout(home, JSON.stringify({ layout: "nested" }));
    const root = join(home, ".openclaw", "workspace", "skills");
    const router = writeSkillMd(join(root, "serai-agent-bootstrap"));
    writeSkillMd(join(root, "serai-agent-bootstrap", "references", "skills", "serai-approvals"));
    expect(sortedEntries(importScan.listInstalledSkillPathsForSurface(home, "openclaw"))).toEqual([
      ["serai-agent-bootstrap", router]
    ]);
  });

  it("unions every surface when none is named, the later surface winning a shared slug", () => {
    const home = tempHome();
    writeSkillMd(join(home, ".claude", "skills", "shared-ops"));
    const claudeOnly = writeSkillMd(join(home, ".claude", "skills", "claude-only"));
    const hermesOnly = writeSkillMd(join(home, ".hermes", "skills", "hermes-only"));
    const flowlyOnly = writeSkillMd(join(home, ".flowly", "skills", "flowly-only"));
    const openclawShared = writeSkillMd(join(home, ".openclaw", "workspace", "skills", "shared-ops"));

    const paths = importScan.listInstalledSkillPathsForSurface(home);
    expect(sortedEntries(paths)).toEqual([
      ["claude-only", claudeOnly],
      ["flowly-only", flowlyOnly],
      ["hermes-only", hermesOnly],
      ["shared-ops", openclawShared]
    ]);
  });

  it("propagates the Flowly profile refusal when the flowly root is scanned", () => {
    const home = tempHome();
    mkdirSync(join(home, ".flowly"), { recursive: true });
    writeFileSync(join(home, ".flowly", "active_profile"), "Bad Name\n", "utf8");
    expect(() => importScan.listInstalledSkillPathsForSurface(home, "flowly")).toThrow(/^Invalid Flowly active profile name "Bad Name"/);
    expect(() => importScan.listInstalledSkillPathsForSurface(home)).toThrow(/^Invalid Flowly active profile name "Bad Name"/);
    // The installed hook only ever probes its own non-Flowly surface, which never reads the profile.
    expect(importScan.listInstalledSkillPathsForSurface(home, "claude-code").size).toBe(0);
  });

  it("re-scans deterministically", () => {
    const home = tempHome();
    const root = join(home, ".hermes", "skills");
    for (const name of ["b-skill", "a-skill", "c-skill"]) writeSkillMd(join(root, name));
    const first = [...importScan.listInstalledSkillPathsForSurface(home, "hermes").entries()];
    const second = [...importScan.listInstalledSkillPathsForSurface(home, "hermes").entries()];
    expect(second).toEqual(first);
    expect(first).toHaveLength(3);
  });
});

function activeSkill(slug: string, triggerReason: string): SkillCandidate {
  return {
    id: `skill_${slug.replaceAll("-", "_")}`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    name: slug,
    description: `Operate ${triggerReason} safely.`,
    triggerReason,
    status: "active",
    origin: "agent",
    sourceReceiptIds: [],
    evidence: {},
    createdAt: "2026-05-17T12:00:00.000Z",
    updatedAt: "2026-05-17T12:00:00.000Z"
  };
}

const HOOK_SURFACES = [
  ["claude-code", "agent_claude_code", [".claude", "skills"]],
  ["codex", "agent_codex", [".agents", "skills"]],
  ["hermes", "agent_hermes", [".hermes", "skills"]],
  ["openclaw", "agent_openclaw", [".openclaw", "workspace", "skills"]]
] as const;

describe("installed UserPromptSubmit hook pointers", () => {
  async function promptHints(surface: (typeof HOOK_SURFACES)[number][0], actorId: string, homeDir: string, slug: string) {
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    const dataset = createDemoDataset();
    dataset.skills = [activeSkill(slug, "retry queue backoff")];
    dataset.skillUsage = [];
    const store = new InMemoryHubStore(dataset);
    const result = await resolveHarnessHookOutput(store as HookStore, {
      command: "hook-prompt",
      surface,
      scope: { workspaceId: "ws_demo", projectId: "proj_serai", actorId, hydrated: true },
      payload: parseHarnessHookPayload(JSON.stringify({ session_id: `sess_installed_paths_${surface}`, task: "retry queue backoff" })),
      flags: { surface, workspace: "ws_demo", project: "proj_serai", actor: actorId, harness: true, homeDir }
    });
    expect(result.exitCode).toBe(0);
    return store.snapshot().hookEvents.at(-1)?.metadata?.skillHints as Array<{ slug: string; loadPath: string }> | undefined;
  }

  it.each(HOOK_SURFACES)("points %s at the materialized SKILL.md directory", async (surface, actorId, segments) => {
    const home = tempHome();
    const skillDir = join(home, ...segments, "queue-retry-ops");
    writeSkillMd(skillDir);
    const hints = await promptHints(surface, actorId, home, "queue-retry-ops");
    // SKR-25-FU1: the hook hands core the home it scanned, so the persisted pointer is `~`-anchored
    // wherever that home lives (this fixture home is a temp directory, outside any user home) and
    // the absolute host path never reaches the hook event.
    const loadPath = hints?.find((hint) => hint.slug === "queue-retry-ops")?.loadPath;
    expect(loadPath).toBe(join("~", ...segments, "queue-retry-ops"));
    expect(loadPath).not.toContain(home);
  });

  it.each(HOOK_SURFACES)("falls back to the governed skill-get pointer on %s when nothing is materialized", async (surface, actorId) => {
    const home = tempHome();
    const hints = await promptHints(surface, actorId, home, "queue-retry-ops");
    expect(hints?.find((hint) => hint.slug === "queue-retry-ops")?.loadPath).toBe("hub skill-get queue-retry-ops");
  });
});

describe("module boundary", () => {
  // The probe moved to `installed-skill-paths.ts` and the path helpers to `skill-roots.ts` so the
  // installed hook can load them without the `@serai/core` barrel. The old entry points must keep
  // handing out the SAME functions — a copy could drift from the one the hook runs.
  it("import-scan re-exports the leaf probe itself", async () => {
    const leaf = await import("../src/installed-skill-paths.js");
    expect(importScan.listInstalledSkillPathsForSurface).toBe(leaf.listInstalledSkillPathsForSurface);
    expect(importScan.listInstalledSkillSlugsForSurface).toBe(leaf.listInstalledSkillSlugsForSurface);
    expect(importScan.skillScanRootForSurface).toBe(leaf.skillScanRootForSurface);
  });

  it.each([
    "codexUserSkillRoot",
    "flowlyHomeDir",
    "readSkillLayout",
    "SKILL_NAME",
    "skillInstallDir",
    "skillLayoutStatePath",
    "skillsRootForSurface"
  ] as const)("onboard re-exports skill-roots %s itself", async (name) => {
    const [onboard, roots] = await Promise.all([import("../src/onboard.js"), import("../src/skill-roots.js")]);
    expect(roots[name]).toBeDefined();
    expect(onboard[name]).toBe(roots[name]);
  });
});
