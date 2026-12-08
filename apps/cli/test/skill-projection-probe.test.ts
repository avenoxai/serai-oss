import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  harnessStatePath,
  loadInstalled,
  projectionProbeFor,
  withProjectionProbes,
  writeInstalled,
  type InstalledHarness
} from "../src/harness-state.js";
import { canonicalSkillRoots, probeSkillProjection, type SurfaceProjectionProbe } from "../src/skill-projection.js";
import { hermesSkillDiscoveryRoots, readHermesExternalSkillDirs } from "../src/hermes-host-capabilities.js";
import { inspectWiring } from "../src/wire.js";
import { applyOnboardPlan, planOnboard } from "../src/onboard.js";
import { reconcileHarness } from "../src/harness-reconcile.js";

const REPO_ROOT = realpathSync(join(import.meta.dirname, "..", "..", ".."));
const SLUG = "serai-agent-bootstrap";
const NOW = "2026-09-12T12:00:00.000Z";
const BODY = "---\nname: serai-agent-bootstrap\ndescription: fixture\n---\n\nbody\n";

let home: string;
let canonicalRoot: string;

function baseState(): InstalledHarness {
  return {
    schemaVersion: 1,
    release: "test",
    bundleVersion: "abc123",
    installedAt: NOW,
    perSurface: { codex: {} }
  };
}

function plantCanonical(): string {
  const dir = join(canonicalRoot, SLUG);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), BODY, "utf8");
  return dir;
}

function probe(surface: "claude-code" | "hermes" | "codex"): SurfaceProjectionProbe {
  return probeSkillProjection({ homeDir: home, surface, slug: SLUG, canonicalRoots: canonicalSkillRoots(home), now: NOW });
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "serai-projection-probe-")));
  canonicalRoot = join(home, ".agents", "skills");
  mkdirSync(canonicalRoot, { recursive: true });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("projection probes in harness state", () => {
  it("round-trips a probe record through write/load", () => {
    const canonical = plantCanonical();
    mkdirSync(join(home, ".claude", "skills"), { recursive: true });
    symlinkSync(canonical, join(home, ".claude", "skills", SLUG));
    const recorded = probe("claude-code");
    expect(recorded.ok).toBe(true);

    writeInstalled(home, withProjectionProbes(baseState(), [recorded]));
    const loaded = loadInstalled(home);
    expect(projectionProbeFor(loaded, "claude-code")).toMatchObject({
      surface: "claude-code",
      slug: SLUG,
      projectionResolves: true,
      realpathInsideCanonicalTree: true,
      hostCandidateCount: 1,
      ok: true,
      mode: "symlink",
      probedAt: NOW
    });
    expect(projectionProbeFor(loaded, "hermes")).toBeUndefined();
  });

  it("is additive: a record written without probes still loads, and merging preserves siblings", () => {
    writeInstalled(home, baseState());
    const loaded = loadInstalled(home);
    expect(loaded).toBeDefined();
    expect(loaded?.projectionProbes).toBeUndefined();

    const first = { ...probe("codex"), surface: "codex" };
    const second = { ...probe("hermes"), surface: "hermes" };
    const merged = withProjectionProbes(withProjectionProbes(loaded!, [first]), [second]);
    expect(Object.keys(merged.projectionProbes ?? {}).sort()).toEqual(["codex", "hermes"]);
    expect(withProjectionProbes(merged, [])).toBe(merged);
  });

  it("drops a structurally invalid probe instead of crashing the loader", () => {
    writeInstalled(home, baseState());
    const raw = JSON.parse(readFileSync(harnessStatePath(home), "utf8")) as Record<string, unknown>;
    raw.projectionProbes = {
      "claude-code": { slug: SLUG, probedAt: NOW, projectionResolves: true, realpathInsideCanonicalTree: true, hostCandidateCount: 1, ok: true, mode: "symlink" },
      hermes: { slug: 42, ok: "yes" },
      codex: "not-an-object"
    };
    writeFileSync(harnessStatePath(home), JSON.stringify(raw), "utf8");
    const loaded = loadInstalled(home);
    expect(Object.keys(loaded?.projectionProbes ?? {})).toEqual(["claude-code"]);
  });

  it("records the failing verdict and the copy fallback when a second real copy exists", () => {
    const canonical = plantCanonical();
    const external = join(home, ".serai", "materialized", "hermes", "skills");
    mkdirSync(external, { recursive: true });
    symlinkSync(canonical, join(external, SLUG));
    mkdirSync(join(home, ".hermes", "skills", SLUG), { recursive: true });
    writeFileSync(join(home, ".hermes", "skills", SLUG, "SKILL.md"), BODY, "utf8");
    writeFileSync(join(home, ".hermes", "config.yaml"),
      `skills:\n  write_approval: true\n  external_dirs:\n    - ${JSON.stringify(external)}\n`, "utf8");

    const failing = probe("hermes");
    expect(failing).toMatchObject({ ok: false, mode: "copy", hostCandidateCount: 2 });
    writeInstalled(home, withProjectionProbes(baseState(), [failing]));
    expect(projectionProbeFor(loadInstalled(home), "hermes")).toMatchObject({ ok: false, mode: "copy" });
  });
});

describe("hermes discovery roots (read-only)", () => {
  it("reads a block sequence and an inline flow list without writing config.yaml", () => {
    const external = join(home, ".serai", "materialized", "hermes", "skills");
    const config = join(home, ".hermes", "config.yaml");
    mkdirSync(join(home, ".hermes"), { recursive: true });

    const block = `skills:\n  write_approval: true\n  external_dirs:\n    - ${JSON.stringify(external)}\n    - "/tmp/other"\n`;
    writeFileSync(config, block, "utf8");
    expect(readHermesExternalSkillDirs(config)).toEqual([external, "/tmp/other"]);
    expect(readFileSync(config, "utf8")).toBe(block);

    const inline = `skills:\n  external_dirs: [${JSON.stringify(external)}]\n`;
    writeFileSync(config, inline, "utf8");
    expect(hermesSkillDiscoveryRoots(home)).toEqual([join(home, ".hermes", "skills"), external]);
    expect(readFileSync(config, "utf8")).toBe(inline);
  });

  it.each([
    ["absent file", undefined],
    ["no skills block", "agent:\n  model: x\n"],
    ["skills without external_dirs", "skills:\n  write_approval: true\n"],
    ["dedented before external_dirs", "skills:\n  write_approval: true\nother:\n  external_dirs:\n    - /tmp/x\n"]
  ])("returns no external dirs for %s", (_label, content) => {
    const config = join(home, ".hermes", "config.yaml");
    mkdirSync(join(home, ".hermes"), { recursive: true });
    if (content !== undefined) writeFileSync(config, content, "utf8");
    expect(readHermesExternalSkillDirs(config)).toEqual([]);
  });
});

describe("hub doctor projection line", () => {
  it("stays absent on a home with no projections", () => {
    mkdirSync(join(home, ".claude", "skills", SLUG), { recursive: true });
    const report = inspectWiring(home, ["claude-code"], { cwd: home, repoRoot: home });
    expect(report.surfaces[0]!.checks.map((check) => check.name)).not.toContain("skill-projections");
  });

  it("reports projected N · probe ok and never calls a projection unmanaged", () => {
    const canonical = plantCanonical();
    mkdirSync(join(home, ".claude", "skills"), { recursive: true });
    symlinkSync(canonical, join(home, ".claude", "skills", SLUG));
    const report = inspectWiring(home, ["claude-code"], { cwd: home, repoRoot: home });
    const check = report.surfaces[0]!.checks.find((entry) => entry.name === "skill-projections");
    expect(check).toMatchObject({ ok: true });
    expect(check!.detail).toBe("projected 1 · probe ok");
    expect(report.surfaces[0]!.missing).not.toContain("skill-projections");
  });

  it("reports a dangling SERAI-SHAPED projection, but never unwires the surface for it", () => {
    mkdirSync(join(home, ".claude", "skills"), { recursive: true });
    symlinkSync(join(canonicalRoot, "never-planted"), join(home, ".claude", "skills", SLUG));
    const report = inspectWiring(home, ["claude-code"], { cwd: home, repoRoot: home });
    const check = report.surfaces[0]!.checks.find((entry) => entry.name === "skill-projections");
    expect(check).toMatchObject({ ok: false });
    expect(check!.detail).toMatch(/probe failed\(.*dangling symlink\)/);
    expect(check!.detail).toMatch(/left as symlinks/);
    // MAJOR-4: informational. `hub update` cannot clear a broken link, so it must not
    // unwire the surface and hand the operator a fix command that cannot work.
    expect(report.surfaces[0]!.missing).not.toContain("skill-projections");
  });

  it("ignores a FOREIGN dangling link entirely — it is not Serai's to report or fix", () => {
    mkdirSync(join(home, ".claude", "skills"), { recursive: true });
    // Lexical target outside every canonical root ⇒ Serai never planted it.
    symlinkSync(join(home, "somewhere-else", "a-slug"), join(home, ".claude", "skills", "foreign-slug"));
    const report = inspectWiring(home, ["claude-code"], { cwd: home, repoRoot: home });
    expect(report.surfaces[0]!.checks.map((entry) => entry.name)).not.toContain("skill-projections");
    expect(report.surfaces[0]!.missing).not.toContain("skill-projections");
  });

  it("never claims a generated-copy fallback that nothing wrote", () => {
    const canonical = plantCanonical();
    mkdirSync(join(home, ".claude", "skills"), { recursive: true });
    symlinkSync(canonical, join(home, ".claude", "skills", SLUG));
    symlinkSync(join(canonicalRoot, "never-planted"), join(home, ".claude", "skills", "second-slug"));
    const report = inspectWiring(home, ["claude-code"], { cwd: home, repoRoot: home });
    const check = report.surfaces[0]!.checks.find((entry) => entry.name === "skill-projections")!;
    expect(check.detail).not.toMatch(/generated do-not-edit copies/);
    expect(check.detail).not.toMatch(/fell back/);
    expect(check.detail).toMatch(/left as symlinks/);
  });

  it("probes the path it ENUMERATED, so hermes' own-root links are not mis-probed", () => {
    // BLOCKER-2b: the check finds links under `~/.hermes/skills` but the default probe
    // path is the materialized root — a different directory. Probing the default reported
    // every healthy hermes link as broken.
    const canonical = plantCanonical();
    mkdirSync(join(home, ".hermes", "skills"), { recursive: true });
    symlinkSync(canonical, join(home, ".hermes", "skills", SLUG));
    expect(existsSync(join(home, ".serai", "materialized"))).toBe(false);
    const report = inspectWiring(home, ["hermes"], { cwd: home, repoRoot: home });
    const check = report.surfaces[0]!.checks.find((entry) => entry.name === "skill-projections")!;
    expect(check).toMatchObject({ ok: true });
    expect(check.detail).toBe("projected 1 · probe ok");
  });

  it("keeps an UNMANAGED link out of the projected count entirely", () => {
    const outside = join(home, "elsewhere", SLUG);
    mkdirSync(outside, { recursive: true });
    mkdirSync(join(home, ".claude", "skills"), { recursive: true });
    symlinkSync(outside, join(home, ".claude", "skills", SLUG));
    const report = inspectWiring(home, ["claude-code"], { cwd: home, repoRoot: home });
    expect(report.surfaces[0]!.checks.map((entry) => entry.name)).not.toContain("skill-projections");
  });
});

describe("reconcile records the projection probe (S8/N11)", () => {
  it("persists one probe per projected surface and arms the host-version staleness gate", () => {
    // A real shipped install for codex, then a claude-code projection of each slug.
    applyOnboardPlan(planOnboard({ homeDir: home, repoRoot: REPO_ROOT, surface: "codex" }));
    const claudeRoot = join(home, ".claude", "skills");
    mkdirSync(claudeRoot, { recursive: true });
    const slugs = readdirSync(canonicalRoot).filter((entry) => lstatSync(join(canonicalRoot, entry)).isDirectory());
    for (const slug of slugs) symlinkSync(join(canonicalRoot, slug), join(claudeRoot, slug));

    const first = reconcileHarness({
      homeDir: home, repoRoot: REPO_ROOT, projectRoot: home, surfaces: ["codex", "claude-code"],
      auto: false, nowMs: Date.UTC(2026, 8, 12, 12, 0, 0), rand: "probe1",
      hostVersions: { "claude-code": "2.1.269" }
    });
    expect(first.outcome).not.toBe("failed");

    const recorded = projectionProbeFor(loadInstalled(home), "claude-code");
    expect(recorded).toMatchObject({
      surface: "claude-code",
      projectionResolves: true,
      realpathInsideCanonicalTree: true,
      hostCandidateCount: 1,
      hostVersion: "2.1.269",
      ok: true,
      mode: "symlink"
    });
    expect(recorded!.probedAt).toBe("2026-09-12T12:00:00.000Z");

    // The gate: a host version that differs from the recorded one marks the verdict stale.
    reconcileHarness({
      homeDir: home, repoRoot: REPO_ROOT, projectRoot: home, surfaces: ["codex", "claude-code"],
      auto: false, nowMs: Date.UTC(2026, 8, 13, 12, 0, 0), rand: "probe2",
      hostVersions: { "claude-code": "2.2.0" }
    });
    const stale = projectionProbeFor(loadInstalled(home), "claude-code");
    expect(stale).toMatchObject({ hostVersion: "2.2.0", hostVersionChanged: true, ok: false, mode: "copy" });
    expect(stale!.reason).toMatch(/capability unknown until re-probed/);
  });

  it("records nothing for a home with no projections, leaving the harness record unchanged", () => {
    applyOnboardPlan(planOnboard({ homeDir: home, repoRoot: REPO_ROOT, surface: "codex" }));
    reconcileHarness({
      homeDir: home, repoRoot: REPO_ROOT, projectRoot: home, surfaces: ["codex"],
      auto: false, nowMs: Date.UTC(2026, 8, 12, 12, 0, 0), rand: "probe3"
    });
    expect(loadInstalled(home)?.projectionProbes).toBeUndefined();
  });
});
