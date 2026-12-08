import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative, sep, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ALL_SKILLS,
  checkFleetLaneClaimPath,
  nestedSubSkills,
  OPERATOR_POLICY_SKILLS,
  ROUTER_SKILL,
  skillInstallRelativeDir,
  subSkillRouterLink,
  TOP_LEVEL_INSTALL_SKILLS
} from "@serai/core";
import {
  applyOnboardPlan,
  assertSkillArtifactRelPath,
  defaultRepoRoot,
  hasSymlinkWithinRoot,
  loadAllSkillPackages,
  planConnect,
  planOnboard,
  planSkillCopy,
  readSkillLayout,
  resolveSkillLayout,
  skillLayoutStatePath,
  skillPackageInstallDir,
  skillsRootForSurface,
  summarizeOnboardPlan,
  skillArtifactRelPath,
  writeSkillLayout
} from "../src/onboard.js";

// SKR-9 / P1.5. `flat` is today's install and must not move; `nested` is the opt-in layout that
// keeps only the top-level four visible to the harness and parks the domain sub-skills under the
// router, where they no longer compete for the description budget.
const repoRoot = defaultRepoRoot();
// Operator-policy skills are private-repo content: the public export ships without them and the
// nested install then skips them. Each assertion below follows whether this checkout carries one.
const operatorPolicyPresent = (slug: string): boolean => existsSync(join(repoRoot, ".agents", "skills", slug, "SKILL.md"));

let homeDir: string;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-09T00:00:00.000Z"));
  homeDir = mkdtempSync(join(tmpdir(), "serai-skill-layout-"));
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(homeDir, { recursive: true, force: true });
});

const claudeSkillsRoot = (home: string) => skillsRootForSurface(home, "claude-code")!;

function installedRelDirs(home: string): string[] {
  const root = claudeSkillsRoot(home);
  const plan = planOnboard({ surface: "claude-code", homeDir: home, repoRoot });
  return [...new Set(plan.steps.map((step) => relative(root, dirname(step.path)).split(sep).join("/")))];
}

describe("skill layout state", () => {
  describe("readSkillLayout", () => {
    it("defaults to flat when nothing is persisted", () => {
      expect(readSkillLayout(homeDir)).toBe("flat");
      expect(existsSync(skillLayoutStatePath(homeDir))).toBe(false);
    });

    it("round-trips an explicit choice", () => {
      const path = writeSkillLayout(homeDir, "nested");
      expect(path).toBe(skillLayoutStatePath(homeDir));
      expect(readSkillLayout(homeDir)).toBe("nested");
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ layout: "nested" });
    });

    it.each([
      ["malformed json", "{not json"],
      ["an unknown layout value", JSON.stringify({ layout: "deep" })],
      ["a non-object payload", JSON.stringify("nested")],
      ["a null payload", "null"],
      ["an empty file", ""],
      ["a missing layout key", JSON.stringify({ shape: "nested" })]
    ])("falls back to flat on %s rather than shaping the home unpredictably", (_label, content) => {
      const path = skillLayoutStatePath(homeDir);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content, "utf8");
      expect(readSkillLayout(homeDir)).toBe("flat");
    });
  });

  describe("resolveSkillLayout", () => {
    it("prefers the explicit request over the persisted value", () => {
      writeSkillLayout(homeDir, "nested");
      expect(resolveSkillLayout(homeDir, "flat")).toBe("flat");
    });

    it("falls back to the persisted value when nothing is requested", () => {
      writeSkillLayout(homeDir, "nested");
      expect(resolveSkillLayout(homeDir)).toBe("nested");
      expect(resolveSkillLayout(homeDir, undefined)).toBe("nested");
    });
  });

  describe("skillPackageInstallDir", () => {
    it("resolves flat slugs directly under the surface skills root", () => {
      expect(skillPackageInstallDir(homeDir, "claude-code", "serai-memory", "flat"))
        .toBe(join(claudeSkillsRoot(homeDir), "serai-memory"));
    });

    it("resolves nested sub-skills under the router's references dir", () => {
      expect(skillPackageInstallDir(homeDir, "claude-code", "serai-memory", "nested"))
        .toBe(join(claudeSkillsRoot(homeDir), ROUTER_SKILL, "references", "skills", "serai-memory"));
    });

    it("keeps the top-level four at the root under nested", () => {
      for (const slug of TOP_LEVEL_INSTALL_SKILLS) {
        expect(skillPackageInstallDir(homeDir, "claude-code", slug, "nested"))
          .toBe(join(claudeSkillsRoot(homeDir), slug));
      }
    });

    it("has no install directory for the mcp surface", () => {
      expect(skillPackageInstallDir(homeDir, "mcp", ROUTER_SKILL, "nested")).toBeUndefined();
    });
  });
});

// #662. A relPath is a stored/wire value: content keys, manifest ids and layout comparisons are
// built from it, so it is `/`-separated on every host and can never name anything outside its package.
describe("skillArtifactRelPath", () => {
  it.each([
    ["a nested support file", "C:\\repo\\.agents\\skills\\serai-memory\\agents\\openai.yaml", "agents/openai.yaml"],
    ["a deeper reference", "C:\\repo\\.agents\\skills\\serai-memory\\references\\nested\\guide.md", "references/nested/guide.md"],
    ["the entrypoint", "C:\\repo\\.agents\\skills\\serai-memory\\SKILL.md", "SKILL.md"]
  ])("renders %s with POSIX separators under Windows path semantics", (_label, file, expected) => {
    expect(skillArtifactRelPath("C:\\repo\\.agents\\skills\\serai-memory", file, win32)).toBe(expected);
  });

  it("is the identity on POSIX for an ordinary nested file", () => {
    expect(skillArtifactRelPath("/repo/.agents/skills/serai-memory", "/repo/.agents/skills/serai-memory/agents/openai.yaml", posix))
      .toBe("agents/openai.yaml");
  });

  it.each([
    ["a file on another drive", "D:\\elsewhere\\SKILL.md"],
    ["a sibling package", "C:\\repo\\.agents\\skills\\serai-goals\\SKILL.md"],
    ["the package root itself", "C:\\repo\\.agents\\skills\\serai-memory"]
  ])("refuses %s under Windows path semantics", (_label, file) => {
    expect(() => skillArtifactRelPath("C:\\repo\\.agents\\skills\\serai-memory", file, win32))
      .toThrow(/^Skill artifact path is not a portable package-relative path: /);
  });

  it("refuses a POSIX file whose name contains a backslash instead of rewriting it into another path", () => {
    expect(() => skillArtifactRelPath("/repo/skill", "/repo/skill/agents\\openai.yaml", posix))
      .toThrow(/^Skill artifact path is not a portable package-relative path: "agents\\\\openai\.yaml"$/);
  });

  it("refuses a POSIX path outside the package", () => {
    expect(() => skillArtifactRelPath("/repo/skill", "/repo/other/SKILL.md", posix))
      .toThrow(/^Skill artifact path is not a portable package-relative path: "\.\.\/other\/SKILL\.md"$/);
  });
});

describe("skillArtifactRelPath (names Windows reads as another object)", () => {
  it.each([
    ["a trailing dot", "notes.md."],
    ["a trailing space", "notes.md "],
    ["a stream suffix", "notes.md:stream"],
    ["a device name", "NUL"],
    ["a device name with an extension", "aux.md"]
  ])("refuses a file whose name has %s under the POSIX grammar", (_label, name) => {
    expect(() => skillArtifactRelPath("/repo/skill", `/repo/skill/references/${name}`, posix))
      .toThrow(/^Skill artifact path is not a portable package-relative path: /);
  });

  it.each([
    ["a trailing dot", "notes.md."],
    ["a trailing space", "notes.md "],
    ["a stream suffix", "notes.md:stream"],
    ["a device name", "NUL"],
    ["a device name with an extension", "aux.md"]
  ])("refuses a file whose name has %s under the Windows grammar", (_label, name) => {
    expect(() => skillArtifactRelPath("C:\\repo\\skill", `C:\\repo\\skill\\references\\${name}`, win32))
      .toThrow(/^Skill artifact path is not a portable package-relative path: /);
  });

  it.each([
    ["a directory with a trailing dot", "references./notes.md"],
    ["a directory named after a device", "con/notes.md"]
  ])("refuses %s under either grammar", (_label, tail) => {
    expect(() => skillArtifactRelPath("/repo/skill", `/repo/skill/${tail}`, posix))
      .toThrow(/^Skill artifact path is not a portable package-relative path: /);
    expect(() => skillArtifactRelPath("C:\\repo\\skill", `C:\\repo\\skill\\${tail.replace("/", "\\")}`, win32))
      .toThrow(/^Skill artifact path is not a portable package-relative path: /);
  });

  it("still returns an ordinary nested name under either grammar", () => {
    expect(skillArtifactRelPath("/repo/skill", "/repo/skill/references/console.log", posix)).toBe("references/console.log");
    expect(skillArtifactRelPath("C:\\repo\\skill", "C:\\repo\\skill\\references\\COM10.md", win32)).toBe("references/COM10.md");
  });
});

describe("assertSkillArtifactRelPath", () => {
  it.each([
    "SKILL.md",
    "agents/openai.yaml",
    "references/a.b/..guide.md",
    "references/.hidden/notes.md",
    "references/two words/a b.md",
    "references/ leading-space.md",
    "references/console.log",
    "references/nul-data/today.nul",
    "references/COM10/lpt12.txt",
    "references/conin/aux_.md",
    "references/$notes$.md"
  ])(
    "accepts %s unchanged",
    (relPath) => { expect(assertSkillArtifactRelPath(relPath)).toBe(relPath); }
  );

  // Each of these is a legal POSIX name that Windows reads as a different object: the relPath is
  // written on every host, so it is refused on every host.
  it.each([
    ["a file name ending in a dot", "references/notes.md."],
    ["a file name ending in a space", "references/notes.md "],
    ["a directory name ending in a dot", "references./notes.md"],
    ["a directory name ending in a space", "references /notes.md"],
    ["a run of three dots", "references/.../notes.md"],
    ["a dot-dot followed by a space", "references/.. /notes.md"],
    ["a single space segment", "references/ /notes.md"],
    ["a stream suffix on a file", "references/notes.md:stream"],
    ["a stream suffix with a type", "SKILL.md::$DATA"],
    ["a stream suffix on a directory", "references:stream/notes.md"],
    ["a colon after a one-letter directory", "references/C:notes.md"],
    ["a leading colon", "references/:notes.md"],
    ["NUL", "references/NUL"],
    ["nul in lower case with an extension", "nul.md"],
    ["NUL with two extensions", "references/nul.tar.gz"],
    ["NUL with a space before the extension", "references/nul .md"],
    ["CON as a directory", "con/SKILL.md"],
    ["PRN in mixed case with an extension", "references/Prn.txt"],
    ["AUX with an extension", "agents/aux.yaml"],
    ["COM1", "references/COM1"],
    ["COM9 with an extension", "references/com9.log"],
    ["COM with a superscript digit", "references/COM\u00b2.md"],
    ["LPT1 with an extension", "references/lpt1.md"],
    ["LPT with a superscript digit", "references/LPT\u00b9"],
    ["CONIN$", "references/CONIN$"],
    ["CONOUT$ with an extension", "references/conout$.md"]
  ])("refuses %s", (_label, relPath) => {
    expect(() => assertSkillArtifactRelPath(relPath))
      .toThrow(/^Skill artifact path is not a portable package-relative path: /);
  });

  it("quotes the refused path exactly, trailing space included", () => {
    expect(() => assertSkillArtifactRelPath("references/notes.md "))
      .toThrow(/^Skill artifact path is not a portable package-relative path: "references\/notes\.md "$/);
  });

  // The lane-claim reader in core carries its own copy of the device-name rule; one table holds
  // this copy to it, so a name is a device for both or for neither.
  it.each([
    ["nul", true], ["NUL", true], ["Nul.txt", true], ["nul.tar.gz", true], ["nul .txt", true], ["nul  .txt", true],
    ["con", true], ["CON.ts", true], ["prn", true], ["PRN.pdf", true], ["aux", true], ["AUX.env", true],
    ["com0", true], ["COM1", true], ["com9.log", true], ["COM\u00b9", true], ["com\u00b2.txt", true], ["COM\u00b3", true],
    ["lpt0", true], ["LPT1", true], ["lpt9.md", true], ["LPT\u00b9", true], ["lpt\u00b2", true], ["lpt\u00b3.txt", true],
    ["conin$", true], ["CONIN$.txt", true], ["conout$", true], ["CONOUT$.log", true],
    ["null", false], ["nul-data.txt", false], ["nul_", false], ["today.nul", false], [".nul", false], [" nul", false],
    ["console.log", false], ["cons", false], ["printer", false], ["auxiliary.ts", false],
    ["com", false], ["com.txt", false], ["COM10", false], ["com1x", false], ["comA", false],
    ["lpt", false], ["LPT10.txt", false], ["lpt1x", false],
    ["conin", false], ["conout", false], ["conin$x", false], ["$conin$", false], ["CONERR$", false]
  ])("agrees with the lane-claim reader that %j is a device name: %s", (name, isDevice) => {
    const relPath = `references/${name}`;
    const claim = checkFleetLaneClaimPath({
      filePath: `C:\\pkg\\references\\${name}`,
      laneClaims: ["references/**"],
      cwd: "C:\\pkg",
      platform: "win32"
    });
    expect(claim.allowed).toBe(!isDevice);
    if (isDevice) {
      expect(() => assertSkillArtifactRelPath(relPath)).toThrow(/^Skill artifact path is not a portable package-relative path: /);
    } else {
      expect(assertSkillArtifactRelPath(relPath)).toBe(relPath);
    }
  });

  it.each([
    ["an empty path", ""],
    ["a backslash separator", "agents\\openai.yaml"],
    ["a backslash traversal", "..\\..\\outside.md"],
    ["a parent segment", "../outside.md"],
    ["an interior parent segment", "references/../../outside.md"],
    ["a current-directory segment", "./SKILL.md"],
    ["an absolute POSIX path", "/etc/passwd"],
    ["a drive-letter path", "C:/Windows/system.ini"],
    ["a drive-relative path", "C:outside.md"],
    ["a doubled separator", "agents//openai.yaml"],
    ["a trailing separator", "agents/"],
    ["a NUL byte", "SKILL.md\0.txt"]
  ])("refuses %s", (_label, relPath) => {
    expect(() => assertSkillArtifactRelPath(relPath))
      .toThrow(/^Skill artifact path is not a portable package-relative path: /);
  });
});

describe("planSkillCopy (relPath boundary)", () => {
  it("joins a POSIX relPath into a native target path", () => {
    const targetDir = join(homeDir, "skills", "pkg");
    const steps = planSkillCopy(targetDir, [{ relPath: "agents/openai.yaml", content: "metadata" }], false, undefined, join(homeDir, "skills"));
    expect(steps.map((step) => [step.action, step.path])).toEqual([["write", join(targetDir, "agents", "openai.yaml")]]);
  });

  // Before the guard, a `..` relPath that stayed inside the wider symlink root planned a write
  // into a SIBLING package: the symlink check only bounds the skills root, not the artifact root.
  it.each([
    ["a parent segment into a sibling package", "../other/SKILL.md"],
    ["a backslash traversal", "..\\other\\SKILL.md"],
    ["a drive-letter path", "C:/other/SKILL.md"],
    ["an absolute path", "/other/SKILL.md"],
    ["a trailing dot that Windows strips onto another file", "SKILL.md."],
    ["a stream suffix", "SKILL.md:hidden"],
    ["a device name", "references/nul.md"]
  ])("refuses %s rather than planning a write outside the package", (_label, relPath) => {
    const skillsRoot = join(homeDir, "skills");
    expect(() => planSkillCopy(join(skillsRoot, "pkg"), [{ relPath, content: "x" }], true, undefined, skillsRoot))
      .toThrow(/^Skill artifact path is not a portable package-relative path: /);
    expect(existsSync(join(skillsRoot, "other"))).toBe(false);
  });
});

// #662 follow-up. The guard answers "may a managed write go here": outside the root is a refusal.
// Under Windows path semantics `relative()` across drives or shares is an absolute path, which
// starts with neither `..` nor `/`; before the `isAbsolute` check that spelling fell through to a
// climb that could never meet the boundary.
describe("hasSymlinkWithinRoot", () => {
  it.each([
    ["another drive", "D:\\skills\\pkg\\SKILL.md", "C:\\home\\skills"],
    ["another drive with the same tail", "D:\\home\\skills\\pkg\\SKILL.md", "C:\\home\\skills"],
    ["a UNC share", "\\\\server\\share\\skills\\pkg\\SKILL.md", "C:\\home\\skills"],
    ["a drive path against a UNC root", "C:\\home\\skills\\pkg\\SKILL.md", "\\\\server\\share\\skills"],
    ["a parent of the root", "C:\\home\\other\\SKILL.md", "C:\\home\\skills"],
    // relative() equates the two spellings, string comparison does not: refused, never looped on.
    ["the root in another letter case", "c:\\HOME\\Skills\\pkg\\SKILL.md", "C:\\home\\skills"]
  ])("refuses a path outside the root under Windows path semantics (%s)", (_label, path, root) => {
    expect(hasSymlinkWithinRoot(path, root, win32)).toBe(true);
  });

  it("accepts a link-free path inside the root, and the root itself, under Windows path semantics", () => {
    expect(hasSymlinkWithinRoot("C:\\home\\skills\\pkg\\agents\\openai.yaml", "C:\\home\\skills", win32)).toBe(false);
    expect(hasSymlinkWithinRoot("C:\\home\\skills", "C:\\home\\skills", win32)).toBe(false);
  });

  it("keeps the native answers: inside is clear, outside and a linked component are refused", () => {
    const root = join(homeDir, "skills");
    mkdirSync(join(root, "pkg"), { recursive: true });
    mkdirSync(join(homeDir, "elsewhere"));
    expect(hasSymlinkWithinRoot(join(root, "pkg", "SKILL.md"), root)).toBe(false);
    expect(hasSymlinkWithinRoot(join(root, "not-created", "deep", "SKILL.md"), root)).toBe(false);
    expect(hasSymlinkWithinRoot(root, root)).toBe(false);
    expect(hasSymlinkWithinRoot(join(homeDir, "elsewhere", "SKILL.md"), root)).toBe(true);
    expect(hasSymlinkWithinRoot(join(root, "..", "elsewhere", "SKILL.md"), root)).toBe(true);
    expect(hasSymlinkWithinRoot(homeDir, root)).toBe(true);
    // "junction" needs no privilege on Windows and is ignored elsewhere (a plain directory symlink).
    symlinkSync(join(homeDir, "elsewhere"), join(root, "linked"), "junction");
    expect(hasSymlinkWithinRoot(join(root, "linked", "SKILL.md"), root)).toBe(true);
    expect(hasSymlinkWithinRoot(join(root, "linked"), root)).toBe(true);
  });
});

describe("loadAllSkillPackages", () => {
  it("emits only portable POSIX relPaths, including nested support files", () => {
    const relPaths = [...loadAllSkillPackages(repoRoot, "flat"), ...loadAllSkillPackages(repoRoot, "nested")]
      .flatMap((pkg) => pkg.files.map((file) => file.relPath));
    expect(relPaths.some((relPath) => relPath.includes("/"))).toBe(true);
    for (const relPath of relPaths) expect(assertSkillArtifactRelPath(relPath)).toBe(relPath);
  });

  it("is unchanged under flat: every ALL_SKILLS slug, installed at its own name", () => {
    const packages = loadAllSkillPackages(repoRoot, "flat");
    expect(packages.map((pkg) => pkg.slug)).toEqual([...ALL_SKILLS]);
    for (const pkg of packages) {
      expect(pkg.installDir).toBe(pkg.slug);
      expect(pkg.files.some((file) => file.relPath === "SKILL.md")).toBe(true);
    }
  });

  it("defaults to flat when no layout is passed", () => {
    expect(loadAllSkillPackages(repoRoot).map((pkg) => pkg.installDir))
      .toEqual(loadAllSkillPackages(repoRoot, "flat").map((pkg) => pkg.installDir));
  });

  it("adds the operator-policy skill and nests the domain sub-skills under nested", () => {
    const packages = loadAllSkillPackages(repoRoot, "nested");
    const bySlug = new Map(packages.map((pkg) => [pkg.slug, pkg]));
    for (const slug of OPERATOR_POLICY_SKILLS) expect(bySlug.has(slug)).toBe(operatorPolicyPresent(slug));
    for (const slug of TOP_LEVEL_INSTALL_SKILLS) {
      if ((OPERATOR_POLICY_SKILLS as readonly string[]).includes(slug) && !operatorPolicyPresent(slug)) continue;
      expect(bySlug.get(slug)?.installDir).toBe(slug);
    }
    for (const slug of nestedSubSkills()) {
      expect(bySlug.get(slug)?.installDir).toBe(skillInstallRelativeDir(slug, "nested"));
    }
  });

  it("rewrites the router's sub-skill links so nested installs still resolve", () => {
    const flatRouter = loadAllSkillPackages(repoRoot, "flat")
      .find((pkg) => pkg.slug === ROUTER_SKILL)!
      .files.find((file) => file.relPath === "SKILL.md")!.content;
    const nestedRouter = loadAllSkillPackages(repoRoot, "nested")
      .find((pkg) => pkg.slug === ROUTER_SKILL)!
      .files.find((file) => file.relPath === "SKILL.md")!.content;

    const linked = nestedSubSkills().filter((slug) => flatRouter.includes(`../${slug}/SKILL.md`));
    expect(linked.length, "router links no domain sub-skills — the table shape changed").toBeGreaterThan(0);
    for (const slug of linked) {
      expect(nestedRouter).toContain(subSkillRouterLink(slug, "nested"));
      expect(nestedRouter).not.toContain(`../${slug}/SKILL.md`);
    }
  });

  it("leaves top-level links alone — codex-fleet and the closeout skill stay siblings", () => {
    const nestedRouter = loadAllSkillPackages(repoRoot, "nested")
      .find((pkg) => pkg.slug === ROUTER_SKILL)!
      .files.find((file) => file.relPath === "SKILL.md")!.content;
    expect(nestedRouter).toContain("../serai-codex-fleet/SKILL.md");
    expect(nestedRouter).not.toContain("references/skills/serai-codex-fleet/SKILL.md");
  });

  it("relocates cross-package entrypoint links to actual installed files and preserves support bytes", () => {
    const flat = loadAllSkillPackages(repoRoot, "flat");
    const nested = loadAllSkillPackages(repoRoot, "nested");
    const destinations = new Set(nested.map((pkg) => `${pkg.installDir}/SKILL.md`));
    for (const pkg of nested) {
      for (const file of pkg.files) {
        if (file.relPath !== "SKILL.md") {
          const source = flat.find((entry) => entry.slug === pkg.slug)?.files.find((entry) => entry.relPath === file.relPath);
          if (source) expect(file.content).toBe(source.content);
          continue;
        }
        for (const match of file.content.matchAll(/\]\(([^)]+\/SKILL\.md)\)/g)) {
          const link = match[1]!;
          if (link.startsWith("http") || link.startsWith("/")) continue;
          expect(destinations.has(posix.normalize(posix.join(pkg.installDir, link))), `${pkg.slug}: ${link}`).toBe(true);
        }
      }
    }
    const memory = nested.find((pkg) => pkg.slug === "serai-memory")!.files.find((file) => file.relPath === "SKILL.md")!.content;
    expect(memory).toContain("../../../../serai-skill-forge/SKILL.md");
    expect(memory).toContain("../serai-documents/SKILL.md");
  });

  it("skips an absent operator-policy skill under nested, as the public export ships it", () => {
    const publicRepo = mkdtempSync(join(tmpdir(), "serai-public-skills-"));
    try {
      for (const slug of ALL_SKILLS) {
        cpSync(join(repoRoot, ".agents", "skills", slug), join(publicRepo, ".agents", "skills", slug), { recursive: true });
      }
      const nested = loadAllSkillPackages(publicRepo, "nested");
      expect(nested.map((pkg) => pkg.slug)).toEqual([...ALL_SKILLS]);
      expect(loadAllSkillPackages(publicRepo, "flat").map((pkg) => pkg.slug)).toEqual([...ALL_SKILLS]);
      // A product skill is never optional: removing one still fails the load.
      rmSync(join(publicRepo, ".agents", "skills", "serai-memory"), { recursive: true, force: true });
      expect(() => loadAllSkillPackages(publicRepo, "nested")).toThrowError(/Sub-skill source not found/);
    } finally {
      rmSync(publicRepo, { recursive: true, force: true });
    }
  });

  it("fails loudly when a manifest slug has no source directory", () => {
    const emptyRepo = mkdtempSync(join(tmpdir(), "serai-empty-repo-"));
    try {
      expect(() => loadAllSkillPackages(emptyRepo, "flat")).toThrowError(/Skill source not found/);
    } finally {
      rmSync(emptyRepo, { recursive: true, force: true });
    }
  });
});

describe("planOnboard (layout)", () => {
  it("plans today's flat install when nothing is persisted", () => {
    const dirs = installedRelDirs(homeDir);
    for (const slug of ALL_SKILLS) expect(dirs).toContain(slug);
    expect(dirs.some((dir) => dir.includes("references/skills"))).toBe(false);
  });

  it("follows the persisted layout without the caller threading an option", () => {
    writeSkillLayout(homeDir, "nested");
    const dirs = installedRelDirs(homeDir);
    expect(dirs).toContain(ROUTER_SKILL);
    expect(dirs).toContain(`${ROUTER_SKILL}/references/skills/serai-memory`);
    expect(dirs).not.toContain("serai-memory");
  });

  it("an explicit option overrides the persisted layout for that run", () => {
    writeSkillLayout(homeDir, "nested");
    const plan = planOnboard({ surface: "claude-code", homeDir, repoRoot, skillLayout: "flat" });
    const root = claudeSkillsRoot(homeDir);
    expect(plan.steps.some((step) => step.path === join(root, "serai-memory", "SKILL.md"))).toBe(true);
  });

  it("plans exactly four top-level directories under nested", () => {
    writeSkillLayout(homeDir, "nested");
    const topLevel = installedRelDirs(homeDir).filter((dir) => !dir.includes("/"));
    // The public export carries no operator-policy skill, so it plans the other three.
    const expected = TOP_LEVEL_INSTALL_SKILLS.filter((slug) =>
      !(OPERATOR_POLICY_SKILLS as readonly string[]).includes(slug) || operatorPolicyPresent(slug));
    expect([...topLevel].sort()).toEqual([...expected].sort());
  });

  it("emits no removal steps on a fresh nested install", () => {
    writeSkillLayout(homeDir, "nested");
    const plan = planOnboard({ surface: "claude-code", homeDir, repoRoot });
    expect(plan.steps.filter((step) => step.action === "remove")).toHaveLength(0);
  });

  it("plans nothing on disk for the mcp surface under either layout", () => {
    for (const layout of ["flat", "nested"] as const) {
      expect(planOnboard({ surface: "mcp", homeDir, repoRoot, skillLayout: layout }).steps).toHaveLength(0);
    }
  });

  it.each(["codex", "hermes", "flowly"] as const)("nests %s the same way it nests claude-code", (surface) => {
    const plan = planOnboard({ surface, homeDir, repoRoot, skillLayout: "nested" });
    const root = skillsRootForSurface(homeDir, surface)!;
    expect(plan.steps.some((step) => step.path === join(root, ROUTER_SKILL, "references", "skills", "serai-memory", "SKILL.md"))).toBe(true);
    expect(plan.steps.some((step) => step.path === join(root, "serai-memory", "SKILL.md"))).toBe(false);
  });
});

describe("upgrade from a flat install", () => {
  function installFlat(home: string): void {
    applyOnboardPlan(planOnboard({ surface: "claude-code", homeDir: home, repoRoot, force: true, skillLayout: "flat" }));
  }

  it("removes the byte-identical flat copies the nested install supersedes", () => {
    installFlat(homeDir);
    const root = claudeSkillsRoot(homeDir);
    const legacy = join(root, "serai-memory", "SKILL.md");
    expect(existsSync(legacy)).toBe(true);

    const plan = planOnboard({ surface: "claude-code", homeDir, repoRoot, skillLayout: "nested" });
    const removals = plan.steps.filter((step) => step.action === "remove").map((step) => step.path);
    expect(removals).toContain(legacy);
    expect(removals.every((path) => !path.includes(join(ROUTER_SKILL, "references")))).toBe(true);

    const result = applyOnboardPlan(plan);
    expect(result.removed).toContain(legacy);
    expect(existsSync(legacy)).toBe(false);
    expect(existsSync(join(root, "serai-memory"))).toBe(false);
    expect(existsSync(join(root, ROUTER_SKILL, "references", "skills", "serai-memory", "SKILL.md"))).toBe(true);
  });

  it("preserves a flat file edited after the removal plan was prepared", () => {
    installFlat(homeDir);
    const legacy = join(claudeSkillsRoot(homeDir), "serai-memory", "SKILL.md");
    const plan = planOnboard({ surface: "claude-code", homeDir, repoRoot, skillLayout: "nested" });
    expect(plan.steps.find((step) => step.path === legacy)?.action).toBe("remove");
    const edited = "---\nname: serai-memory\n---\noperator edit after plan\n";
    writeFileSync(legacy, edited, "utf8");
    const result = applyOnboardPlan(plan);
    expect(existsSync(legacy)).toBe(true);
    expect(readFileSync(legacy, "utf8")).toBe(edited);
    expect(result.errors).toContainEqual({ path: legacy, message: "Migration package changed after planning; preserving the entire package." });
    expect(result.removed).not.toContain(legacy);
  });

  it("preserves the flat file when its nested replacement cannot be installed", () => {
    installFlat(homeDir);
    const root = claudeSkillsRoot(homeDir);
    const legacy = join(root, "serai-memory", "SKILL.md");
    const original = readFileSync(legacy, "utf8");
    const plan = planOnboard({ surface: "claude-code", homeDir, repoRoot, skillLayout: "nested" });
    const replacementDir = join(root, ROUTER_SKILL, "references", "skills", "serai-memory");
    mkdirSync(dirname(replacementDir), { recursive: true });
    writeFileSync(replacementDir, "blocks the destination directory", "utf8");
    const result = applyOnboardPlan(plan);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(existsSync(legacy)).toBe(true);
    expect(readFileSync(legacy, "utf8")).toBe(original);
    expect(result.removed).not.toContain(legacy);
  });

  it("keeps the top-level four in place across the upgrade", () => {
    installFlat(homeDir);
    const root = claudeSkillsRoot(homeDir);
    applyOnboardPlan(planOnboard({ surface: "claude-code", homeDir, repoRoot, skillLayout: "nested" }));
    expect(existsSync(join(root, ROUTER_SKILL, "SKILL.md"))).toBe(true);
    expect(existsSync(join(root, "serai-skill-forge", "SKILL.md"))).toBe(true);
    expect(existsSync(join(root, "serai-codex-fleet", "SKILL.md"))).toBe(true);
    for (const slug of OPERATOR_POLICY_SKILLS) {
      expect(existsSync(join(root, slug, "SKILL.md"))).toBe(operatorPolicyPresent(slug));
    }
  });

  it("refuses to delete a locally-modified flat copy and reports it as a conflict", () => {
    installFlat(homeDir);
    const root = claudeSkillsRoot(homeDir);
    const edited = join(root, "serai-memory", "SKILL.md");
    writeFileSync(edited, "---\nname: serai-memory\n---\nlocal edit\n", "utf8");

    const plan = planOnboard({ surface: "claude-code", homeDir, repoRoot, skillLayout: "nested" });
    const step = plan.steps.find((item) => item.path === edited);
    expect(step?.action).toBe("skip-exists");
    expect(step?.reason).toMatch(/review it, then delete it by hand/);

    applyOnboardPlan(plan);
    expect(readFileSync(edited, "utf8")).toContain("local edit");
  });

  it("installs the rewritten router so nested links point at real files", () => {
    installFlat(homeDir);
    const root = claudeSkillsRoot(homeDir);
    applyOnboardPlan(planOnboard({ surface: "claude-code", homeDir, repoRoot, skillLayout: "nested" }));
    const router = readFileSync(join(root, ROUTER_SKILL, "SKILL.md"), "utf8");
    const links = [...router.matchAll(/references\/skills\/(serai-[a-z0-9-]+)\/SKILL\.md/g)].map((match) => match[1]!);
    expect(links.length, "installed router carries no nested links").toBeGreaterThan(0);
    for (const slug of new Set(links)) {
      expect(existsSync(join(root, ROUTER_SKILL, "references", "skills", slug, "SKILL.md")), `dangling router link: ${slug}`).toBe(true);
    }
  });

  it("overwrites the previous layout's router copy without --force", () => {
    installFlat(homeDir);
    const routerPath = join(claudeSkillsRoot(homeDir), ROUTER_SKILL, "SKILL.md");
    const plan = planOnboard({ surface: "claude-code", homeDir, repoRoot, skillLayout: "nested" });
    const step = plan.steps.find((item) => item.path === routerPath);
    expect(step?.action).toBe("write");
    expect(step?.reason).toBe("hub-owned copy from the previous skill layout");
  });

  it("still refuses to overwrite a router the operator edited", () => {
    installFlat(homeDir);
    const routerPath = join(claudeSkillsRoot(homeDir), ROUTER_SKILL, "SKILL.md");
    writeFileSync(routerPath, "---\nname: serai-agent-bootstrap\n---\nhand edited\n", "utf8");
    const plan = planOnboard({ surface: "claude-code", homeDir, repoRoot, skillLayout: "nested" });
    expect(plan.steps.find((item) => item.path === routerPath)?.action).toBe("skip-exists");
    applyOnboardPlan(plan);
    expect(readFileSync(routerPath, "utf8")).toContain("hand edited");
  });

  it("is idempotent: a second nested apply removes nothing and writes nothing", () => {
    installFlat(homeDir);
    applyOnboardPlan(planOnboard({ surface: "claude-code", homeDir, repoRoot, skillLayout: "nested" }));
    const second = summarizeOnboardPlan(planOnboard({ surface: "claude-code", homeDir, repoRoot, skillLayout: "nested" }));
    expect(second.willWrite).toBe(0);
    expect(second.willRemove).toBe(0);
    expect(second.conflicts).toBe(0);
    expect(second.willSkip).toBeGreaterThan(0);
  });
});

describe("summarizeOnboardPlan", () => {
  it("counts removals separately from conflicts", () => {
    applyOnboardPlan(planOnboard({ surface: "claude-code", homeDir, repoRoot, force: true, skillLayout: "flat" }));
    const summary = summarizeOnboardPlan(planOnboard({ surface: "claude-code", homeDir, repoRoot, skillLayout: "nested" }));
    expect(summary.willRemove).toBeGreaterThan(0);
    expect(summary.conflicts).toBe(0);
    expect(summary.files.some((file) => file.action === "remove")).toBe(true);
  });

  it("reports zero removals for a flat plan", () => {
    expect(summarizeOnboardPlan(planOnboard({ surface: "claude-code", homeDir, repoRoot })).willRemove).toBe(0);
  });
});

describe("planConnect", () => {
  it("surfaces the layout it will install and where sub-skills land", () => {
    const flat = planConnect({ homeDir, repoRoot, surfaces: "claude-code" });
    expect(flat.skillLayout).toBe("flat");
    expect(flat.subSkillInstallPath).toBe("<slug>");

    const nested = planConnect({ homeDir, repoRoot, surfaces: "claude-code", skillLayout: "nested" });
    expect(nested.skillLayout).toBe("nested");
    expect(nested.subSkillInstallPath).toBe(`${ROUTER_SKILL}/references/skills/<slug>`);
  });

  it("threads the layout into every surface plan", () => {
    const plan = planConnect({ homeDir, repoRoot, surfaces: "claude-code,codex", skillLayout: "nested" });
    expect(plan.surfacePlans).toHaveLength(2);
    for (const surfacePlan of plan.surfacePlans) {
      expect(surfacePlan.files.some((file) => file.path.includes(join(ROUTER_SKILL, "references", "skills")))).toBe(true);
    }
  });

  it("reuses the persisted layout when the caller asks for none", () => {
    writeSkillLayout(homeDir, "nested");
    expect(planConnect({ homeDir, repoRoot, surfaces: "claude-code" }).skillLayout).toBe("nested");
  });
});
