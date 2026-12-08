/**
 * skill-usage-priority.v0 — the stable import path for derived skill attention.
 *
 * The derivation itself lives in `skill-forge/usage.ts`, beside the `skillViewEvidence` markers it
 * reads. `skill-gardener.ts` orders its repair queue with it and sits on the slim hook entry's eager
 * import graph (hook -> in-memory store -> metric snapshots -> hub health -> gardener), so a
 * separate module here would link one more packages/core module into every hook process
 * (`apps/cli/test/hook-import-graph.test.ts`, `CORE_MODULE_CEILING`). The gardener imports from
 * `skill-forge/usage.ts` directly; this file only keeps the public path and the core barrel entry.
 */
export {
  DEFAULT_SKILL_ATTENTION_WINDOW_DAYS,
  SKILL_ATTENTION_QUIET_DAYS,
  SKILL_ATTENTION_DORMANT_DAYS,
  compareSkillAttentionRecency,
  deriveSkillAttention,
  emptySkillAttention,
  projectSkillAttentionRecords,
  skillAttentionRank,
  type SkillAttentionSignalKind,
  type SkillAttentionBucket,
  type SkillAttentionRecord,
  type SkillAttentionOptions,
  type SkillAttention,
  type SkillAttentionSource
} from "./skill-forge/usage.js";
