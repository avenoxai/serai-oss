import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";

import { DEFAULT_CODEX_FLEET_MODEL } from "../src/fleet-lanes.js";
import { ALL_SKILLS, EXPECTED_SUBSKILLS } from "../src/skills-manifest.js";
import { evaluateSkillFrontmatter, SKILL_DESCRIPTION_HARD_CAP_CHARACTERS } from "../src/skill-forge/validation.js";
import { absentFromPublicExport, exportedByPublicPolicy, requireExportedPath } from "./helpers/public-export-absent.js";

// SKR-8 part 2. `serai-codex-fleet` grew to 71 KB — 48% of it date-stamped campaign sections, with
// the first runnable command at 25% depth — while passing every existing guard, because no guard
// measured SHAPE. `serai-agent-bootstrap` kept its six-row disambiguation table at 92% depth, so a
// reader that truncates never reaches the routing information it exists to deliver.
//
// These guards pin the shape both files were restructured into: a short contract body with the
// dated evidence moved to `references/`, routing tables front-loaded, and a fixed section order.
// They are ratchets — a section that drifts back down the file, or a campaign log that starts
// growing in the body again, fails here instead of six weeks later in a lane's context budget.
//
// Paths resolve from import.meta.url, never from cwd: vitest is invoked from several roots.
const repoRootUrl = new URL("../../../", import.meta.url);

function repoPath(relativePath: string): string {
  return fileURLToPath(new URL(relativePath, repoRootUrl));
}

function repoFile(relativePath: string): string {
  // Throws rather than asserts: this runs at collection time, where a failed `expect` reports as an
  // unhelpful suite-level crash instead of a named failure.
  const path = repoPath(relativePath);
  if (!existsSync(path)) {
    throw new Error(`${relativePath} is missing — fix the path, do not weaken the guard`);
  }
  const text = readFileSync(path, "utf8");
  if (text.trim().length === 0) throw new Error(`${relativePath} is empty`);
  return text;
}

const FLEET_SKILL_DIR = ".agents/skills/serai-codex-fleet";
const ROUTER_SKILL_DIR = ".agents/skills/serai-agent-bootstrap";
const FLEET_SKILL = `${FLEET_SKILL_DIR}/SKILL.md`;
const ROUTER_SKILL = `${ROUTER_SKILL_DIR}/SKILL.md`;

describe("fleet gate worktree safety", () => {
  it("keeps gate worktrees out of world-writable /private/tmp", (context) => {
    requireExportedPath(context, `${FLEET_SKILL_DIR}/references/fleet-patterns.md`);
    const patterns = repoFile(`${FLEET_SKILL_DIR}/references/fleet-patterns.md`);
    expect(patterns).toMatch(/Gate worktrees must not live under `\/private\/tmp`/);
    expect(patterns).toMatch(/assertSecureParentChain/);
    expect(patterns).toMatch(/`~\/tmp`/);
  });
});

describe("router skill loading", () => {
  it("warns against combined body reads before the sub-skill table", (context) => {
    requireExportedPath(context, ROUTER_SKILL);
    const body = bodyAfterFrontmatter(repoFile(ROUTER_SKILL));
    expect(body.indexOf("each `SKILL.md` in its own tool call")).toBeGreaterThanOrEqual(0);
    expect(body.indexOf("each `SKILL.md` in its own tool call")).toBeLessThan(body.indexOf("| Skill | Load when |"));
  });
});

/**
 * The body budget the restructure locks in. `serai-codex-fleet` is loaded on the mandatory Fable
 * path, so its body is a per-session tax; everything dated or long-form lives under `references/`.
 */
// 3,000 was the brief's target. Two contract lines a model must see without opening references/
// live in the body on purpose: the one-lane spawn template (~250 chars) and the role-preset ladder
// (~500 chars, guarded by skill-doctrine-freshness against the code's adapters). Ceiling: 4,500.
const FLEET_BODY_CHAR_BUDGET = 4_500;

/**
 * The router is a REORDER, not a carve: every section below the routing tables kept its wording, so
 * its whole body cannot shrink to the brief's 6,000-character aspiration without a second change
 * that rewrites those sections. What the reorder actually buys is measured instead: the routing
 * head (H1 through the last routing table) is what a truncating reader gets, and both numbers are
 * ratchets against regrowth rather than targets already met.
 */
const ROUTER_HEAD_CHAR_BUDGET = 8_000;
const ROUTER_BODY_CHAR_BUDGET = 28_000;
// serai-omp-fleet moved its dated measurements into references/ (B-SKILL-DOCS-HYGIENE), so its
// ceiling ratchets down from 20,500 to the gardener's size-warn line (SKILL_BODY_WARN_TOKENS
// 2,000 x 4 bytes per estimated token): regrowth past the warn is caught here, not live.
const LARGE_DOMAIN_BODY_CHAR_BUDGETS = [
  ["serai-skill-forge", 18_500],
  ["serai-omp-fleet", 8_000]
] as const;

describe("large domain skill body budgets", () => {
  it.for(LARGE_DOMAIN_BODY_CHAR_BUDGETS)("keeps %s under its single-read ratchet", ([slug, ceiling], context) => {
    requireExportedPath(context, `.agents/skills/${slug}/SKILL.md`);
    const body = bodyAfterFrontmatter(repoFile(`.agents/skills/${slug}/SKILL.md`));
    expect(body.length).toBeGreaterThan(1_000);
    expect(body.length).toBeLessThanOrEqual(ceiling);
  });
});

/**
 * Dated campaign evidence. It belongs in `references/`, never in a body a session always pays for.
 * Case-INSENSITIVE deliberately: the pre-split file's own heading read `Live-proven remote-host
 * gotchas (2026-07-16):`, and a case-sensitive guard let exactly that line back into the body.
 */
const DATED_EVIDENCE = /live-proven|proven on|shipped 20/i;

/** Everything after a leading YAML frontmatter block; the whole text when there is no frontmatter. */
export function bodyAfterFrontmatter(text: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(text);
  return match ? text.slice(match[0].length) : text;
}

/** The `## ` headings of a markdown body, in document order, ignoring fenced code blocks. */
export function h2Sequence(body: string): string[] {
  const headings: string[] = [];
  let inFence = false;
  for (const line of body.split("\n")) {
    if (/^```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const heading = /^## (.+?)\s*$/.exec(line);
    if (heading?.[1]) headings.push(heading[1]);
  }
  return headings;
}

/** The support files a `## References` section points at, de-duplicated in first-seen order. */
export function referencedSupportFiles(body: string): string[] {
  const start = body.search(/^## References$/m);
  if (start === -1) return [];
  const rest = body.slice(start);
  const nextHeading = rest.search(/\n## /);
  const section = nextHeading === -1 ? rest : rest.slice(0, nextHeading);
  const names = [...section.matchAll(/`([A-Za-z0-9._/-]+\.md)`/g)].map((match) => match[1]!);
  return [...new Set(names)];
}

/**
 * Where a `## References` entry lives. A bare filename is relative to the skill's `references/`
 * directory (the fleet skill's convention, stated in its own section header); an entry that already
 * carries a directory segment is relative to the skill directory (the router's convention).
 */
export function resolveSupportPath(skillDir: string, name: string): string {
  return name.includes("/") ? `${skillDir}/${name}` : `${skillDir}/references/${name}`;
}

/**
 * How the router must point at `serai-omp-fleet`, derived from the manifest rather than pinned.
 * `skills-manifest.test.ts` reads every `../<slug>/SKILL.md` link in the router as an install
 * promise: while the slug is NOT in the manifest such a link promises an install `hub connect`
 * cannot keep, and once the slug IS in the manifest that same guard REQUIRES the link. Pinning
 * either state deadlocks the other, so this guard follows the manifest both ways.
 */
export function ompRouterPointerKind(installedSlugs: readonly string[]): "install-link" | "user-level-note" {
  return installedSlugs.includes("serai-omp-fleet") ? "install-link" : "user-level-note";
}

describe("bodyAfterFrontmatter", () => {
  it.each([
    ["no frontmatter is returned whole", "# Title\n\nbody\n", "# Title\n\nbody\n"],
    ["empty input", "", ""],
    ["frontmatter is stripped", "---\nname: x\n---\n# Title\n", "# Title\n"],
    ["frontmatter only leaves an empty body", "---\nname: x\n---\n", ""],
    ["a later --- rule is not treated as frontmatter", "# Title\n\n---\n\ntail\n", "# Title\n\n---\n\ntail\n"],
    ["a horizontal rule inside the body survives", "---\nname: x\n---\n# T\n\n---\n", "# T\n\n---\n"],
    ["CRLF frontmatter is stripped too", "---\r\nname: x\r\n---\r\n# T\r\n", "# T\r\n"]
  ])("%s", (_label, input, expected) => {
    expect(bodyAfterFrontmatter(input)).toBe(expected);
  });
});

describe("h2Sequence", () => {
  it.each([
    ["no headings", "just prose\n", []],
    ["H1 and H3 are not H2", "# One\n### Three\n", []],
    ["order is document order", "## B\ntext\n## A\n", ["B", "A"]],
    ["trailing whitespace is trimmed", "## Contract   \n", ["Contract"]],
    ["a ## inside a fence is not a heading", "## Real\n\n```bash\n## not a heading\n```\n", ["Real"]],
    ["an unterminated fence swallows the rest", "## Real\n\n```bash\n## swallowed\n", ["Real"]],
    ["repeated headings are all reported", "## A\n## A\n", ["A", "A"]]
  ])("%s", (_label, body, expected) => {
    expect(h2Sequence(body as string)).toEqual(expected);
  });
});

describe("referencedSupportFiles", () => {
  it.each([
    ["no References section", "## Contract\n\n- `a.md`\n", []],
    ["empty References section", "## Contract\n\n## References\n\n## Later\n", []],
    ["names are extracted in order", "## References\n\n- `b.md` — x\n- `a.md` — y\n", ["b.md", "a.md"]],
    ["duplicates collapse", "## References\n\n- `a.md`\n- `a.md`\n", ["a.md"]],
    ["dotted names survive", "## References\n\n- `campaign-log-2026-06..07.md` — x\n", ["campaign-log-2026-06..07.md"]],
    ["a later section is not scanned", "## References\n\n- `a.md`\n\n## Other\n\n- `b.md`\n", ["a.md"]],
    ["non-markdown code spans are ignored", "## References\n\n- `--json` and `a.md`\n", ["a.md"]],
    ["directory-qualified entries keep their path", "## References\n\n- `templates/m.md`\n", ["templates/m.md"]],
    ["a References heading mid-document is found", "# T\n\n## Contract\n\n## References\n\n- `a.md`\n", ["a.md"]],
    ["a References mention that is not a heading is ignored", "see ## References below\n- `a.md`\n", []]
  ])("%s", (_label, body, expected) => {
    expect(referencedSupportFiles(body as string)).toEqual(expected);
  });
});

describe("resolveSupportPath", () => {
  it.each([
    ["a bare name resolves under references/", "skills/x", "a.md", "skills/x/references/a.md"],
    ["a directory-qualified name resolves under the skill dir", "skills/x", "templates/a.md", "skills/x/templates/a.md"],
    ["an already-references-qualified name is not doubled", "skills/x", "references/a.md", "skills/x/references/a.md"],
    ["dotted names survive", "skills/x", "log-2026-06..07.md", "skills/x/references/log-2026-06..07.md"]
  ])("%s", (_label, dir, name, expected) => {
    expect(resolveSupportPath(dir as string, name as string)).toBe(expected);
  });
});

describe("ompRouterPointerKind", () => {
  it.each([
    ["an empty manifest", [], "user-level-note"],
    ["a manifest without the slug", ["serai-memory", "serai-codex-fleet"], "user-level-note"],
    ["a manifest with the slug", ["serai-omp-fleet"], "install-link"],
    ["the slug among siblings", ["serai-memory", "serai-omp-fleet", "serai-handoffs"], "install-link"],
    ["a near-miss slug does not count", ["serai-omp-fleet-remote"], "user-level-note"]
  ])("%s", (_label, slugs, expected) => {
    expect(ompRouterPointerKind(slugs as readonly string[])).toBe(expected);
  });

  it("agrees with the live manifest, so the router guard cannot drift from it", () => {
    const live = (ALL_SKILLS as readonly string[]).includes("serai-omp-fleet");
    expect(ompRouterPointerKind(ALL_SKILLS)).toBe(live ? "install-link" : "user-level-note");
  });
});

describe("serai-codex-fleet: contract body, evidence in references", () => {
  // The skill is private-repo doctrine: every test below skips with the reason where it is
  // absent, and repoFile keeps its full collection-time force wherever it exists.
  beforeEach((context) => requireExportedPath(context, FLEET_SKILL));

  it("makes foreign-worktree lane ownership visible before work starts", (context) => {
    requireExportedPath(context, "AGENTS.md");
    const houseRules = repoFile("AGENTS.md");
    const claimRule = "LANE-CLAIM";

    expect(skill).toContain(claimRule);
    expect(skill).toMatch(/owner session.*item.*timestamp/iu);
    expect(skill).toMatch(/before working in (?:a|any) (?:foreign|existing) worktree/iu);
    expect(houseRules).toContain(claimRule);
  });

  it("requires implementation lanes to run the quality ratchets before completion", () => {
    const carveAndFix = repoFile(`${FLEET_SKILL_DIR}/references/carve-and-fix-fleets.md`);

    const laneRule = carveAndFix.split("\n").find((line) => line.startsWith("- **Lanes never run git or the repo-root gate**"));
    expect(laneRule).toBeDefined();
    expect(laneRule).toContain("`pnpm exec node scripts/quality-fast.mjs` before an implementation lane reports done");
    // The command the rule names has to exist, or the rule sends every lane to a missing file.
    expect(existsSync(fileURLToPath(new URL("scripts/quality-fast.mjs", repoRootUrl)))).toBe(true);
  });

  const skill = absentFromPublicExport(FLEET_SKILL) ? "" : repoFile(FLEET_SKILL);
  const body = bodyAfterFrontmatter(skill);

  it("keeps the body inside the per-session budget", () => {
    expect(body.length).toBeLessThanOrEqual(FLEET_BODY_CHAR_BUDGET);
  });

  it("keeps the moved operator-defaults table on the code's default model", () => {
    const table = repoFile(`${FLEET_SKILL_DIR}/references/operator-defaults.md`);
    const modelRow = table.split("\n").find((line) => /^\| Model \|/.test(line));
    expect(modelRow, "operator-defaults.md lost its Model row").toBeDefined();
    // The default cell must be the code's model; the "replaced …" history clause may name older ones.
    expect(modelRow).toMatch(new RegExp("^\\| Model \\| `" + DEFAULT_CODEX_FLEET_MODEL + "`"));
  });

  it("parsed a real body, so the budget assertion cannot pass vacuously", () => {
    expect(body.length).toBeGreaterThan(1_000);
    expect(body).toContain("# Serai Codex Fleet");
  });

  it("opens with the five canonical sections, in order and with nothing between them", () => {
    expect(h2Sequence(body)).toEqual([
      "Not this skill",
      "Quickstart",
      "Contract",
      "Boundaries",
      "References"
    ]);
  });

  it("stamps its freshness directly under the H1, where a truncating reader still sees it", () => {
    const lines = body.split("\n");
    const h1Index = lines.findIndex((line) => line.startsWith("# "));
    expect(h1Index).toBeGreaterThanOrEqual(0);
    const afterH1 = lines.slice(h1Index + 1, h1Index + 4).join("\n");
    expect(afterH1).toMatch(/_Verified against: \d{4}-\d{2}-\d{2}\./);
    expect(afterH1).toMatch(/Values that rot here: /);
    expect(afterH1).toMatch(/Authority: /);
  });

  it("carries no dated campaign evidence in the body", () => {
    const offenders = body.split("\n").filter((line) => DATED_EVIDENCE.test(line));
    expect(offenders).toEqual([]);
  });

  it("keeps the frontmatter description short enough to survive a truncated skill listing", () => {
    const description = /^description: (.+)$/m.exec(skill)?.[1];
    expect(description).toBeTruthy();
    expect(description!.length).toBeLessThanOrEqual(320);
    // Last clause is the negative boundary: the description must route AWAY as well as toward.
    expect(description).toMatch(/Not the dialogue protocol/);
  });

  it("points only at support files that exist", () => {
    const referenced = referencedSupportFiles(body);
    expect(referenced.length).toBeGreaterThan(0);
    for (const name of referenced) {
      expect(existsSync(repoPath(resolveSupportPath(FLEET_SKILL_DIR, name))), `missing ${name}`).toBe(true);
    }
  });

  it("points at every support file on disk, so nothing moved out of reach", () => {
    // A private-repo log the public export leaves out (the dated campaign log) is not pointed at:
    // the exported body may only name files the export ships. Every other file must be referenced.
    const onDisk = readdirSync(repoPath(`${FLEET_SKILL_DIR}/references`)).filter((name) => name.endsWith(".md"));
    const shipped = onDisk.filter((name) => exportedByPublicPolicy(`${FLEET_SKILL_DIR}/references/${name}`));
    expect(shipped.length).toBeGreaterThan(0);
    expect([...referencedSupportFiles(body)].sort()).toEqual([...shipped].sort());
  });

  it.for([
    ["conductor cache-TTL death", "codex_models_manager", "conductor-and-program.md"],
    ["the numbered spawn recipe", "hub fleet plan --file lanes.json", "conductor-and-program.md"],
    ["macOS sleep wrapper", "caffeinate -i", "fleet-patterns.md"],
    ["criss-cross carve conflicts", "Criss-cross conflicts are the store-carve signature", "carve-and-fix-fleets.md"],
    ["remote host fence", "hub fleet sync --host", "remote-hosts.md"],
    ["the model history line", "gpt-5.5 → gpt-5.6-sol", "operator-defaults.md"],
    ["the rebased-branch teardown rake", "`git cherry` LIES about rebased lane branches", "campaign-log-2026-06-to-07.md"]
  ])("moved %s (%s) into references/%s rather than deleting it", ([_label, needle, file], context) => {
    // The campaign log is private-repo evidence the public export leaves out.
    requireExportedPath(context, `${FLEET_SKILL_DIR}/references/${file}`);
    expect(repoFile(`${FLEET_SKILL_DIR}/references/${file}`)).toContain(needle);
  });
});

describe("serai-agent-bootstrap: routing first", () => {
  beforeEach((context) => requireExportedPath(context, ROUTER_SKILL));
  const skill = absentFromPublicExport(ROUTER_SKILL) ? "" : repoFile(ROUTER_SKILL);
  const body = bodyAfterFrontmatter(skill);
  const headings = h2Sequence(body);

  it("leads with the negative boundary and the quickstart", () => {
    expect(headings.slice(0, 3)).toEqual(["Not this skill", "Quickstart", "Sub-skills (load on demand)"]);
  });

  it("puts both routing tables ahead of every prose section", () => {
    const subSkills = body.indexOf("## Sub-skills (load on demand)");
    const disambiguation = body.indexOf("### Quick disambiguation");
    const overview = body.indexOf("## Overview");
    expect(subSkills).toBeGreaterThan(-1);
    expect(disambiguation).toBeGreaterThan(subSkills);
    expect(overview).toBeGreaterThan(disambiguation);
  });

  it("keeps the routing head, and the body, from regrowing", () => {
    const head = body.slice(body.indexOf("# Serai Agent Bootstrap (Router)"), body.indexOf("## Overview"));
    expect(head.length).toBeGreaterThan(2_000);
    expect(head.length).toBeLessThanOrEqual(ROUTER_HEAD_CHAR_BUDGET);
    expect(body.length).toBeLessThanOrEqual(ROUTER_BODY_CHAR_BUDGET);
  });

  it("keeps the sections the contract depends on below the routing tables", () => {
    for (const heading of ["Overview", "First Move", "Operating Rules", "Tool Ritual", "Mandatory Skill Closeout", "References"]) {
      expect(headings, `router lost ## ${heading}`).toContain(heading);
    }
  });

  it("keeps all 17 domain routes aligned with the install manifest", () => {
    const table = body.slice(body.indexOf("## Sub-skills (load on demand)"), body.indexOf("### Quick disambiguation"));
    const slugs = [...table.matchAll(/\| \[`(serai-[a-z-]+)`\]/g)].map((match) => match[1]);
    expect(slugs).toHaveLength(17);
    expect(new Set(slugs).size).toBe(17);
    expect([...slugs].sort()).toEqual([...EXPECTED_SUBSKILLS].sort());
  });

  // The current carve deliberately puts elaboration in linked references. Pin each invariant
  // where the router tells the reader to find it, without requiring the old monolithic body.
  it.each([
    ["exactly-once bootstrap", "", /Bootstrap exactly once\.[^\n]*bootstrap=complete/],
    ["repo-local scope", "", /only the current repository's `\.serai\/config\.json` binds workspace and project/],
    ["stale binding refusal", "", /mismatched or stale binding fails closed/],
    ["trusted root", "router-background.md", /Hook event cwd is authoritative\.[^\n]*caller-supplied `repoRoot` can only confirm that root/],
    ["unbound repair never hydrates", "router-background.md", /unbound repository, but must not activate, hydrate, or attribute work to a project/],
    ["MCP scope distinction", "", /Non-filesystem MCP uses explicit authenticated identity[\s\S]*Unbound responses mean connect or proceed without the hub/],
    ["agent-first control", "session-contract-details.md", /The hub is not a planner[^\n]*internal model/],
    ["append-only versions", "session-contract-details.md", /Version control is append-only[^\n]*resource versions before\/after meaningful changes/],
    ["secrets and durable keys", "session-contract-details.md", /Secrets never become docs, memories, or skill text[\s\S]*never durable workspace keys, project keys, provider credentials/],
    ["governed invoke", "", /Route external, credentialed and destructive tools through `hub invoke-tool` \/ `hub_invoke_tool`/],
    ["single audit", "", /Do not wrap it in explicit pre\/post hook calls/],
    ["approval and denial", "session-contract-details.md", /`needs_approval`[^\n]*`approvalId`[^\n]*`blocked`, do not retry around the block/],
    ["active-yolo policy advisory", "", /Active, unexpired `yolo` records policy blocks and approval recommendations without blocking or asking on governed invocations[^\n]*inspector blocks, and policy-engine exceptions or unattributed blocks are advisory[^\n]*underlying tool still validates its input and reports transport, provider, credential, and executor failures normally/],
    ["active-yolo reference contract", "session-contract-details.md", /`yolo` \(active, unexpired grants make governed policy blocks and approval requests advisory[^\n]*inspector blocks, and policy-engine errors[^\n]*Tools still validate inputs and report their own technical failures/],
    ["worklog and applied evidence", "", /Log durable decisions, milestones or direction changes[^\n]*A skill load is not an application; the hub keeps the two apart for you/],
    ["real Codex closeout", "", /Codex `Stop` is a turn boundary; `SessionEnd` is genuine closeout/],
    ["candidate or no-skill receipt", "", /receipt-backed created\/updated candidate or an explicit `no_skill_reason` in the final receipt/]
  ])("preserves the %s doctrine in its documented location", (_label, reference, invariant) => {
    if (reference) {
      expect(body).toContain(`references/${reference}`);
    }
    expect(reference ? repoFile(`${ROUTER_SKILL_DIR}/references/${reference}`) : body).toMatch(invariant);
  });

  it("routes the unbound repo and the delegate lane away from itself", () => {
    const notThis = body.slice(body.indexOf("## Not this skill"), body.indexOf("## Quickstart"));
    expect(notThis).toMatch(/unbound/i);
    expect(notThis).toContain("hub connect");
    expect(notThis).toContain("Serai delegation brief");
  });

  it("routes to serai-omp-fleet in whichever form the live manifest supports", () => {
    // Not pinned to today's manifest: when serai-omp-fleet is installed the router MUST carry the
    // link skills-manifest.test.ts requires; until then it must NOT, or the router advertises an
    // install that never happens. Both directions are asserted so neither guard can deadlock.
    if (ompRouterPointerKind(ALL_SKILLS) === "install-link") {
      expect(body).toContain("../serai-omp-fleet/SKILL.md");
    } else {
      const ompRow = body.split("\n").find((line) => line.startsWith("| `serai-omp-fleet`"));
      expect(ompRow, "router lost its serai-omp-fleet row").toBeTruthy();
      expect(ompRow).toContain("~/.claude/skills/serai-omp-fleet/SKILL.md");
      expect(ompRow).toMatch(/does not install it/);
      expect(body).not.toContain("../serai-omp-fleet/SKILL.md");
    }
  });

  it("points only at support files that exist", () => {
    const referenced = referencedSupportFiles(body);
    expect(referenced.length).toBeGreaterThan(0);
    for (const name of referenced) {
      expect(existsSync(repoPath(resolveSupportPath(ROUTER_SKILL_DIR, name))), `missing ${name}`).toBe(true);
    }
  });
});

// Every repo-tracked skill ships with the frontmatter contract the forge applies to an authored
// skill: `name` and `description` present, the description inside the 320-character hard cap, and
// no key the validator does not recognize. The cap exists because a harness renders every skill's
// description into each session's skill index, and Codex shortens long ones once many skills are
// installed, so the trigger text is what gets cut. Five repo skills sat over the cap (up to 1,046
// characters) with nothing to catch them; this sweep reads the real files through the real
// evaluator, so a new or regrown skill fails here rather than in a truncated listing.
describe("repo-tracked skill frontmatter", () => {
  const skillsDir = ".agents/skills";
  // Where the skills directory is absent the sweep has nothing to enumerate; the vacuity guard
  // below skips with the reason instead of failing on an empty list.
  const repoSkillSlugs = absentFromPublicExport(skillsDir) ? [] : readdirSync(repoPath(`${skillsDir}/`), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(repoPath(`${skillsDir}/${entry.name}/SKILL.md`)))
    .map((entry) => entry.name)
    .sort();

  it("finds every shipped skill on disk, so the sweep cannot pass vacuously", (context) => {
    requireExportedPath(context, skillsDir);
    expect(repoSkillSlugs).toEqual(expect.arrayContaining([...ALL_SKILLS]));
  });

  it.each(repoSkillSlugs)("%s fits the description cap and carries only recognized keys", (slug) => {
    const evaluation = evaluateSkillFrontmatter({ body: repoFile(`${skillsDir}/${slug}/SKILL.md`) });
    expect(evaluation.present, `${slug} has no frontmatter block`).toBe(true);
    expect(evaluation.descriptionCharacters).toBeGreaterThan(0);
    expect(evaluation.descriptionCharacters).toBeLessThanOrEqual(SKILL_DESCRIPTION_HARD_CAP_CHARACTERS);
    expect(evaluation.unknownKeys).toEqual([]);
    expect(evaluation.warnings).toEqual([]);
  });
});
