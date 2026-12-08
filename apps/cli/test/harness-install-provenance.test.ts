import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, InMemoryHubStore, parseSkillMarkdown, skillCanonicalBody, skillContentDigest, stampSkillProvenance, type SkillLayout } from "@serai/core";
import { applyOnboardPlan, defaultRepoRoot, loadAllSkillPackages, planConnect, planOnboard, skillPackageInstallDir, skillsRootForSurface, writeSkillLayout } from "../src/onboard.js";
import { applyConnectConfigs } from "../src/connect-config.js";
import { applyConnectMemoryBlocks } from "../src/memory-blocks.js";
import { buildCanonicalSet, collectCrossSurfaceSkillForks, diffSurface, summarizeDrift } from "../src/harness-manifest.js";
import { reconcileHarness, stampBaseline } from "../src/harness-reconcile.js";
import { harnessSessionStartNudge } from "../src/harness-session-start.js";
import { loadInstalled, writeInstalled } from "../src/harness-state.js";
import { canonicalSkillFileContent } from "../src/skill-install-provenance.js";
import { handleHarnessVersionCommand } from "../src/handlers/harness-version.js";
import { inspectWiring } from "../src/wire.js";

const repoRoot = defaultRepoRoot();
const NOW = Date.parse("2026-09-06T00:00:00.000Z");
const surfaces = ["codex", "claude-code"] as const;
let root: string;
let homeDir: string;
let projectRoot: string;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.stubEnv("SERAI_HUB_INVOCATION", "hub");
  vi.stubEnv("SERAI_HARNESS_AUTOUPDATE", "0");
  root = mkdtempSync(join(tmpdir(), "serai-installer-contract-"));
  homeDir = join(root, "home");
  projectRoot = join(root, "project");
  mkdirSync(homeDir);
  mkdirSync(projectRoot);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

function connect(layout: SkillLayout): void {
  const plan = planConnect({ homeDir, repoRoot, projectRoot, surfaces: surfaces.join(","), skillLayout: layout });
  writeSkillLayout(homeDir, plan.skillLayout);
  for (const surface of plan.surfaces) {
    expect(applyOnboardPlan(planOnboard({ homeDir, repoRoot, surface })).errors).toEqual([]);
  }
  applyConnectConfigs(homeDir, [...surfaces]);
  applyConnectMemoryBlocks(homeDir, projectRoot, [...surfaces], repoRoot);
  stampBaseline({ homeDir, repoRoot, projectRoot, surfaces: [...surfaces], nowMs: NOW });
}

function update(extra: Partial<Parameters<typeof reconcileHarness>[0]> = {}) {
  return reconcileHarness({ homeDir, repoRoot, projectRoot, surfaces: [...surfaces], auto: false, nowMs: NOW + 60_000, rand: "fixture", ...extra });
}

function artifactSnapshot(layout: SkillLayout) {
  const canonical = buildCanonicalSet(repoRoot, layout);
  return surfaces.flatMap((surface) => canonical.skillFiles.map((file) => {
    const path = join(skillsRootForSurface(homeDir, surface)!, file.installDir, file.relPath);
    return { path, bytes: readFileSync(path, "utf8"), mtime: statSync(path).mtimeMs };
  }));
}

describe("fixture-home installer to doctor to update provenance contract", () => {
  it.each(["flat", "nested"] as const)("keeps %s installs current across doctor, version, SessionStart and repeated update", (layout) => {
    connect(layout);
    const canonical = buildCanonicalSet(repoRoot, layout);
    const snapshot = artifactSnapshot(layout);
    for (const surface of surfaces) {
      for (const pkg of loadAllSkillPackages(repoRoot, layout)) {
        for (const file of pkg.files) {
          const body = readFileSync(join(skillsRootForSurface(homeDir, surface)!, pkg.installDir, file.relPath), "utf8");
          if (file.relPath !== "SKILL.md") { expect(body).toBe(file.content); continue; }
          expect(skillCanonicalBody(body)).toBe(file.content);
          expect(parseSkillMarkdown(body).provenance).toMatchObject({ origin: "shipped-bundle", trust: "first-party", contentSha: skillContentDigest(file.content), verifiedAt: new Date(NOW).toISOString() });
        }
      }
      expect(summarizeDrift(surface, diffSurface(homeDir, projectRoot, surface, canonical, loadInstalled(homeDir))).current).toBe(true);
      const check = inspectWiring(homeDir, [surface], { cwd: projectRoot, repoRoot }).surfaces[0]?.checks.find((entry) => entry.name === "sub-skills-present");
      expect(check).toMatchObject({ ok: true });
      expect(check?.detail).toContain(`layout: ${layout}`);
      expect(harnessSessionStartNudge(homeDir, projectRoot, surface)).toBeUndefined();
    }
    expect(handleHarnessVersionCommand({ flags: { homeDir, repoRoot } })).toMatchObject({ bundleVersion: canonical.bundleVersion });
    const manifest = readFileSync(join(homeDir, ".serai/harness.json"), "utf8");
    vi.setSystemTime(NOW + 60_000);
    for (const surface of surfaces) expect(applyOnboardPlan(planOnboard({ homeDir, repoRoot, surface })).written).toEqual([]);
    expect(update()).toMatchObject({ outcome: "noop", changed: false, skipped: [] });
    expect(update({ nowMs: NOW + 120_000 })).toMatchObject({ outcome: "noop", changed: false, skipped: [] });
    expect(artifactSnapshot(layout)).toEqual(snapshot);
    expect(readFileSync(join(homeDir, ".serai/harness.json"), "utf8")).toBe(manifest);
  });

  it.each(["flat", "nested"] as const)("installs authored drafts at the %s destination with agent provenance", async (layout) => {
    writeSkillLayout(homeDir, layout);
    const { handleSkillsCommand } = await import("../src/handlers/skills.js");
    const body = "---\nname: serai-memory\ndescription: Operator-authored memory draft\n---\n\n# Draft procedure\n";
    const result = await handleSkillsCommand({
      command: "skill-install",
      flags: { homeDir, surface: "codex", slug: "serai-memory", content: body, apply: true },
      runtimeStore: new InMemoryHubStore(createDemoDataset()), workspaceId: "ws_demo", actorId: "agent_codex", argv: [],
      requireActorForCommand: (actor) => actor, assertImportSurface: () => "codex",
      persistSkillForgeEvaluation: (value) => value, flushRuntimeStore: async () => {}
    });
    const directory = skillPackageInstallDir(homeDir, "codex", "serai-memory", layout)!;
    expect(result).toMatchObject({ mode: "apply", installDir: directory, applied: { errors: [] } });
    const installed = readFileSync(join(directory, "SKILL.md"), "utf8");
    expect(skillCanonicalBody(installed)).toBe(body);
    expect(parseSkillMarkdown(installed).provenance).toMatchObject({ origin: "agent", status: "draft", trust: "allowlisted" });
  });

  it("ignores stamp-only timestamp differences between surfaces but still detects an edited body", () => {
    connect("nested");
    const path = join(skillPackageInstallDir(homeDir, "codex", "serai-memory")!, "SKILL.md");
    const body = readFileSync(path, "utf8");
    writeFileSync(path, stampSkillProvenance(body, { ...parseSkillMarkdown(body).provenance!, verifiedAt: "2020-01-01T00:00:00.000Z" }));
    expect(update()).toMatchObject({ outcome: "noop", changed: false, skipped: [] });
    const edited = readFileSync(path, "utf8") + "\nOperator's actual instruction change.\n";
    writeFileSync(path, edited);
    const result = update();
    expect(result.outcome).toBe("partial");
    // The edited copy keeps its OWN classification. Before the SKR-33 fix the cross-surface pass
    // relabelled it (and the untouched claude-code copy) `diverged`, which no flag could reach.
    const skippedCodex = result.skipped.find((entry) => entry.id === "codex:skill:serai-memory/SKILL.md");
    expect(skippedCodex).toMatchObject({ status: "locally-modified" });
    expect(skippedCodex!.reason).toContain("--include-local-modified");
    expect(result.skipped.some((entry) => entry.status === "diverged")).toBe(false);
    // The fork is still reported, with the untouched copy named as needing nothing.
    const fork = result.crossSurfaceForks.find((entry) => entry.label === "serai-memory/SKILL.md");
    expect(fork?.copies.map((copy) => copy.surface).sort()).toEqual(["claude-code", "codex"]);
    expect(fork?.copies.find((copy) => copy.surface === "claude-code")?.remedy).toBeUndefined();
    expect(readFileSync(path, "utf8")).toBe(edited);
  });

  it("heals a stale copy and stamps the healthy copy of a forked artifact in one plain update", () => {
    connect("flat");
    const codexPath = join(skillPackageInstallDir(homeDir, "codex", "serai-memory")!, "SKILL.md");
    const claudePath = join(skillPackageInstallDir(homeDir, "claude-code", "serai-memory")!, "SKILL.md");
    // Serai's own stale copy on codex: rewrite it AND record that hash as what Serai last wrote,
    // which is exactly what an older bundle version leaves behind (status `stale`, auto-healable).
    const stale = `${readFileSync(codexPath, "utf8")}\n<!-- serai's own older body -->\n`;
    writeFileSync(codexPath, stale);
    const installed = loadInstalled(homeDir)!;
    installed.perSurface.codex!["codex:skill:serai-memory/SKILL.md"]!.installedHash =
      createHash("sha256").update(canonicalSkillFileContent("SKILL.md", stale)).digest("hex");
    writeInstalled(homeDir, installed);
    // Strip the claude-code stamp so that copy is canonical-but-unstamped.
    writeFileSync(claudePath, skillCanonicalBody(readFileSync(claudePath, "utf8")));

    const result = update();

    expect(result.skipped).toEqual([]);
    expect(readFileSync(codexPath, "utf8")).not.toContain("serai's own older body");
    expect(parseSkillMarkdown(readFileSync(claudePath, "utf8")).provenance).toBeDefined();
    expect(parseSkillMarkdown(readFileSync(codexPath, "utf8")).provenance).toBeDefined();
    expect(result.crossSurfaceForks).toEqual([]);
    // Idempotent: the very next run is a clean no-op, no stamp re-flap.
    expect(update({ nowMs: NOW + 120_000 })).toMatchObject({ outcome: "noop", changed: false, skipped: [] });
  });

  it("reports missing provenance as non-current in the doctor summary", () => {
    connect("flat");
    const path = join(skillPackageInstallDir(homeDir, "codex", "serai-memory")!, "SKILL.md");
    writeFileSync(path, skillCanonicalBody(readFileSync(path, "utf8")));
    const diffs = diffSurface(homeDir, projectRoot, "codex", buildCanonicalSet(repoRoot), loadInstalled(homeDir));
    expect(summarizeDrift("codex", diffs)).toMatchObject({ current: false, needsProvenance: ["serai-memory/SKILL.md"] });
    expect(harnessSessionStartNudge(homeDir, projectRoot, "codex")).toContain("hub update");
  });

  it("preserves a router edited after the migration plan was prepared", () => {
    connect("flat");
    const plan = planOnboard({ homeDir, repoRoot, surface: "codex", skillLayout: "nested" });
    const routerPath = join(skillPackageInstallDir(homeDir, "codex", "serai-agent-bootstrap")!, "SKILL.md");
    const edited = readFileSync(routerPath, "utf8") + "\nOperator router change after planning.\n";
    writeFileSync(routerPath, edited);
    const result = applyOnboardPlan(plan);
    expect(readFileSync(routerPath, "utf8")).toBe(edited);
    expect(result.errors.some((error) => error.path === routerPath)).toBe(true);
    expect(existsSync(join(skillPackageInstallDir(homeDir, "codex", "serai-memory", "flat")!, "SKILL.md"))).toBe(true);
  });

  it("adds absent provenance once without classifying canonical bodies as local edits", () => {
    connect("flat");
    const path = join(skillPackageInstallDir(homeDir, "codex", "serai-memory")!, "SKILL.md");
    writeFileSync(path, skillCanonicalBody(readFileSync(path, "utf8")));
    expect(update()).toMatchObject({ outcome: "applied", skipped: [] });
    expect(parseSkillMarkdown(readFileSync(path, "utf8")).provenance).toBeDefined();
    expect(update()).toMatchObject({ outcome: "noop", skipped: [] });
  });

  it("does not strip a stamp-shaped edit from a support file", () => {
    connect("flat");
    const canonical = buildCanonicalSet(repoRoot);
    const support = canonical.skillFiles.find((file) => file.relPath !== "SKILL.md")!;
    const path = join(skillsRootForSurface(homeDir, "codex")!, support.installDir, support.relPath);
    writeFileSync(path, stampSkillProvenance(support.bytes, parseSkillMarkdown(readFileSync(join(skillPackageInstallDir(homeDir, "codex", "serai-memory")!, "SKILL.md"), "utf8")).provenance!));
    const bySurface = Object.fromEntries(surfaces.map((surface) => [surface, diffSurface(homeDir, projectRoot, surface, canonical, loadInstalled(homeDir))]));
    // The stamp-shaped edit is real content drift for a SUPPORT file: the copy keeps its own
    // locally-modified status, and the fork is reported beside it rather than replacing it.
    expect(bySurface.codex?.find((entry) => entry.path === path)?.status).toBe("locally-modified");
    const forks = collectCrossSurfaceSkillForks(bySurface);
    const fork = forks.find((entry) => entry.label === `${support.installDir}/${support.relPath}`);
    expect(fork?.copies.map((copy) => copy.path)).toContain(path);
  });
});

describe("safe skill layout migration", () => {
  it.each(["entrypoint", "support", "user-file"])("preserves the complete legacy package when its %s changes", (change) => {
    connect("flat");
    const pkg = loadAllSkillPackages(repoRoot, "nested").find((entry) => entry.installDir !== entry.slug && entry.files.some((file) => file.relPath !== "SKILL.md"))!;
    const legacyDir = skillPackageInstallDir(homeDir, "codex", pkg.slug, "flat")!;
    const support = pkg.files.find((file) => file.relPath !== "SKILL.md")!;
    const target = join(legacyDir, change === "entrypoint" ? "SKILL.md" : change === "support" ? support.relPath : "operator-notes.md");
    writeFileSync(target, (existsSync(target) ? readFileSync(target, "utf8") : "") + "\nOperator change to preserve.\n");
    const snapshot = pkg.files.map((file) => ({ path: join(legacyDir, file.relPath), body: readFileSync(join(legacyDir, file.relPath), "utf8") }));
    writeSkillLayout(homeDir, "nested");
    expect(update().outcome).toBe("partial");
    for (const file of snapshot) expect(readFileSync(file.path, "utf8")).toBe(file.body);
    expect(readFileSync(target, "utf8")).toContain("Operator change to preserve.");
  });

  it.each([["flat", "nested"], ["nested", "flat"]] as const)("preserves every %s original when a %s support replacement cannot be written", (from, to) => {
    const fixtureRepoRoot = join(root, "bundle");
    cpSync(join(repoRoot, ".agents/skills"), join(fixtureRepoRoot, ".agents/skills"), { recursive: true });
    writeFileSync(join(fixtureRepoRoot, ".agents/skills/serai-omp-fleet/extra-guide.md"), "Additional shipped support file.\n");
    expect(applyOnboardPlan(planOnboard({ homeDir, repoRoot: fixtureRepoRoot, surface: "codex", skillLayout: from })).errors).toEqual([]);
    const movable = loadAllSkillPackages(fixtureRepoRoot, "nested").find((entry) => entry.installDir !== entry.slug && entry.files.length > 2)!;
    const pkg = loadAllSkillPackages(fixtureRepoRoot, to).find((entry) => entry.slug === movable.slug)!;
    const support = pkg.files.find((file) => file.relPath !== "SKILL.md")!;
    expect(support).toBeDefined();
    const oldDir = skillPackageInstallDir(homeDir, "codex", pkg.slug, from)!;
    const originals = pkg.files.map((file) => ({ path: join(oldDir, file.relPath), content: readFileSync(join(oldDir, file.relPath), "utf8") }));
    const plan = planOnboard({ homeDir, repoRoot: fixtureRepoRoot, surface: "codex", skillLayout: to });
    const target = join(skillPackageInstallDir(homeDir, "codex", pkg.slug, to)!, support.relPath);
    mkdirSync(target, { recursive: true }); // entrypoint succeeds; this support file cannot be replaced
    const result = applyOnboardPlan(plan);
    expect(result.errors.some((error) => error.path === target)).toBe(true);
    for (const original of originals) {
      expect(result.removed).not.toContain(original.path);
      expect(readFileSync(original.path, "utf8")).toBe(original.content);
    }
  });

  it("rechecks the whole package before its first removal when a support file changes after planning", () => {
    connect("flat");
    const pkg = loadAllSkillPackages(repoRoot, "nested").find((entry) => entry.installDir !== entry.slug && entry.files.some((file) => file.relPath !== "SKILL.md"))!;
    const legacyDir = skillPackageInstallDir(homeDir, "codex", pkg.slug, "flat")!;
    const plan = planOnboard({ homeDir, repoRoot, surface: "codex", skillLayout: "nested" });
    const support = join(legacyDir, pkg.files.find((file) => file.relPath !== "SKILL.md")!.relPath);
    const edited = readFileSync(support, "utf8") + "\nEdited after planning.\n";
    writeFileSync(support, edited);
    const result = applyOnboardPlan(plan);
    expect(result.errors.some((error) => error.path.startsWith(legacyDir) && /package changed after planning/.test(error.message))).toBe(true);
    expect(existsSync(join(legacyDir, "SKILL.md"))).toBe(true);
    expect(readFileSync(support, "utf8")).toBe(edited);
  });

  it("preserves symlinked source packages and never stamps their external targets", () => {
    connect("flat");
    const sourceDir = skillPackageInstallDir(homeDir, "codex", "serai-memory")!;
    const externalDir = join(root, "external-source");
    mkdirSync(externalDir);
    const body = skillCanonicalBody(readFileSync(join(sourceDir, "SKILL.md"), "utf8"));
    writeFileSync(join(externalDir, "SKILL.md"), body);
    rmSync(sourceDir, { recursive: true });
    symlinkSync(externalDir, sourceDir, "dir");
    const flat = applyOnboardPlan(planOnboard({ homeDir, repoRoot, surface: "codex" }));
    expect(flat.written).not.toContain(join(sourceDir, "SKILL.md"));
    const repaired = update();
    expect(repaired.skipped.some((entry) => /symlink/.test(entry.reason))).toBe(true);
    expect(readFileSync(join(externalDir, "SKILL.md"), "utf8")).toBe(body);
    const nested = applyOnboardPlan(planOnboard({ homeDir, repoRoot, surface: "codex", skillLayout: "nested" }));
    expect(nested.removed).not.toContain(join(sourceDir, "SKILL.md"));
    expect(readFileSync(join(externalDir, "SKILL.md"), "utf8")).toBe(body);
  });

  it("refuses migration when a reviewed source directory becomes a symlink", () => {
    connect("flat");
    const plan = planOnboard({ homeDir, repoRoot, surface: "codex", skillLayout: "nested" });
    const sourceDir = skillPackageInstallDir(homeDir, "codex", "serai-memory", "flat")!;
    const body = readFileSync(join(sourceDir, "SKILL.md"), "utf8");
    const externalDir = join(root, "concurrent-target");
    mkdirSync(externalDir);
    writeFileSync(join(externalDir, "SKILL.md"), body);
    rmSync(sourceDir, { recursive: true });
    symlinkSync(externalDir, sourceDir, "dir");
    const result = applyOnboardPlan(plan);
    expect(result.errors.some((error) => error.path === join(sourceDir, "SKILL.md") && /symlink/.test(error.message))).toBe(true);
    expect(readFileSync(join(externalDir, "SKILL.md"), "utf8")).toBe(body);
  });

  it.each([["flat", "nested"], ["nested", "flat"]] as const)("reports preserved %s leftovers after migration to %s as stale layout", (from, to) => {
    connect(from);
    const oldPath = join(skillPackageInstallDir(homeDir, "codex", "serai-memory", from)!, "SKILL.md");
    writeFileSync(oldPath, readFileSync(oldPath, "utf8") + "\nPreserve this local change.\n");
    writeSkillLayout(homeDir, to);
    expect(update().outcome).toBe("partial");
    const diffs = diffSurface(homeDir, projectRoot, "codex", buildCanonicalSet(repoRoot, to), loadInstalled(homeDir));
    expect(summarizeDrift("codex", diffs)).toMatchObject({ current: false, legacyLayout: [oldPath] });
  });

  it.each([["flat", "nested"], ["nested", "flat"]] as const)("migrates %s to %s one surface at a time without inventing a content fork", (from, to) => {
    connect(from);
    writeSkillLayout(homeDir, to);
    expect(update({ surfaces: ["codex"] })).toMatchObject({ outcome: "applied", skipped: [] });
    expect(update({ surfaces: ["claude-code"] })).toMatchObject({ outcome: "applied", skipped: [] });
    for (const surface of surfaces) {
      expect(existsSync(join(skillPackageInstallDir(homeDir, surface, "serai-memory", from)!, "SKILL.md"))).toBe(false);
    }
    expect(update()).toMatchObject({ outcome: "noop", skipped: [] });
  });

  it.each([["flat", "nested"], ["nested", "flat"]] as const)("updates %s to %s without deleting edited or user files", (from, to) => {
    connect(from);
    const oldDir = skillPackageInstallDir(homeDir, "codex", "serai-memory", from)!;
    const oldSkill = join(oldDir, "SKILL.md");
    const edit = readFileSync(oldSkill, "utf8") + "\nLocal edit to preserve.\n";
    writeFileSync(oldSkill, edit);
    const userFile = join(oldDir, "operator-notes.md");
    writeFileSync(userFile, "User file must survive.");
    writeSkillLayout(homeDir, to);
    const result = update();
    expect(result.outcome).toBe("partial");
    expect(result.skipped.some((entry) => entry.reason.includes("legacy"))).toBe(true);
    expect(readFileSync(oldSkill, "utf8")).toBe(edit);
    expect(readFileSync(userFile, "utf8")).toBe("User file must survive.");
    expect(existsSync(join(skillPackageInstallDir(homeDir, "codex", "serai-memory", to)!, "SKILL.md"))).toBe(true);
    expect(existsSync(join(skillPackageInstallDir(homeDir, "claude-code", "serai-memory", from)!, "SKILL.md"))).toBe(false);
    const after = artifactSnapshot(to);
    expect(update().changed).toBe(false);
    expect(artifactSnapshot(to)).toEqual(after);
  });

  it("rechecks the exact source bytes before removing a reviewed legacy file", () => {
    connect("flat");
    const plan = planOnboard({ homeDir, repoRoot, surface: "codex", skillLayout: "nested" });
    const removal = plan.steps.find((step) => step.action === "remove" && step.path.endsWith("serai-memory/SKILL.md"))!;
    const edited = readFileSync(removal.path, "utf8") + "\nChanged after planning.\n";
    writeFileSync(removal.path, edited);
    const result = applyOnboardPlan(plan);
    expect(result.errors.some((error) => error.path === removal.path && /changed after planning/.test(error.message))).toBe(true);
    expect(readFileSync(removal.path, "utf8")).toBe(edited);
  });

  it("preserves the old layout when an edited router cannot safely move", () => {
    connect("flat");
    const routerPath = join(skillPackageInstallDir(homeDir, "codex", "serai-agent-bootstrap")!, "SKILL.md");
    writeFileSync(routerPath, readFileSync(routerPath, "utf8") + "\nOperator router change.\n");
    const result = applyOnboardPlan(planOnboard({ homeDir, repoRoot, surface: "codex", skillLayout: "nested" }));
    expect(result.errors.some((error) => /router is missing or edited/.test(error.message))).toBe(true);
    expect(existsSync(join(skillPackageInstallDir(homeDir, "codex", "serai-memory", "flat")!, "SKILL.md"))).toBe(true);
  });
});


describe("P8 review — BASE-created nested installation", () => {
  // This fixture was written by the untouched 501d4a04 pre-P8 planOnboard/applyOnboardPlan.
  // Its compact source bundle exercises every shipped package with support files and links;
  // stored installation bytes prevent HEAD from manufacturing its own historical rendering.
  function restoreHistoricalInstall() {
    const fixture = JSON.parse(readFileSync(new URL("./fixtures/p8-pre-provenance-nested-install.json", import.meta.url), "utf8")) as {
      generatedBy: string; sourceFiles: Record<string, string>; installedFiles: Record<string, string>;
    };
    expect(fixture.generatedBy).toContain("5ea9bbe181d23d705d0e2d7c4d7a4821349daddc");
    const fixtureRepo = join(root, "historical-source");
    for (const [directory, files] of [[fixtureRepo, fixture.sourceFiles], [homeDir, fixture.installedFiles]] as const) {
      for (const [rel, body] of Object.entries(files)) {
        const target = join(directory, rel);
        mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, body);
      }
    }
    writeSkillLayout(homeDir, "flat");
    return fixtureRepo;
  }

  it("removes unchanged historical nested packages when migrating directly to flat", () => {
    const fixtureRepo = restoreHistoricalInstall();
    const legacy = loadAllSkillPackages(fixtureRepo, "nested").filter((pkg) => pkg.installDir !== pkg.slug);
    const result = applyOnboardPlan(planOnboard({ homeDir, repoRoot: fixtureRepo, surface: "codex" }));
    expect(result.errors).toEqual([]);
    expect(legacy.filter((pkg) => existsSync(join(homeDir, ".agents/skills", pkg.installDir, "SKILL.md"))).map((pkg) => pkg.slug)).toEqual([]);
    for (const pkg of loadAllSkillPackages(fixtureRepo, "flat")) {
      for (const file of pkg.files) {
        const installed = readFileSync(join(homeDir, ".agents/skills", pkg.installDir, file.relPath), "utf8");
        expect(file.relPath === "SKILL.md" ? skillCanonicalBody(installed) : installed).toBe(file.content);
      }
    }
  });

  it.each(["body edit", "unknown file", "post-plan edit", "replacement failure", "router edit"])("preserves the complete historical package after %s", (failure) => {
    const fixtureRepo = restoreHistoricalInstall();
    const directory = skillPackageInstallDir(homeDir, "codex", "serai-memory", "nested")!;
    const entrypoint = join(directory, "SKILL.md");
    if (failure === "body edit") writeFileSync(entrypoint, readFileSync(entrypoint, "utf8") + "\nLocal edit.\n");
    if (failure === "unknown file") writeFileSync(join(directory, "operator.txt"), "operator file");
    const plan = planOnboard({ homeDir, repoRoot: fixtureRepo, surface: "codex" });
    if (failure === "post-plan edit") writeFileSync(entrypoint, readFileSync(entrypoint, "utf8") + "\nConcurrent edit.\n");
    if (failure === "replacement failure") {
      const replacement = skillPackageInstallDir(homeDir, "codex", "serai-memory", "flat")!;
      mkdirSync(join(replacement, "SKILL.md"), { recursive: true });
    }
    if (failure === "router edit") {
      const router = join(homeDir, ".agents/skills/serai-agent-bootstrap/SKILL.md");
      writeFileSync(router, readFileSync(router, "utf8") + "\nConcurrent router edit.\n");
    }
    const original = readFileSync(entrypoint, "utf8");
    const support = readFileSync(join(directory, "references/guide.md"), "utf8");
    applyOnboardPlan(plan);
    expect(readFileSync(entrypoint, "utf8")).toBe(original);
    expect(readFileSync(join(directory, "references/guide.md"), "utf8")).toBe(support);
    if (failure === "unknown file") expect(readFileSync(join(directory, "operator.txt"), "utf8")).toBe("operator file");
  });
});
