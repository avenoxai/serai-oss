import { slugifySkillName } from "../skills.js";
import type { SkillForgeAction } from "../types.js";

/**
 * autoskill-0912 §13 N23 — the lesson-layer content contract, checked in rather than prompted.
 *
 * The hub has never told an agent what a skill IS. It told it which verb to call. The result is
 * visible in the corpus: bodies that quote a transcript, bodies named for the day they were
 * learned, and the same lesson written three times under three slugs. Hermes solved this with a
 * content contract carried in the review prompt; Serai carries it as a constant so the CLI, the
 * Stop brief, and any future surface render the SAME rules and a reviewer can diff them.
 *
 * These rules are a Serai-neutral restatement of that contract, not a copy of it: the wording,
 * the ids, and the ordering are ours, and nothing here names a Hermes tool, file, or prompt.
 *
 * Deliberately free of digits. A rule that carries a number invites the exact failure rule
 * `no-incident-identifiers` forbids — a skill body that reads like an incident report.
 */
export interface SkillLessonRule {
  /** Stable kebab id. Renderers may cite it; it is not a durable resource key. */
  id: string;
  /** One imperative rule. Procedure, not description. */
  rule: string;
}

/** The content contract. Ordered; at most eight rules, because a contract nobody reads is not one. */
export const SKILL_LESSON_LAYER_CONTRACT: readonly SkillLessonRule[] = [
  {
    id: "procedure-first",
    rule:
      "Write the procedure: the commands to run, the order to run them in, and the decision at each fork. " +
      "A skill is a path a later agent can walk, not a description of one."
  },
  {
    id: "pitfall-is-a-rule",
    rule:
      "Turn a pitfall into one generalizable imperative rule plus a single clause saying why. " +
      "Name the behaviour to change, never the run that taught it."
  },
  {
    id: "no-incident-identifiers",
    rule:
      "Never carry an issue number, a pull-request number, a ticket id, a date, or quoted operator text as content. " +
      "Those identify an incident; a skill teaches a behaviour that outlives it."
  },
  {
    id: "one-rule-per-lesson",
    rule:
      "Search the skill before adding to it. The same lesson learned twice is still one rule: sharpen the rule " +
      "already written instead of appending a near-duplicate beside it."
  },
  {
    id: "no-host-doc-duplication",
    rule:
      "Never restate repository guidance or a tool schema the agent already receives. " +
      "A skill adds only what the surrounding context does not already say."
  },
  {
    id: "always-on-in-skill-md",
    rule:
      "Keep always-on rules in SKILL.md whole. A support file carries sometimes-needed depth only, and it is " +
      "named for the topic it teaches, never for an incident or the day it happened."
  },
  {
    id: "fix-in-place",
    rule:
      "Correct a wrong rule where it is written. Never append a contradiction under it — an UPDATE note leaves " +
      "two rules in the file and the reader cannot tell which one holds."
  },
  {
    id: "read-before-write",
    rule:
      "Read the target skill before writing it. Ground the edit in the file as it stands, not in a recollection " +
      "of what it used to say."
  }
];

/**
 * §13 N24 — the four-rung action ladder in Hermes order: patch what is loaded, then patch what
 * exists, then add depth beside it, and only then mint a new umbrella. `record-no-skill` is not a
 * rung: it is the outcome when no rung applies or when new skills are gated.
 *
 * `chooseAction` (`./decision.ts`) walks these rungs in this order and takes the first whose guard
 * holds. The guards are mutually exclusive by construction, so this array is the single statement
 * of precedence and the function cannot disagree with it silently.
 */
export const SKILL_ACTION_LADDER = [
  "update-loaded-skill",
  "update-existing-skill",
  "add-support-file",
  "create-umbrella-skill"
] as const;

export type SkillLadderAction = (typeof SKILL_ACTION_LADDER)[number];

export interface SkillLadderRung {
  action: SkillLadderAction;
  /** One line: when this rung applies. */
  rule: string;
}

export const SKILL_ACTION_LADDER_RUNGS: readonly SkillLadderRung[] = [
  {
    action: "update-loaded-skill",
    rule: "Patch the skill this session already loaded — the lesson belongs where the agent just read it."
  },
  {
    action: "update-existing-skill",
    rule: "Patch the existing skill that already covers this workflow, in place, as its next revision."
  },
  {
    action: "add-support-file",
    rule:
      "Add a support file under that existing skill when the depth is only sometimes needed: topical depth under " +
      "references/, copyable bodies under templates/, runnable helpers under scripts/, plus one pointer line in SKILL.md."
  },
  {
    action: "create-umbrella-skill",
    rule:
      "Only when no skill covers this class of work: create one umbrella named for the class — never for an error " +
      "string, an incident, or a fix."
  }
];

/**
 * The prefilled save, and the only save copy the hub emits.
 *
 * Deliberately carries NO scope flag. `--workspace`/`--project`/`--actor` are resolved from the
 * repo-local binding and the durable token; every flag printed in an example is a flag the next
 * agent believes is required.
 */
export function skillSaveCommand(slug: string): string {
  return `hub skill save ${slug} --contentFile -`;
}

/** Read the body you are about to replace. Rung discipline, not a courtesy. */
export const SKILL_BRIEF_READ_FIRST_LINE = "read first: hub skill get <slug>";

/** Why an existing slug needs no new name. */
export const SKILL_SAVE_EXISTING_NOTE = "existing slug updates in place as the next revision";

/** Why a new slug needs no `--name`/`--description` flags. */
export const SKILL_SAVE_NEW_NOTE = "frontmatter supplies name/description/trigger";

/** The closeout escape hatch, for the Stop that genuinely taught nothing durable. */
export const SKILL_BRIEF_NO_SKILL_LINE = 'no skill: hub skill forge --noSkillReason "<why>"';

export interface SkillLessonBriefInput {
  /**
   * The skill the lesson lands on. Slugified through the same transform the install path uses, so
   * the printed command and the on-disk directory cannot drift. Absent → the new-skill form.
   */
  targetSkillName?: string;
  /**
   * Forge action, when the caller has one. `create-umbrella-skill` renders the new-skill form even
   * when a target name is present (the name is the proposed candidate, not an existing slug).
   */
  action?: SkillForgeAction;
}

/** True when the brief should print the new-slug form rather than the existing-slug form. */
function isNewSkillBrief(input: SkillLessonBriefInput): boolean {
  if (input.action === "create-umbrella-skill") return true;
  return !input.targetSkillName?.trim();
}

/**
 * The prefilled save line, exactly one form per call. `<new-slug>` stays a placeholder only when
 * the caller supplied no name to slugify — a slug is derived, never invented.
 */
export function renderSkillSaveLine(input: SkillLessonBriefInput = {}): string {
  const name = input.targetSkillName?.trim();
  if (isNewSkillBrief(input)) {
    const slug = name ? slugifySkillName(name) : "<new-slug>";
    return `${skillSaveCommand(slug)}  (${SKILL_SAVE_NEW_NOTE})`;
  }
  return `${skillSaveCommand(slugifySkillName(name!))}  (${SKILL_SAVE_EXISTING_NOTE})`;
}

/**
 * The full brief: the content contract, the ladder in Hermes order, and the prefilled save.
 * Returned as lines so a human renderer and a JSON surface can share one source.
 */
export function renderSkillLessonBrief(input: SkillLessonBriefInput = {}): string[] {
  return [
    "What a skill is (write the rule, not the incident):",
    ...SKILL_LESSON_LAYER_CONTRACT.map((entry) => `- ${entry.id}: ${entry.rule}`),
    "Action ladder (take the highest rung that applies):",
    ...SKILL_ACTION_LADDER_RUNGS.map((rung, index) => `${index + 1}. ${rung.action} — ${rung.rule}`),
    "Save it:",
    `  ${SKILL_BRIEF_READ_FIRST_LINE}`,
    `  ${renderSkillSaveLine(input)}`,
    `  ${SKILL_BRIEF_NO_SKILL_LINE}`
  ];
}
