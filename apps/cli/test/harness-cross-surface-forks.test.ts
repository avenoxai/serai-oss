import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseSkillMarkdown, skillCanonicalBody } from "@serai/core";

import { applyConnectConfigs } from "../src/connect-config.js";
import { applyConnectMemoryBlocks } from "../src/memory-blocks.js";
import {
  applyOnboardPlan,
  defaultRepoRoot,
  planOnboard,
  skillsRootForSurface,
  writeSkillLayout,
  type OnboardSurface
} from "../src/onboard.js";
import {
  buildCanonicalSet,
  collectCrossSurfaceSkillForks,
  diffSurface,
  summarizeDrift,
  type CrossSurfaceFork
} from "../src/harness-manifest.js";
import { reconcileHarness, stampBaseline } from "../src/harness-reconcile.js";
import { harnessSessionStartNudge } from "../src/harness-session-start.js";
import { loadInstalled, writeInstalled } from "../src/harness-state.js";
import { canonicalSkillFileContent } from "../src/skill-install-provenance.js";

/**
 * SKR-33 / SKR-27 — a same-slug byte fork across surfaces must never block reconciliation.
 *
 * Before this contract, `markCrossSurfaceSkillDivergence` overwrote EVERY copy's status with a
 * protected `diverged`, and `reconcileHarness` skipped the whole group before the provenance
 * re-stamp and before `shouldHeal`. One forked surface therefore wedged the healthy copies of the
 * same artifact, `--include-local-modified` was structurally incapable of reaching them, the
 * `x-serai` stamp could never land, and SessionStart recommended a command that provably no-opped.
 */

const repoRoot = defaultRepoRoot();
const NOW = Date.parse("2026-09-12T00:00:00.000Z");
const SURFACES = ["claude-code", "codex", "hermes"] as const satisfies readonly OnboardSurface[];
const OMP_ENTRYPOINT = join("serai-omp-fleet", "SKILL.md");
const OMP_SUPPORT = join("serai-omp-fleet", "codex-only.yml");
const BOOTSTRAP_ENTRYPOINT = join("serai-agent-bootstrap", "SKILL.md");
const FLEET_DEFAULTS = join("serai-codex-fleet", "references", "operator-defaults.md");
const FLEET_HOSTS = join("serai-codex-fleet", "references", "remote-hosts.md");

let root: string;
let homeDir: string;
let projectRoot: string;

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function skillPath(surface: OnboardSurface, relPath: string): string {
  return join(skillsRootForSurface(homeDir, surface)!, relPath);
}

function artifactId(surface: OnboardSurface, relPath: string): string {
  return `${surface}:skill:${relPath.split(/[\\/]/).join("/")}`;
}

function connect(): void {
  writeSkillLayout(homeDir, "flat");
  for (const surface of SURFACES) {
    expect(applyOnboardPlan(planOnboard({ homeDir, repoRoot, surface })).errors).toEqual([]);
  }
  applyConnectConfigs(homeDir, [...SURFACES], {}, { repoRoot });
  applyConnectMemoryBlocks(homeDir, projectRoot, [...SURFACES], repoRoot);
  stampBaseline({ homeDir, repoRoot, projectRoot, surfaces: [...SURFACES], nowMs: NOW });
}

function update(extra: Partial<Parameters<typeof reconcileHarness>[0]> = {}) {
  return reconcileHarness({
    homeDir,
    repoRoot,
    projectRoot,
    surfaces: [...SURFACES],
    auto: false,
    nowMs: NOW + 60_000,
    rand: "fixture",
    ...extra
  });
}

/** Serai's own older copy: different bytes on disk AND recorded as what Serai last wrote. */
function makeStale(surface: OnboardSurface, relPath: string, marker: string): void {
  const path = skillPath(surface, relPath);
  const body = `${readFileSync(path, "utf8")}\n<!-- ${marker} -->\n`;
  writeFileSync(path, body);
  const installed = loadInstalled(homeDir)!;
  const record = installed.perSurface[surface]?.[artifactId(surface, relPath)];
  expect(record, `${surface} must have an install record for ${relPath}`).toBeDefined();
  record!.installedHash = sha256(canonicalSkillFileContent(relPath.endsWith("SKILL.md") ? "SKILL.md" : relPath, body));
  writeInstalled(homeDir, installed);
}

/** A human/other agent edited this copy: disk differs from both canonical and the record. */
function makeLocallyModified(surface: OnboardSurface, relPath: string, marker: string): void {
  const path = skillPath(surface, relPath);
  writeFileSync(path, `${readFileSync(path, "utf8")}\n<!-- ${marker} -->\n`);
}

/** Present, differs from canonical, no install record to prove provenance. */
function makeUnmanaged(surface: OnboardSurface, relPath: string, marker: string): void {
  makeLocallyModified(surface, relPath, marker);
  const installed = loadInstalled(homeDir)!;
  delete installed.perSurface[surface]![artifactId(surface, relPath)];
  writeInstalled(homeDir, installed);
}

/** Byte-identical to the bundle but carrying no `x-serai` stamp (`up-to-date` + needsProvenance). */
function makeCanonicalUnstamped(surface: OnboardSurface, relPath: string): void {
  const path = skillPath(surface, relPath);
  writeFileSync(path, skillCanonicalBody(readFileSync(path, "utf8")));
}

function forkFor(result: { crossSurfaceForks: CrossSurfaceFork[] }, relPath: string): CrossSurfaceFork | undefined {
  return result.crossSurfaceForks.find((fork) => fork.label === relPath.split(/[\\/]/).join("/"));
}

function statusOf(surface: OnboardSurface, relPath: string): string | undefined {
  const canonical = buildCanonicalSet(repoRoot, "flat");
  return diffSurface(homeDir, projectRoot, surface, canonical, loadInstalled(homeDir))
    .find((diff) => diff.id === artifactId(surface, relPath))?.status;
}

function bodyOf(surface: OnboardSurface, relPath: string): string {
  return readFileSync(skillPath(surface, relPath), "utf8");
}

function canonicalBytes(relPath: string): string {
  const canonical = buildCanonicalSet(repoRoot, "flat");
  const parts = relPath.split(/[\\/]/);
  const file = canonical.skillFiles.find((entry) =>
    join(entry.installDir, entry.relPath).split(/[\\/]/).join("/") === parts.join("/"));
  expect(file, `${relPath} must exist in the canonical bundle`).toBeDefined();
  return file!.bytes;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.stubEnv("SERAI_HUB_INVOCATION", "hub");
  // A fleet-lane marker would suppress repo-doc writes and change the nudge wording.
  vi.stubEnv("SERAI_TASK_ID", "");
  vi.stubEnv("SERAI_FLEET_MANIFEST", "");
  vi.stubEnv("SERAI_LANE_ROLE", "");
  root = mkdtempSync(join(tmpdir(), "serai-cross-surface-fork-"));
  homeDir = join(root, "home");
  projectRoot = join(root, "project");
  mkdirSync(homeDir);
  mkdirSync(projectRoot);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("cross-surface skill forks are informational, never blocking", () => {
  it("plain update heals the stale copy, stamps the up-to-date copy, and skips only the edited one", () => {
    connect();
    makeStale("claude-code", OMP_ENTRYPOINT, "serais own older body");
    makeLocallyModified("codex", OMP_ENTRYPOINT, "operator edit on codex");
    makeCanonicalUnstamped("hermes", OMP_ENTRYPOINT);

    // Three distinct bodies for the same slug — the exact shape that used to wedge all three.
    expect(new Set(SURFACES.map((surface) => bodyOf(surface, OMP_ENTRYPOINT))).size).toBe(3);
    expect(statusOf("claude-code", OMP_ENTRYPOINT)).toBe("stale");
    expect(statusOf("codex", OMP_ENTRYPOINT)).toBe("locally-modified");
    expect(statusOf("hermes", OMP_ENTRYPOINT)).toBe("up-to-date");

    const result = update();

    expect(result.skipped.some((item) => item.status === "diverged")).toBe(false);
    expect(result.skipped.filter((item) => item.id === artifactId("codex", OMP_ENTRYPOINT))).toEqual([
      expect.objectContaining({
        status: "locally-modified",
        reason: expect.stringContaining("hub update --surface codex --surfaces codex --include-local-modified")
      })
    ]);
    // Stale copy healed, unstamped canonical copy stamped, edited copy untouched.
    expect(skillCanonicalBody(bodyOf("claude-code", OMP_ENTRYPOINT))).toBe(canonicalBytes(OMP_ENTRYPOINT));
    expect(parseSkillMarkdown(bodyOf("claude-code", OMP_ENTRYPOINT)).provenance).toBeDefined();
    expect(parseSkillMarkdown(bodyOf("hermes", OMP_ENTRYPOINT)).provenance).toBeDefined();
    expect(bodyOf("codex", OMP_ENTRYPOINT)).toContain("operator edit on codex");

    // Exactly one fork entry remains, and every copy carries its OWN status + remedy.
    const fork = forkFor(result, OMP_ENTRYPOINT);
    expect(fork?.copies.map((copy) => copy.status).sort()).toEqual(["locally-modified", "up-to-date", "up-to-date"]);
    expect(fork?.copies.find((copy) => copy.surface === "codex")?.remedy)
      .toBe("hub update --surface codex --surfaces codex --include-local-modified");
    expect(fork?.copies.filter((copy) => copy.surface !== "codex").every((copy) => copy.remedy === undefined)).toBe(true);

    // Idempotent: a second run rewrites nothing and does not re-flap the fresh stamps.
    const before = SURFACES.map((surface) => bodyOf(surface, OMP_ENTRYPOINT));
    const second = update({ nowMs: NOW + 120_000 });
    expect(second.changed).toBe(false);
    expect(second.healed).toEqual([]);
    expect(SURFACES.map((surface) => bodyOf(surface, OMP_ENTRYPOINT))).toEqual(before);
  });

  it("--include-local-modified converges all three copies and backs up the edited body", () => {
    connect();
    makeStale("claude-code", OMP_ENTRYPOINT, "serais own older body");
    makeLocallyModified("codex", OMP_ENTRYPOINT, "operator edit on codex");
    makeCanonicalUnstamped("hermes", OMP_ENTRYPOINT);

    const result = update({ includeLocalModified: true });

    for (const surface of SURFACES) {
      expect(skillCanonicalBody(bodyOf(surface, OMP_ENTRYPOINT)), surface).toBe(canonicalBytes(OMP_ENTRYPOINT));
      expect(parseSkillMarkdown(bodyOf(surface, OMP_ENTRYPOINT)).provenance, surface).toBeDefined();
    }
    expect(result.crossSurfaceForks).toEqual([]);
    expect(result.backupDir).toBeDefined();
    const backups = readdirSync(join(result.backupDir!, "codex"));
    expect(backups).toContain("serai-omp-fleet_SKILL.md");
    expect(readFileSync(join(result.backupDir!, "codex", "serai-omp-fleet_SKILL.md"), "utf8"))
      .toContain("operator edit on codex");
  });

  it("clears this machine's exact five-artifact wedge and stamps every shipped entrypoint", () => {
    connect();
    // The 2026-09-12 shape from reports/autoskill-0912/lanes/L2-sync.md §1b. This is a deliberate
    // HARDER SUPERSET of the observed disk state, not a snapshot of it: on the real machine
    // ~/.claude and ~/.hermes are byte-IDENTICAL for bootstrap and both codex-fleet reference files
    // (only ~/.agents forks), and L2 does not establish which of stale/locally-modified those copies
    // are. Here every copy differs and the mix spans stale/locally-modified/unmanaged, so the pin
    // covers the observed shape and every classification it could actually have had. The five fork
    // LABELS match exactly, and the load-bearing property — two copies already byte-equal to the
    // bundle blocked by one stale surface (serai-omp-fleet) — is reproduced faithfully.
    // bootstrap SKILL.md forked three ways, two codex-fleet support files forked, and two
    // omp-fleet artifacts that were already canonical on two surfaces and blocked anyway.
    makeStale("claude-code", BOOTSTRAP_ENTRYPOINT, "bootstrap claude fork");
    makeStale("hermes", BOOTSTRAP_ENTRYPOINT, "bootstrap hermes fork");
    makeStale("codex", BOOTSTRAP_ENTRYPOINT, "bootstrap codex fork");
    for (const support of [FLEET_DEFAULTS, FLEET_HOSTS]) {
      makeStale("claude-code", support, "support claude fork");
      makeLocallyModified("hermes", support, "support hermes edit");
      makeUnmanaged("codex", support, "support codex unmanaged");
    }
    for (const omp of [OMP_ENTRYPOINT, OMP_SUPPORT]) {
      if (omp === OMP_ENTRYPOINT) {
        makeCanonicalUnstamped("claude-code", omp);
        makeCanonicalUnstamped("hermes", omp);
      }
      makeStale("codex", omp, "omp codex stale");
    }

    const canonical = buildCanonicalSet(repoRoot, "flat");
    const before = collectCrossSurfaceSkillForks(Object.fromEntries(
      SURFACES.map((surface) => [surface, diffSurface(homeDir, projectRoot, surface, canonical, loadInstalled(homeDir))])
    ));
    expect(before.map((fork) => fork.label).sort()).toEqual([
      "serai-agent-bootstrap/SKILL.md",
      "serai-codex-fleet/references/operator-defaults.md",
      "serai-codex-fleet/references/remote-hosts.md",
      "serai-omp-fleet/SKILL.md",
      "serai-omp-fleet/codex-only.yml"
    ]);

    const result = update({ includeLocalModified: true });

    expect(result.crossSurfaceForks).toEqual([]);
    for (const relPath of [BOOTSTRAP_ENTRYPOINT, FLEET_DEFAULTS, FLEET_HOSTS, OMP_ENTRYPOINT, OMP_SUPPORT]) {
      for (const surface of SURFACES) {
        expect(skillCanonicalBody(bodyOf(surface, relPath)), `${surface} ${relPath}`).toBe(canonicalBytes(relPath));
      }
    }
    // Every shipped entrypoint now carries an `x-serai` stamp — the state the wedge made unreachable.
    const fresh = Object.fromEntries(SURFACES.map((surface) =>
      [surface, diffSurface(homeDir, projectRoot, surface, buildCanonicalSet(repoRoot, "flat"), loadInstalled(homeDir))]));
    for (const surface of SURFACES) {
      const summary = summarizeDrift(surface, fresh[surface]!, collectCrossSurfaceSkillForks(fresh));
      expect(summary.needsProvenance, `${surface} provenance drift`).toEqual([]);
      expect(summary.crossSurfaceForks, `${surface} forks`).toEqual([]);
      for (const diff of fresh[surface]!.filter((entry) => entry.class === "skill" && entry.skillEntrypoint)) {
        expect(parseSkillMarkdown(readFileSync(diff.path, "utf8")).provenance, diff.id).toBeDefined();
      }
    }
  });

  it("keeps a stamped canonical copy up-to-date on the next run (no stamp re-flap)", () => {
    connect();
    makeCanonicalUnstamped("codex", OMP_ENTRYPOINT);
    expect(statusOf("codex", OMP_ENTRYPOINT)).toBe("up-to-date");

    expect(update().healed.some((item) => item.id === artifactId("codex", OMP_ENTRYPOINT))).toBe(true);

    // The harness hash is computed over the stamp-stripped body, so the freshly stamped copy
    // still classifies `up-to-date` — it must not oscillate into `locally-modified` (SKR-27).
    const canonical = buildCanonicalSet(repoRoot, "flat");
    const diff = diffSurface(homeDir, projectRoot, "codex", canonical, loadInstalled(homeDir))
      .find((entry) => entry.id === artifactId("codex", OMP_ENTRYPOINT));
    expect(diff).toMatchObject({ status: "up-to-date", needsProvenance: false });
    const stamped = bodyOf("codex", OMP_ENTRYPOINT);
    expect(update({ nowMs: NOW + 120_000 })).toMatchObject({ changed: false, healed: [] });
    expect(bodyOf("codex", OMP_ENTRYPOINT)).toBe(stamped);
  });
});

describe("SessionStart nudge truthfulness", () => {
  it("never recommends the bare update verb in the same injection that reports auto-update incomplete", () => {
    connect();
    makeLocallyModified("codex", OMP_ENTRYPOINT, "operator edit on codex");
    makeLocallyModified("claude-code", OMP_ENTRYPOINT, "different operator edit on claude");

    const nudge = harnessSessionStartNudge(homeDir, projectRoot, "codex", "startup");

    expect(nudge).toBeDefined();
    expect(nudge).toContain("auto-update incomplete for codex");
    // The bare verb would be skipped again on the very next run. Only the adoption form,
    // which actually reconciles this copy, may appear for the reporting surface.
    expect(nudge).not.toMatch(/`hub update --surface codex --surfaces codex`/);
    expect(nudge).toContain("hub update --surface codex --surfaces codex --include-local-modified");
    // The fork is still reported, and every copy is named with its own status.
    expect(nudge).toContain("cross-surface skill fork (informational): serai-omp-fleet/SKILL.md");
    expect(nudge).toContain("(locally-modified; hub update --surface claude-code --surfaces claude-code --include-local-modified)");
    expect(nudge).not.toContain("manual review required");
  });

  it("stays silent about forks once every copy is reconciled", () => {
    connect();
    makeStale("codex", OMP_ENTRYPOINT, "serais own older body");

    expect(harnessSessionStartNudge(homeDir, projectRoot, "codex", "startup")).toBeDefined();
    // The auto path healed codex's own stale copy; nothing is forked or outstanding afterwards.
    expect(statusOf("codex", OMP_ENTRYPOINT)).toBe("up-to-date");
    const second = harnessSessionStartNudge(homeDir, projectRoot, "codex", "startup");
    expect(second ?? "").not.toContain("cross-surface skill fork");
    expect(existsSync(skillPath("codex", OMP_ENTRYPOINT))).toBe(true);
  });
});
