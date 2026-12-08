import { createHash } from "node:crypto";
import {
  buildSkillProvenanceStamp,
  parseSkillMarkdown,
  skillCanonicalBody,
  skillContentDigest,
  stampSkillProvenance,
  type SkillProvenanceOrigin
} from "@serai/core";

/** Only the package entrypoint owns a stamp; support files retain all their bytes. */
export function canonicalSkillFileContent(relPath: string, content: string): string {
  return relPath === "SKILL.md" ? skillCanonicalBody(content) : content;
}

export function stampInstalledSkill(body: string, input: {
  origin: SkillProvenanceOrigin;
  now?: string;
  skillId?: string;
  status?: string;
  bundleVersion?: string;
}): string {
  return stampSkillProvenance(body, buildSkillProvenanceStamp({
    contentSha: skillContentDigest(body),
    origin: input.origin,
    status: input.status ?? "active",
    skillId: input.skillId,
    bundleVersion: input.bundleVersion ?? createHash("sha256").update(skillCanonicalBody(body)).digest("hex"),
    verifiedAt: input.now ?? new Date().toISOString()
  }));
}

/** Preserve the original write timestamp when the content and provenance still agree. */
export function sameInstalledSkillFile(relPath: string, current: string, desired: string): boolean {
  if (current === desired) return true;
  if (relPath !== "SKILL.md" || skillCanonicalBody(current) !== skillCanonicalBody(desired)) return false;
  const before = parseSkillMarkdown(current).provenance;
  const after = parseSkillMarkdown(desired).provenance;
  if (!after) return true;
  if (!before) return false;
  return before.contentSha === after.contentSha && before.skillId === after.skillId
    && before.bundleVersion === after.bundleVersion && before.origin === after.origin
    && before.status === after.status && before.trust === after.trust;
}
