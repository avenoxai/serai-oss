import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  ALL_SKILLS,
  CLOSEOUT_SKILL,
  DEFAULT_SKILL_LAYOUT,
  EXPECTED_INSTALLED_SKILLS,
  EXPECTED_SUBSKILLS,
  isSkillLayout,
  isTopLevelInstallSkill,
  nestedSubSkills,
  OPERATOR_LOCAL_SKILLS_FILE,
  OPERATOR_POLICY_SKILLS,
  parseSkillLayout,
  ROUTER_SKILL,
  SKILL_LAYOUTS,
  skillInstallRelativeDir,
  skillsInstalledForLayout,
  SUBSKILL_INSTALL_RELATIVE_PATH,
  subSkillRouterLink,
  TOP_LEVEL_INSTALL_SKILLS,
  TRACKED_UNROUTED_SKILLS
} from "../src/skills-manifest.js";
import { exportedByPublicPolicy, presentOrUnexported, requireExportedPath } from "./helpers/public-export-absent.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
// The skill sources are private-repo content. Tests that read them skip, naming this path, where
// it is absent; wherever it exists they run with full force (a missing skill still fails).
const SKILLS_DIR = ".agents/skills";
const skillsRoot = join(repoRoot, SKILLS_DIR);
const operatorLocalSkillsPath = join(repoRoot, OPERATOR_LOCAL_SKILLS_FILE);
// Operator-local tooling skills a checkout may carry beyond the public list; absent means none.
const OPERATOR_LOCAL_SKILLS: readonly string[] = existsSync(operatorLocalSkillsPath)
  ? (JSON.parse(readFileSync(operatorLocalSkillsPath, "utf8")) as string[])
  : [];

// SKR-9 / P1.5. Two contracts live here:
//   1. the INSTALL SET — which skills a surface gets, and at what path, per layout;
//   2. the TRACKED-BUT-UNROUTED set — repo twins for skills the router deliberately never links,
//      which existed only in the operator's ~/.claude/skills before this change (no test, no
//      review surface, silent drift).
describe("skill install set (layout contract)", () => {
  describe("layout values", () => {
    it("defaults to flat so an existing install never re-shapes itself", () => {
      expect(DEFAULT_SKILL_LAYOUT).toBe("flat");
      expect(SKILL_LAYOUTS).toEqual(["flat", "nested"]);
    });

    it.each([
      ["flat", true],
      ["nested", true],
      ["FLAT", false],
      ["", false],
      ["deep", false],
      [undefined, false],
      [null, false],
      [3, false],
      [{ layout: "flat" }, false]
    ] as const)("isSkillLayout(%o) === %s", (value, expected) => {
      expect(isSkillLayout(value)).toBe(expected);
    });

    it.each([
      [undefined, "flat"],
      [null, "flat"],
      ["", "flat"],
      ["   ", "flat"],
      ["flat", "flat"],
      [" nested ", "nested"]
    ] as const)("parseSkillLayout(%o) === %s", (value, expected) => {
      expect(parseSkillLayout(value)).toBe(expected);
    });

    it("refuses an unknown layout by name instead of silently defaulting", () => {
      expect(() => parseSkillLayout("deep")).toThrowError(
        /^Unsupported skill layout "deep"\. Supported: flat, nested\.$/
      );
    });
  });

  describe("TOP_LEVEL_INSTALL_SKILLS", () => {
    // The whole point of P1.5: only four names may sit at the harness's top level, because the
    // description budget is what starves — 11 of 20 serai-* skills rendered name-only.
    it("is exactly the four mandatory-path skills, in install order", () => {
      expect(TOP_LEVEL_INSTALL_SKILLS).toEqual([
        "serai-agent-bootstrap",
        "serai-skill-forge",
        "serai-codex-fleet",
        "fable-orchestration"
      ]);
      expect(TOP_LEVEL_INSTALL_SKILLS).toContain(ROUTER_SKILL);
      expect(TOP_LEVEL_INSTALL_SKILLS).toContain(CLOSEOUT_SKILL);
      expect(new Set(TOP_LEVEL_INSTALL_SKILLS).size).toBe(TOP_LEVEL_INSTALL_SKILLS.length);
    });

    it("recognises its members and nothing else", () => {
      for (const slug of TOP_LEVEL_INSTALL_SKILLS) expect(isTopLevelInstallSkill(slug)).toBe(true);
      expect(isTopLevelInstallSkill("serai-memory")).toBe(false);
      expect(isTopLevelInstallSkill("")).toBe(false);
      expect(isTopLevelInstallSkill("serai-remote-codex")).toBe(false);
    });

    it("every top-level skill has a SKILL.md on disk", (context) => {
      requireExportedPath(context, SKILLS_DIR);
      for (const slug of TOP_LEVEL_INSTALL_SKILLS) {
        const path = join(skillsRoot, slug, "SKILL.md");
        // An operator-policy skill may be absent only where the public export leaves it out; the
        // router, closeout and codex-fleet skills must always be on disk.
        const present = (OPERATOR_POLICY_SKILLS as readonly string[]).includes(slug)
          ? presentOrUnexported(`${SKILLS_DIR}/${slug}/SKILL.md`)
          : existsSync(path);
        expect(present, `top-level install skill ${slug} has no source at ${path}`).toBe(true);
      }
    });
  });

  describe("nestedSubSkills", () => {
    it("is every installed skill that is NOT top-level, and covers the whole roster with it", () => {
      const nested = nestedSubSkills();
      expect(nested.length).toBeGreaterThan(0);
      for (const slug of nested) expect(isTopLevelInstallSkill(slug)).toBe(false);
      const rejoined = new Set([...nested, ...TOP_LEVEL_INSTALL_SKILLS]);
      for (const slug of ALL_SKILLS) expect(rejoined.has(slug)).toBe(true);
    });

    it("keeps the closeout and codex-fleet skills OUT of the nested set", () => {
      expect(nestedSubSkills()).not.toContain(CLOSEOUT_SKILL);
      expect(nestedSubSkills()).not.toContain("serai-codex-fleet");
      expect(nestedSubSkills()).not.toContain(ROUTER_SKILL);
    });

    it("moves the domain sub-skills, which is where the budget pressure comes from", () => {
      expect(nestedSubSkills()).toContain("serai-memory");
      expect(nestedSubSkills()).toContain("serai-omp-fleet");
      expect(nestedSubSkills().length).toBe(EXPECTED_INSTALLED_SKILLS.length - 2);
    });
  });

  describe("skillInstallRelativeDir", () => {
    it("is the bare slug for every installed skill under flat", () => {
      for (const slug of ALL_SKILLS) expect(skillInstallRelativeDir(slug, "flat")).toBe(slug);
    });

    it("defaults to flat when no layout is passed", () => {
      expect(skillInstallRelativeDir("serai-memory")).toBe("serai-memory");
    });

    it("keeps the top-level four at the root under nested", () => {
      for (const slug of TOP_LEVEL_INSTALL_SKILLS) {
        expect(skillInstallRelativeDir(slug, "nested")).toBe(slug);
      }
    });

    it("pushes every other installed skill under the router's references dir", () => {
      for (const slug of nestedSubSkills()) {
        expect(skillInstallRelativeDir(slug, "nested")).toBe(
          `${ROUTER_SKILL}/${SUBSKILL_INSTALL_RELATIVE_PATH}/${slug}`
        );
      }
    });

    it("uses POSIX separators so a caller can split it for join()", () => {
      expect(SUBSKILL_INSTALL_RELATIVE_PATH).toBe("references/skills");
      expect(skillInstallRelativeDir("serai-memory", "nested").split("/")).toEqual([
        ROUTER_SKILL,
        "references",
        "skills",
        "serai-memory"
      ]);
    });
  });

  describe("subSkillRouterLink", () => {
    // The router and the installer must derive the link from ONE place, or a layout flip leaves
    // the router pointing at a directory no install materialises.
    it("is a sibling link under flat", () => {
      expect(subSkillRouterLink("serai-memory", "flat")).toBe("../serai-memory/SKILL.md");
      expect(subSkillRouterLink("serai-memory")).toBe("../serai-memory/SKILL.md");
    });

    it("is a child-of-router link under nested", () => {
      expect(subSkillRouterLink("serai-memory", "nested")).toBe("references/skills/serai-memory/SKILL.md");
    });

    it("stays a sibling link for top-level skills even under nested", () => {
      expect(subSkillRouterLink("serai-codex-fleet", "nested")).toBe("../serai-codex-fleet/SKILL.md");
      expect(subSkillRouterLink(CLOSEOUT_SKILL, "nested")).toBe(`../${CLOSEOUT_SKILL}/SKILL.md`);
    });

    it("resolves to the same install directory the installer writes", () => {
      for (const layout of SKILL_LAYOUTS) {
        for (const slug of nestedSubSkills()) {
          const link = subSkillRouterLink(slug, layout);
          const installed = skillInstallRelativeDir(slug, layout);
          const routerRelative = layout === "flat"
            ? `../${installed}/SKILL.md`
            : `${installed.slice(`${ROUTER_SKILL}/`.length)}/SKILL.md`;
          expect(link).toBe(routerRelative);
        }
      }
    });
  });

  describe("skillsInstalledForLayout", () => {
    it("is byte-identical to ALL_SKILLS under flat — no behaviour change for existing installs", () => {
      expect(skillsInstalledForLayout("flat")).toEqual([...ALL_SKILLS]);
      expect(skillsInstalledForLayout()).toEqual([...ALL_SKILLS]);
    });

    it("adds the operator-policy skills under nested, once the roster is small enough to describe", () => {
      const nested = skillsInstalledForLayout("nested");
      for (const slug of ALL_SKILLS) expect(nested).toContain(slug);
      for (const slug of OPERATOR_POLICY_SKILLS) expect(nested).toContain(slug);
      expect(nested.length).toBe(ALL_SKILLS.length + OPERATOR_POLICY_SKILLS.length);
      expect(new Set(nested).size).toBe(nested.length);
    });

    it("puts exactly four skills at the surface's top level under nested", () => {
      const topLevel = skillsInstalledForLayout("nested").filter(
        (slug) => skillInstallRelativeDir(slug, "nested") === slug
      );
      expect(topLevel).toEqual([...TOP_LEVEL_INSTALL_SKILLS].sort((a, b) =>
        skillsInstalledForLayout("nested").indexOf(a) - skillsInstalledForLayout("nested").indexOf(b)
      ));
      expect(topLevel).toHaveLength(4);
    });
  });

  describe("tracked-but-unrouted skills", () => {
    const frontmatterName = (path: string): unknown => {
      const source = readFileSync(path, "utf8");
      const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
      expect(match, `${path} has no YAML frontmatter`).not.toBeNull();
      return (parseYaml(match![1]!) as { name?: unknown } | null)?.name;
    };

    it("names fable-orchestration as operator policy, never a hub domain", () => {
      expect(OPERATOR_POLICY_SKILLS).toEqual(["fable-orchestration"]);
      for (const slug of OPERATOR_POLICY_SKILLS) {
        expect(EXPECTED_SUBSKILLS).not.toContain(slug);
        expect(ALL_SKILLS).not.toContain(slug);
      }
    });

    it("tracks the five non-installed repo skills every checkout ships", () => {
      expect(TRACKED_UNROUTED_SKILLS).toEqual([
        "fable-orchestration",
        "serai-remote-codex",
        "serai-growth-cycle",
        "source-command-commit",
        "source-command-merge"
      ]);
    });

    it("declares operator-local skills as a list of slugs disjoint from every public list", () => {
      expect(Array.isArray(OPERATOR_LOCAL_SKILLS)).toBe(true);
      for (const slug of OPERATOR_LOCAL_SKILLS) {
        expect(typeof slug).toBe("string");
        expect(TRACKED_UNROUTED_SKILLS).not.toContain(slug);
        expect([ROUTER_SKILL, ...EXPECTED_INSTALLED_SKILLS]).not.toContain(slug);
      }
    });

    it("every tracked-unrouted skill exists on disk with matching frontmatter", (context) => {
      requireExportedPath(context, SKILLS_DIR);
      for (const slug of [...TRACKED_UNROUTED_SKILLS, ...OPERATOR_LOCAL_SKILLS]) {
        const path = join(skillsRoot, slug, "SKILL.md");
        // These are private-repo skills: absent is allowed only where the public export leaves
        // the skill out. Wherever the skill is on disk its frontmatter is checked in full.
        expect(presentOrUnexported(`${SKILLS_DIR}/${slug}/SKILL.md`), `tracked skill ${slug} has no source at ${path}`).toBe(true);
        if (!existsSync(path)) continue;
        expect(frontmatterName(path), `${slug}/SKILL.md frontmatter name mismatch`).toBe(slug);
      }
    });

    it("classifies every repo skill directory exactly once", (context) => {
      requireExportedPath(context, SKILLS_DIR);
      // Installed (router + EXPECTED_INSTALLED_SKILLS) vs tracked-unrouted. ROUTER_TABLE_PENDING_SUBSKILLS
      // is not a third bucket: skills-manifest.test.ts pins it as a subset of EXPECTED_SUBSKILLS.
      const classifications: readonly (readonly string[])[] = [
        [ROUTER_SKILL, ...EXPECTED_INSTALLED_SKILLS],
        TRACKED_UNROUTED_SKILLS,
        OPERATOR_LOCAL_SKILLS
      ];
      const repoSkills = readdirSync(skillsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && existsSync(join(skillsRoot, entry.name, "SKILL.md")))
        .map((entry) => entry.name);
      // Guard against a vacuous pass if skillsRoot ever stops resolving to the real directory.
      expect(repoSkills).toContain(ROUTER_SKILL);

      const misclassified = repoSkills.flatMap((slug) => {
        const count = classifications.filter((classification) => classification.includes(slug)).length;
        return count === 1 ? [] : [`${slug} (classified ${count}x)`];
      });
      expect(
        misclassified,
        `every .agents/skills/<slug>/SKILL.md must appear in exactly one of EXPECTED_INSTALLED_SKILLS, TRACKED_UNROUTED_SKILLS or ${OPERATOR_LOCAL_SKILLS_FILE}; edit packages/core/src/skills-manifest.ts or that file`
      ).toEqual([]);
    });

    it("is disjoint from the routed roster, so nothing is installed twice", () => {
      for (const slug of [...TRACKED_UNROUTED_SKILLS, ...OPERATOR_LOCAL_SKILLS]) expect(EXPECTED_INSTALLED_SKILLS).not.toContain(slug);
    });

    it("the router links to none of them", (context) => {
      requireExportedPath(context, SKILLS_DIR);
      const router = readFileSync(join(skillsRoot, ROUTER_SKILL, "SKILL.md"), "utf8");
      for (const slug of [...TRACKED_UNROUTED_SKILLS, ...OPERATOR_LOCAL_SKILLS]) {
        expect(router, `router routes to ${slug}, which is declared unrouted`).not.toContain(`../${slug}/SKILL.md`);
      }
    });
  });

  // The public export ships exactly the installed product skills: a private skill directory must
  // never leak into it, and a product skill must never be left out (`hub connect` installs from
  // `.agents/skills`, so a missing one breaks every public install).
  describe("public export of the skill tree", () => {
    it("exports every installed product skill", () => {
      for (const slug of ALL_SKILLS) {
        expect(exportedByPublicPolicy(`${SKILLS_DIR}/${slug}/SKILL.md`), `${slug} is not exported`).toBe(true);
      }
    });

    it("exports no skill directory outside the installed product set", (context) => {
      requireExportedPath(context, SKILLS_DIR);
      const leaked = readdirSync(skillsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .filter((slug) => !(ALL_SKILLS as readonly string[]).includes(slug))
        .filter((slug) => exportedByPublicPolicy(`${SKILLS_DIR}/${slug}/SKILL.md`));
      expect(leaked).toEqual([]);
    });

    it("keeps the private skill classes and the operator-local list out of the export", () => {
      for (const slug of [...TRACKED_UNROUTED_SKILLS, ...OPERATOR_POLICY_SKILLS, ...OPERATOR_LOCAL_SKILLS]) {
        expect(exportedByPublicPolicy(`${SKILLS_DIR}/${slug}/SKILL.md`), `${slug} would be exported`).toBe(false);
      }
      expect(exportedByPublicPolicy(OPERATOR_LOCAL_SKILLS_FILE)).toBe(false);
    });
  });

  describe("the newly tracked fleet runbooks", () => {
    it("ships serai-omp-fleet as an installed sub-skill with its codex-only overlay", (context) => {
      expect(EXPECTED_SUBSKILLS).toContain("serai-omp-fleet");
      requireExportedPath(context, SKILLS_DIR);
      expect(existsSync(join(skillsRoot, "serai-omp-fleet", "codex-only.yml"))).toBe(true);
    });

    it("pins no stale executable model default in the codex-only overlay", (context) => {
      requireExportedPath(context, SKILLS_DIR);
      const overlay = readFileSync(join(skillsRoot, "serai-omp-fleet", "codex-only.yml"), "utf8");
      const pinned = [...overlay.matchAll(/^\s*(?:[a-z-]+):\s*(openai-codex\/\S+)\s*$/gm)].map((match) => match[1]!);
      expect(pinned.length, "overlay declares no pinned model roles — the shape changed").toBeGreaterThan(0);
      for (const pin of pinned) {
        expect(pin, `overlay still pins the retired sol executor: ${pin}`).not.toContain("gpt-5.6-sol");
        expect(pin).toMatch(/^openai-codex\/(gpt-6-astra|gpt-5\.6-luna):xhigh$/);
      }
    });

    it("keeps every model call on the codex provider, never a metered route", (context) => {
      requireExportedPath(context, SKILLS_DIR);
      const overlay = readFileSync(join(skillsRoot, "serai-omp-fleet", "codex-only.yml"), "utf8");
      expect(overlay).toContain("disabledProviders:");
      expect(overlay).toContain("- openrouter");
      expect(overlay).toMatch(/modelFallback:\s*false/);
    });

    it("keeps the remote-codex runbook on the current executor model", (context) => {
      requireExportedPath(context, `${SKILLS_DIR}/serai-remote-codex/SKILL.md`);
      const runbook = readFileSync(join(skillsRoot, "serai-remote-codex", "SKILL.md"), "utf8");
      const models = [...runbook.matchAll(/-m\s+(\S+)/g)].map((match) => match[1]!);
      expect(models.length, "remote-codex runbook carries no -m invocation any more").toBeGreaterThan(0);
      for (const model of models) expect(model).toBe("gpt-6-astra");
    });
  });
});

// Context footprint. Codex lists every implicitly invocable skill's name and description in each
// session, from a budget shared with every other skill on the machine. The domain sub-skills are
// reached through the router's links, so listing them again only spends that budget. They opt out
// with `policy.allow_implicit_invocation: false` in `agents/openai.yaml`; the opted-out set is
// exactly the set the nested layout moves under the router, so the two mechanisms cannot disagree
// about which skills must stay visible.
describe("Codex implicit-invocation policy (description footprint)", () => {
  const implicitPolicyOf = (slug: string): unknown => {
    const path = join(skillsRoot, slug, "agents", "openai.yaml");
    if (!existsSync(path)) return undefined;
    const parsed = parseYaml(readFileSync(path, "utf8")) as { policy?: { allow_implicit_invocation?: unknown } } | null;
    return parsed?.policy?.allow_implicit_invocation;
  };

  it("opts every nested-layout sub-skill out of implicit invocation", (context) => {
    requireExportedPath(context, SKILLS_DIR);
    expect(nestedSubSkills().length, "no nested sub-skills — the roster changed shape").toBeGreaterThan(0);
    for (const slug of nestedSubSkills()) expect(implicitPolicyOf(slug), slug).toBe(false);
  });

  it("keeps every top-level skill implicitly invocable", (context) => {
    requireExportedPath(context, SKILLS_DIR);
    for (const slug of TOP_LEVEL_INSTALL_SKILLS) expect(implicitPolicyOf(slug), slug).not.toBe(false);
  });

  it("opts out nothing the router does not link, so no opted-out skill becomes unreachable", (context) => {
    requireExportedPath(context, SKILLS_DIR);
    const router = readFileSync(join(skillsRoot, ROUTER_SKILL, "SKILL.md"), "utf8");
    for (const slug of nestedSubSkills()) expect(router, slug).toContain(`../${slug}/SKILL.md`);
  });
});
