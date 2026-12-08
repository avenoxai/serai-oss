import {
  DEFAULT_EMBEDDING_DIMENSIONS,
  DEFAULT_GEMINI_EMBEDDING_MODEL,
  DeterministicEmbeddingProvider,
  GEMINI_EMBEDDING_INPUT_VERSION,
  GEMINI_EMBEDDING_PROVIDER_NAME,
  GeminiEmbeddingProvider,
  type EmbeddingProvider
} from "../embedding.js";
import { redactSecretsForEmbedding } from "../encryption.js";
import type { SkillCandidate, SkillEmbeddingMetadata, UUID } from "../types.js";
import {
  defaultSkillForgeEmbeddingProvider,
  isRemoteSkillForgeEmbeddingProvider,
  PINNED_SKILL_EMBEDDING_SPACE,
  RemoteEmbeddingProvider,
  skillForgeEmbeddingDimensions,
  skillForgeEmbeddingMetadata,
  skillForgeRemoteEmbeddingInputVersion,
  skillForgeRemoteEmbeddingProviderName,
  skillForgeRemoteEmbeddingsDefaultBaseUrl,
  skillForgeRemoteEmbeddingsDefaultModel,
  type SkillForgeEmbeddingProvider
} from "./embeddings.js";

type EnvLike = Record<string, string | undefined>;

export interface PreparedSkillForgeEmbedding {
  vector: number[];
  metadata: SkillEmbeddingMetadata;
  lowConfidence?: boolean;
}

export interface PreparedSkillForgeEmbeddings {
  queryEmbedding?: PreparedSkillForgeEmbedding;
  skillEmbeddings: Map<UUID, PreparedSkillForgeEmbedding>;
  lowConfidence: boolean;
  error?: string;
  /**
   * OD4 advisory (DESIGN §14 N31). Present only when the CONFIGURED embedding space differs from
   * `PINNED_SKILL_EMBEDDING_SPACE` — the space every stored skill vector is actually in. Never an
   * error, never a ranking input: a mismatch means the query vector cannot compare against stored
   * vectors, so retrieval silently degrades to lexical ties, and the operator needs to be told.
   *
   * Only populated when `env` was passed explicitly AND no provider was injected (an injected
   * provider makes the env's opinion irrelevant). The hermetic deterministic branch never warns.
   */
  spaceMismatch?: SkillEmbeddingSpaceMismatch;
}

export interface PrepareSkillForgeEmbeddingsInput {
  queryText?: string;
  skills?: SkillCandidate[];
  provider?: EmbeddingProvider;
  fallbackProvider?: SkillForgeEmbeddingProvider;
  env?: EnvLike;
  dimensions?: number;
  /**
   * D1 failure posture: when true (or when the selected provider is the remote one), a provider
   * error SKIPS the embedding instead of falling back to the deterministic/lexical provider —
   * a record that should be embedded remotely must never be stamped with lexical vectors (mixed
   * spaces are worse than missing vectors). The record is left eligible for the next backfill.
   */
  disableDeterministicFallback?: boolean;
}

const REMOTE_EMBEDDING_ALIASES = new Set(["remote", "openrouter", "openai", "openai-compatible"]);

function remoteEmbeddingApiKey(env: EnvLike): string | undefined {
  const key = env.SERAI_EMBEDDINGS_API_KEY?.trim() || env.OPENROUTER_API_KEY?.trim();
  return key ? key : undefined;
}

export function skillForgeRemoteEmbeddingsConfigured(env: EnvLike = process.env): boolean {
  return remoteEmbeddingApiKey(env) !== undefined;
}

export function createRemoteSkillForgeEmbeddingProvider(env: EnvLike = process.env): RemoteEmbeddingProvider {
  const apiKey = remoteEmbeddingApiKey(env);
  if (!apiKey) {
    throw new Error("Remote embeddings require SERAI_EMBEDDINGS_API_KEY or OPENROUTER_API_KEY. Set SERAI_SKILL_FORGE_EMBEDDING_PROVIDER=deterministic for tests/demo runs.");
  }
  return new RemoteEmbeddingProvider({
    apiKey,
    baseUrl: env.SERAI_EMBEDDINGS_BASE_URL?.trim() || skillForgeRemoteEmbeddingsDefaultBaseUrl,
    model: env.SERAI_EMBEDDINGS_MODEL?.trim() || skillForgeRemoteEmbeddingsDefaultModel,
    dimensions: skillForgeEmbeddingDimensions
  });
}

export function createSkillForgeEmbeddingProvider(env: EnvLike = process.env): EmbeddingProvider {
  const requested = env.SERAI_SKILL_FORGE_EMBEDDING_PROVIDER?.trim().toLowerCase();
  const demoMode = env.SERAI_RUNTIME_MODE === "demo" || env.SERAI_FORCE_DEMO === "1" || env.VEGRUN_FORCE_DEMO === "1";
  const testMode = env.NODE_ENV === "test" || Boolean(env.VITEST);
  // Test/demo always deterministic, so the suite stays hermetic even if a real
  // OPENROUTER_API_KEY is present in the process env.
  if (requested === "deterministic" || demoMode || testMode) {
    return new DeterministicEmbeddingProvider(skillForgeEmbeddingDimensions);
  }
  // Remote is EXPLICIT opt-in only (dogfood-first, skills.continuous-learning.v1 D1): the key
  // already exists in prod env for other purposes, so key presence alone must never flip the
  // embedding space — flipping a runtime to remote is a deliberate config/deploy step.
  if (requested && REMOTE_EMBEDDING_ALIASES.has(requested)) {
    return createRemoteSkillForgeEmbeddingProvider(env);
  }
  if (requested && requested !== "gemini") {
    throw new Error(`Unsupported SERAI_SKILL_FORGE_EMBEDDING_PROVIDER ${requested}; expected remote, gemini, or deterministic.`);
  }

  const apiKey = env.GEMINI_API_KEY ?? env.GOOGLE_AI_API_KEY;
  if (!apiKey) {
    throw new Error("Skill Forge embeddings require GEMINI_API_KEY or GOOGLE_AI_API_KEY. Set SERAI_SKILL_FORGE_EMBEDDING_PROVIDER=deterministic only for tests/demo runs.");
  }
  return new GeminiEmbeddingProvider({
    apiKey,
    model: env.SERAI_SKILL_FORGE_EMBEDDING_MODEL ?? DEFAULT_GEMINI_EMBEDDING_MODEL,
    dimensions: DEFAULT_EMBEDDING_DIMENSIONS
  });
}

/** The configured-vs-pinned space pair. Advisory payload only — never thrown, never ranked on. */
export interface SkillEmbeddingSpaceMismatch {
  /** The stored identity the current configuration would write and query with. */
  readonly resolved: SkillEmbeddingMetadata;
  /** `PINNED_SKILL_EMBEDDING_SPACE` — the space every stored skill vector is in (OD4). */
  readonly pinned: SkillEmbeddingMetadata;
}

/**
 * How the configured provider relates to the pin:
 * - `pinned`       — resolves to exactly `PINNED_SKILL_EMBEDDING_SPACE`.
 * - `divergent`    — resolves to a real but different space; carries `spaceMismatch`.
 * - `deterministic`— the hermetic test/demo branch. `pinned: false` and deliberately NO advisory:
 *                    a hermetic suite must not warn about a space it never stores into.
 * - `unsupported`  — the provider string is not one `createSkillForgeEmbeddingProvider` accepts, so
 *                    no space can be named. That call still throws; this resolver never does.
 */
export type SkillForgeEmbeddingSpaceKind = "pinned" | "divergent" | "deterministic" | "unsupported";

export interface SkillForgeEmbeddingSpaceResolution {
  /** `SERAI_SKILL_FORGE_EMBEDDING_PROVIDER` lowercased/trimmed, or `"auto"` when unset. */
  readonly requested: string;
  readonly kind: SkillForgeEmbeddingSpaceKind;
  /** True only when `space` equals `PINNED_SKILL_EMBEDDING_SPACE` on all four fields. */
  readonly pinned: boolean;
  /** The resolved stored identity. Absent only for `unsupported`, where no space is nameable. */
  readonly space?: SkillEmbeddingMetadata;
  readonly spaceMismatch?: SkillEmbeddingSpaceMismatch;
}

/**
 * OD4 / DESIGN §14 N31 — resolve the embedding space a given env selects, and compare it to the pin.
 *
 * ADVISORY BY CONSTRUCTION: this never throws, needs no API key, and makes no network call — it
 * names spaces, it does not build gateways. It mirrors `createSkillForgeEmbeddingProvider`'s
 * selection ladder branch for branch; a drift here is a lie about the live space.
 *
 * `env` is REQUIRED and never defaulted to `process.env`: a resolver that silently reads ambient
 * env cannot be tested as a matrix, and the advisory would then depend on who imported it.
 */
export function resolveSkillForgeEmbeddingSpace(env: EnvLike): SkillForgeEmbeddingSpaceResolution {
  const selector = env.SERAI_SKILL_FORGE_EMBEDDING_PROVIDER?.trim().toLowerCase();
  const requested = selector || "auto";
  const demoMode = env.SERAI_RUNTIME_MODE === "demo" || env.SERAI_FORCE_DEMO === "1" || env.VEGRUN_FORCE_DEMO === "1";
  const testMode = env.NODE_ENV === "test" || Boolean(env.VITEST);

  if (selector === "deterministic" || demoMode || testMode) {
    // Named through the real provider instance so the reported space cannot drift from what the
    // deterministic branch would actually stamp. No advisory: hermetic runs store nothing.
    const space = skillForgeEmbeddingMetadataForProvider(new DeterministicEmbeddingProvider(skillForgeEmbeddingDimensions));
    return { requested, kind: "deterministic", pinned: false, space };
  }

  if (selector && REMOTE_EMBEDDING_ALIASES.has(selector)) {
    return describeResolvedSpace(requested, skillForgeEmbeddingMetadata({
      provider: skillForgeRemoteEmbeddingProviderName,
      model: env.SERAI_EMBEDDINGS_MODEL?.trim() || skillForgeRemoteEmbeddingsDefaultModel,
      inputVersion: skillForgeRemoteEmbeddingInputVersion,
      dims: skillForgeEmbeddingDimensions
    }));
  }

  if (selector && selector !== GEMINI_EMBEDDING_PROVIDER_NAME) {
    return { requested, kind: "unsupported", pinned: false };
  }

  // Unset or "gemini" → the gemini branch. `SERAI_SKILL_FORGE_EMBEDDING_MODEL` can still move the
  // runtime off the pinned model, which is itself a mismatch worth reporting.
  return describeResolvedSpace(requested, skillForgeEmbeddingMetadata({
    provider: GEMINI_EMBEDDING_PROVIDER_NAME,
    model: env.SERAI_SKILL_FORGE_EMBEDDING_MODEL ?? DEFAULT_GEMINI_EMBEDDING_MODEL,
    inputVersion: GEMINI_EMBEDDING_INPUT_VERSION,
    dims: DEFAULT_EMBEDDING_DIMENSIONS
  }));
}

function describeResolvedSpace(requested: string, space: SkillEmbeddingMetadata): SkillForgeEmbeddingSpaceResolution {
  if (metadataMatches(space, PINNED_SKILL_EMBEDDING_SPACE)) {
    return { requested, kind: "pinned", pinned: true, space };
  }
  return {
    requested,
    kind: "divergent",
    pinned: false,
    space,
    spaceMismatch: { resolved: space, pinned: PINNED_SKILL_EMBEDDING_SPACE }
  };
}

export function skillForgeSkillEmbeddingText(skill: SkillCandidate): string {
  return [skill.name, skill.description, skill.triggerReason, JSON.stringify(skill.draftManifest ?? {}), JSON.stringify(skill.evidence ?? {})]
    .filter(Boolean)
    .join(" ");
}

// "Head of the body" budget for the remote embed input — bounded so we never egress a whole large
// body. text-embedding-3-small handles far more, but embeddings gain little from the full body and
// the tail is rarely load-bearing for retrieval/dedup.
export const skillForgeRemoteEmbeddingBodyHeadMaxChars = 2000;

/**
 * Remote embed input (D1): name + description + triggerReason + a secret-redacted head of the body.
 * Reuses the existing `redactSecretsForEmbedding` pipeline (no new redactor) and redacts the whole
 * assembled string as defense in depth before the text egresses to the gateway.
 */
export function skillForgeRemoteEmbeddingText(skill: SkillCandidate): string {
  const bodyHead = (skill.draftContent ?? "").slice(0, skillForgeRemoteEmbeddingBodyHeadMaxChars);
  const assembled = [skill.name, skill.description, skill.triggerReason, bodyHead]
    .map((part) => (part ?? "").trim())
    .filter(Boolean)
    .join("\n");
  return redactSecretsForEmbedding(assembled).text;
}

/**
 * Build the canonical stored identity for a concrete provider. This is the single provider-to-space
 * ladder for both plan-time target selection and write-time gateway results, so the backfill cannot
 * plan one tuple and persist another.
 */
export function skillForgeEmbeddingMetadataForProvider(
  provider: Pick<EmbeddingProvider, "name" | "defaultModel">,
  model = provider.defaultModel,
  dimensions = skillForgeEmbeddingDimensions
): SkillEmbeddingMetadata {
  const inputVersion = provider.name === GEMINI_EMBEDDING_PROVIDER_NAME
    ? GEMINI_EMBEDDING_INPUT_VERSION
    : provider.name === skillForgeRemoteEmbeddingProviderName
      ? skillForgeRemoteEmbeddingInputVersion
      : `skill-forge-${provider.name}-v1`;
  return skillForgeEmbeddingMetadata({
    provider: provider.name,
    model,
    inputVersion,
    dims: dimensions
  });
}

function metadataMatches(left: SkillEmbeddingMetadata | undefined, right: SkillEmbeddingMetadata | undefined): boolean {
  return Boolean(
    left &&
    right &&
    left.provider === right.provider &&
    left.model === right.model &&
    left.inputVersion === right.inputVersion &&
    left.dims === right.dims
  );
}

export function skillForgeEmbeddingMetadataMatches(left: SkillEmbeddingMetadata | undefined, right: SkillEmbeddingMetadata | undefined): boolean {
  return metadataMatches(left, right);
}

function fallbackEmbedding(value: string, provider: SkillForgeEmbeddingProvider, dimensions: number): PreparedSkillForgeEmbedding {
  const metadata = skillForgeEmbeddingMetadata({
    provider: provider.name,
    model: provider.model,
    inputVersion: provider.inputVersion,
    dims: provider.dimensions ?? dimensions
  });
  return {
    vector: provider.embedText(value),
    metadata,
    lowConfidence: true
  };
}

async function embedOne(provider: EmbeddingProvider, text: string, dimensions: number): Promise<PreparedSkillForgeEmbedding> {
  const result = await provider.embed({
    text: redactSecretsForEmbedding(text).text,
    task: "semantic_similarity",
    dimensions
  });
  return {
    vector: result.vector,
    metadata: skillForgeEmbeddingMetadataForProvider(provider, result.model, result.dimensions)
  };
}

export async function prepareSkillForgeEmbeddings(input: PrepareSkillForgeEmbeddingsInput): Promise<PreparedSkillForgeEmbeddings> {
  const dimensions = input.dimensions ?? skillForgeEmbeddingDimensions;
  const skills = input.skills ?? [];
  const fallbackProvider = input.fallbackProvider ?? defaultSkillForgeEmbeddingProvider;
  const queryText = input.queryText?.trim();
  // Captured for the catch: lets the failure posture decide skip-vs-lexical-fallback by the
  // provider that was actually selected (stays undefined if provider construction itself threw).
  let provider: EmbeddingProvider | undefined;
  // OD4 advisory, attached to every return shape so a failed prepare still tells the operator WHY
  // the space is wrong. Resolved from config only — an injected provider overrides the env, and no
  // env means no opinion to report (this function must not reach for ambient `process.env` here).
  const spaceAdvisory = input.env && !input.provider ? resolveSkillForgeEmbeddingSpace(input.env).spaceMismatch : undefined;
  const advisory = spaceAdvisory ? { spaceMismatch: spaceAdvisory } : {};

  try {
    const activeProvider = input.provider ?? createSkillForgeEmbeddingProvider(input.env);
    provider = activeProvider;
    const remoteSelected = isRemoteSkillForgeEmbeddingProvider(activeProvider);
    const skillEmbeddingText = (skill: SkillCandidate): string =>
      remoteSelected
        ? skillForgeRemoteEmbeddingText(skill)
        : redactSecretsForEmbedding(skillForgeSkillEmbeddingText(skill)).text;

    const queryEmbedding = queryText ? await embedOne(activeProvider, queryText, dimensions) : undefined;
    const skillEmbeddings = new Map<UUID, PreparedSkillForgeEmbedding>();
    const queryMetadata = queryEmbedding?.metadata;
    const skillsNeedingEmbedding: SkillCandidate[] = [];

    for (const skill of skills) {
      if (skill.embedding?.length && metadataMatches(skill.embeddingMetadata, queryMetadata)) {
        skillEmbeddings.set(skill.id, { vector: skill.embedding, metadata: skill.embeddingMetadata as SkillEmbeddingMetadata });
      } else {
        skillsNeedingEmbedding.push(skill);
      }
    }

    const requests = skillsNeedingEmbedding.map((skill) => ({
      text: skillEmbeddingText(skill),
      task: "semantic_similarity" as const,
      dimensions
    }));
    const results = activeProvider.embedBatch ? await activeProvider.embedBatch(requests) : await Promise.all(requests.map((request) => activeProvider.embed(request)));
    for (let index = 0; index < skillsNeedingEmbedding.length; index += 1) {
      const skill = skillsNeedingEmbedding[index];
      const result = results[index];
      if (skill && result) {
        skillEmbeddings.set(skill.id, {
          vector: result.vector,
          metadata: skillForgeEmbeddingMetadataForProvider(activeProvider, result.model, result.dimensions)
        });
      }
    }

    return { queryEmbedding, skillEmbeddings, lowConfidence: false, ...advisory };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // D1 failure posture: never stamp lexical vectors on a record that should be embedded remotely.
    // Skip (leave the embedding absent → eligible for the next backfill); the lexical-only scoring
    // path already tolerates missing vectors. Legacy (gemini/no-key) behavior keeps the lexical
    // fallback so the hermetic no-key path stays unchanged.
    if (input.disableDeterministicFallback === true || isRemoteSkillForgeEmbeddingProvider(provider)) {
      return { queryEmbedding: undefined, skillEmbeddings: new Map(), lowConfidence: true, error: message, ...advisory };
    }
    const queryEmbedding = queryText ? fallbackEmbedding(queryText, fallbackProvider, dimensions) : undefined;
    const skillEmbeddings = new Map<UUID, PreparedSkillForgeEmbedding>();
    for (const skill of skills) {
      skillEmbeddings.set(skill.id, fallbackEmbedding(skillForgeSkillEmbeddingText(skill), fallbackProvider, dimensions));
    }
    return {
      queryEmbedding,
      skillEmbeddings,
      lowConfidence: true,
      error: message,
      ...advisory
    };
  }
}

export function applyPreparedSkillForgeEmbeddings(input: {
  skills: SkillCandidate[];
  prepared: PreparedSkillForgeEmbeddings;
  now?: string;
}): SkillCandidate[] {
  const now = input.now ?? new Date().toISOString();
  const updated: SkillCandidate[] = [];
  for (const skill of input.skills) {
    const prepared = input.prepared.skillEmbeddings.get(skill.id);
    if (!prepared) continue;
    if (skill.embedding?.length && metadataMatches(skill.embeddingMetadata, prepared.metadata)) continue;
    updated.push({
      ...skill,
      embedding: prepared.vector,
      embeddingMetadata: prepared.metadata,
      updatedAt: now
    });
  }
  return updated;
}
