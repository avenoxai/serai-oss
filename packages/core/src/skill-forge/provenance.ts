import { sha256 } from "../ids.js";
import { compareIsoInstants } from "../iso-instant.js";
import type { SkillForgeCluster, SkillForgeObservation, UUID } from "../types.js";

export const SKILL_FORGE_AGGREGATE_WATERMARK_SCHEMA_VERSION = "serai.skill-forge-aggregate-watermark.v2";

export interface SkillForgeAggregateWatermark {
  /** Absent only on legacy, locale-dependent watermarks. */
  schemaVersion?: typeof SKILL_FORGE_AGGREGATE_WATERMARK_SCHEMA_VERSION;
  firstAt: string;
  throughAt: string;
  firstObservationId: UUID;
  throughObservationId: UUID;
  observationCount: number;
  observationHash: string;
}

export function skillForgeAggregateWatermark(
  observations: readonly SkillForgeObservation[]
): SkillForgeAggregateWatermark | undefined {
  if (observations.length === 0) return undefined;
  const ordered = [...observations]
    .sort((left, right) => compareIsoInstants(left.createdAt, right.createdAt) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const ids = ordered.map((observation) => observation.id);
  return {
    schemaVersion: SKILL_FORGE_AGGREGATE_WATERMARK_SCHEMA_VERSION,
    firstAt: ordered[0]!.createdAt,
    throughAt: ordered.at(-1)!.createdAt,
    firstObservationId: ordered[0]!.id,
    throughObservationId: ordered.at(-1)!.id,
    observationCount: ordered.length,
    observationHash: sha256([SKILL_FORGE_AGGREGATE_WATERMARK_SCHEMA_VERSION, ids])
  };
}

/** Verify persisted coverage without rewriting it or guessing an unknown schema.
 * Legacy writers did not record locale/ICU. Retain their original comparator and a
 * bounded en-US candidate for the known en-US → da-DK case; other unmatched rows
 * remain blocked. Every candidate must match the exact stored digest.
 */
export function verifySkillForgeAggregateWatermark(
  value: unknown,
  observations: readonly SkillForgeObservation[]
): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const watermark = value as Record<string, unknown>;
  if (typeof watermark.firstAt !== "string" || typeof watermark.throughAt !== "string" ||
      typeof watermark.firstObservationId !== "string" || typeof watermark.throughObservationId !== "string" ||
      typeof watermark.observationHash !== "string" || watermark.observationCount !== observations.length ||
      observations.length === 0 || new Set(observations.map((item) => item.id)).size !== observations.length) return false;
  const matches = (ordered: readonly SkillForgeObservation[], hash: string): boolean =>
    watermark.observationHash === hash &&
    watermark.firstAt === ordered[0]!.createdAt && watermark.throughAt === ordered.at(-1)!.createdAt &&
    watermark.firstObservationId === ordered[0]!.id && watermark.throughObservationId === ordered.at(-1)!.id;
  if (watermark.schemaVersion === SKILL_FORGE_AGGREGATE_WATERMARK_SCHEMA_VERSION) {
    const expected = skillForgeAggregateWatermark(observations)!;
    return watermark.observationHash === expected.observationHash &&
      watermark.firstAt === expected.firstAt && watermark.throughAt === expected.throughAt &&
      watermark.firstObservationId === expected.firstObservationId && watermark.throughObservationId === expected.throughObservationId;
  }
  // A present but unknown version is never treated as legacy, including null/undefined.
  if (Object.prototype.hasOwnProperty.call(watermark, "schemaVersion")) return false;
  for (const locale of [undefined, "en-US"] as const) {
    const ordered = [...observations].sort((left, right) =>
      compareIsoInstants(left.createdAt, right.createdAt) || left.id.localeCompare(right.id, locale));
    if (matches(ordered, sha256(ordered.map((item) => item.id)))) return true;
  }
  return false;
}

export function stampSkillForgeAggregateProvenance(
  cluster: SkillForgeCluster,
  observations: readonly SkillForgeObservation[]
): SkillForgeCluster {
  const observationIds = new Set(cluster.observationIds);
  const selected = observations.filter((observation) => observationIds.has(observation.id));
  const watermark = skillForgeAggregateWatermark(selected);
  if (!watermark || selected.length !== cluster.observationIds.length) {
    throw new Error(`Skill Forge cluster ${cluster.id} does not have complete observation provenance.`);
  }
  return {
    ...cluster,
    metadata: {
      ...(cluster.metadata ?? {}),
      aggregateWatermark: watermark,
      observationProvenance: {
        ids: [...cluster.observationIds].sort(),
        hash: sha256([...cluster.observationIds].sort())
      }
    }
  };
}
