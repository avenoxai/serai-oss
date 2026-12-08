import {
  applyPreparedSkillForgeEmbeddings,
  type PreparedSkillForgeEmbeddings,
  type SkillCandidate
} from "@serai/core";
import { locateVerbTokens } from "../dispatch/verb-argv.js";
import type { SkillsCommandContext, SkillsCommandInput, SkillsVerbHandler } from "./skills/context.js";
import {
  runRecordContribution,
  runAddSkill,
  runSkillSave,
  runSkillValidate,
  runSkillMerge,
  runSkillInstall
} from "./skills/authoring.js";
import {
  runEnrichmentFeedback,
  runSkill,
  runSkillRate,
  runSkillGet,
  runSkillUse,
  runSkillApply,
  runSkillList,
  runSkillFind
} from "./skills/consumption.js";
import {
  runSkillForge,
  runSkillForgeAggregate,
  runSkillForgeFeedback,
  runSkillForgeDismiss,
  runSkillCuration
} from "./skills/forge.js";
import {
  runSkillDoctor,
  runSkillImprovementsList,
  runSkillImprovementsResolve,
  runGardenerRun,
  runSkillRollback,
  runSyncSkills,
  runSkillEmbedBackfill
} from "./skills/maintenance.js";

// The public surface of this module is unchanged by the A-CLI-05 split: every name it exported
// before is still exported from here.
export type { SkillsCommandInput } from "./skills/context.js";
export { publicHubMcpToolNames, type SkillDoctorCloseoutSection } from "./skills/maintenance.js";
export {
  SKILL_FORGE_CLUSTER_READOUT_LIMIT,
  scopedSkillForgeClusterReadout,
  type SkillForgeClusterReadout,
  type SkillForgeClusterSummary
} from "./skills/forge.js";

/**
 * A14 §5: the six `skill <sub>` labels that are pure delegations. They must produce byte-identical
 * JSON to the dashed verb they stand for, so they are re-spelled into that verb's own argv and run
 * its existing handler rather than getting a parallel implementation.
 */
const SKILL_SUBVERB_DELEGATES: Readonly<Record<string, string>> = {
  "skill:get": "skill-get",
  "skill:find": "skill-find",
  "skill:list": "skill-list",
  "skill:forge": "skill-forge",
  "skill:doctor": "skill-doctor",
  "skill:rollback": "skill-rollback",
  "skill:sync": "sync-skills"
};

/** Re-spell `["skill", "get", ...rest]` as `["skill-get", ...rest]` for a delegated verb. */
function delegatedSkillArgv(argv: readonly string[], command: string, delegate: string): string[] {
  // Swap the verb tokens (one for `skill:get`, two for `skill get`) for the delegate and keep every
  // other token byte-for-byte; the colon token is the whole verb, never a positional.
  const located = locateVerbTokens(argv, command);
  if (located) return [...argv.slice(0, located.begin), delegate, ...argv.slice(located.end)];
  const headIndex = argv.indexOf("skill");
  if (headIndex < 0) return [delegate, ...argv];
  return [...argv.slice(0, headIndex), delegate, ...argv.slice(headIndex + 1)];
}

/**
 * Every skills verb, by the label `handleSkillsCommand` resolves (A14 delegate labels are
 * re-spelled first, so they are not keys here). A Map, not an object literal, so a label that
 * happens to name an `Object.prototype` member can never resolve to a handler.
 */
const SKILLS_VERB_HANDLERS: ReadonlyMap<string, SkillsVerbHandler> = new Map<string, SkillsVerbHandler>([
  // authoring (authoring.ts)
  ["record-contribution", runRecordContribution],
  ["add-skill", runAddSkill],
  ["skill:save", runSkillSave],
  ["skill-validate", runSkillValidate],
  ["skill-merge", runSkillMerge],
  ["skill-install", runSkillInstall],
  // consumption (consumption.ts)
  ["enrichment-feedback", runEnrichmentFeedback],
  ["skill", runSkill],
  ["skill:rate", runSkillRate],
  ["skill-get", runSkillGet],
  ["skill-use", runSkillUse],
  ["skill-apply", runSkillApply],
  ["skill-list", runSkillList],
  ["skill-find", runSkillFind],
  // forge (forge.ts)
  ["skill-forge", runSkillForge],
  ["skill-forge-aggregate", runSkillForgeAggregate],
  ["skill-forge-feedback", runSkillForgeFeedback],
  ["skill-forge-dismiss", runSkillForgeDismiss],
  ["skill-curation", runSkillCuration],
  // maintenance (maintenance.ts)
  ["skill-doctor", runSkillDoctor],
  ["skill-rollback", runSkillRollback],
  ["skill-improvements:list", runSkillImprovementsList],
  ["skill-improvements", runSkillImprovementsList],
  ["skill-improvements:resolve", runSkillImprovementsResolve],
  ["gardener-run", runGardenerRun],
  ["sync-skills", runSyncSkills],
  ["skill-embed-backfill", runSkillEmbedBackfill]
]);

/**
 * The `hub` skills verbs. Resolves the verb once (A14 `skill <sub>` delegates re-spelled to the
 * dashed verb they stand for), builds the per-call {@link SkillsCommandContext}, and runs that verb's
 * handler from {@link SKILLS_VERB_HANDLERS}.
 */
export async function handleSkillsCommand(input: SkillsCommandInput): Promise<unknown> {
  const { runtimeStore } = input;
  // A14 §5: `skill get|find|list|forge|doctor|sync` ARE the existing verbs. Re-spell the label and
  // the argv once, here, so the delegate runs its own unmodified handler and the JSON is identical —
  // no parallel implementation to drift.
  const delegate = SKILL_SUBVERB_DELEGATES[input.command];
  const command = delegate ?? input.command;
  const argv = delegate ? delegatedSkillArgv(input.argv, input.command, delegate) : input.argv;

  const cachePreparedSkillEmbeddings = (skills: SkillCandidate[], prepared: PreparedSkillForgeEmbeddings): void => {
    for (const skill of applyPreparedSkillForgeEmbeddings({ skills, prepared })) {
      runtimeStore.appendSkillCandidate(skill);
    }
  };

  const run = SKILLS_VERB_HANDLERS.get(command);
  if (!run) throw new Error(`Unsupported skills command: ${command}`);
  const ctx: SkillsCommandContext = {
    ...input,
    command,
    argv,
    input,
    cachePreparedSkillEmbeddings,
    dispatch: handleSkillsCommand
  };
  return run(ctx);
}
