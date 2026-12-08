import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { applyOnboardPlan, planOnboard, skillsRootForSurface } from "../src/onboard.js";
import { reconcileHarness } from "../src/harness-reconcile.js";
import { backupRunDir, backupRunId, loadInstalled } from "../src/harness-state.js";
import { projectionWriteKey } from "../src/skill-projection.js";
import { canonicalSkillFileContent } from "../src/skill-install-provenance.js";

/**
 * N14: three surfaces projecting ONE canonical skill file must produce exactly one write,
 * at most one backup, and one provenance stamp per reconcile pass — not three of each.
 *
 * The fixture is built from the real shipped bundle (`buildCanonicalSet`), installed for
 * codex (whose install root IS `~/.agents/skills`, i.e. canonical), then projected into
 * claude-code's and hermes' roots as directory symlinks.
 */

const REPO_ROOT = realpathSync(join(import.meta.dirname, "..", "..", ".."));
const NOW = Date.UTC(2026, 8, 12, 12, 0, 0);

let home: string;
let projectRoot: string;
let canonicalRoot: string;

function reconcile(surfaces: Parameters<typeof reconcileHarness>[0]["surfaces"], overrides: Partial<Parameters<typeof reconcileHarness>[0]> = {}) {
  return reconcileHarness({
    homeDir: home,
    repoRoot: REPO_ROOT,
    projectRoot,
    surfaces,
    auto: false,
    nowMs: NOW,
    rand: "projfix",
    ...overrides
  });
}

/** Install the shipped roster for codex, so the canonical bodies exist on disk. */
function installCodex(): void {
  applyOnboardPlan(planOnboard({ homeDir: home, repoRoot: REPO_ROOT, surface: "codex" }));
}

function projectAllSlugs(surface: "claude-code" | "hermes"): string[] {
  const root = skillsRootForSurface(home, surface)!;
  mkdirSync(root, { recursive: true });
  const slugs = readdirSync(canonicalRoot).filter((entry) => lstatSync(join(canonicalRoot, entry)).isDirectory());
  for (const slug of slugs) symlinkSync(join(canonicalRoot, slug), join(root, slug));
  return slugs;
}

const DAMAGED = "---\nname: broken\ndescription: damaged canonical body\n---\n";

/** Any shipped slug that actually has an entrypoint on disk after the codex install. */
function firstProjectedSlug(): string {
  const slug = readdirSync(canonicalRoot).find((entry) => existsSync(join(canonicalRoot, entry, "SKILL.md")));
  if (!slug) throw new Error("fixture install produced no skill entrypoint");
  return slug;
}

/** Provenance-stripped body, so a differing `verifiedAt` never fails a content assertion. */
function body(path: string): string {
  return canonicalSkillFileContent("SKILL.md", readFileSync(path, "utf8"));
}

/** Surface directories that received a backup this run. */
function backupSurfaceDirs(): string[] {
  const runDir = backupRunDir(home, backupRunId(NOW, "projfix"));
  if (!existsSync(runDir)) return [];
  return readdirSync(runDir).sort();
}

/** Every backup file written this run whose bytes equal `content`. */
function backupsContaining(content: string): string[] {
  const runDir = backupRunDir(home, backupRunId(NOW, "projfix"));
  if (!existsSync(runDir)) return [];
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && readFileSync(path, "utf8") === content) found.push(path);
    }
  };
  walk(runDir);
  return found;
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "serai-reconcile-projection-")));
  projectRoot = realpathSync(mkdtempSync(join(tmpdir(), "serai-reconcile-project-")));
  canonicalRoot = join(home, ".agents", "skills");
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(projectRoot, { recursive: true, force: true });
});

describe("realpath-keyed write dedupe across projected surfaces", () => {
  it("writes each canonical skill file exactly once for three surfaces, and backs it up once", () => {
    installCodex();
    projectAllSlugs("claude-code");
    projectAllSlugs("hermes");
    const slug = firstProjectedSlug();
    const canonicalFile = join(canonicalRoot, slug, "SKILL.md");
    const original = readFileSync(canonicalFile, "utf8");
    writeFileSync(canonicalFile, DAMAGED, "utf8");

    const result = reconcile(["codex", "claude-code", "hermes"], { includeLocalModified: true });
    expect(result.outcome).not.toBe("failed");

    // Repaired once, through the link, on the canonical side. Compare canonical bodies:
    // the reconcile stamp carries its own `verifiedAt`, which is not the invariant here.
    expect(body(canonicalFile)).toBe(canonicalSkillFileContent("SKILL.md", original));

    // THE pin: without realpath-keyed dedupe each of the three surfaces would have
    // backed up (and re-stamped) the same canonical file, leaving three copies of the
    // damaged bytes under the run directory. Exactly one is the whole point of N14.
    expect(backupsContaining(DAMAGED)).toHaveLength(1);
    // And the stronger shape pin: only the FIRST surface reached the canonical file, so
    // no per-surface backup directory exists for the projections at all. Three writes
    // would have produced `claude-code/` and `hermes/` directories here too.
    expect(backupSurfaceDirs()).toEqual(["codex"]);

    // The projections were never materialised into real copies.
    for (const surface of ["claude-code", "hermes"] as const) {
      const root = skillsRootForSurface(home, surface)!;
      for (const entry of readdirSync(root)) {
        expect(lstatSync(join(root, entry)).isSymbolicLink()).toBe(true);
      }
    }

    // A second pass has nothing left to do: one write converged all three surfaces.
    const second = reconcile(["codex", "claude-code", "hermes"], { rand: "projfix2", includeLocalModified: true });
    expect(second.skipped.filter((entry) => entry.status === "unmanaged")).toEqual([]);
    expect(backupsContaining(DAMAGED)).toHaveLength(1);
  });

  it("treats a projected skill as managed, not unmanaged, and repairs it through the link", () => {
    installCodex();
    projectAllSlugs("claude-code");
    const slug = firstProjectedSlug();
    const canonicalFile = join(canonicalRoot, slug, "SKILL.md");
    const original = readFileSync(canonicalFile, "utf8");
    writeFileSync(canonicalFile, DAMAGED, "utf8");

    const result = reconcile(["claude-code"], { includeLocalModified: true });

    expect(result.skipped.some((entry) => /symlink/.test(entry.reason))).toBe(false);
    expect(lstatSync(join(home, ".claude", "skills", slug)).isSymbolicLink()).toBe(true);
    expect(body(canonicalFile)).toBe(canonicalSkillFileContent("SKILL.md", original));
  });

  it("still reports a link resolving OUTSIDE the canonical tree as unmanaged and never writes it", () => {
    installCodex();
    const slug = readdirSync(canonicalRoot).find((entry) => existsSync(join(canonicalRoot, entry, "SKILL.md")))!;
    const external = join(projectRoot, "external", slug);
    mkdirSync(external, { recursive: true });
    writeFileSync(join(external, "SKILL.md"), "---\nname: external\n---\n", "utf8");
    const root = skillsRootForSurface(home, "claude-code")!;
    mkdirSync(root, { recursive: true });
    symlinkSync(external, join(root, slug));

    const result = reconcile(["claude-code"]);
    expect(result.skipped.some((entry) => entry.status === "unmanaged" && /symlink/.test(entry.reason))).toBe(true);
    expect(readFileSync(join(external, "SKILL.md"), "utf8")).toBe("---\nname: external\n---\n");
  });

  it("keys the dedupe on the realpath, so every surface's path collapses to one key", () => {
    installCodex();
    projectAllSlugs("claude-code");
    projectAllSlugs("hermes");
    const slug = readdirSync(canonicalRoot).find((entry) => existsSync(join(canonicalRoot, entry, "SKILL.md")))!;
    const keys = new Set([
      projectionWriteKey(join(home, ".claude", "skills", slug, "SKILL.md")),
      projectionWriteKey(join(home, ".hermes", "skills", slug, "SKILL.md")),
      projectionWriteKey(join(canonicalRoot, slug, "SKILL.md"))
    ]);
    expect([...keys]).toEqual([join(canonicalRoot, slug, "SKILL.md")]);
  });

  it("records the harness manifest for every projected surface after one canonical write", () => {
    installCodex();
    projectAllSlugs("claude-code");
    reconcile(["codex", "claude-code"]);
    const installed = loadInstalled(home);
    expect(installed?.perSurface["codex"]).toBeDefined();
    expect(installed?.perSurface["claude-code"]).toBeDefined();
  });
});
