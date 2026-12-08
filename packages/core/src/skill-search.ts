import { defaultSkillForgeEmbeddingProvider, prepareSkillForgeEmbeddings, skillForgeEmbeddingMetadata } from "./skill-forge.js";
import { resolveSkillEmbeddingSearchLimit } from "./skill-forge/retrieval.js";
import { isSkillLoadableByActor } from "./skills.js";
import type { HubStore } from "./store.js";
import type { SkillCandidate, UUID } from "./types.js";
import type { HubTuning } from "./tuning/types.js";
import type { SkillEmbeddingSpaceMismatch } from "./skill-forge/prepare-embeddings.js";

export type SkillSearchAnnStatus = "skipped-no-query" | "ok" | "empty" | "error";

export interface SkillSearchAnnPlan {
  annCandidates: SkillCandidate[];
  status: SkillSearchAnnStatus;
  degraded: boolean;
  reason?: string;
  provider: string;
  /** Advisory only: the configured query/write space differs from the live-data pin. */
  spaceMismatch?: SkillEmbeddingSpaceMismatch;
}

export type SkillSearchAnnDiagnostics = Omit<SkillSearchAnnPlan, "annCandidates"> & { candidateCount: number };

export function summarizeSkillSearchAnnPlan(plan: SkillSearchAnnPlan): SkillSearchAnnDiagnostics {
  const { annCandidates, ...diagnostics } = plan;
  return { ...diagnostics, candidateCount: annCandidates.length };
}

export interface ResolveSkillSearchAnnPlanInput {
  store: Pick<HubStore, "snapshot" | "searchSkillsByEmbedding">;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  query?: string;
  limit?: number;
  tuning?: HubTuning;
  env?: Record<string, string | undefined>;
}

function inSkillSearchScope(skill: Pick<SkillCandidate, "workspaceId" | "scope" | "projectId" | "status" | "duplicateOf">, workspaceId: UUID, projectId?: UUID): boolean {
  return skill.workspaceId === workspaceId &&
    (skill.scope === "global" || Boolean(projectId && skill.projectId === projectId)) &&
    skill.status !== "archived" &&
    skill.status !== "deprecated" &&
    !skill.duplicateOf;
}


function legacyLexicalEmbeddingMetadata() {
  return skillForgeEmbeddingMetadata({
    provider: defaultSkillForgeEmbeddingProvider.name,
    model: defaultSkillForgeEmbeddingProvider.model,
    inputVersion: defaultSkillForgeEmbeddingProvider.inputVersion,
    dims: defaultSkillForgeEmbeddingProvider.dimensions
  });
}

function usesLegacyLexicalEmbedding(skill: SkillCandidate): boolean {
  const expected = legacyLexicalEmbeddingMetadata();
  const actual = skill.embeddingMetadata;
  return Boolean(
    skill.embedding?.length &&
    actual &&
    actual.provider === expected.provider &&
    actual.model === expected.model &&
    actual.inputVersion === expected.inputVersion &&
    actual.dims === expected.dims
  );
}

function hasLegacyLexicalEmbeddings(skills: readonly SkillCandidate[]): boolean {
  return skills.some(usesLegacyLexicalEmbedding);
}

function mergeAnnCandidates(...groups: Array<readonly SkillCandidate[]>): SkillCandidate[] {
  const byId = new Map<UUID, SkillCandidate>();
  for (const group of groups) {
    for (const skill of group) {
      if (!byId.has(skill.id)) byId.set(skill.id, skill);
    }
  }
  return [...byId.values()];
}


export async function resolveSkillSearchAnnPlan(input: ResolveSkillSearchAnnPlanInput): Promise<SkillSearchAnnPlan> {
  const query = input.query?.trim();
  const env = input.env ?? process.env;
  let provider = env.SERAI_SKILL_FORGE_EMBEDDING_PROVIDER?.trim() || "auto";
  if (!query) {
    return { annCandidates: [], status: "skipped-no-query", degraded: false, provider };
  }

  try {
    const snapshot = input.store.snapshot();
    const scopedSkills = snapshot.skills
      .filter((skill) => inSkillSearchScope(skill, input.workspaceId, input.projectId))
      .filter((skill) => isSkillLoadableByActor({ ...input, dataset: snapshot, skill }));
    const useLegacyLexical = hasLegacyLexicalEmbeddings(scopedSkills);
    const prepared = useLegacyLexical && !env.SERAI_SKILL_FORGE_EMBEDDING_PROVIDER?.trim()
      ? {
        queryEmbedding: undefined,
        skillEmbeddings: new Map<UUID, never>(),
        lowConfidence: false
      }
      : await prepareSkillForgeEmbeddings({
        queryText: query,
        env
      });
    if (prepared.queryEmbedding?.metadata.provider === defaultSkillForgeEmbeddingProvider.name) {
      provider = defaultSkillForgeEmbeddingProvider.name ?? provider;
    }
    const legacyCandidates = useLegacyLexical
      ? await input.store.searchSkillsByEmbedding({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        queryEmbedding: defaultSkillForgeEmbeddingProvider.embedText(query),
        queryEmbeddingMetadata: legacyLexicalEmbeddingMetadata(),
        limit: resolveSkillEmbeddingSearchLimit(input.limit, input.tuning),
        viewerActorId: input.actorId
      })
      : [];
    const primaryCandidates = prepared.queryEmbedding?.vector.length
      ? await input.store.searchSkillsByEmbedding({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        queryEmbedding: prepared.queryEmbedding.vector,
        queryEmbeddingMetadata: prepared.queryEmbedding.metadata,
        limit: resolveSkillEmbeddingSearchLimit(input.limit, input.tuning),
        viewerActorId: input.actorId
      })
      : [];
    const annCandidates = mergeAnnCandidates(legacyCandidates, primaryCandidates)
      .filter((skill) => isSkillLoadableByActor({ ...input, dataset: snapshot, skill }));
    if (useLegacyLexical && legacyCandidates.length > 0) {
      provider = provider === "auto" || provider === defaultSkillForgeEmbeddingProvider.name
        ? defaultSkillForgeEmbeddingProvider.name ?? provider
        : `${defaultSkillForgeEmbeddingProvider.name ?? "legacy-lexical"}+${provider}`;
    }
    if (!prepared.queryEmbedding?.vector.length && legacyCandidates.length === 0) {
      return {
        annCandidates: [],
        status: "error",
        degraded: true,
        provider,
        reason: prepared.error ?? "query embedding was unavailable",
        ...(prepared.spaceMismatch ? { spaceMismatch: prepared.spaceMismatch } : {})
      };
    }

    return {
      annCandidates,
      status: annCandidates.length > 0 ? "ok" : "empty",
      degraded: prepared.lowConfidence,
      provider,
      ...(prepared.error ? { reason: prepared.error } : {}),
      ...(prepared.spaceMismatch ? { spaceMismatch: prepared.spaceMismatch } : {})
    };
  } catch (error) {
    return {
      annCandidates: [],
      status: "error",
      degraded: true,
      provider,
      reason: error instanceof Error ? error.message : String(error)
    };
  }
}
