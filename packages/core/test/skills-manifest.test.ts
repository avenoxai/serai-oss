import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  ALL_SKILLS,
  CLOSEOUT_SKILL,
  EXPECTED_INSTALLED_SKILLS,
  EXPECTED_SUBSKILLS,
  ROUTER_SKILL,
  ROUTER_TABLE_PENDING_SUBSKILLS,
  subSkillRouterLink
} from "../src/skills-manifest.js";
import { requireExportedPath } from "./helpers/public-export-absent.js";

// The skill sources are private-repo content. Tests that read them skip, naming this path, where
// it is absent; wherever it exists they run with full force (a missing skill still fails).
const SKILLS_DIR = ".agents/skills";
const skillsRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..", SKILLS_DIR);
const routerPath = join(skillsRoot, ROUTER_SKILL, "SKILL.md");

// The router contract below is lexical (fences, headings, bullets) and written against LF. No
// .gitattributes rule pins .agents/skills, so a checkout that converts line endings
// (core.autocrlf=true, the Git for Windows default) hands these tests CRLF bytes for the same
// reviewed content. Line endings are normalized once, where the file is read; every assertion
// after that stays exactly as strict as it was.
const normalizeLineEndings = (content: string) => content.replace(/\r\n/g, "\n");
const readRouter = () => normalizeLineEndings(readFileSync(routerPath, "utf8"));

// The fence-dependent contracts run against the bytes this checkout has AND against the same
// content as a CRLF checkout delivers it, so the Windows form is exercised on every host.
const ROUTER_CHECKOUTS: ReadonlyArray<[string, () => string]> = [
  ["as checked out on this host", () => readFileSync(routerPath, "utf8")],
  ["as a CRLF checkout delivers it", () => readRouter().replace(/\n/g, "\r\n")]
];

// The manifest is the distribution contract: hub connect/update installs exactly
// these slugs to ~/.claude/skills AND ~/.agents/skills on every connected surface.
// A slug listed here without a SKILL.md on disk ships a broken install.
describe("skills manifest (distribution contract)", () => {
  it("lists the delegation bridge sub-skill (ADR delegation-bridge.v1)", () => {
    expect(EXPECTED_SUBSKILLS).toContain("serai-delegation");
  });

  it("keeps the manifest shape: unique serai-* slugs, router + closeout disjoint from sub-skills", () => {
    expect(new Set(EXPECTED_SUBSKILLS).size).toBe(EXPECTED_SUBSKILLS.length);
    for (const slug of EXPECTED_SUBSKILLS) {
      expect(slug).toMatch(/^serai-[a-z0-9-]+$/);
    }
    expect(EXPECTED_SUBSKILLS).not.toContain(ROUTER_SKILL);
    expect(EXPECTED_SUBSKILLS).not.toContain(CLOSEOUT_SKILL);
    expect(EXPECTED_INSTALLED_SKILLS).toEqual([...EXPECTED_SUBSKILLS, CLOSEOUT_SKILL]);
    expect(ALL_SKILLS).toEqual([ROUTER_SKILL, ...EXPECTED_INSTALLED_SKILLS]);
  });

  it("every manifest slug has a SKILL.md on disk whose frontmatter name matches", (context) => {
    requireExportedPath(context, SKILLS_DIR);
    for (const slug of ALL_SKILLS) {
      const path = join(skillsRoot, slug, "SKILL.md");
      expect(existsSync(path), `missing skill file for manifest slug ${slug}: ${path}`).toBe(true);
      const content = readFileSync(path, "utf8");
      expect(content, `${slug}/SKILL.md frontmatter name mismatch`).toContain(`name: ${slug}`);
    }
  });

  it("the router's sub-skill table routes to every sub-skill, including serai-delegation", (context) => {
    requireExportedPath(context, SKILLS_DIR);
    const router = readRouter();
    for (const slug of EXPECTED_SUBSKILLS) {
      if (ROUTER_TABLE_PENDING_SUBSKILLS.includes(slug)) continue;
      expect(router, `router table missing ${slug}`).toContain(subSkillRouterLink(slug, "flat"));
    }
  });

  // The pending list is the ONLY sanctioned gap between "the manifest installs it" and "the
  // router routes to it", and it must close itself: each entry has to be a real sub-skill AND
  // still be absent from the router. The moment the row lands this test goes red and the entry
  // must come out — so the list can never become a permanent excuse for an unrouted install.
  describe("router-table pending list (self-clearing)", () => {
    it("lists only real sub-skills", () => {
      for (const slug of ROUTER_TABLE_PENDING_SUBSKILLS) {
        expect(EXPECTED_SUBSKILLS, `${slug} is pending a router row but is not a sub-skill`).toContain(slug);
      }
    });

    it("holds no slug the router already routes to", (context) => {
      requireExportedPath(context, SKILLS_DIR);
      const router = readRouter();
      for (const slug of ROUTER_TABLE_PENDING_SUBSKILLS) {
        expect(
          router.includes(subSkillRouterLink(slug, "flat")),
          `${slug} now has a router row — drop it from ROUTER_TABLE_PENDING_SUBSKILLS`
        ).toBe(false);
      }
    });
  });

  // The reverse containment, and the half that was missing: the router routed closeout to
  // serai-worklog while the manifest never listed it, so `hub connect`/`hub update` shipped a
  // router pointing at a skill no install ever materialized (dogfood G106).
  it("the manifest covers every sub-skill the router links to", (context) => {
    requireExportedPath(context, SKILLS_DIR);
    const router = readRouter();
    const linked = [...router.matchAll(/\.\.\/(serai-[a-z0-9-]+)\/SKILL\.md/g)].map((match) => match[1]!);

    expect(linked.length, "router links no sub-skills — the regex or the table changed").toBeGreaterThan(0);
    for (const slug of new Set(linked)) {
      expect(ALL_SKILLS, `router links ${slug} but the manifest never installs it`).toContain(slug);
    }
  });

  describe("router line endings", () => {
    it.each([
      ["LF", "```json\n{}\n```", "```json\n{}\n```"],
      ["CRLF", "```json\r\n{}\r\n```", "```json\n{}\n```"],
      ["mixed", "heading\r\n```bash\nhub\r\n```", "heading\n```bash\nhub\n```"],
      ["a lone carriage return, which is content and not a line ending", "a\rb\r\n", "a\rb\n"],
      ["empty", "", ""]
    ])("normalizes %s input to LF and nothing else", (_label, content, expected) => {
      expect(normalizeLineEndings(content)).toBe(expected);
    });

    it("simulates a CRLF checkout that really carries CRLF fences and no bare LF", (context) => {
      requireExportedPath(context, SKILLS_DIR);
      const crlf = ROUTER_CHECKOUTS[1]![1]();
      expect(crlf).toContain("```json\r\n");
      expect(crlf).toContain("```bash\r\n");
      expect(crlf.replace(/\r\n/g, "")).not.toContain("\n");
    });

    it("reads the router as the same LF text whichever way it was checked out", (context) => {
      requireExportedPath(context, SKILLS_DIR);
      const [onHost, asCrlf] = ROUTER_CHECKOUTS.map(([, checkout]) => normalizeLineEndings(checkout()));
      expect(asCrlf).toBe(onHost);
      expect(readRouter()).toBe(onHost);
      expect(onHost).not.toContain("\r\n");
    });
  });

  it("installs serai-worklog so the router's closeout route resolves", () => {
    expect(EXPECTED_SUBSKILLS).toContain("serai-worklog");
  });

  it.for(ROUTER_CHECKOUTS)("pins the bound-repo filesystem MCP scope carve-out (%s)", ([_checkout, checkout], context) => {
    requireExportedPath(context, SKILLS_DIR);
    const router = normalizeLineEndings(checkout());
    const boundRepoHeading =
      "### Filesystem MCP on a bound repo (Codex, Claude Code, Cursor via `hub mcp serve`)";
    const nonFilesystemHeading =
      "### Non-filesystem MCP client (ChatGPT Desktop / Claude Desktop): explicit authenticated scope";

    const firstJsonExampleAfter = (heading: string) => {
      const headingStart = router.indexOf(heading);
      expect(headingStart, `router is missing heading: ${heading}`).toBeGreaterThan(-1);

      const afterHeading = router.slice(headingStart + heading.length);
      const nextHeadingStart = afterHeading.search(/\n#{2,3} /);
      const section = nextHeadingStart === -1 ? afterHeading : afterHeading.slice(0, nextHeadingStart);
      const jsonFence = section.match(/```json\n([\s\S]*?)\n```/);
      expect(jsonFence, `router heading has no fenced JSON example: ${heading}`).toBeTruthy();

      return JSON.parse(jsonFence![1]!) as { arguments: Record<string, unknown> };
    };

    expect(router).toContain(boundRepoHeading);

    const boundRepoExample = firstJsonExampleAfter(boundRepoHeading);
    expect(boundRepoExample.arguments).not.toHaveProperty("workspaceId");
    expect(boundRepoExample.arguments).not.toHaveProperty("projectId");
    expect(boundRepoExample.arguments).not.toHaveProperty("actorId");

    const nonFilesystemExample = firstJsonExampleAfter(nonFilesystemHeading);
    expect(nonFilesystemExample.arguments).toHaveProperty("workspaceId");
    expect(nonFilesystemExample.arguments).toHaveProperty("projectId");
    expect(nonFilesystemExample.arguments).toHaveProperty("actorId");
  });

  // G052: the router mandates a session-start bootstrap and an unconditional Skill Forge
  // closeout; a rendered delegation brief omits both by design. Neither artifact declared
  // precedence, so a delegate lane reading both had to guess. The router must state it, and
  // both the First Move and Mandatory Skill Closeout sections must carry the carve-out —
  // a lane that skips straight to closeout would otherwise still see an absolute mandate.
  describe("delegate-lane precedence (router side of the brief contract)", () => {
    beforeEach((context) => requireExportedPath(context, SKILLS_DIR));
    const router = readRouter;

    it("declares in First Move that a rendered delegation brief wins and omits session-start", () => {
      const content = router();
      const firstMove = content.indexOf("## First Move");
      const operatingRules = content.indexOf("## Operating Rules");
      expect(firstMove).toBeGreaterThan(-1);
      expect(operatingRules).toBeGreaterThan(firstMove);
      const section = content.slice(firstMove, operatingRules);
      expect(section).toMatch(/Serai delegation brief/);
      expect(section).toMatch(/session-start/);
      expect(section).toMatch(/intentionally/i);
      // A sessionless lane records closeout-unavailable, never a no-skill verdict (skr-p0-0905).
      expect(section).toMatch(/--skillCloseoutUnavailable no_session_scope/);
      expect(section).not.toMatch(/--noSkillReason "<reason>"/);
    });

    it("carves delegate lanes out of the otherwise-unconditional Mandatory Skill Closeout", () => {
      const content = router();
      const closeout = content.indexOf("## Mandatory Skill Closeout");
      expect(closeout).toBeGreaterThan(-1);
      const section = content.slice(closeout);
      expect(section).toContain("Do not call the session done until this closeout exists.");
      const carveOut = section.indexOf("delegate lanes");
      expect(carveOut, "closeout section states no delegate-lane exception").toBeGreaterThan(-1);
      expect(section.slice(carveOut)).toMatch(/--skillCloseoutUnavailable no_session_scope/);
      expect(section.slice(carveOut)).toMatch(/nothing here demands `--skillOutcomes` or a Skill Forge pass/);
    });

  });

  // G079: the router listed actorId as scope to resolve before acting and carried
  // `--actor <actorId>` in every CLI snippet, while a CLI-connected surface resolves the actor
  // from the durable agent token and only earns a mismatch warning for passing one. The only
  // place that said so was docs/DOGFOOD_SELF_IMPROVEMENT.md, which router readers never open.
  describe.each(ROUTER_CHECKOUTS)("actor resolution (router CLI snippets, %s)", (_checkout, checkout) => {
    beforeEach((context) => requireExportedPath(context, SKILLS_DIR));
    const router = () => normalizeLineEndings(checkout());
    const bashBlocks = (content: string) =>
      [...content.matchAll(/```bash\n([\s\S]*?)```/g)].map((match) => match[1]!);

    it("tells CLI-connected surfaces to omit --actor and reserves it for MCP/unbound clients", () => {
      const bullet = router()
        .split("\n")
        .find((line) => line.startsWith("- `actorId`:"));
      expect(bullet, "router lost its actorId scope bullet").toBeTruthy();
      expect(bullet).toMatch(/omit `--actor`/);
      expect(bullet).toMatch(/durable agent token/i);
      expect(bullet).toMatch(/MCP/);
    });

    it("carries no --actor in any CLI snippet", () => {
      const blocks = bashBlocks(router());
      expect(blocks.length, "router has no bash snippets — the fence syntax changed").toBeGreaterThan(0);
      for (const block of blocks) {
        expect(block, `CLI snippet still passes --actor:\n${block}`).not.toMatch(/--actor\b/);
      }
    });

    it("keeps actorId in the MCP JSON forms, where no durable token resolves it", () => {
      const jsonBlocks = [...router().matchAll(/```json\n([\s\S]*?)```/g)].map((match) => match[1]!);
      expect(jsonBlocks.length).toBeGreaterThan(0);
      expect(jsonBlocks.some((block) => block.includes('"actorId"'))).toBe(true);
    });
  });
});
