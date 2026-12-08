import {
  isSkillLoadableByActor,
  skillReadRecordFromCandidate,
  slugifySkillName,
  type SkillReadRecord
} from "./skills.js";
import type { HubDataset, SkillCandidate, UUID } from "./types.js";

function inSkillScope(
  skill: Pick<SkillCandidate, "workspaceId" | "scope" | "projectId">,
  workspaceId: UUID,
  projectId?: UUID
): boolean {
  if (skill.workspaceId !== workspaceId) return false;
  if (skill.scope === "global") return true;
  return Boolean(projectId && skill.projectId === projectId);
}

export interface SkillFindResult extends SkillReadRecord {
  slug: string;
  score: number;
  basis: Array<"exact" | "substring" | "lexical" | "semantic" | "usage">;
}

const LEXICAL_FIELDS = [
  ["name", 1],
  ["description", 0.7],
  ["triggerReason", 0.45],
  ["draftContent", 0.2]
] as const;

function queryTokens(query: string): string[] {
  return [...new Set(query.toLowerCase().replace(/[^a-z0-9._-]+/g, " ").split(/\s+/)
    .filter((token) => token.length >= 3))];
}

function lexicalScores(skills: readonly SkillCandidate[], query: string): Map<UUID, number> {
  const tokens = queryTokens(query);
  if (tokens.length === 0) return new Map();
  const documents = skills.map((skill) => LEXICAL_FIELDS
    .map(([field]) => skill[field] ?? "").join(" ").toLowerCase());
  const idf = new Map(tokens.map((token) => {
    const documentFrequency = documents.filter((document) => document.includes(token)).length;
    return [token, Math.log((documents.length + 1) / (documentFrequency + 1)) + 1];
  }));
  const denominator = tokens.reduce((total, token) => total + idf.get(token)!, 0);

  return new Map(skills.map((skill) => {
    const fields = LEXICAL_FIELDS.map(([field, weight]) => [
      (skill[field] ?? "").toLowerCase(), weight
    ] as const);
    const weightedMatches = tokens.reduce((total, token) => {
      const fieldWeight = Math.max(0, ...fields
        .filter(([value]) => value.includes(token))
        .map(([, weight]) => weight));
      return total + fieldWeight * idf.get(token)!;
    }, 0);
    return [skill.id, weightedMatches / denominator];
  }));
}

export function findSkills(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  query: string;
  annCandidates?: readonly SkillCandidate[];
  limit?: number;
}): SkillFindResult[] {
  const query = input.query.trim();
  const limit = Math.max(1, Math.min(20, Math.floor(input.limit ?? 10)));
  const annIds = new Map((input.annCandidates ?? []).map((skill, index) => [skill.id, index]));
  const candidates = new Map(input.dataset.skills.map((skill) => [skill.id, skill]));
  for (const skill of input.annCandidates ?? []) {
    if (!candidates.has(skill.id)) candidates.set(skill.id, skill);
  }
  const eligible = [...candidates.values()]
    .filter((skill) => inSkillScope(skill, input.workspaceId, input.projectId))
    .filter((skill) => isSkillLoadableByActor({ ...input, skill }))
    .filter((skill) => skill.status !== "archived" && skill.status !== "deprecated");
  const lexical = lexicalScores(eligible, query);
  return eligible
    .map((skill): SkillFindResult => {
      const skillSlug = slugifySkillName(skill.name);
      const querySlug = slugifySkillName(query);
      const exact = skill.id === query || skillSlug === querySlug || skill.name.toLowerCase() === query.toLowerCase();
      const substring = Boolean(querySlug) && (skillSlug.includes(querySlug) || skill.name.toLowerCase().includes(query.toLowerCase()));
      const lex = lexical.get(skill.id) ?? 0;
      const annIndex = annIds.get(skill.id);
      const semantic = annIndex === undefined ? 0 : Math.max(0, 1 - annIndex / Math.max(1, annIds.size));
      const usage = input.dataset.skillUsage.find((record) => record.skillId === skill.id)?.useCount ?? 0;
      // Popularity may break ties between relevant results, never manufacture a
      // match for an unrelated query. Empty-query listing remains supported.
      const relevant = exact || substring || lex > 0 || semantic > 0 || !query;
      const usageScore = relevant ? Math.min(0.1, usage / 100) : 0;
      const basis: SkillFindResult["basis"] = [];
      if (exact) basis.push("exact");
      if (!exact && substring) basis.push("substring");
      if (lex > 0) basis.push("lexical");
      if (semantic > 0) basis.push("semantic");
      if (usageScore > 0) basis.push("usage");
      const score = Math.min(1, Math.max(exact ? 1 : 0, lex * 0.68 + semantic * 0.24 + usageScore));
      return {
        ...skillReadRecordFromCandidate(input.dataset, skill),
        slug: skillSlug,
        score: Number(score.toFixed(4)),
        basis
      };
    })
    .filter((skill) => skill.score > 0 || !query)
    .sort((left, right) => {
      const leftMatchRank = left.basis.includes("exact") ? 2 : left.basis.includes("substring") ? 1 : 0;
      const rightMatchRank = right.basis.includes("exact") ? 2 : right.basis.includes("substring") ? 1 : 0;
      return rightMatchRank - leftMatchRank || right.score - left.score || left.name.localeCompare(right.name);
    })
    .slice(0, limit);
}

export interface SkillResolutionReadStore {
  snapshot(): HubDataset;
  getSkillTargeted?: (input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    requested: string;
  }) => Promise<{ candidate?: SkillCandidate }>;
  listSkillBodiesTargeted?: (input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    limit?: number;
  }) => Promise<{ candidates: SkillCandidate[] }>;
}

/**
 * Populate the current process snapshot with bounded, read-only candidates needed by an
 * explicit load/apply request. Supabase command hydration deliberately omits or windows the
 * full skill corpus; this read-through keeps exact IDs and lexical/ANN query results loadable
 * without enqueueing candidate writes.
 */
export async function prepareSkillResolutionSnapshot(input: {
  store: SkillResolutionReadStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  skillId?: UUID;
  query?: string;
  annCandidates?: readonly SkillCandidate[];
}): Promise<HubDataset> {
  const snapshot = input.store.snapshot();
  if (input.skillId) {
    const alreadyResolved = resolveSkillForUse({
      dataset: snapshot,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      skillId: input.skillId
    });
    if (alreadyResolved) return snapshot;
  }

  const candidates: SkillCandidate[] = [...(input.annCandidates ?? [])];
  if (input.skillId && input.store.getSkillTargeted) {
    const targeted = await input.store.getSkillTargeted({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      requested: input.skillId
    });
    if (targeted.candidate) candidates.push(targeted.candidate);
  } else if (input.query?.trim() && input.store.listSkillBodiesTargeted) {
    const targeted = await input.store.listSkillBodiesTargeted({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      limit: 200
    });
    candidates.push(...targeted.candidates);
  }

  for (const candidate of candidates) {
    if (!snapshot.skills.some((existing) => existing.id === candidate.id)) {
      // Read-through cache only: appendSkillCandidate would enqueue an unauthorized write.
      snapshot.skills.push(candidate);
    }
  }
  return snapshot;
}

export function resolveSkillForUse(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  skillId?: UUID;
  query?: string;
  annCandidates?: readonly SkillCandidate[];
}): SkillCandidate | undefined {
  if (input.skillId) {
    return input.dataset.skills.find((skill) =>
      skill.id === input.skillId &&
      inSkillScope(skill, input.workspaceId, input.projectId) &&
      isSkillLoadableByActor({ ...input, skill })
    );
  }
  const query = input.query?.trim();
  if (!query) return undefined;
  const exact = input.dataset.skills.find((skill) =>
    inSkillScope(skill, input.workspaceId, input.projectId) &&
    isSkillLoadableByActor({ ...input, skill }) &&
    (skill.id === query || slugifySkillName(skill.name) === slugifySkillName(query) || skill.name.toLowerCase() === query.toLowerCase())
  );
  if (exact) return exact;
  const [best] = findSkills({ ...input, query, limit: 1 });
  return best ? input.dataset.skills.find((skill) => skill.id === best.id) : undefined;
}
