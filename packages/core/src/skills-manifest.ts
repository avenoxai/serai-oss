import { sha256 } from "./receipt.js";
import { createSkillCandidate, slugifySkillName } from "./skills.js";
import type { SkillCandidate, UUID } from "./types.js";

export const EXPECTED_SUBSKILLS = [
  "serai-projects-and-workspaces",
  "serai-souls-and-crew",
  "serai-tools-and-policy",
  "serai-approvals",
  "serai-receipts-versioning",
  "serai-memory",
  "serai-documents",
  "serai-goals",
  "serai-worklog",
  "serai-workflows",
  "serai-delegation",
  "serai-codex-fleet",
  "serai-omp-fleet",
  "serai-extensions-mcp",
  "serai-encryption-vault",
  "serai-triggers-events",
  "serai-handoffs",
] as const;

export type SubSkillName = (typeof EXPECTED_SUBSKILLS)[number];

export const ROUTER_SKILL = "serai-agent-bootstrap" as const;
export const CLOSEOUT_SKILL = "serai-skill-forge" as const;

export type RouterSkillName = typeof ROUTER_SKILL;
export type CloseoutSkillName = typeof CLOSEOUT_SKILL;
export type AllSkillName = RouterSkillName | SubSkillName | CloseoutSkillName;

export const EXPECTED_INSTALLED_SKILLS = [
  ...EXPECTED_SUBSKILLS,
  CLOSEOUT_SKILL,
] as const;

export const ALL_SKILLS: readonly AllSkillName[] = [
  ROUTER_SKILL,
  ...EXPECTED_INSTALLED_SKILLS,
] as const;

// ---------------------------------------------------------------------------
// SKR-9 / P1.3: skills that exist in the repo but the router does not route to.
//
// Before this, three mandatory-path skills (`fable-orchestration`, `serai-omp-fleet`,
// `serai-remote-codex`) lived ONLY in the operator's `~/.claude/skills` with no repo twin,
// no test, and no manifest row — nothing could tell that they had drifted or gone stale.
// They now ship under `.agents/skills/`. `serai-omp-fleet` is a real domain sub-skill (above);
// the other two are tracked-but-unrouted, so the manifest knows they exist without claiming
// the router routes to them.
// ---------------------------------------------------------------------------

/**
 * Sub-skills the manifest already installs whose router-table row has not landed yet.
 *
 * SELF-CLEARING BY CONSTRUCTION: `skills-manifest.test.ts` asserts that every slug listed here
 * is (a) a real `EXPECTED_SUBSKILLS` member and (b) genuinely ABSENT from the router file. The
 * moment the router gains the row, the second assertion fails and forces the entry out — the
 * list cannot rot into a permanent skip-list for a routing gap nobody is fixing.
 */
export const ROUTER_TABLE_PENDING_SUBSKILLS: readonly SubSkillName[] = [];

/**
 * Operator delegation policy shipped as a skill. NOT a hub domain: the router must never route
 * to it (it encodes which model runs which lane, not a hub primitive), but it IS installed at
 * the top level under the nested layout because it is on the mandatory load path for a Fable
 * session.
 */
export const OPERATOR_POLICY_SKILLS = ["fable-orchestration"] as const;
export type OperatorPolicySkillName = (typeof OPERATOR_POLICY_SKILLS)[number];

/**
 * Every repo-tracked skill the router deliberately does not link: operator policy, runbooks and
 * operator workflows rather than hub domains. Declaring them lets the manifest account for every
 * `.agents/skills` directory (skills-install-set.test.ts fails on an unclassified one), so none of
 * them can drift unseen. `hub connect` installs none of them under the default flat layout; the
 * nested layout additionally ships the operator-policy skills at the top level.
 *
 * A checkout may also carry the operator's own tooling skills. Those are declared by slug in
 * `OPERATOR_LOCAL_SKILLS_FILE` (a JSON array of slugs beside `.agents/skills`), so this public
 * list names only skills every checkout ships; the install-set test still classifies every
 * directory exactly once.
 */
export const TRACKED_UNROUTED_SKILLS: readonly string[] = [
  ...OPERATOR_POLICY_SKILLS,
  // Remote execution runbook referenced by the codex-fleet skill.
  "serai-remote-codex",
  // Growth pilot runbook referenced by scripts/seed-serai-growth-pilot.mjs.
  "serai-growth-cycle",
  // Claude Code source-command wrappers.
  "source-command-commit",
  "source-command-merge"
];

/** Repository-relative JSON array of operator-local tooling skill slugs (see above). */
export const OPERATOR_LOCAL_SKILLS_FILE = ".agents/operator-local-skills.json";

// ---------------------------------------------------------------------------
// SKR-9 / P1.5: skill install LAYOUT.
//
// A harness lists every top-level skill directory with its description; the description budget
// is finite and shared with every unrelated skill on the machine. With 18 Serai skills flat in
// `~/.claude/skills`, 11 of them rendered as a bare name with no description — the model then
// picks by name alone. The `nested` layout installs only the four skills that must be visible
// (router, closeout, codex-fleet, fable-orchestration) at the top level and moves the domain
// sub-skills under the router's `references/skills/` so they stop competing for that budget;
// the router still reaches them by relative path.
//
// `flat` stays the DEFAULT so no existing install changes until the operator opts in.
// ---------------------------------------------------------------------------

export const SKILL_LAYOUTS = ["flat", "nested"] as const;
export type SkillLayout = (typeof SKILL_LAYOUTS)[number];

/** Today's behaviour: every skill as its own top-level directory. */
export const DEFAULT_SKILL_LAYOUT: SkillLayout = "flat";

export function isSkillLayout(value: unknown): value is SkillLayout {
  return typeof value === "string" && (SKILL_LAYOUTS as readonly string[]).includes(value);
}

/** Parse an operator-supplied layout; `undefined`/empty falls back to the default. Throws on garbage. */
export function parseSkillLayout(value: string | undefined | null): SkillLayout {
  const trimmed = value?.trim();
  if (!trimmed) return DEFAULT_SKILL_LAYOUT;
  if (isSkillLayout(trimmed)) return trimmed;
  throw new Error(`Unsupported skill layout "${trimmed}". Supported: ${SKILL_LAYOUTS.join(", ")}.`);
}

/**
 * The skills that stay at the surface's TOP-LEVEL skills root under the nested layout, in
 * install order. Everything else installed moves under the router.
 */
export const TOP_LEVEL_INSTALL_SKILLS: readonly string[] = [
  ROUTER_SKILL,
  CLOSEOUT_SKILL,
  "serai-codex-fleet",
  ...OPERATOR_POLICY_SKILLS
];

const TOP_LEVEL_INSTALL_SKILL_SET: ReadonlySet<string> = new Set(TOP_LEVEL_INSTALL_SKILLS);

export function isTopLevelInstallSkill(slug: string): boolean {
  return TOP_LEVEL_INSTALL_SKILL_SET.has(slug);
}

/**
 * Where a nested sub-skill lives RELATIVE TO THE ROUTER's own directory. Lane E (router edits)
 * and the installer both derive their links from this constant so a layout flip cannot leave the
 * router pointing at a path no install materialises.
 */
export const SUBSKILL_INSTALL_RELATIVE_PATH = "references/skills";

/**
 * Directory (POSIX-separated, relative to the surface's skills root) a skill installs into.
 * Flat: `<slug>`. Nested: top-level four keep `<slug>`; every other installed skill becomes
 * `serai-agent-bootstrap/references/skills/<slug>`.
 */
export function skillInstallRelativeDir(slug: string, layout: SkillLayout = DEFAULT_SKILL_LAYOUT): string {
  if (layout === "flat" || isTopLevelInstallSkill(slug)) return slug;
  return `${ROUTER_SKILL}/${SUBSKILL_INSTALL_RELATIVE_PATH}/${slug}`;
}

/**
 * The link the ROUTER's SKILL.md must carry to reach `slug` under `layout`.
 * Flat (and any top-level skill): `../<slug>/SKILL.md` — a sibling directory.
 * Nested: `references/skills/<slug>/SKILL.md` — a child of the router's own directory.
 *
 * Sub-skill→sub-skill links need no rewrite: nested siblings still resolve `../<other>/SKILL.md`.
 */
export function subSkillRouterLink(slug: string, layout: SkillLayout = DEFAULT_SKILL_LAYOUT): string {
  return layout === "flat" || isTopLevelInstallSkill(slug)
    ? `../${slug}/SKILL.md`
    : `${SUBSKILL_INSTALL_RELATIVE_PATH}/${slug}/SKILL.md`;
}

/** Installed skills that MOVE under the router when the layout flips to nested. */
export function nestedSubSkills(): readonly string[] {
  return EXPECTED_INSTALLED_SKILLS.filter((slug) => !isTopLevelInstallSkill(slug));
}

/**
 * Every skill a `hub connect` / `hub update` installs under `layout`, in install order.
 * Flat is byte-identical to `ALL_SKILLS` (no behaviour change for existing installs); nested
 * additionally ships the operator-policy skills, which only earn a top-level slot once the
 * roster is small enough for the harness to describe every entry.
 */
export function skillsInstalledForLayout(layout: SkillLayout = DEFAULT_SKILL_LAYOUT): readonly string[] {
  if (layout === "flat") return ALL_SKILLS;
  const extra = TOP_LEVEL_INSTALL_SKILLS.filter((slug) => !(ALL_SKILLS as readonly string[]).includes(slug));
  return [...ALL_SKILLS, ...extra];
}

// ---------------------------------------------------------------------------
// SKR-6: shipped bundle skills as first-class hub rows.
//
// The router, the 17 sub-skills, and the closeout skill are installed to disk by `hub connect`
// as a materialization cache and were deliberately excluded from the local-skill mirror
// (`SERAI_MIRROR_EXCLUDED_SLUGS`) so they could not be re-imported as seat-private candidates.
// The side effect was that they never held a hub row at all, so a closeout rating for one of
// them resolved to a synthetic per-content-hash id and was dropped before persistence — the
// skills every governed session loads were the only ones that could never accumulate usage,
// outcome, or attribution evidence.
//
// The fix is a STABLE identity: one deterministic id per (workspace, project, shipped slug),
// byte-identical to the id `applySkillSyncPlan`'s `adopt-local-canonical` branch mints, so the
// lazy closeout adoption and an operator-run `hub sync-skills --apply` converge on ONE row
// instead of forking two.
// ---------------------------------------------------------------------------

/** Every shipped bundle skill, in slug form (router + installed sub-skills + closeout). */
export const SHIPPED_SKILL_SLUGS: readonly string[] = Array.from(
  new Set(ALL_SKILLS.map((name) => slugifySkillName(name)))
);

const SHIPPED_SKILL_SLUG_SET: ReadonlySet<string> = new Set(SHIPPED_SKILL_SLUGS);

/**
 * Is this slug one of Serai's own shipped bundle skills? Slugifies the input so a caller that
 * still holds a display name ("Serai Skill Forge") or a host-supplied variant matches the same
 * set the installer ships.
 */
export function isShippedSkillSlug(slug: string): boolean {
  return SHIPPED_SKILL_SLUG_SET.has(slugifySkillName(slug));
}

/**
 * The STABLE hub id for a shipped bundle skill in one workspace/project scope.
 *
 * INVARIANT (pinned by `packages/core/test/shipped-skill-outcome-persistence.test.ts`): this is
 * byte-identical to the id minted by the `adopt-local-canonical` branch of `applySkillSyncPlan`
 * (`skill-sync.ts`). Two producers, one id — a lazy closeout adoption and a later
 * `hub sync-skills --apply` must not create two rows for the same shipped skill.
 */
export function shippedSkillCandidateId(input: { workspaceId: UUID; projectId?: UUID; slug: string }): UUID {
  return `skill_${sha256(
    `${input.workspaceId}:${input.projectId ?? "global"}:${slugifySkillName(input.slug)}:canonical-adoption`
  ).slice(0, 24)}`;
}

export interface ShippedSkillCandidateInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  /** Slug as scanned/rated; slugified again here so the id and the canonical key cannot drift. */
  slug: string;
  /** Frontmatter `name` — the identity `applySkillOutcomesToDataset` resolves a verdict against. */
  name: string;
  description: string;
  triggerReason: string;
  /** Verbatim SKILL.md bytes, so `renderSkillMarkdown` round-trips to `contentSha`. */
  body: string;
  contentSha: string;
  sourcePath: string;
  /** Provenance of the adopting surface, when the caller knows it. */
  surface?: string;
  rootPath?: string;
  adoptedBy: string;
  adoptedAt: string;
}

/**
 * Build the hub row for a shipped bundle skill. Pure — it writes nothing; the caller decides
 * whether to `appendSkillCandidate` it (upsert by id, so calling twice yields one row).
 *
 * Mirrors the shape `adopt-local-canonical` persists: `origin: "hub-provided"` (custody stays with
 * the bundle, never the seat), `status: "active"` (immediately rankable), revision 1, and a
 * provenance block that names the bytes it was adopted from.
 */
export function createShippedSkillCandidate(input: ShippedSkillCandidateInput): SkillCandidate {
  const slug = slugifySkillName(input.slug);
  const provenance = {
    source: "shipped-bundle-adoption",
    mode: "shipped-bundle",
    slug,
    sourcePath: input.sourcePath,
    contentHash: input.contentSha,
    ...(input.surface ? { surface: input.surface } : {}),
    ...(input.rootPath ? { rootPath: input.rootPath } : {}),
    adoptedBy: input.adoptedBy,
    adoptedAt: input.adoptedAt
  };
  return createSkillCandidate({
    id: shippedSkillCandidateId({ workspaceId: input.workspaceId, projectId: input.projectId, slug }),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    name: input.name,
    description: input.description,
    triggerReason: input.triggerReason,
    status: "active",
    origin: "hub-provided",
    draftContent: input.body,
    draftManifest: { version: 1, provenance },
    evidence: { source: "shipped-bundle-adoption", adoption: provenance }
  });
}

// ---------------------------------------------------------------------------
// SKR-8: the skill body budget.
//
// `serai-codex-fleet/SKILL.md` reached 70,676 body bytes (~17.7k tokens, 18.6% of its
// non-blank lines carrying dated campaign evidence) and passed every gate the repo had,
// because the Skill Content Contract pinned no size and the package validator refused
// "oversized content" without naming a number. A skill body is loaded IN FULL into a
// session that has not yet done any work, so its size is a tax on every future session
// that matches its trigger — the one cost in the skill system that compounds silently.
//
// Two tiers, deliberately asymmetric:
//   warn  2,000 tokens (~8 KB) — the density nudge. 16 of the 18 shipped bundle skills sit
//                                above it today, so it must NOT refuse a write; it names the
//                                cost so an author sees the tax before it compounds.
//   reject 5,000 tokens (~20 KB) — the refusal, matching the hard cap recommended in
//                                reports/skill-management-efficiency-audit-2026-08-07.md
//                                L424-428. Only serai-codex-fleet (17,669) and
//                                serai-agent-bootstrap (6,529) exceed it at the time of
//                                writing; both are listed in
//                                KNOWN_OVERSIZED_SHIPPED_SKILL_SLUGS, which is a DEBT
//                                REGISTER for the on-disk ratchet test and grants no
//                                escape. What keeps the bundle import path working is the
//                                caller-supplied `allowOversizedBundle` on the passive
//                                import boundary, not anything keyed on a name.
//   target 3,000 characters — advisory only, never enforced: the shape an author should
//                                aim a NEW skill at, well inside the warn tier.
//
// Tokens are estimated as `bytes / 4` over the body AFTER frontmatter, the same estimate
// `skillHintBodyTokens` already renders in the hint block, so the number an author is
// refused by is the number the hint line quotes back at them.
// ---------------------------------------------------------------------------

/** Advisory authoring target for a skill body, in characters after frontmatter. Never enforced. */
export const SKILL_BODY_TARGET_CHARS = 3_000;
/** Above this estimated token count a body still validates, with a density warning. */
export const SKILL_BODY_WARN_TOKENS = 2_000;
/** Above this estimated token count a body is refused. */
export const SKILL_BODY_REJECT_TOKENS = 5_000;
/** Bytes per token in the repo-wide `bytes / 4` estimate. */
export const SKILL_BODY_TOKEN_BYTES = 4;

/**
 * A line carrying dated evidence: a campaign date, a "proven on <date>" claim, or a
 * "shipped 20xx" / "as of 20xx" assertion. Such lines rot: they are true on the day they are
 * written and misleading a quarter later, and they belong in `references/`, not in the body
 * every matching session pays for. Case-insensitive so a sentence-initial "Proven on" counts.
 * No `g` flag — `.test()` over lines must not carry `lastIndex` between calls.
 */
export const SKILL_BODY_DATED_LINE_PATTERN = /20[0-9]{2}-[0-9]{2}-[0-9]{2}|live-proven|proven on|shipped 20|as of 20/i;

/** Dated-line share of the non-blank body above which the body earns a freshness warning. */
export const SKILL_BODY_DATED_LINE_WARN_RATIO = 0.1;

// Ported from `skill-markdown.ts` (which owns the inverse of `renderSkillMarkdown`), using the
// OPTIONAL content group from `frontmatter.ts` so a fully-empty block (`---\n---`, what Obsidian
// writes when every property is cleared) is stripped instead of being counted as two body lines.
// Kept local so the budget primitives stay dependency-free; tolerates a leading BOM and CRLF and
// only strips a block at the very start.
const SKILL_BODY_FRONTMATTER_RE = /^\uFEFF?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/;

/** The skill body with a leading YAML frontmatter block removed. Never throws. */
export function stripSkillBodyFrontmatter(body: string): string {
  return body.replace(SKILL_BODY_FRONTMATTER_RE, "");
}

/** Estimated tokens (`bytes / 4`) for a skill body, measured AFTER frontmatter. */
export function skillBodyTokenCount(body: string | undefined): number {
  if (!body) return 0;
  return Math.round(Buffer.byteLength(stripSkillBodyFrontmatter(body), "utf8") / SKILL_BODY_TOKEN_BYTES);
}

export interface SkillBodyDatedLineCount {
  /** Non-blank lines after frontmatter. Blank lines are excluded so whitespace cannot dilute the ratio. */
  bodyLineCount: number;
  datedLineCount: number;
  /** `datedLineCount / bodyLineCount`, or 0 for an empty body. */
  datedLineRatio: number;
}

/** Count the dated-evidence lines in a skill body, measured AFTER frontmatter. */
export function countDatedSkillBodyLines(body: string | undefined): SkillBodyDatedLineCount {
  const lines = stripSkillBodyFrontmatter(body ?? "")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
  const datedLineCount = lines.filter((line) => SKILL_BODY_DATED_LINE_PATTERN.test(line)).length;
  return {
    bodyLineCount: lines.length,
    datedLineCount,
    datedLineRatio: lines.length === 0 ? 0 : datedLineCount / lines.length
  };
}

/**
 * Shipped bundle skills known to exceed `SKILL_BODY_REJECT_TOKENS` — a DEBT REGISTER, not a
 * capability.
 *
 * It grants nothing. An earlier revision keyed the budget escape on this list, which made the
 * escape a *name*: any body claiming the slug `serai-codex-fleet` rode past the reject budget on
 * every surface, including the SSPP/1 decode path, with nothing checking that the bytes were the
 * bundle's. The escape is now an explicit caller option (`allowOversizedBundle`) that defaults to
 * false, and this list survives only so the on-disk ratchet test can tell an acknowledged debt
 * from a new regression.
 *
 * Superset semantics: an entry that has since shrunk under budget is harmless; a shipped skill
 * over budget that is NOT listed here is a regression the ratchet must catch.
 */
export const KNOWN_OVERSIZED_SHIPPED_SKILL_SLUGS: readonly string[] = Object.freeze([
  "serai-codex-fleet",
  "serai-agent-bootstrap"
]);
