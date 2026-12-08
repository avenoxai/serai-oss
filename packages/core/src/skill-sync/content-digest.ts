import { sha256 } from "../receipt.js";
import { stripSkillProvenanceStamp } from "./provenance.js";

/**
 * SKR-16 — the ONE canonical content digest for a SKILL.md body.
 *
 * Before this existed there were two, and they could never agree:
 *  - `normalizeImportedSkill` (import-normalize.ts) derived `contentSha` from core `sha256`,
 *    which hashes `stableJson(value)` — for a string that is `JSON.stringify(s)`, i.e. the
 *    QUOTED form, not the raw bytes.
 *  - `canonicalLocalSkills()` (apps/cli/src/sync-skills.ts) hashed the RAW bytes with
 *    `createHash("sha256").update(content)`.
 *
 * `planSkillSync` compares those two values (`canonicalMatchesLocal`, skill-sync.ts), so the
 * comparison was structurally false for every skill on every machine and `adopt-local-canonical`
 * / `shipped-bundle` adoption had never fired since it shipped in `c779e50d9`. Wave-1 lane O hit
 * the same wall in `local-skill-outcome-overlay.ts` and worked around it locally; this helper is
 * the unification, so a third caller cannot re-introduce the fork.
 *
 * The `sha256` (stableJson) side is the one kept: it is what every durable `skill_sync_state`
 * row and every `SkillCandidate.evidence.contentHash` already carries, so changing it would make
 * every previously-synced skill read as locally modified on the next scan. `canonicalLocalSkills`
 * had no persisted consumers precisely because it never matched anything.
 *
 * The digest is taken over the body with any `x-serai:` provenance stamp REMOVED, so writing a
 * stamp into an installed file cannot change its identity (see `skill-sync/provenance.ts`).
 */

/**
 * The bytes that define a skill's identity: the document minus the hub's own provenance stamp.
 * Use this whenever two skill bodies must be compared for equality across a hub write.
 */
export function skillCanonicalBody(markdown: string): string {
  return stripSkillProvenanceStamp(markdown);
}

/**
 * The canonical content digest of a SKILL.md body. Stable across stamping, re-stamping, and
 * un-stamping; equal for two files whose substantive content is identical.
 */
export function skillContentDigest(markdown: string): string {
  return sha256(skillCanonicalBody(markdown));
}
