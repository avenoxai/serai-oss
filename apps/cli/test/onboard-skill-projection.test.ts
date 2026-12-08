import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  applyOnboardPlan,
  localOnlyAdoptionVerdict,
  planOnboard,
  planSkillCopy,
  loadAllSkillPackages,
  planSkillLayoutRemoval,
  planSkillProjection,
  projectionBackupDir,
  skillsRootForSurface,
  summarizeOnboardPlan,
  writeSkillLayout,
  type OnboardFileStep,
  type OnboardPlan
} from "../src/onboard.js";
import { canonicalSkillRoots, probeSkillProjection, projectionPathForSurface } from "../src/skill-projection.js";
import { stampInstalledSkill } from "../src/skill-install-provenance.js";

const REPO_ROOT = realpathSync(join(import.meta.dirname, "..", "..", ".."));
const SLUG = "serai-agent-bootstrap";
const NOW = "2026-09-12T12:00:00.000Z";
const BODY = "---\nname: serai-agent-bootstrap\ndescription: fixture\n---\n\ncanonical body\n";

let home: string;
let canonicalRoot: string;
let canonicalDir: string;

function plan(steps: OnboardFileStep[]): OnboardPlan {
  return { surface: "claude-code", homeDir: home, steps, snippets: [], nextSteps: [], bugWatch: [] };
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "serai-projection-plant-")));
  canonicalRoot = join(home, ".agents", "skills");
  canonicalDir = join(canonicalRoot, SLUG);
  mkdirSync(canonicalDir, { recursive: true });
  writeFileSync(join(canonicalDir, "SKILL.md"), BODY, "utf8");
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("planSkillProjection", () => {
  it("plants a DIRECTORY link for claude-code and hermes and nothing for codex", () => {
    const claude = planSkillProjection({ homeDir: home, surface: "claude-code", slug: SLUG, canonicalDir, now: NOW });
    expect(claude).toHaveLength(1);
    expect(claude[0]).toMatchObject({
      action: "symlink",
      path: join(home, ".claude", "skills", SLUG),
      target: canonicalDir,
      expectedLinkTarget: null
    });
    // N12: hermes is TWO paths in ONE unit — its own skills root (where the 20 shipped
    // slugs live today) and the materialized external_dirs root.
    const hermes = planSkillProjection({ homeDir: home, surface: "hermes", slug: SLUG, canonicalDir, now: NOW });
    expect(hermes.map((step) => ({ action: step.action, path: step.path }))).toEqual([
      { action: "symlink", path: join(home, ".hermes", "skills", SLUG) },
      { action: "symlink", path: join(home, ".serai", "materialized", "hermes", "skills", SLUG) }
    ]);
    expect(hermes.every((step) => step.target === canonicalDir)).toBe(true);
    expect(planSkillProjection({ homeDir: home, surface: "codex", slug: SLUG, canonicalDir, now: NOW })).toEqual([]);
    expect(planSkillProjection({ homeDir: home, surface: "flowly", slug: SLUG, canonicalDir, now: NOW })).toEqual([]);
  });

  it("adds the repo projection from a PRIMARY checkout only", () => {
    const repo = join(home, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, ".agents", "skills", SLUG), { recursive: true });
    const primary = planSkillProjection({ homeDir: home, surface: "claude-code", slug: SLUG, canonicalDir, repoRoot: repo, now: NOW });
    expect(primary.map((step) => step.path)).toEqual([
      join(home, ".claude", "skills", SLUG),
      join(repo, ".claude", "skills", SLUG)
    ]);
    expect(primary[1]!.target).toBe(join(repo, ".agents", "skills", SLUG));

    const worktree = join(home, "worktree");
    mkdirSync(join(worktree, ".agents", "skills", SLUG), { recursive: true });
    writeFileSync(join(worktree, ".git"), "gitdir: /elsewhere/.git/worktrees/lane\n", "utf8");
    const lane = planSkillProjection({ homeDir: home, surface: "claude-code", slug: SLUG, canonicalDir, repoRoot: worktree, now: NOW });
    expect(lane.map((step) => step.path)).toEqual([join(home, ".claude", "skills", SLUG)]);
  });

  it("is idempotent: an already-correct projection plans skip-unchanged, never a re-link", () => {
    const path = projectionPathForSurface(home, "claude-code", SLUG)!;
    mkdirSync(join(home, ".claude", "skills"), { recursive: true });
    symlinkSync(canonicalDir, path);
    const steps = planSkillProjection({ homeDir: home, surface: "claude-code", slug: SLUG, canonicalDir, now: NOW });
    expect(steps[0]).toMatchObject({ action: "skip-unchanged", reason: "projection already points at the canonical skill" });
    expect(summarizeOnboardPlan(plan(steps))).toMatchObject({ willLink: 0, willSkip: 1, conflicts: 0 });
  });

  it("counts a planted link as willLink, not as a conflict", () => {
    const steps = planSkillProjection({ homeDir: home, surface: "claude-code", slug: SLUG, canonicalDir, now: NOW });
    expect(summarizeOnboardPlan(plan(steps))).toMatchObject({ willLink: 1, conflicts: 0, willWrite: 0, willRemove: 0 });
  });

  it("preserves an UNMANAGED link (one resolving outside the canonical tree) untouched", () => {
    const outside = join(home, "elsewhere", SLUG);
    mkdirSync(outside, { recursive: true });
    const path = projectionPathForSurface(home, "claude-code", SLUG)!;
    mkdirSync(join(home, ".claude", "skills"), { recursive: true });
    symlinkSync(outside, path);
    const steps = planSkillProjection({ homeDir: home, surface: "claude-code", slug: SLUG, canonicalDir, now: NOW });
    expect(steps[0]!.action).toBe("skip-exists");
    expect(steps[0]!.reason).toMatch(/outside every canonical skills root/);
    applyOnboardPlan(plan(steps));
    expect(readlinkSync(path)).toBe(outside);
  });
});

describe("adopt-then-replace", () => {
  it("replaces a byte-identical real dir with the link after backing it up whole", () => {
    const path = projectionPathForSurface(home, "hermes", SLUG)!;
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "SKILL.md"), stampInstalledSkill(BODY, { origin: "shipped-bundle", now: NOW }), "utf8");
    writeFileSync(join(path, "notes.md"), "operator note\n", "utf8");

    const steps = planSkillProjection({ homeDir: home, surface: "hermes", slug: SLUG, canonicalDir, now: NOW });
    const materialized = steps.find((step) => step.path === path)!;
    expect(materialized).toMatchObject({ action: "symlink", replacesRealDir: { path, backupDir: projectionBackupDir(home, NOW, "hermes", SLUG) } });

    const result = applyOnboardPlan({ ...plan(steps), surface: "hermes" });
    expect(result.errors).toEqual([]);
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
    expect(realpathSync(path)).toBe(canonicalDir);
    // Whole directory preserved, including the file the installer never owned.
    const backup = projectionBackupDir(home, NOW, "hermes", SLUG);
    expect(readFileSync(join(backup, "notes.md"), "utf8")).toBe("operator note\n");
    expect(readFileSync(join(backup, "SKILL.md"), "utf8")).toContain("x-serai");
  });

  it("leaves an escalating real dir in place and reports it — never both a dir and a link", () => {
    const path = projectionPathForSurface(home, "hermes", SLUG)!;
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "SKILL.md"), `${BODY}\nlocal edit the operator made\n`, "utf8");

    const steps = planSkillProjection({ homeDir: home, surface: "hermes", slug: SLUG, canonicalDir, now: NOW });
    expect(steps[0]).toMatchObject({ action: "skip-exists" });
    expect(steps[0]!.reason).toMatch(/needs escalate before it can be projected/);

    applyOnboardPlan({ ...plan(steps), surface: "hermes" });
    expect(lstatSync(path).isDirectory()).toBe(true);
    expect(lstatSync(path).isSymbolicLink()).toBe(false);
    expect(existsSync(projectionBackupDir(home, NOW, "hermes", SLUG))).toBe(false);
  });

  it("honours an injected hub-backed verdict (the W1-A seam)", () => {
    const path = projectionPathForSurface(home, "hermes", SLUG)!;
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "SKILL.md"), `${BODY}\nself-originated drift\n`, "utf8");
    const steps = planSkillProjection({
      homeDir: home,
      surface: "hermes",
      slug: SLUG,
      canonicalDir,
      now: NOW,
      adopt: () => ({ verdict: "converge-local", reason: "hub head is newer and local edits are self-originated" })
    });
    expect(steps[0]).toMatchObject({ action: "symlink" });
    const result = applyOnboardPlan({ ...plan(steps), surface: "hermes" });
    expect(result.errors).toEqual([]);
    expect(realpathSync(path)).toBe(canonicalDir);
  });

  it("localOnlyAdoptionVerdict: noop on canonical bytes, escalate on drift or a missing entrypoint", () => {
    const dir = join(home, "local", SLUG);
    mkdirSync(dir, { recursive: true });
    expect(localOnlyAdoptionVerdict({ path: dir, canonicalDir, slug: SLUG })).toMatchObject({ verdict: "escalate" });
    writeFileSync(join(dir, "SKILL.md"), stampInstalledSkill(BODY, { origin: "shipped-bundle", now: NOW }), "utf8");
    expect(localOnlyAdoptionVerdict({ path: dir, canonicalDir, slug: SLUG })).toMatchObject({ verdict: "noop" });
    writeFileSync(join(dir, "SKILL.md"), `${BODY}drift\n`, "utf8");
    expect(localOnlyAdoptionVerdict({ path: dir, canonicalDir, slug: SLUG })).toMatchObject({ verdict: "escalate" });
    expect(localOnlyAdoptionVerdict({ path: dir, canonicalDir: join(home, "nowhere"), slug: SLUG })).toMatchObject({ verdict: "escalate" });
  });
});

describe("applyOnboardPlan symlink steps", () => {
  it("creates the hermes materialized root on demand and never writes ~/.hermes/config.yaml", () => {
    mkdirSync(join(home, ".hermes"), { recursive: true });
    const config = join(home, ".hermes", "config.yaml");
    const original = "skills:\n  write_approval: true\n";
    writeFileSync(config, original, "utf8");
    expect(existsSync(join(home, ".serai", "materialized"))).toBe(false);

    const steps = planSkillProjection({ homeDir: home, surface: "hermes", slug: SLUG, canonicalDir, now: NOW });
    const result = applyOnboardPlan({ ...plan(steps), surface: "hermes" });
    expect(result.errors).toEqual([]);
    // N12: hermes plants its own root AND the materialized external root in one unit.
    expect(result.written).toEqual([
      join(home, ".hermes", "skills", SLUG),
      join(home, ".serai", "materialized", "hermes", "skills", SLUG)
    ]);
    expect(realpathSync(join(home, ".serai", "materialized", "hermes", "skills", SLUG))).toBe(canonicalDir);
    expect(readFileSync(config, "utf8")).toBe(original);
  });

  it("is idempotent when replayed and leaves no tmp artifact behind", () => {
    const steps = planSkillProjection({ homeDir: home, surface: "claude-code", slug: SLUG, canonicalDir, now: NOW });
    applyOnboardPlan(plan(steps));
    const path = projectionPathForSurface(home, "claude-code", SLUG)!;
    expect(realpathSync(path)).toBe(canonicalDir);
    // Replanting after the link exists yields skip-unchanged; replaying the SAME step
    // still converges instead of erroring, and drops no *.serai-projection-* leftovers.
    const replay = applyOnboardPlan(plan(planSkillProjection({ homeDir: home, surface: "claude-code", slug: SLUG, canonicalDir, now: NOW })));
    expect(replay.errors).toEqual([]);
    expect(realpathSync(path)).toBe(canonicalDir);
    expect(readdirNames(join(home, ".claude", "skills"))).toEqual([SLUG]);
  });

  it("refuses when the link was retargeted between plan and apply (TOCTOU)", () => {
    const steps = planSkillProjection({ homeDir: home, surface: "claude-code", slug: SLUG, canonicalDir, now: NOW });
    const other = join(canonicalRoot, "other");
    mkdirSync(other, { recursive: true });
    const path = projectionPathForSurface(home, "claude-code", SLUG)!;
    mkdirSync(join(home, ".claude", "skills"), { recursive: true });
    symlinkSync(other, path);
    const result = applyOnboardPlan(plan(steps));
    expect(result.errors).toEqual([{ path, message: "Projection link changed after planning; preserving it." }]);
    expect(realpathSync(path)).toBe(other);
  });

  it("refuses to link over an unadopted real directory", () => {
    const path = projectionPathForSurface(home, "claude-code", SLUG)!;
    const steps = planSkillProjection({ homeDir: home, surface: "claude-code", slug: SLUG, canonicalDir, now: NOW });
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "SKILL.md"), "unrelated local skill\n", "utf8");
    const result = applyOnboardPlan(plan(steps));
    expect(result.errors[0]!.message).toMatch(/adopt it through the reconciler first/);
    expect(lstatSync(path).isDirectory()).toBe(true);
  });

  it("refuses when the canonical target is missing", () => {
    const steps = planSkillProjection({ homeDir: home, surface: "claude-code", slug: SLUG, canonicalDir: join(canonicalRoot, "absent"), now: NOW });
    const result = applyOnboardPlan(plan(steps));
    expect(result.errors[0]!.message).toMatch(/Projection target is not a readable directory/);
    expect(existsSync(projectionPathForSurface(home, "claude-code", SLUG)!)).toBe(false);
  });
});

describe("planSkillCopy through a managed projection", () => {
  it("keeps today's refusal when no projection context is supplied", () => {
    const root = join(home, ".claude", "skills");
    mkdirSync(root, { recursive: true });
    symlinkSync(canonicalDir, join(root, SLUG));
    const steps = planSkillCopy(join(root, SLUG), [{ relPath: "SKILL.md", content: BODY }], false, undefined, root);
    expect(steps[0]).toMatchObject({ action: "skip-exists", reason: "skill path contains a symlink; preserve and review its target manually" });
    expect(steps[0]!.canonicalPath).toBeUndefined();
  });

  it("routes the write to the canonical realpath when the link is managed", () => {
    const root = join(home, ".claude", "skills");
    mkdirSync(root, { recursive: true });
    symlinkSync(canonicalDir, join(root, SLUG));
    const next = `${BODY}refreshed\n`;
    const steps = planSkillCopy(
      join(root, SLUG),
      [{ relPath: "SKILL.md", content: next }],
      true,
      undefined,
      root,
      { canonicalRoots: canonicalSkillRoots(home), homeDir: home }
    );
    // Read THROUGH the link: the planner compared against the canonical bytes, so the
    // reason is the ordinary force-overwrite one, not a symlink refusal.
    expect(steps[0]).toMatchObject({
      action: "write",
      canonicalPath: join(canonicalDir, "SKILL.md"),
      expectedWriteContent: BODY,
      reason: "force overwrite of differing file"
    });
    const result = applyOnboardPlan(plan(steps));
    expect(result.errors).toEqual([]);
    expect(readFileSync(join(canonicalDir, "SKILL.md"), "utf8")).toBe(next);
    // The projection itself is never materialised into a real file.
    expect(lstatSync(join(root, SLUG)).isSymbolicLink()).toBe(true);
  });

  it("still refuses an unmanaged link even with a projection context", () => {
    const outside = join(home, "elsewhere", SLUG);
    mkdirSync(outside, { recursive: true });
    const root = join(home, ".claude", "skills");
    mkdirSync(root, { recursive: true });
    symlinkSync(outside, join(root, SLUG));
    const steps = planSkillCopy(
      join(root, SLUG),
      [{ relPath: "SKILL.md", content: BODY }],
      false,
      undefined,
      root,
      { canonicalRoots: canonicalSkillRoots(home), homeDir: home }
    );
    expect(steps[0]!.action).toBe("skip-exists");
    expect(steps[0]!.reason).toMatch(/outside every canonical skills root/);
  });
});

function readdirNames(dir: string): string[] {
  return readdirSync(dir).sort();
}

describe("N12 — hermes real dir is retired in the same unit as the projection", () => {
  /**
   * The reviewer's reproduction: a shipped slug living as a REAL dir at
   * `~/.hermes/skills/<slug>` while the external projection is planted is spike CASE B —
   * two distinct realpaths ⇒ `skill_view` refuses "Ambiguous skill name" while the index
   * still lists the slug once (the silent half-failure N11 names).
   */
  function plantHermesRealDir(body: string): string {
    const dir = join(home, ".hermes", "skills", SLUG);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), body, "utf8");
    return dir;
  }

  function hermesConfigWithExternalRoot(): void {
    mkdirSync(join(home, ".hermes"), { recursive: true });
    writeFileSync(join(home, ".hermes", "config.yaml"),
      `skills:\n  write_approval: true\n  external_dirs:\n    - ${JSON.stringify(join(home, ".serai", "materialized", "hermes", "skills"))}\n`,
      "utf8");
  }

  it("adopts the real dir, backs it up, and leaves ONE candidate — never a dir plus a link", () => {
    const realDir = plantHermesRealDir(stampInstalledSkill(BODY, { origin: "shipped-bundle", now: NOW }));
    writeFileSync(join(realDir, "operator-note.md"), "keep me\n", "utf8");
    hermesConfigWithExternalRoot();
    expect(lstatSync(realDir).isDirectory()).toBe(true);
    expect(lstatSync(realDir).isSymbolicLink()).toBe(false);

    const steps = planSkillProjection({ homeDir: home, surface: "hermes", slug: SLUG, canonicalDir, now: NOW });
    expect(steps.filter((step) => step.action === "symlink")).toHaveLength(2);
    expect(steps[0]).toMatchObject({
      action: "symlink",
      path: realDir,
      replacesRealDir: { path: realDir, backupDir: projectionBackupDir(home, NOW, "hermes", SLUG) }
    });

    const result = applyOnboardPlan({ ...plan(steps), surface: "hermes" });
    expect(result.errors).toEqual([]);

    // The real dir is gone, replaced by a directory link at the same path.
    expect(lstatSync(realDir).isSymbolicLink()).toBe(true);
    expect(realpathSync(realDir)).toBe(canonicalDir);
    // Its bytes — including the file the installer never owned — were preserved first.
    const backup = projectionBackupDir(home, NOW, "hermes", SLUG);
    expect(readFileSync(join(backup, "operator-note.md"), "utf8")).toBe("keep me\n");

    // THE invariant: hermes resolves exactly one candidate (spike CASE C), not two.
    const probe = probeSkillProjection({
      homeDir: home, surface: "hermes", slug: SLUG,
      canonicalRoots: canonicalSkillRoots(home), now: NOW
    });
    expect(probe.hostCandidateCount).toBe(1);
    expect(probe).toMatchObject({ ok: true, mode: "symlink" });
  });

  it("plants NOTHING when the real dir escalates — no half-converted slug, no backup", () => {
    const realDir = plantHermesRealDir(`${BODY}\nan operator edit the hub has never seen\n`);
    hermesConfigWithExternalRoot();

    const steps = planSkillProjection({ homeDir: home, surface: "hermes", slug: SLUG, canonicalDir, now: NOW });
    expect(steps.every((step) => step.action === "skip-exists")).toBe(true);
    expect(steps[0]!.reason).toMatch(/needs escalate before it can be projected/);
    // The materialized target is held back BECAUSE the group moves as one unit.
    expect(steps[1]!.reason).toMatch(/held back: hermes projects .* as one unit/);

    const result = applyOnboardPlan({ ...plan(steps), surface: "hermes" });
    expect(result.errors).toEqual([]);
    expect(result.written).toEqual([]);
    expect(lstatSync(realDir).isDirectory()).toBe(true);
    expect(lstatSync(realDir).isSymbolicLink()).toBe(false);
    expect(existsSync(join(home, ".serai", "materialized", "hermes", "skills", SLUG))).toBe(false);
    expect(existsSync(projectionBackupDir(home, NOW, "hermes", SLUG))).toBe(false);

    // And the ambiguity the half-conversion would have created never appears: one real copy.
    const probe = probeSkillProjection({
      homeDir: home, surface: "hermes", slug: SLUG,
      canonicalRoots: canonicalSkillRoots(home), now: NOW
    });
    expect(probe.hostCandidateCount).toBe(1);
  });

  it("converts a clean home (no real dir) into two links resolving to one canonical body", () => {
    hermesConfigWithExternalRoot();
    const steps = planSkillProjection({ homeDir: home, surface: "hermes", slug: SLUG, canonicalDir, now: NOW });
    const result = applyOnboardPlan({ ...plan(steps), surface: "hermes" });
    expect(result.errors).toEqual([]);
    expect(realpathSync(join(home, ".hermes", "skills", SLUG))).toBe(canonicalDir);
    expect(realpathSync(join(home, ".serai", "materialized", "hermes", "skills", SLUG))).toBe(canonicalDir);
    expect(probeSkillProjection({
      homeDir: home, surface: "hermes", slug: SLUG,
      canonicalRoots: canonicalSkillRoots(home), now: NOW
    }).hostCandidateCount).toBe(1);
  });

  it("keys the adoption backup by run, so a same-day second adoption cannot overlay the first", () => {
    const first = projectionBackupDir(home, "2026-09-12T12:00:00.000Z", "hermes", SLUG);
    const second = projectionBackupDir(home, "2026-09-12T18:30:00.000Z", "hermes", SLUG);
    expect(first).not.toBe(second);
    expect(projectionBackupDir(home, NOW, "hermes", SLUG, "run-7")).toContain("projection-run-7");
  });

  it("claude-code personal and repo scope stay INDEPENDENT (the spike listed both once)", () => {
    const repo = join(home, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, ".agents", "skills", SLUG), { recursive: true });
    // A drifted repo-scope real dir must not hold back the healthy personal projection.
    mkdirSync(join(repo, ".claude", "skills", SLUG), { recursive: true });
    writeFileSync(join(repo, ".claude", "skills", SLUG, "SKILL.md"), `${BODY}drift\n`, "utf8");

    const steps = planSkillProjection({ homeDir: home, surface: "claude-code", slug: SLUG, canonicalDir, repoRoot: repo, now: NOW });
    expect(steps[0]).toMatchObject({ action: "symlink", path: join(home, ".claude", "skills", SLUG) });
    expect(steps[1]).toMatchObject({ action: "skip-exists", path: join(repo, ".claude", "skills", SLUG) });
    expect(steps[1]!.reason).not.toMatch(/held back/);
  });
});

describe("MAJOR-5 — legacy-layout removal through a managed projection", () => {
  /**
   * Once claude-code's `~/.claude/skills/<slug>` is a link, the layout-removal planner used
   * to see "a symlink" and emit `skip-exists` for every file — so `hub doctor`'s
   * `legacy-layout:` drift had no verb that could clear it. With the projection context the
   * removal resolves to Serai's own canonical file on the other side of the link.
   */
  const installedSlug = "serai-memory";

  function installFlatForCodex(): void {
    applyOnboardPlan(planOnboard({ homeDir: home, repoRoot: REPO_ROOT, surface: "codex" }));
  }

  /**
   * Build the legacy state by hand instead of driving two installers: a forced nested
   * install migrates codex's own tree, which would delete the very legacy copies this test
   * is about. Nested install (router + replacements) + hand-written FLAT copies of one
   * package + a claude-code projection of both dirs is the exact shape the planner meets.
   */
  function plantNestedWithFlatLegacy(): { codexRoot: string; claudeRoot: string } {
    // The suite-wide beforeEach plants a one-line fixture at the router's canonical path;
    // an unforced install would skip it and the apply-time router guard would (correctly)
    // refuse. Clear it so the real shipped router lands.
    rmSync(canonicalDir, { recursive: true, force: true });
    writeSkillLayout(home, "nested");
    applyOnboardPlan(planOnboard({ homeDir: home, repoRoot: REPO_ROOT, surface: "codex", skillLayout: "nested" }));
    const codexRoot = skillsRootForSurface(home, "codex")!;
    const flat = loadAllSkillPackages(REPO_ROOT, "flat").find((pkg) => pkg.slug === installedSlug)!;
    for (const file of flat.files) {
      const target = join(codexRoot, flat.installDir, file.relPath);
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, file.content, "utf8");
    }
    const claudeRoot = skillsRootForSurface(home, "claude-code")!;
    mkdirSync(claudeRoot, { recursive: true });
    for (const slug of [flat.installDir, SLUG]) {
      symlinkSync(join(codexRoot, slug), join(claudeRoot, slug));
    }
    return { codexRoot, claudeRoot };
  }

  it("plans a real removal instead of skip-exists, and removes the canonical file", () => {
    const { codexRoot, claudeRoot } = plantNestedWithFlatLegacy();

    // Today's strict rule sees "a symlink" and preserves the whole package — the shape that
    // left `legacy-layout:` drift with no verb that could clear it.
    const strict = planSkillLayoutRemoval(claudeRoot, REPO_ROOT, "nested");
    expect(strict.length).toBeGreaterThan(0);
    expect(strict.every((step) => step.action === "skip-exists")).toBe(true);

    const projected = planSkillLayoutRemoval(claudeRoot, REPO_ROOT, "nested", {
      canonicalRoots: canonicalSkillRoots(home),
      homeDir: home
    });
    const removals = projected.filter((step) => step.action === "remove");
    expect(removals.length).toBeGreaterThan(0);
    for (const step of removals) {
      expect(step.canonicalPath).toBeDefined();
      expect(step.canonicalPath!.startsWith(codexRoot)).toBe(true);
      expect(step.projectionRoots).toEqual(canonicalSkillRoots(home));
    }

    const legacyCanonical = removals[0]!.canonicalPath!;
    expect(existsSync(legacyCanonical)).toBe(true);
    const result = applyOnboardPlan({ ...plan(projected), surface: "claude-code" });
    expect(result.errors).toEqual([]);
    expect(existsSync(legacyCanonical)).toBe(false);
    // The projection itself survives: only the superseded file inside it went.
    expect(lstatSync(join(claudeRoot, SLUG)).isSymbolicLink()).toBe(true);
  });

  it("still refuses a legacy removal through an UNMANAGED link", () => {
    installFlatForCodex();
    const claudeRoot = skillsRootForSurface(home, "claude-code")!;
    mkdirSync(claudeRoot, { recursive: true });
    const foreign = join(home, "foreign", installedSlug);
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "SKILL.md"), "---\nname: foreign\n---\n", "utf8");
    symlinkSync(foreign, join(claudeRoot, installedSlug));
    writeSkillLayout(home, "nested");

    const projected = planSkillLayoutRemoval(claudeRoot, REPO_ROOT, "nested", {
      canonicalRoots: canonicalSkillRoots(home),
      homeDir: home
    });
    const touching = projected.filter((step) => step.path.includes(`${installedSlug}${sep}`) || step.path.endsWith(join(installedSlug, "SKILL.md")));
    expect(touching.every((step) => step.action === "skip-exists")).toBe(true);
    expect(readFileSync(join(foreign, "SKILL.md"), "utf8")).toBe("---\nname: foreign\n---\n");
  });
});

describe("the hermes unit is atomic at APPLY time, not only at plan time", () => {
  /**
   * Re-review finding: `applyOnboardPlan` catches per-step errors and carries on, so a
   * failure on `~/.hermes/skills/<slug>` still let the materialized link land —
   * `ownRoot=REALDIR materialized=link`, two candidates, spike CASE B. The unit now shares
   * a group id and aborts on the first error.
   */
  function hermesUnit(): { steps: OnboardFileStep[]; ownRoot: string; materialized: string } {
    const ownRoot = join(home, ".hermes", "skills", SLUG);
    mkdirSync(ownRoot, { recursive: true });
    writeFileSync(join(ownRoot, "SKILL.md"), stampInstalledSkill(BODY, { origin: "shipped-bundle", now: NOW }), "utf8");
    writeFileSync(join(ownRoot, "operator-note.md"), "precious\n", "utf8");
    const steps = planSkillProjection({ homeDir: home, surface: "hermes", slug: SLUG, canonicalDir, now: NOW });
    return { steps, ownRoot, materialized: projectionPathForSurface(home, "hermes", SLUG)! };
  }

  function hermesCandidateCount(): number {
    return probeSkillProjection({
      homeDir: home, surface: "hermes", slug: SLUG,
      canonicalRoots: canonicalSkillRoots(home), now: NOW
    }).hostCandidateCount;
  }

  it("plans both steps under ONE group id; claude-code's two scopes get different ids", () => {
    const { steps } = hermesUnit();
    const groups = steps.map((step) => step.group);
    expect(groups[0]).toBeDefined();
    expect(new Set(groups).size).toBe(1);

    const repo = join(home, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, ".agents", "skills", SLUG), { recursive: true });
    writeFileSync(join(repo, ".agents", "skills", SLUG, "SKILL.md"), BODY, "utf8");
    const claude = planSkillProjection({ homeDir: home, surface: "claude-code", slug: SLUG, canonicalDir, repoRoot: repo, now: NOW });
    expect(claude).toHaveLength(2);
    expect(new Set(claude.map((step) => step.group)).size).toBe(2);
  });

  it("orders the ADOPTING step first, so the destructive half can never follow an additive one", () => {
    const { steps, ownRoot } = hermesUnit();
    expect(steps[0]).toMatchObject({ path: ownRoot, action: "symlink" });
    expect(steps[0]!.replacesRealDir).toBeDefined();
    expect(steps[1]!.replacesRealDir).toBeUndefined();
  });

  it("lands NOTHING of the unit when the first step fails mid-apply — never a real dir plus a link", () => {
    const { steps, ownRoot, materialized } = hermesUnit();
    // Make the first step fail after planning: the canonical target disappears, so
    // `applyProjectionStep` refuses before it backs anything up or links anything.
    rmSync(canonicalDir, { recursive: true, force: true });

    const result = applyOnboardPlan({ ...plan(steps), surface: "hermes" });

    expect(result.written).toEqual([]);
    expect(result.errors).toHaveLength(2);
    expect(result.errors[0]!.path).toBe(ownRoot);
    expect(result.errors[0]!.message).toMatch(/Projection target is not a readable directory/);
    // THE pin: the second step of the unit was refused, not attempted.
    expect(result.errors[1]).toEqual({
      path: materialized,
      message: "An earlier step of this all-or-nothing projection unit failed; refusing to apply the rest of it."
    });
    expect(existsSync(materialized)).toBe(false);
    expect(lstatSync(ownRoot).isDirectory()).toBe(true);
    expect(lstatSync(ownRoot).isSymbolicLink()).toBe(false);
    // The operator's bytes are intact in place, and no partial backup was taken.
    expect(readFileSync(join(ownRoot, "operator-note.md"), "utf8")).toBe("precious\n");
    expect(existsSync(projectionBackupDir(home, NOW, "hermes", SLUG))).toBe(false);
    expect(hermesCandidateCount()).toBe(1);
  });

  it("refuses the rest of the unit even when the first failure happens AFTER the backup", () => {
    const { steps, ownRoot, materialized } = hermesUnit();
    // Occupy the link's tmp-name parent with an unwritable dir? Simpler and deterministic:
    // turn the own-root path into a FILE after planning, which fails the apply-time shape
    // check while `replacesRealDir` still names it.
    rmSync(ownRoot, { recursive: true, force: true });
    writeFileSync(ownRoot, "not a directory\n", "utf8");

    const result = applyOnboardPlan({ ...plan(steps), surface: "hermes" });
    expect(result.written).toEqual([]);
    expect(result.errors[0]!.message).toMatch(/occupied by a file/);
    expect(result.errors[1]!.message).toMatch(/refusing to apply the rest of it/);
    expect(existsSync(materialized)).toBe(false);
  });

  it("leaves an unambiguous state in the OTHER direction too: adopted link, later link missing", () => {
    const { steps, ownRoot, materialized } = hermesUnit();
    // The adopting step succeeds; the materialized step then fails because its parent path
    // is occupied by a file, so the root cannot be created.
    mkdirSync(join(home, ".serai", "materialized", "hermes"), { recursive: true });
    writeFileSync(join(home, ".serai", "materialized", "hermes", "skills"), "occupied\n", "utf8");

    const result = applyOnboardPlan({ ...plan(steps), surface: "hermes" });
    expect(result.written).toEqual([ownRoot]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.path).toBe(materialized);

    // Why no rollback: this partial state is NOT ambiguous. The adopted path is a link to
    // the canonical body and the external root holds nothing, so hermes resolves one
    // candidate; the next pass re-plans the missing link idempotently.
    expect(realpathSync(ownRoot)).toBe(canonicalDir);
    expect(readFileSync(join(projectionBackupDir(home, NOW, "hermes", SLUG), "operator-note.md"), "utf8")).toBe("precious\n");
    expect(hermesCandidateCount()).toBe(1);
  });
});

describe("the adopt-first ordering is enforced, wherever the real directory sits", () => {
  /**
   * Re-review 2: the abort-on-first-error argument rests on the adopting step running first,
   * and that was inherited from the target-list order rather than enforced. A real directory
   * at the MATERIALIZED root (reachable in-campaign — a drain writes that root) emitted the
   * adopt SECOND, so the additive link landed, the adopt failed, and the slug was left
   * `ownRoot=link materialized=REALDIR` = two candidates = spike CASE B again.
   */
  function realDirAtMaterializedRoot(): { steps: OnboardFileStep[]; ownRoot: string; materialized: string } {
    const materialized = projectionPathForSurface(home, "hermes", SLUG)!;
    mkdirSync(materialized, { recursive: true });
    writeFileSync(join(materialized, "SKILL.md"), stampInstalledSkill(BODY, { origin: "shipped-bundle", now: NOW }), "utf8");
    writeFileSync(join(materialized, "drained-note.md"), "drained\n", "utf8");
    mkdirSync(join(home, ".hermes"), { recursive: true });
    writeFileSync(join(home, ".hermes", "config.yaml"),
      `skills:\n  write_approval: true\n  external_dirs:\n    - ${JSON.stringify(join(home, ".serai", "materialized", "hermes", "skills"))}\n`,
      "utf8");
    const steps = planSkillProjection({ homeDir: home, surface: "hermes", slug: SLUG, canonicalDir, now: NOW });
    return { steps, ownRoot: join(home, ".hermes", "skills", SLUG), materialized };
  }

  function candidateCount(): number {
    return probeSkillProjection({
      homeDir: home, surface: "hermes", slug: SLUG,
      canonicalRoots: canonicalSkillRoots(home), now: NOW
    }).hostCandidateCount;
  }

  it("emits the adopt step FIRST even when the real dir is at the materialized root", () => {
    const { steps, materialized } = realDirAtMaterializedRoot();
    expect(steps[0]!.path).toBe(materialized);
    expect(steps[0]!.replacesRealDir).toBeDefined();
    expect(steps[1]!.replacesRealDir).toBeUndefined();
    // Same group, so the abort rule covers both.
    expect(new Set(steps.map((step) => step.group)).size).toBe(1);
  });

  it("lands NOTHING and keeps one candidate when that adopt fails mid-apply", () => {
    const { steps, ownRoot, materialized } = realDirAtMaterializedRoot();
    // A failure mode specific to the ADOPT step, which is what makes this a real CASE B
    // probe: the backup destination is occupied by a FILE, so `cpSync` throws while the real
    // directory AND the canonical target both survive — i.e. the additive link could still
    // have landed. (Removing the canonical target instead would fail both steps and prove
    // nothing about ordering.)
    const backup = projectionBackupDir(home, NOW, "hermes", SLUG);
    mkdirSync(join(backup, ".."), { recursive: true });
    writeFileSync(backup, "occupied\n", "utf8");

    const result = applyOnboardPlan({ ...plan(steps), surface: "hermes" });

    // THE invariant first, so this fails on the AMBIGUITY rather than on error ordering:
    // with the adopt emitted second the additive link lands, the adopt fails, and the slug is
    // left `ownRoot=link materialized=REALDIR` — two distinct realpaths, spike CASE B.
    expect(candidateCount()).toBe(1);
    expect(existsSync(ownRoot)).toBe(false);
    expect(result.written).toEqual([]);
    expect(result.errors[0]!.path).toBe(materialized);
    expect(result.errors[1]).toEqual({
      path: ownRoot,
      message: "An earlier step of this all-or-nothing projection unit failed; refusing to apply the rest of it."
    });
    // The drained bytes are untouched in place.
    expect(lstatSync(materialized).isDirectory()).toBe(true);
    expect(lstatSync(materialized).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(materialized, "drained-note.md"), "utf8")).toBe("drained\n");
  });

  it("mirror: when that adopt succeeds the unit converges to two links and one candidate", () => {
    const { steps, ownRoot, materialized } = realDirAtMaterializedRoot();

    const result = applyOnboardPlan({ ...plan(steps), surface: "hermes" });
    expect(result.errors).toEqual([]);
    expect(result.written).toEqual([materialized, ownRoot]);
    expect(lstatSync(materialized).isSymbolicLink()).toBe(true);
    expect(lstatSync(ownRoot).isSymbolicLink()).toBe(true);
    expect(realpathSync(materialized)).toBe(canonicalDir);
    expect(realpathSync(ownRoot)).toBe(canonicalDir);
    expect(readFileSync(join(projectionBackupDir(home, NOW, "hermes", SLUG), "drained-note.md"), "utf8")).toBe("drained\n");
    expect(candidateCount()).toBe(1);
  });
});
