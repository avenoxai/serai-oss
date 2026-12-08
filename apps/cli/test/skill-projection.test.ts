import { mkdtempSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  PROJECTION_EXCLUDED_HOME_PATHS,
  PROJECTION_PLUGIN_MARKER,
  canonicalSkillRoots,
  hostSkillCandidateRealpaths,
  hostSkillRoots,
  isExcludedProjectionPath,
  isPrimaryCheckout,
  managedSymlink,
  probeSkillProjection,
  projectionPathForSurface,
  projectionDedupeKey,
  projectionWriteKey,
  repoProjectionPathForSurface,
  resolveManagedWritePath,
  withinDir
} from "../src/skill-projection.js";

const SLUG = "serai-agent-bootstrap";
const BODY = "---\nname: serai-agent-bootstrap\ndescription: fixture\n---\n\nbody\n";

let home: string;
let canonicalRoot: string;

function plantCanonical(slug = SLUG, body = BODY): string {
  const dir = join(canonicalRoot, slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), body, "utf8");
  return dir;
}

function plantProjection(surface: "claude-code" | "hermes", slug = SLUG): string {
  const path = projectionPathForSurface(home, surface, slug)!;
  mkdirSync(join(path, ".."), { recursive: true });
  symlinkSync(join(canonicalRoot, slug), path);
  return path;
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "serai-projection-")));
  canonicalRoot = join(home, ".agents", "skills");
  mkdirSync(canonicalRoot, { recursive: true });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("managedSymlink", () => {
  it("accepts a directory link whose realpath lands inside the personal canonical root", () => {
    plantCanonical();
    const link = plantProjection("claude-code");
    const verdict = managedSymlink(link, canonicalSkillRoots(home), { homeDir: home });
    expect(verdict.managed).toBe(true);
    if (!verdict.managed) throw new Error("unreachable");
    expect(verdict.realpath).toBe(join(canonicalRoot, SLUG));
    expect(verdict.canonicalRoot).toBe(canonicalRoot);
  });

  it("rejects a link that resolves outside every canonical root", () => {
    const outside = join(home, "elsewhere", SLUG);
    mkdirSync(outside, { recursive: true });
    const link = join(home, ".claude", "skills", SLUG);
    mkdirSync(join(home, ".claude", "skills"), { recursive: true });
    symlinkSync(outside, link);
    const verdict = managedSymlink(link, canonicalSkillRoots(home), { homeDir: home });
    expect(verdict).toMatchObject({ managed: false, reason: "outside-canonical-tree" });
    if (verdict.managed) throw new Error("unreachable");
    expect(verdict.detail).toContain(outside);
  });

  it("rejects a symlinked SKILL.md FILE with the codex-drop reason (link directories only)", () => {
    plantCanonical();
    const dir = join(home, ".claude", "skills", SLUG);
    mkdirSync(dir, { recursive: true });
    const link = join(dir, "SKILL.md");
    symlinkSync(join(canonicalRoot, SLUG, "SKILL.md"), link);
    const verdict = managedSymlink(link, canonicalSkillRoots(home), { homeDir: home });
    expect(verdict).toMatchObject({ managed: false, reason: "file-link" });
    if (verdict.managed) throw new Error("unreachable");
    expect(verdict.detail).toMatch(/codex drops symlinked SKILL\.md files/);
  });

  it("rejects a dangling link instead of guessing at its target", () => {
    const link = join(home, ".claude", "skills", SLUG);
    mkdirSync(join(home, ".claude", "skills"), { recursive: true });
    symlinkSync(join(canonicalRoot, "never-planted"), link);
    expect(managedSymlink(link, canonicalSkillRoots(home), { homeDir: home })).toMatchObject({
      managed: false,
      reason: "unresolvable"
    });
  });

  it.each([
    [".claude/skills/synced"],
    [".claude/plugins"]
  ])("refuses to manage a link under %s even when it resolves canonically", (rel) => {
    plantCanonical();
    const parent = join(home, ...rel.split("/"));
    mkdirSync(parent, { recursive: true });
    const link = join(parent, SLUG);
    symlinkSync(join(canonicalRoot, SLUG), link);
    expect(managedSymlink(link, canonicalSkillRoots(home), { homeDir: home })).toMatchObject({
      managed: false,
      reason: "excluded-path"
    });
  });

  it("refuses a link inside a .claude-plugin package", () => {
    plantCanonical();
    const pkg = join(home, "some-plugin");
    mkdirSync(join(pkg, PROJECTION_PLUGIN_MARKER), { recursive: true });
    const link = join(pkg, "skills", SLUG);
    mkdirSync(join(pkg, "skills"), { recursive: true });
    symlinkSync(join(canonicalRoot, SLUG), link);
    expect(managedSymlink(link, canonicalSkillRoots(home), { homeDir: home })).toMatchObject({
      managed: false,
      reason: "excluded-path"
    });
  });

  it("refuses a slug on the caller's never-manage list", () => {
    plantCanonical();
    const link = plantProjection("claude-code");
    expect(managedSymlink(link, canonicalSkillRoots(home), { homeDir: home, excludedSlugs: [SLUG] })).toMatchObject({
      managed: false,
      reason: "excluded-slug"
    });
  });

  it("matches the never-manage list against BOTH the link name and the resolved slug", () => {
    plantCanonical();
    // An alias link: the deny-list names the RESOLVED slug, the link is called something else.
    mkdirSync(join(home, ".claude", "skills"), { recursive: true });
    const alias = join(home, ".claude", "skills", "aliased-name");
    symlinkSync(join(canonicalRoot, SLUG), alias);
    expect(managedSymlink(alias, canonicalSkillRoots(home), { homeDir: home, excludedSlugs: [SLUG] })).toMatchObject({
      managed: false,
      reason: "excluded-slug"
    });
    // And the reverse: the deny-list names the link, not the target.
    expect(managedSymlink(alias, canonicalSkillRoots(home), { homeDir: home, excludedSlugs: ["aliased-name"] })).toMatchObject({
      managed: false,
      reason: "excluded-slug"
    });
    expect(managedSymlink(alias, canonicalSkillRoots(home), { homeDir: home, excludedSlugs: ["unrelated"] })).toMatchObject({ managed: true });
  });

  it("reports a real directory (not a symlink) as not-a-symlink, leaving today's rules in force", () => {
    const dir = join(home, ".claude", "skills", SLUG);
    mkdirSync(dir, { recursive: true });
    expect(managedSymlink(dir, canonicalSkillRoots(home), { homeDir: home })).toMatchObject({
      managed: false,
      reason: "not-a-symlink"
    });
    expect(managedSymlink(join(home, "nothing-here"), canonicalSkillRoots(home))).toMatchObject({
      managed: false,
      reason: "not-a-symlink"
    });
  });

  it("accepts a link into the repo canonical root from a PRIMARY checkout only", () => {
    const repo = join(home, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    const repoSkill = join(repo, ".agents", "skills", SLUG);
    mkdirSync(repoSkill, { recursive: true });
    writeFileSync(join(repoSkill, "SKILL.md"), BODY, "utf8");
    const link = join(home, ".claude", "skills", SLUG);
    mkdirSync(join(home, ".claude", "skills"), { recursive: true });
    symlinkSync(repoSkill, link);
    expect(managedSymlink(link, canonicalSkillRoots(home, repo), { homeDir: home })).toMatchObject({ managed: true });

    // Same tree, but `.git` is a FILE — a worktree. Its .agents/skills is never canonical.
    const worktree = join(home, "worktree");
    mkdirSync(join(worktree, ".agents", "skills", SLUG), { recursive: true });
    writeFileSync(join(worktree, ".git"), "gitdir: /elsewhere/.git/worktrees/lane\n", "utf8");
    const worktreeLink = join(home, ".claude", "skills", "other-slug");
    symlinkSync(join(worktree, ".agents", "skills", SLUG), worktreeLink);
    expect(isPrimaryCheckout(worktree)).toBe(false);
    expect(canonicalSkillRoots(home, worktree)).toEqual([canonicalRoot]);
    expect(managedSymlink(worktreeLink, canonicalSkillRoots(home, worktree), { homeDir: home })).toMatchObject({
      managed: false,
      reason: "outside-canonical-tree"
    });
  });
});

describe("isExcludedProjectionPath", () => {
  it("pins the exclusion constant so an absent synced/ dir cannot silently drop the rule", () => {
    expect(PROJECTION_EXCLUDED_HOME_PATHS).toEqual([".claude/skills/synced", ".claude/plugins"]);
    for (const rel of PROJECTION_EXCLUDED_HOME_PATHS) {
      expect(isExcludedProjectionPath(join(home, ...rel.split("/"), "any", "deep", "path"), home)).toBe(true);
    }
    expect(isExcludedProjectionPath(join(home, ".claude", "skills", SLUG), home)).toBe(false);
  });
});

describe("resolveManagedWritePath", () => {
  it("routes a write through a managed projection to the canonical realpath", () => {
    plantCanonical();
    plantProjection("claude-code");
    const root = join(home, ".claude", "skills");
    const resolved = resolveManagedWritePath(join(root, SLUG, "SKILL.md"), root, canonicalSkillRoots(home), { homeDir: home });
    expect(resolved.managed).toBe(true);
    expect(resolved.projected).toBe(true);
    expect(resolved.canonicalPath).toBe(join(canonicalRoot, SLUG, "SKILL.md"));
  });

  it("keeps an ordinary real path unchanged and unprojected", () => {
    const root = join(home, ".claude", "skills");
    mkdirSync(join(root, SLUG), { recursive: true });
    const resolved = resolveManagedWritePath(join(root, SLUG, "SKILL.md"), root, canonicalSkillRoots(home), { homeDir: home });
    expect(resolved).toMatchObject({ managed: true, projected: false });
    expect(resolved.canonicalPath).toBe(join(root, SLUG, "SKILL.md"));
  });

  it("refuses a write through an UNMANAGED link and reports why", () => {
    const outside = join(home, "elsewhere", SLUG);
    mkdirSync(outside, { recursive: true });
    const root = join(home, ".claude", "skills");
    mkdirSync(root, { recursive: true });
    symlinkSync(outside, join(root, SLUG));
    const resolved = resolveManagedWritePath(join(root, SLUG, "SKILL.md"), root, canonicalSkillRoots(home), { homeDir: home });
    expect(resolved.managed).toBe(false);
    expect(resolved.projected).toBe(true);
    expect(resolved.reason).toContain("outside every canonical skills root");
  });

  it("refuses a path that escapes its install root", () => {
    const root = join(home, ".claude", "skills");
    const resolved = resolveManagedWritePath(join(home, ".hermes", "skills", SLUG, "SKILL.md"), root, canonicalSkillRoots(home));
    expect(resolved.managed).toBe(false);
    expect(resolved.reason).toContain("escapes its install root");
  });

  it("resolves a not-yet-created file inside a projected directory", () => {
    plantCanonical();
    plantProjection("claude-code");
    const root = join(home, ".claude", "skills");
    const resolved = resolveManagedWritePath(join(root, SLUG, "references", "probe.md"), root, canonicalSkillRoots(home), { homeDir: home });
    expect(resolved).toMatchObject({ managed: true, projected: true });
    expect(resolved.canonicalPath).toBe(join(canonicalRoot, SLUG, "references", "probe.md"));
  });
});

// Windows behaviour is exercised through the path-API seam (`path.win32`), so it runs on every
// host. `relative()` answers with an absolute path for a target on another drive or share.
describe("containment under the Windows path grammar", () => {
  const root = "C:\\home\\.claude\\skills";

  it.each([
    ["another drive", "D:\\home\\.claude\\skills\\pkg\\SKILL.md"],
    ["another drive, same tail as the root", "D:\\home\\.claude\\skills"],
    ["a drive root", "D:\\"],
    ["a share", "\\\\server\\share\\skills\\pkg\\SKILL.md"],
    ["a sibling directory", "C:\\home\\.claude\\skills-other\\pkg"],
    ["a parent directory", "C:\\home\\.claude"],
    ["a dot-dot escape", "C:\\home\\.claude\\skills\\..\\plugins\\pkg"]
  ])("withinDir puts %s outside the directory", (_label, candidate) => {
    expect(withinDir(win32.resolve(candidate), root, win32)).toBe(false);
  });

  it.each([
    ["the directory itself", "C:\\home\\.claude\\skills"],
    ["a child", "C:\\home\\.claude\\skills\\pkg"],
    ["a deep child", "C:\\home\\.claude\\skills\\pkg\\references\\a.md"],
    ["a child spelled with another drive-letter case", "c:\\home\\.claude\\skills\\pkg"],
    ["a child whose name starts with a dot", "C:\\home\\.claude\\skills\\.hidden"]
  ])("withinDir keeps %s inside the directory", (_label, candidate) => {
    expect(withinDir(candidate, root, win32)).toBe(true);
  });

  it("withinDir treats a share root the same way", () => {
    const share = "\\\\server\\share\\skills";
    expect(withinDir("\\\\server\\share\\skills\\pkg", share, win32)).toBe(true);
    expect(withinDir("\\\\server\\other\\skills\\pkg", share, win32)).toBe(false);
    expect(withinDir("C:\\skills\\pkg", share, win32)).toBe(false);
  });

  it.each([
    ["another drive", "D:\\home\\.claude\\skills\\pkg\\SKILL.md"],
    ["a drive root", "D:\\"],
    ["a share", "\\\\server\\share\\skills\\pkg\\SKILL.md"],
    ["a parent directory", "C:\\home\\.claude\\other\\SKILL.md"]
  ])("resolveManagedWritePath refuses a target on %s", (_label, target) => {
    const resolved = resolveManagedWritePath(target, root, ["C:\\home\\.agents\\skills"], {}, win32);
    expect(resolved).toEqual({
      managed: false,
      projected: false,
      canonicalPath: win32.resolve(target),
      reason: `${win32.resolve(target)} escapes its install root ${root}`
    });
  });

  it("resolveManagedWritePath refuses a target on another drive of a share-rooted install", () => {
    const resolved = resolveManagedWritePath("C:\\skills\\pkg\\SKILL.md", "\\\\server\\share\\skills", [], {}, win32);
    expect(resolved.managed).toBe(false);
    expect(resolved.reason).toMatch(/escapes its install root/);
  });

  it("gives the same answers as before under the POSIX grammar", () => {
    expect(withinDir("/home/.claude/skills/pkg", "/home/.claude/skills", posix)).toBe(true);
    expect(withinDir("/home/.claude/skills", "/home/.claude/skills", posix)).toBe(true);
    expect(withinDir("/home/.claude/skills-other", "/home/.claude/skills", posix)).toBe(false);
    expect(withinDir("/home/.claude", "/home/.claude/skills", posix)).toBe(false);
    // A drive-shaped name is an ordinary directory name on POSIX.
    expect(withinDir("/home/.claude/skills/D:", "/home/.claude/skills", posix)).toBe(true);
    expect(resolveManagedWritePath("/elsewhere/SKILL.md", "/home/.claude/skills", [], {}, posix)).toMatchObject({
      managed: false,
      projected: false,
      reason: "/elsewhere/SKILL.md escapes its install root /home/.claude/skills"
    });
  });
});

describe("projectionWriteKey", () => {
  it("collapses three surfaces onto one canonical key (N14)", () => {
    plantCanonical();
    plantProjection("claude-code");
    plantProjection("hermes");
    const keys = new Set([
      projectionWriteKey(join(home, ".claude", "skills", SLUG, "SKILL.md")),
      projectionWriteKey(join(home, ".serai", "materialized", "hermes", "skills", SLUG, "SKILL.md")),
      projectionWriteKey(join(canonicalRoot, SLUG, "SKILL.md"))
    ]);
    expect([...keys]).toEqual([join(canonicalRoot, SLUG, "SKILL.md")]);
  });

  it("is stable for a path that does not exist yet", () => {
    expect(projectionWriteKey(join(home, "missing", "deep", "file.md"))).toBe(join(home, "missing", "deep", "file.md"));
  });
});

describe("projectionDedupeKey", () => {
  it("folds case where the filesystem does, so one file is never two dedupe keys", () => {
    plantCanonical();
    const exact = join(canonicalRoot, SLUG, "SKILL.md");
    const shouted = join(home, ".Agents", "skills", SLUG, "SKILL.md");
    const caseInsensitive = process.platform === "darwin" || process.platform === "win32";
    if (caseInsensitive) {
      // APFS resolves both spellings to one file, but realpathSync preserves the case it
      // was handed — two raw keys for one canonical write.
      expect(projectionDedupeKey(shouted)).toBe(projectionDedupeKey(exact));
    } else {
      expect(projectionDedupeKey(exact)).toBe(projectionWriteKey(exact));
    }
  });

  it("never substitutes for the write path itself", () => {
    plantCanonical();
    const exact = join(canonicalRoot, SLUG, "SKILL.md");
    expect(projectionWriteKey(exact)).toBe(exact);
  });
});

describe("projectionPathForSurface", () => {
  it("names claude-code and hermes targets and leaves codex/flowly/mcp without a projection", () => {
    expect(projectionPathForSurface(home, "claude-code", SLUG)).toBe(join(home, ".claude", "skills", SLUG));
    expect(projectionPathForSurface(home, "hermes", SLUG)).toBe(join(home, ".serai", "materialized", "hermes", "skills", SLUG));
    expect(projectionPathForSurface(home, "codex", SLUG)).toBeUndefined();
    expect(projectionPathForSurface(home, "flowly", SLUG)).toBeUndefined();
    expect(projectionPathForSurface(home, "mcp", SLUG)).toBeUndefined();
  });

  it("offers the repo projection from a primary checkout only", () => {
    const repo = join(home, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    expect(repoProjectionPathForSurface(repo, "claude-code", SLUG)).toBe(join(repo, ".claude", "skills", SLUG));
    expect(repoProjectionPathForSurface(repo, "hermes", SLUG)).toBeUndefined();
    const worktree = join(home, "worktree");
    mkdirSync(worktree, { recursive: true });
    writeFileSync(join(worktree, ".git"), "gitdir: /elsewhere\n", "utf8");
    expect(repoProjectionPathForSurface(worktree, "claude-code", SLUG)).toBeUndefined();
  });
});

describe("probeSkillProjection", () => {
  const now = "2026-09-12T12:00:00.000Z";

  it("holds the invariant on a clean claude-code projection fixture", () => {
    plantCanonical();
    plantProjection("claude-code");
    const probe = probeSkillProjection({
      homeDir: home,
      surface: "claude-code",
      slug: SLUG,
      canonicalRoots: canonicalSkillRoots(home),
      now,
      hostVersion: "2.1.269"
    });
    expect(probe).toMatchObject({
      projectionResolves: true,
      realpathInsideCanonicalTree: true,
      hostCandidateCount: 1,
      hostVersion: "2.1.269",
      probedAt: now,
      ok: true,
      mode: "symlink"
    });
    expect(probe.reason).toBeUndefined();
  });

  it("fails and falls back to copies when a second real copy is injected", () => {
    plantCanonical();
    plantProjection("hermes");
    // CASE B from the spike: a real ~/.hermes/skills/<slug> beside the external projection.
    const realDir = join(home, ".hermes", "skills", SLUG);
    mkdirSync(realDir, { recursive: true });
    writeFileSync(join(realDir, "SKILL.md"), BODY, "utf8");
    writeFileSync(join(home, ".hermes", "config.yaml"),
      `skills:\n  write_approval: true\n  external_dirs:\n    - ${JSON.stringify(join(home, ".serai", "materialized", "hermes", "skills"))}\n`,
      "utf8");
    const probe = probeSkillProjection({
      homeDir: home,
      surface: "hermes",
      slug: SLUG,
      canonicalRoots: canonicalSkillRoots(home),
      now
    });
    expect(probe.hostCandidateCount).toBe(2);
    expect(probe.ok).toBe(false);
    expect(probe.mode).toBe("copy");
    expect(probe.reason).toMatch(/2 distinct copies/);
  });

  it("fails when the projection does not resolve at all", () => {
    const probe = probeSkillProjection({
      homeDir: home,
      surface: "claude-code",
      slug: SLUG,
      canonicalRoots: canonicalSkillRoots(home),
      now
    });
    expect(probe).toMatchObject({ projectionResolves: false, realpathInsideCanonicalTree: false, ok: false, mode: "copy" });
    expect(probe.reason).toContain("does not resolve to a readable directory");
  });

  it("fails when the projection resolves OUTSIDE the canonical tree", () => {
    const outside = join(home, "elsewhere", SLUG);
    mkdirSync(outside, { recursive: true });
    mkdirSync(join(home, ".claude", "skills"), { recursive: true });
    symlinkSync(outside, join(home, ".claude", "skills", SLUG));
    const probe = probeSkillProjection({
      homeDir: home,
      surface: "claude-code",
      slug: SLUG,
      canonicalRoots: canonicalSkillRoots(home),
      now
    });
    expect(probe).toMatchObject({ projectionResolves: true, realpathInsideCanonicalTree: false, ok: false });
    expect(probe.reason).toContain("outside the canonical skills tree");
  });

  it("marks a changed host version as capability-unknown without spawning the host", () => {
    plantCanonical();
    plantProjection("claude-code");
    const probe = probeSkillProjection({
      homeDir: home,
      surface: "claude-code",
      slug: SLUG,
      canonicalRoots: canonicalSkillRoots(home),
      now,
      hostVersion: "2.2.0",
      recordedHostVersion: "2.1.269"
    });
    expect(probe.hostVersionChanged).toBe(true);
    expect(probe.ok).toBe(false);
    expect(probe.reason).toContain("capability unknown until re-probed");
  });

  it("probes codex against the canonical directory itself (its host root IS canonical)", () => {
    plantCanonical();
    const probe = probeSkillProjection({
      homeDir: home,
      surface: "codex",
      slug: SLUG,
      canonicalRoots: canonicalSkillRoots(home),
      now,
      hostVersion: "0.153.3"
    });
    expect(probe).toMatchObject({ projectionResolves: true, realpathInsideCanonicalTree: true, hostCandidateCount: 1, ok: true });
  });
});

describe("hostSkillRoots / hostSkillCandidateRealpaths", () => {
  it("dedupes codex's two roots onto one realpath when one is an alias link", () => {
    plantCanonical();
    mkdirSync(join(home, ".codex", "skills"), { recursive: true });
    symlinkSync(join(canonicalRoot, SLUG), join(home, ".codex", "skills", SLUG));
    expect(hostSkillCandidateRealpaths(hostSkillRoots(home, "codex"), SLUG)).toEqual([
      join(canonicalRoot, SLUG, "SKILL.md")
    ]);
  });

  it("reads hermes external_dirs from config.yaml without writing it", () => {
    const external = join(home, ".serai", "materialized", "hermes", "skills");
    const config = join(home, ".hermes", "config.yaml");
    mkdirSync(join(home, ".hermes"), { recursive: true });
    const original = `skills:\n  write_approval: true\n  external_dirs:\n    - ${JSON.stringify(external)}\n`;
    writeFileSync(config, original, "utf8");
    expect(hostSkillRoots(home, "hermes")).toEqual([join(home, ".hermes", "skills"), external]);
    expect(projectionPathForSurface(home, "hermes", SLUG)!.startsWith(external)).toBe(true);
    expect(hostSkillRoots(home, "flowly")).toEqual([]);
  });

  it("falls back to hermes' own root when no config exists", () => {
    expect(hostSkillRoots(home, "hermes")).toEqual([join(home, ".hermes", "skills")]);
  });
});

describe("probe mode is a verdict, not an executed fallback", () => {
  it("reports mode:copy without writing any copy — nothing in-tree implements the flip (N11)", () => {
    const canonical = plantCanonical();
    const external = join(home, ".serai", "materialized", "hermes", "skills");
    mkdirSync(external, { recursive: true });
    symlinkSync(canonical, join(external, SLUG));
    mkdirSync(join(home, ".hermes", "skills", SLUG), { recursive: true });
    writeFileSync(join(home, ".hermes", "skills", SLUG, "SKILL.md"), BODY, "utf8");
    writeFileSync(join(home, ".hermes", "config.yaml"),
      `skills:\n  external_dirs:\n    - ${JSON.stringify(external)}\n`, "utf8");

    const before = readdirSync(join(home, ".hermes", "skills", SLUG)).sort();
    const probe = probeSkillProjection({
      homeDir: home, surface: "hermes", slug: SLUG,
      canonicalRoots: canonicalSkillRoots(home), now: "2026-09-12T12:00:00.000Z",
      projectionPath: join(external, SLUG)
    });
    expect(probe).toMatchObject({ ok: false, mode: "copy", hostCandidateCount: 2 });
    // The verdict is recorded; no copy and no marker is written by anything in the tree.
    expect(readdirSync(join(home, ".hermes", "skills", SLUG)).sort()).toEqual(before);
    expect(readdirSync(join(external, SLUG)).sort()).toEqual(["SKILL.md"]);
  });
});
