import { isProxy } from "node:util/types";
import { defaultsForSurface } from "./agent-connectivity.js";
import { actorSupportsSurface } from "./agent-enrollment.js";
import { createReceipt, sha256, stableJson } from "./receipt.js";
import { redactSecretsForEmbedding } from "./encryption.js";
import { deterministicUuid } from "./ids.js";
import { isoInstantToEpochNanos } from "./iso-instant.js";
import { renderTestingStageBriefing, type TestingStageConfig } from "./testing-stage.js";
import { buildSafeEnvelope } from "./war-room.js";
import type {
  ScratchpadIntakeRequest,
  ScratchpadIntakeResult
} from "./contracts/repositories.js";
import type {
  AgentRuntimeFamily,
  AgentSurface,
  HubDataset,
  ResourceScope,
  ScopedResource,
  ScratchpadNote,
  ScratchpadNoteKind,
  ScratchpadNoteOccurrence,
  ScratchpadNoteSeverity,
  ScratchpadNoteStatus,
  ToolCallReceipt,
  UUID
} from "./types.js";

/**
 * The agent scratchpad. While an agent uses the hub it can jot a durable, internal
 * note about friction it hit or an improvement it would like — the dogfood signal we
 * mine later to fix the hub. This module is the pure domain layer: it builds the
 * record + receipt off a {@link HubDataset} snapshot; the store layer persists.
 *
 * Each note captures WHERE the friction came from so the operator can slice it:
 * `surface` is the harness/platform the agent ran on (claude-code | codex | hermes |
 * …) and `runtimeFamily` is the agent-type bucket (coding-agent | automation-runtime
 * | …). Both are stamped automatically from the calling actor, not self-reported.
 *
 * The whole feature is env-gated ({@link isScratchpadEnabled}) so the operator can
 * switch it off later; it defaults ON because we are actively dogfooding.
 */

const SCRATCHPAD_ENABLED_ENV = "SERAI_SCRATCHPAD_ENABLED";
export type ScratchpadEnv = Record<string, string | undefined>;

/** Equality semantics for stable scratchpad content identities. Never change this version in place. */
export const SCRATCHPAD_NORMALIZATION_VERSION = 3;
const TITLE_MAX = 120;
const SCRATCHPAD_CONTENT_KEY_V2_METADATA_KEY = "scratchpadContentKeyV2";

const SCRATCHPAD_LABEL_LIMIT = 8;
export const SCRATCHPAD_LABEL_INPUT_LIMIT = 64;
const SCRATCHPAD_LABEL_LENGTH_LIMIT = 40;
export const SCRATCHPAD_BODY_CODE_UNIT_LIMIT = 32_768;
export const SCRATCHPAD_BODY_UTF8_BYTE_LIMIT = 32_768;
export const SCRATCHPAD_TITLE_INPUT_LIMIT = 1_024;
export const SCRATCHPAD_AREA_INPUT_LIMIT = 512;
export const SCRATCHPAD_TOOL_NAME_INPUT_LIMIT = 256;
export const SCRATCHPAD_KEY_INPUT_LIMIT = 256;
export const SCRATCHPAD_METADATA_UTF8_BYTE_LIMIT = 32_768;
export const SCRATCHPAD_METADATA_DEPTH_LIMIT = 8;
export const SCRATCHPAD_METADATA_KEY_LIMIT = 128;
export const SCRATCHPAD_METADATA_ARRAY_ITEM_LIMIT = 128;
export const SCRATCHPAD_METADATA_STRING_LIMIT = 4_096;
export const SCRATCHPAD_METADATA_KEY_LENGTH_LIMIT = 128;
export const SCRATCHPAD_LABEL_VALUES = [
  "optimization",
  "performance",
  "reliability",
  "ux",
  "dx",
  "docs",
  "security",
  "tooling",
  "integration",
  "operator-experience"
] as const;
export const SCRATCHPAD_LABEL_VOCABULARY: ReadonlySet<string> = new Set(SCRATCHPAD_LABEL_VALUES);
const SCRATCHPAD_NAMESPACED_LABEL = /^(component|team):[a-z0-9][a-z0-9-]*$/;
export const SCRATCHPAD_LABEL_GUIDANCE =
  `Accepted labels: ${SCRATCHPAD_LABEL_VALUES.join(", ")}` +
  `; or a namespaced label matching ${SCRATCHPAD_NAMESPACED_LABEL.source}` +
  ` (max ${SCRATCHPAD_LABEL_LENGTH_LIMIT} chars; at most ${SCRATCHPAD_LABEL_LIMIT} unique labels).`;

/** The receipt/tool name every scratchpad write is recorded under (CLI verb + MCP tool share it). */
export const SCRATCHPAD_WRITE_TOOL = "hub_scratchpad_write";

/** The receipt/tool name a scratchpad resolve (status flip) is recorded under. */
export const SCRATCHPAD_RESOLVE_TOOL = "hub_scratchpad_resolve";

/** Dedicated receipt/tool name for structured reports about a failed or misbehaving tool. */
export const TOOL_ISSUE_REPORT_TOOL = "hub_report_tool_issue";

export const SCRATCHPAD_NOTE_KINDS: ScratchpadNoteKind[] = [
  "friction",
  "bug",
  "improvement",
  "idea",
  "praise"
];
export const SCRATCHPAD_NOTE_SEVERITIES: ScratchpadNoteSeverity[] = ["low", "medium", "high"];
export const SCRATCHPAD_NOTE_STATUSES: ScratchpadNoteStatus[] = [
  "open",
  "triaged",
  "resolved",
  "wontfix"
];

/**
 * Conservative exact-content normalizer. It removes transport-only newline and trailing-space
 * differences while retaining case and every meaningful byte inside a line.
 */
export function normalizeScratchpadContentV1(text: string): string {
  return text
    .normalize("NFC")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
}

/** Canonical v1 identity for optional area and tool-name dimensions. */
export function normalizeScratchpadAreaV1(area?: string | null): string | undefined {
  return area?.normalize("NFC").trim() || undefined;
}

/** Canonical explicit-title facet for deterministic v2 scratchpad rollups. */
export function normalizeScratchpadTitleV2(title?: string | null): string | undefined {
  return title
    ?.normalize("NFC")
    .trim()
    .toLowerCase()
    // Collapse Unicode punctuation only; symbols remain semantically distinct.
    .replace(/\p{P}+/gu, " ")
    // Lane-1/lane-2 style titles deliberately merge; maxScratchpadSeverity keeps the strongest.
    .replace(/\p{N}+/gu, "#")
    .replace(/\s+/gu, " ")
    .trim() || undefined;
}

function truncateScratchpadTitle(title?: string | null): string | undefined {
  const explicit = title?.trim();
  if (!explicit) return undefined;
  return explicit.length > TITLE_MAX
    ? `${explicit.slice(0, TITLE_MAX - 1)}…`
    : explicit;
}

function assertScratchpadTextBound(
  field: string,
  value: string | undefined,
  codeUnitLimit: number,
  utf8ByteLimit = codeUnitLimit
): void {
  if (value === undefined) return;
  if (typeof value !== "string") throw new Error(`Scratchpad ${field} must be a string.`);
  if (value.length > codeUnitLimit) {
    throw new Error(`Scratchpad ${field} must contain at most ${codeUnitLimit} UTF-16 code units.`);
  }
  if (new TextEncoder().encode(value).byteLength > utf8ByteLimit) {
    throw new Error(`Scratchpad ${field} must contain at most ${utf8ByteLimit} UTF-8 bytes.`);
  }
}

/** Reject unbounded or non-JSON scratchpad metadata before recursive redaction or persistence. */
export function assertScratchpadMetadataBounds(
  metadata: unknown
): asserts metadata is Record<string, unknown> | undefined {
  if (metadata === undefined) return;
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) {
    throw new Error("Scratchpad metadata must be a plain JSON object.");
  }
  if (isProxy(metadata)) {
    throw new Error("Scratchpad metadata must not contain a proxy.");
  }
  const rootPrototype = Object.getPrototypeOf(metadata);
  if (rootPrototype !== Object.prototype && rootPrototype !== null) {
    throw new Error("Scratchpad metadata must be a plain JSON object.");
  }

  const pending: Array<{ value: unknown; depth: number }> = [
    { value: metadata, depth: 0 }
  ];
  const seen = new WeakSet<object>();
  let keyCount = 0;
  let arrayItemCount = 0;
  let serializedByteCount = 0;
  const encoder = new TextEncoder();
  const addSerializedBytes = (value: string | number): void => {
    serializedByteCount += typeof value === "number" ? value : encoder.encode(value).byteLength;
    if (serializedByteCount > SCRATCHPAD_METADATA_UTF8_BYTE_LIMIT) {
      throw new Error(
        `Scratchpad metadata must serialize to at most ${SCRATCHPAD_METADATA_UTF8_BYTE_LIMIT} UTF-8 bytes.`
      );
    }
  };

  while (pending.length > 0) {
    const current = pending.pop()!;
    const { value, depth } = current;
    if (depth > SCRATCHPAD_METADATA_DEPTH_LIMIT) {
      throw new Error(
        `Scratchpad metadata must contain at most ${SCRATCHPAD_METADATA_DEPTH_LIMIT} nested container levels.`
      );
    }
    if (value === null || typeof value === "boolean") {
      addSerializedBytes(JSON.stringify(value));
      continue;
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        throw new Error("Scratchpad metadata numbers must be finite.");
      }
      addSerializedBytes(JSON.stringify(value));
      continue;
    }
    if (typeof value === "string") {
      assertScratchpadTextBound(
        "metadata string",
        value,
        SCRATCHPAD_METADATA_STRING_LIMIT,
        SCRATCHPAD_METADATA_STRING_LIMIT
      );
      addSerializedBytes(JSON.stringify(value));
      continue;
    }
    if (typeof value !== "object") {
      throw new Error("Scratchpad metadata must contain only JSON-compatible values.");
    }
    if (isProxy(value)) {
      throw new Error("Scratchpad metadata must not contain a proxy.");
    }
    if (seen.has(value)) {
      throw new Error(
        "Scratchpad metadata must not contain cyclic or repeated object references."
      );
    }
    seen.add(value);

    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype || Object.hasOwn(value, "map")) {
        throw new Error("Scratchpad metadata arrays must use the plain Array prototype.");
      }
      arrayItemCount += value.length;
      if (arrayItemCount > SCRATCHPAD_METADATA_ARRAY_ITEM_LIMIT) {
        throw new Error(
          `Scratchpad metadata must contain at most ${SCRATCHPAD_METADATA_ARRAY_ITEM_LIMIT} total array items.`
        );
      }
      addSerializedBytes(2 + Math.max(0, value.length - 1));
      for (let index = 0; index < value.length; index += 1) {
        const key = String(index);
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor) {
          if (key in value) {
            throw new Error("Scratchpad metadata arrays must not inherit indexed values.");
          }
          addSerializedBytes(4);
          continue;
        }
        if (!("value" in descriptor)) {
          throw new Error("Scratchpad metadata must not contain accessor properties.");
        }
        pending.push({ value: descriptor.value, depth: depth + 1 });
      }
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        if (/^(0|[1-9][0-9]*)$/.test(key) && Number(key) < value.length) continue;
        throw new Error("Scratchpad metadata arrays must not contain custom enumerable properties.");
      }
      continue;
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error("Scratchpad metadata must contain only plain JSON objects.");
    }
    addSerializedBytes(2);
    let objectKeyCount = 0;
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      keyCount += 1;
      if (keyCount > SCRATCHPAD_METADATA_KEY_LIMIT) {
        throw new Error(
          `Scratchpad metadata must contain at most ${SCRATCHPAD_METADATA_KEY_LIMIT} total object keys.`
        );
      }
      assertScratchpadTextBound(
        "metadata key",
        key,
        SCRATCHPAD_METADATA_KEY_LENGTH_LIMIT,
        SCRATCHPAD_METADATA_KEY_LENGTH_LIMIT
      );
      if (key === "__proto__") {
        throw new Error("Scratchpad metadata must not contain an unsafe object key.");
      }
      objectKeyCount += 1;
      if (objectKeyCount > 1) addSerializedBytes(1);
      addSerializedBytes(JSON.stringify(key));
      addSerializedBytes(1);
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
        throw new Error("Scratchpad metadata must not contain accessor properties.");
      }
      pending.push({ value: descriptor.value, depth: depth + 1 });
    }
  }
}

/**
 * One repository-boundary metadata normalizer for direct append/persist paths.
 * Bounds are checked before the recursive safe-envelope sanitizer runs.
 */
export function normalizeScratchpadMetadata(
  metadata: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  assertScratchpadMetadataBounds(metadata);
  return metadata === undefined ? undefined : buildSafeEnvelope(metadata);
}

function assertScratchpadInputBounds(input: {
  body?: string;
  title?: string;
  area?: string;
  toolName?: string;
  sessionId?: string;
  idempotencyKey?: string;
  agentLabel?: string;
  labels?: string[];
  sourceReceiptIds?: UUID[];
  metadata?: Record<string, unknown>;
}): void {
  assertScratchpadTextBound(
    "body",
    input.body,
    SCRATCHPAD_BODY_CODE_UNIT_LIMIT,
    SCRATCHPAD_BODY_UTF8_BYTE_LIMIT
  );
  assertScratchpadTextBound("title", input.title, SCRATCHPAD_TITLE_INPUT_LIMIT);
  assertScratchpadTextBound("area", input.area, SCRATCHPAD_AREA_INPUT_LIMIT);
  assertScratchpadTextBound("toolName", input.toolName, SCRATCHPAD_TOOL_NAME_INPUT_LIMIT);
  assertScratchpadTextBound("sessionId", input.sessionId, SCRATCHPAD_KEY_INPUT_LIMIT);
  assertScratchpadTextBound("idempotencyKey", input.idempotencyKey, SCRATCHPAD_KEY_INPUT_LIMIT);
  assertScratchpadTextBound("agentLabel", input.agentLabel, SCRATCHPAD_KEY_INPUT_LIMIT);
  if (input.labels && input.labels.length > SCRATCHPAD_LABEL_INPUT_LIMIT) {
    throw new Error(`Scratchpad labels input must contain at most ${SCRATCHPAD_LABEL_INPUT_LIMIT} items.`);
  }
  if (input.sourceReceiptIds && input.sourceReceiptIds.length > SCRATCHPAD_LABEL_INPUT_LIMIT) {
    throw new Error(
      `Scratchpad sourceReceiptIds input must contain at most ${SCRATCHPAD_LABEL_INPUT_LIMIT} items.`
    );
  }
  assertScratchpadMetadataBounds(input.metadata);
}

/**
 * Exact cross-agent identity for one normalized v1 observation inside one precise scope.
 * Never change this version in place; add a new version beside it.
 */
export function computeScratchpadContentKeyV1(input: {
  workspaceId: UUID;
  projectId?: UUID | null;
  kind: ScratchpadNoteKind;
  area?: string | null;
  body: string;
}): string {
  return sha256([
    "scratchpad-exact-v1",
    input.workspaceId,
    input.projectId ?? null,
    input.kind,
    normalizeScratchpadAreaV1(input.area) ?? null,
    normalizeScratchpadContentV1(input.body)
  ]);
}

/**
 * Stable cross-agent identity for one observation inside one precise scope.
 * `title` is the explicit title facet; callers must not pass a body-derived display fallback.
 * Exact normalized body remains the collision-safe fallback when no stable facet exists.
 */
export function computeScratchpadContentKeyV2(input: {
  workspaceId: UUID;
  projectId?: UUID | null;
  kind: ScratchpadNoteKind;
  area?: string | null;
  toolName?: string | null;
  title?: string | null;
  body: string;
}): string {
  const area = normalizeScratchpadAreaV1(input.area);
  const toolName = input.toolName
    ? normalizedScratchpadToolName(input.toolName) || undefined
    : undefined;
  const title = normalizeScratchpadTitleV2(truncateScratchpadTitle(input.title));
  const hasStableFacet = area !== undefined || toolName !== undefined || title !== undefined;
  return sha256([
    "scratchpad-content-v2",
    input.workspaceId,
    input.projectId ?? null,
    input.kind,
    hasStableFacet ? "stable-facets" : "body-fallback",
    area ?? null,
    toolName ?? null,
    title ?? null,
    hasStableFacet ? null : normalizeScratchpadContentV1(input.body)
  ]);
}

/**
 * Stable cross-agent identity for one observation inside one precise scope.
 *
 * v3 = the v2 stable facets PLUS the exact normalized body. v2 hashed the facets
 * alone whenever any of them was present and dropped the body entirely, so a second
 * report under the same area/tool/title but describing a DIFFERENT problem was
 * deduplicated into the first note and its body was silently lost. Genuine repeats
 * still collapse because the body goes through `normalizeScratchpadContentV1`, the
 * same normalizer the exact v1 key uses.
 *
 * Never change this version in place; add a new version beside it.
 */
export function computeScratchpadContentKeyV3(input: {
  workspaceId: UUID;
  projectId?: UUID | null;
  kind: ScratchpadNoteKind;
  area?: string | null;
  toolName?: string | null;
  title?: string | null;
  body: string;
}): string {
  const area = normalizeScratchpadAreaV1(input.area);
  const toolName = input.toolName
    ? normalizedScratchpadToolName(input.toolName) || undefined
    : undefined;
  const title = normalizeScratchpadTitleV2(truncateScratchpadTitle(input.title));
  return sha256([
    "scratchpad-content-v3",
    input.workspaceId,
    input.projectId ?? null,
    input.kind,
    area ?? null,
    toolName ?? null,
    title ?? null,
    normalizeScratchpadContentV1(input.body)
  ]);
}

/** Retry identity for one reporter/content/hour tuple. The timestamp bucket is always UTC. */
export function computeScratchpadOccurrenceKeyV1(input: {
  actorId: UUID;
  sessionId?: string | null;
  sourceReceiptId?: UUID | null;
  contentKey: string;
  at: Date | string;
}): string {
  const at = input.at instanceof Date ? input.at : new Date(input.at);
  if (Number.isNaN(at.getTime())) {
    throw new Error("Scratchpad occurrence time must be a valid date.");
  }
  return sha256([
    "scratchpad-occurrence-v1",
    input.actorId,
    input.sessionId ?? input.sourceReceiptId ?? null,
    input.contentKey,
    at.toISOString().slice(0, 13)
  ]);
}

function kebabCaseScratchpadLabel(label: string): string {
  return label
    .trim()
    .toLowerCase()
    .split(":")
    .map((part) => part.trim().replace(/[\s_]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, ""))
    .join(":");
}


/** Normalize and validate the bounded, operator-sliceable scratchpad label vocabulary. */
export function normalizeScratchpadLabels(labels: string[]): string[] {
  if (labels.length > SCRATCHPAD_LABEL_INPUT_LIMIT) {
    throw new Error(`Scratchpad labels input must contain at most ${SCRATCHPAD_LABEL_INPUT_LIMIT} items.`);
  }
  const normalized = labels.map((label) => {
    const raw = typeof label === "string" ? label : "";
    if (redactSecretsForEmbedding(raw).redacted) {
      throw new Error("Scratchpad labels must not contain secret-looking content.");
    }
    const value = kebabCaseScratchpadLabel(raw);
    if (
      value.length === 0 ||
      value.length > SCRATCHPAD_LABEL_LENGTH_LIMIT ||
      (!SCRATCHPAD_LABEL_VOCABULARY.has(value) && !SCRATCHPAD_NAMESPACED_LABEL.test(value))
    ) {
      throw new Error(`Invalid scratchpad label "${String(label)}". ${SCRATCHPAD_LABEL_GUIDANCE}`);
    }
    return value;
  });
  const unique = [...new Set(normalized)].sort();
  if (unique.length > SCRATCHPAD_LABEL_LIMIT) {
    throw new Error(`Scratchpad labels must contain at most ${SCRATCHPAD_LABEL_LIMIT} unique labels.`);
  }
  return unique;
}

export function isScratchpadNoteKind(value: unknown): value is ScratchpadNoteKind {
  return typeof value === "string" && (SCRATCHPAD_NOTE_KINDS as string[]).includes(value);
}
export function isScratchpadNoteSeverity(value: unknown): value is ScratchpadNoteSeverity {
  return typeof value === "string" && (SCRATCHPAD_NOTE_SEVERITIES as string[]).includes(value);
}
export function isScratchpadNoteStatus(value: unknown): value is ScratchpadNoteStatus {
  return typeof value === "string" && (SCRATCHPAD_NOTE_STATUSES as string[]).includes(value);
}

/**
 * Is the scratchpad feature on? Default ON (we dogfood); the flag only disables when
 * explicitly set to a falsy value (`0` / `false` / `off` / `no`). Env-injectable so the
 * gate is testable and so the operator can flip it without code changes.
 */
export function isScratchpadEnabled(
  env: ScratchpadEnv = typeof process !== "undefined" ? process.env : {}
): boolean {
  const raw = (env[SCRATCHPAD_ENABLED_ENV] ?? "").trim().toLowerCase();
  if (raw === "") return true;
  return raw !== "0" && raw !== "false" && raw !== "off" && raw !== "no";
}

/**
 * The expectation surfaced to every agent at session start (when enabled), so it knows
 * logging hub friction is part of the contract — not an afterthought. The `transport`
 * tailors the call hint to how that surface reaches the hub: filesystem harnesses
 * (claude-code/codex/hermes/openclaw) drive the CLI verb, MCP/desktop surfaces call the
 * tool. Returns `undefined` when the feature is disabled so callers inject nothing.
 *
 * While the internal-testing stage is on, this returns the full testing-stage briefing
 * instead of the one-liner: one polite sentence is reliably ignored, and during our own
 * testing stage the intake filling up matters more than the injection being small. The
 * stage still respects the scratchpad kill switch above it — `SERAI_SCRATCHPAD_ENABLED=0`
 * silences both.
 */
export function scratchpadSessionStartNote(
  input: {
    transport?: "cli" | "mcp";
    env?: ScratchpadEnv;
    /** Resolved by the caller (it holds the harness profile / bundle); omitted → off. */
    testingStage?: TestingStageConfig;
  } = {}
): string | undefined {
  if (!isScratchpadEnabled(input.env)) return undefined;
  if (input.testingStage?.enabled) {
    return renderTestingStageBriefing(input.testingStage, input.transport === "mcp" ? "mcp" : "cli");
  }
  // Below: the one-line note. Same transport split, spelled out per call.
  const how =
    input.transport === "mcp"
      ? "call the `hub_scratchpad_write` tool"
      : 'run `hub scratchpad write --kind <friction|bug|improvement|idea|praise> --area "<hub part>" --content "<note>"`';
  const reportHow =
    input.transport === "mcp"
      ? "report failed tools with `hub_report_tool_issue` (native or MCP-qualified `toolName`)"
      : 'report failed tools with `hub report-tool-issue --tool "<native-or-MCP identifier>" --content "<what happened>"`';
  return (
    `Scratchpad (expected): log hub friction with ${how}; ${reportHow}. ` +
    "Surface, agent type, and session are recorded; be candid."
  );
}

function scoped(projectId?: UUID): { scope: ResourceScope; projectId?: UUID } {
  return projectId ? { scope: "project", projectId } : { scope: "global" };
}

function inScope(resource: ScopedResource, workspaceId: UUID, projectId?: UUID): boolean {
  if (resource.workspaceId !== workspaceId) return false;
  if (resource.scope === "global") return true;
  return Boolean(projectId && resource.projectId === projectId);
}

/** Every scratchpad note in scope, newest-first. Project scope includes global notes. */
export function listScratchpadNotesForScope(
  dataset: HubDataset,
  workspaceId: UUID,
  projectId?: UUID
): ScratchpadNote[] {
  return (dataset.scratchpadNotes ?? [])
    .filter((record) => inScope(record, workspaceId, projectId))
    .sort((left, right) => {
      const leftUpdatedAt = Date.parse(left.updatedAt);
      const rightUpdatedAt = Date.parse(right.updatedAt);
      const leftIsValid = Number.isFinite(leftUpdatedAt);
      const rightIsValid = Number.isFinite(rightUpdatedAt);
      if (leftIsValid !== rightIsValid) return leftIsValid ? -1 : 1;
      // Durable timestamptz rows retain microseconds; Date.parse would turn distinct
      // updates into ties and choose the first page by identity instead of recency.
      if (leftIsValid && rightIsValid) {
        const leftTime = isoInstantToEpochNanos(left.updatedAt) ?? BigInt(leftUpdatedAt) * 1_000_000n;
        const rightTime = isoInstantToEpochNanos(right.updatedAt) ?? BigInt(rightUpdatedAt) * 1_000_000n;
        if (leftTime !== rightTime) return leftTime > rightTime ? -1 : 1;
      }
      return left.id.localeCompare(right.id);
    });
}

/** List selectors are projections, never persisted note statuses. */
export type ScratchpadListStatus = ScratchpadNoteStatus | "active" | "all";

export function isScratchpadListStatus(value: unknown): value is ScratchpadListStatus {
  return value === "active" || value === "all" || isScratchpadNoteStatus(value);
}

export interface ListScratchpadNotesInput {
  workspaceId: UUID;
  projectId?: UUID;
  surface?: AgentSurface;
  runtimeFamily?: AgentRuntimeFamily;
  face?: ScratchpadNoteFace;
  kind?: ScratchpadNoteKind;
  /** Defaults to active (open and triaged). Use all for history. */
  status?: ScratchpadListStatus;
  area?: string;
  labels?: string[];
  severity?: ScratchpadNoteSeverity;
  minOccurrenceCount?: number;
  updatedSince?: Date | string;
  canonicalOnly?: boolean;
  limit?: number;
}

export type ScratchpadNoteFace = "scratchpad" | "tool-issue" | "harness-report";

/** Derive the unified-intake face represented by a scratchpad-backed row. */
export function scratchpadNoteFace(note: ScratchpadNote): ScratchpadNoteFace {
  return note.area?.trim().startsWith("tool:") ? "tool-issue" : "scratchpad";
}

export interface ScratchpadListItem {
  id: UUID;
  face: ScratchpadNoteFace;
  kind: ScratchpadNoteKind;
  title: string;
  area?: string;
  severity: ScratchpadNoteSeverity | undefined;
  status: ScratchpadNoteStatus;
  labels: string[];
  occurrenceCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  reporterActorIds: UUID[];
  reporterSurfaces: string[];
  duplicateOfId?: UUID;
  relatedNoteIds: UUID[];
  createdAt: string;
  updatedAt: string;
  surface: AgentSurface;
  runtimeFamily?: AgentRuntimeFamily;
}

/** Project one persisted or legacy note into the shared CLI/MCP/web render shape. */
export function projectScratchpadListItem(note: ScratchpadNote): ScratchpadListItem {
  return {
    id: note.id,
    face: scratchpadNoteFace(note),
    kind: note.kind,
    title: note.title,
    ...(note.area !== undefined ? { area: note.area } : {}),
    severity: note.severity,
    status: note.status,
    labels: [...(note.labels ?? [])],
    occurrenceCount: note.occurrenceCount ?? 1,
    firstSeenAt: note.firstSeenAt ?? note.createdAt,
    lastSeenAt: note.lastSeenAt ?? note.updatedAt,
    reporterActorIds: [...(note.reporterActorIds ?? [note.createdBy])],
    reporterSurfaces: [...(note.reporterSurfaces ?? [note.surface])],
    ...(note.duplicateOfId !== undefined ? { duplicateOfId: note.duplicateOfId } : {}),
    relatedNoteIds: [...(note.relatedNoteIds ?? [])],
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
    surface: note.surface,
    runtimeFamily: note.runtimeFamily
  };
}

function scratchpadDateInputMs(value: Date | string, field: string): number {
  const parsed = value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Scratchpad ${field} must be a valid date.`);
  }
  return parsed;
}

function legacyEpochNanos(value: string): bigint | null {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? BigInt(parsed) * 1_000_000n : null;
}

/**
 * The caller's `updatedSince` cursor. A string must be a strict, zoned ISO-8601 instant, the same
 * rule `hub_list_workflow_tasks` applies, so a date-only or zone-less value cannot mean a
 * different instant on a host with another timezone. A Date is already an instant.
 */
function scratchpadUpdatedSinceNanos(value: Date | string): bigint {
  if (value instanceof Date) return BigInt(scratchpadDateInputMs(value, "updatedSince")) * 1_000_000n;
  const nanos = typeof value === "string" ? isoInstantToEpochNanos(value) : null;
  if (nanos === null) throw new Error("Scratchpad updatedSince must be an ISO-8601 instant with a zone.");
  return nanos;
}

/** Scoped + faceted read used by the CLI list verb, the MCP list tool, and the web dashboard. */
export function listScratchpadNotes(
  dataset: HubDataset,
  input: ListScratchpadNotesInput
): ScratchpadNote[] {
  let notes = listScratchpadNotesForScope(dataset, input.workspaceId, input.projectId);
  const status = input.status ?? "active";
  if (!isScratchpadListStatus(status)) throw new Error("Invalid scratchpad list status.");
  if (status === "active") {
    const scopedById = new Map(notes.map((note) => [note.id, note]));
    notes = notes.filter((note) => {
      if (note.status !== "open" && note.status !== "triaged") return false;
      // A folded duplicate must not resurrect a closed finding. Only inspect
      // ancestors already visible in this scope; missing parents reveal nothing.
      const visited = new Set<string>([note.id]);
      let parentId = note.duplicateOfId;
      while (parentId && !visited.has(parentId)) {
        visited.add(parentId);
        const parent = scopedById.get(parentId);
        if (!parent) break;
        if (parent.status === "resolved" || parent.status === "wontfix") return false;
        parentId = parent.duplicateOfId;
      }
      return true;
    });
  } else if (status !== "all") {
    notes = notes.filter((note) => note.status === status);
  }
  if (input.surface) notes = notes.filter((note) => note.surface === input.surface);
  if (input.runtimeFamily) notes = notes.filter((note) => note.runtimeFamily === input.runtimeFamily);
  if (input.face) notes = notes.filter((note) => scratchpadNoteFace(note) === input.face);
  if (input.kind) notes = notes.filter((note) => note.kind === input.kind);
  if (input.area) notes = notes.filter((note) => note.area === input.area);
  if (input.labels && input.labels.length > 0) {
    const labels = normalizeScratchpadLabels(input.labels);
    notes = notes.filter((note) => labels.every((label) => (note.labels ?? []).includes(label)));
  }
  if (input.severity) notes = notes.filter((note) => note.severity === input.severity);
  if (typeof input.minOccurrenceCount === "number") {
    notes = notes.filter((note) => (note.occurrenceCount ?? 1) >= input.minOccurrenceCount!);
  }
  if (input.updatedSince !== undefined) {
    const updatedSince = scratchpadUpdatedSinceNanos(input.updatedSince);
    notes = notes.filter((note) => {
      const updatedAt = isoInstantToEpochNanos(note.updatedAt) ?? legacyEpochNanos(note.updatedAt);
      return updatedAt !== null && updatedAt >= updatedSince;
    });
  }
  if (input.canonicalOnly === true) notes = notes.filter((note) => note.duplicateOfId === undefined);
  if (typeof input.limit === "number" && input.limit >= 0) notes = notes.slice(0, input.limit);
  return notes;
}

/** Scoped + faceted list projected into the one shared surface DTO. */
export function listScratchpadListItems(
  dataset: HubDataset,
  input: ListScratchpadNotesInput
): ScratchpadListItem[] {
  return listScratchpadNotes(dataset, input).map(projectScratchpadListItem);
}


function deriveTitle(title: string | undefined, body: string): string {
  const explicit = truncateScratchpadTitle(title);
  if (explicit) return explicit;
  const firstLine = body.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
  const summary = firstLine || body.trim();
  if (!summary) return "Untitled scratchpad note";
  return truncateScratchpadTitle(summary) ?? "Untitled scratchpad note";
}

export interface CreateScratchpadNoteInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  runtimeFamily?: AgentRuntimeFamily;
  agentLabel?: string;
  sessionId?: string;
  kind?: ScratchpadNoteKind;
  area?: string;
  severity?: ScratchpadNoteSeverity;
  status?: ScratchpadNoteStatus;
  title?: string;
  body: string;
  sourceReceiptIds?: UUID[];
  /** Caller-stable replay key. When present it replaces the logical-content hash in the note id. */
  idempotencyKey?: string;
  metadata?: Record<string, unknown>;
  now?: string;
}

export interface ScratchpadWriteResult {
  record: ScratchpadNote;
  receipt: ToolCallReceipt;
}

/**
 * Record a scratchpad note. `surface`/`runtimeFamily`/`agentLabel` are stamped from the
 * bound actor (falling back to the caller-supplied values only when the actorId resolves
 * to no actor) so the provenance is trustworthy and not self-reported. Returns the record
 * plus a receipt; the store layer persists both.
 */
export function createScratchpadNote(
  input: CreateScratchpadNoteInput
): ScratchpadWriteResult {
  assertScratchpadInputBounds(input);
  const body = redactSecretsForEmbedding(input.body ?? "").text.trim();
  if (!body) throw new Error("A scratchpad note requires a non-empty body.");
  const now = input.now ?? new Date().toISOString();
  const actor = input.dataset.actors.find(
    (item) => item.workspaceId === input.workspaceId && item.id === input.actorId
  );
  const workspace = input.dataset.workspaces.find((item) => item.id === input.workspaceId);
  const ownerId = actor?.ownerId ?? workspace?.ownerId ?? input.actorId;
  // Provenance is stamped from the bound actor, not self-reported: a caller could pass any
  // `surface`. When the bound actor IS registered for the invocation surface (it is in its
  // metadata.surfaces set), record that REAL invocation surface — a multi-surface agent acting on
  // claude-code must be stamped claude-code, not its codex primary (dogfood F1a). Otherwise the
  // authoritative `actor.surface` wins (a caller cannot claim a surface the actor is not wired
  // for), and the caller value is only a fallback when no actor is bound at all.
  const surface = actor
    ? actorSupportsSurface(actor, input.surface)
      ? input.surface
      : actor.surface
    : input.surface;
  const surfaceAdjusted = actor && surface !== input.surface
    ? {
        from: input.surface,
        to: surface,
        reason: "actor-unsupported-surface" as const
      }
    : undefined;
  const runtimeFamily = actor
    ? actor.runtimeFamily ?? defaultsForSurface(surface).family
    : input.runtimeFamily ?? defaultsForSurface(surface).family;
  const callerAgentLabel = input.agentLabel
    ? redactSecretsForEmbedding(input.agentLabel).text.trim() || undefined
    : undefined;
  const agentLabel = actor
    ? (surface !== actor.surface && actorSupportsSurface(actor, surface)
        ? (actor.displayName || actor.label || "").replace(new RegExp(`, ${actor.surface.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)$`), `, ${surface})`) || undefined
        : actor.displayName || actor.label || undefined)
    : callerAgentLabel;
  const kind = input.kind ?? "friction";
  const area = input.area
    ? redactSecretsForEmbedding(input.area).text.trim() || undefined
    : undefined;
  const requestedTitle = input.title
    ? redactSecretsForEmbedding(input.title).text
    : undefined;
  const title = deriveTitle(requestedTitle, body);
  const sessionId = input.sessionId?.trim() || undefined;
  const explicitIdempotencyKey = input.idempotencyKey?.trim() || undefined;
  const noteScope = scoped(input.projectId);
  const noteIdentity = explicitIdempotencyKey
    ? (["idempotency-key", explicitIdempotencyKey] as const)
    : (["logical-content", kind, area ?? null, title, body] as const);
  const v2Id = deterministicUuid(
    sha256([
      "scratchpad-note-v2",
      input.workspaceId,
      noteScope.projectId ?? null,
      input.actorId,
      surface,
      sessionId ?? null,
      noteIdentity
    ])
  );
  // Preserve exact retries of notes created before canonical tuple framing shipped. The old
  // concatenated seed admitted delimiter collisions, so its id is safe to reuse only when the
  // hydrated row proves every canonical identity field belongs to this exact request.
  const legacyHashComponent = explicitIdempotencyKey ?? sha256(`${kind}${area ?? ""}${title}${body}`);
  const legacyId = deterministicUuid(
    `scratchpad:${input.workspaceId}${input.actorId}${sessionId ?? ""}${legacyHashComponent}`
  );
  const legacyRecord = (input.dataset.scratchpadNotes ?? []).find((item) => item.id === legacyId);
  const reusesExactLegacyRecord = legacyRecord !== undefined &&
    legacyRecord.workspaceId === input.workspaceId &&
    legacyRecord.scope === noteScope.scope &&
    (legacyRecord.projectId ?? null) === (noteScope.projectId ?? null) &&
    legacyRecord.createdBy === input.actorId &&
    legacyRecord.surface === surface &&
    (legacyRecord.sessionId ?? null) === (sessionId ?? null) &&
    legacyRecord.kind === kind &&
    (legacyRecord.area ?? null) === (area ?? null) &&
    legacyRecord.title === title &&
    legacyRecord.body === body;

  const record: ScratchpadNote = {
    id: reusesExactLegacyRecord ? legacyId : v2Id,
    workspaceId: input.workspaceId,
    ...noteScope,
    ownerId,
    createdBy: input.actorId,
    surface,
    runtimeFamily,
    agentLabel,
    sessionId,
    kind,
    area,
    severity: input.severity,
    status: input.status ?? "open",
    title,
    body,
    sourceReceiptIds: input.sourceReceiptIds ?? [],
    metadata: input.metadata || surfaceAdjusted
      ? buildSafeEnvelope({
          ...(input.metadata ?? {}),
          ...(surfaceAdjusted ? { surfaceAdjusted } : {})
        })
      : undefined,
    createdAt: now,
    updatedAt: now
  };

  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: SCRATCHPAD_WRITE_TOOL,
    riskLevel: "write",
    status: "executed",
    idempotencyKey: explicitIdempotencyKey,
    outputHash: sha256(record),
    input: {
      kind: record.kind,
      area: record.area,
      surface: record.surface,
      runtimeFamily: record.runtimeFamily,
      severity: record.severity,
      status: record.status
    }
  });

  return { record, receipt };
}

export interface ReportToolIssueInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  runtimeFamily?: AgentRuntimeFamily;
  agentLabel?: string;
  sessionId?: string;
  toolName: string;
  report: string;
  severity?: ScratchpadNoteSeverity;
  idempotencyKey?: string;
  metadata?: Record<string, unknown>;
  now?: string;
}

/**
 * Record a structured issue against any tool identifier, including MCP-qualified names.
 * The report reuses scratchpad storage and triage while keeping a dedicated receipt name.
 */
export function reportToolIssue(
  input: ReportToolIssueInput
): ScratchpadWriteResult {
  assertScratchpadInputBounds({
    body: input.report,
    toolName: input.toolName,
    sessionId: input.sessionId,
    idempotencyKey: input.idempotencyKey,
    agentLabel: input.agentLabel,
    // Validate before the metadata spread below: a proxy or accessor must not
    // execute while the tool-issue envelope adds its canonical fields.
    metadata: input.metadata
  });
  const toolName = input.toolName ? normalizedScratchpadToolName(input.toolName) : undefined;
  if (!toolName) throw new Error("A tool issue report requires a non-empty toolName.");
  const report = input.report?.trim();
  if (!report) throw new Error("A tool issue report requires a non-empty report.");

  const result = createScratchpadNote({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    runtimeFamily: input.runtimeFamily,
    agentLabel: input.agentLabel,
    sessionId: input.sessionId,
    kind: "bug",
    area: `tool:${toolName}`,
    severity: input.severity ?? "medium",
    title: `Tool issue: ${toolName}`,
    body: report,
    idempotencyKey: input.idempotencyKey,
    metadata: {
      ...input.metadata,
      reportKind: "tool-issue",
      toolName
    },
    now: input.now
  });

  return {
    record: result.record,
    receipt: createReceipt({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      toolName: TOOL_ISSUE_REPORT_TOOL,
      riskLevel: "write",
      status: "executed",
      idempotencyKey: input.idempotencyKey?.trim() || undefined,
      outputHash: sha256(result.record),
      input: {
        reportedToolName: toolName,
        surface: result.record.surface,
        severity: result.record.severity
      }
    })
  };
}

export type ScratchpadIntakeFace = "scratchpad" | "tool-issue";

export interface BuildScratchpadIntakeInput extends CreateScratchpadNoteInput {
  labels?: string[];
  /** The receipt that directly caused this occurrence, when one exists. */
  sourceReceiptId?: UUID;
  taskId?: UUID;
  runId?: UUID;
  /** Required for the tool-issue face; its normalized value drives the established overrides. */
  toolName?: string;
}

export interface BuildScratchpadIntakeOptions {
  env?: ScratchpadEnv;
  face?: ScratchpadIntakeFace;
  now?: Date | string;
}

export interface ScratchpadObservationInput {
  sessionId?: string;
  kind?: ScratchpadNoteKind;
  area?: string;
  severity?: ScratchpadNoteSeverity;
  status?: ScratchpadNoteStatus;
  title?: string;
  body: string;
  labels?: string[];
  sourceReceiptIds?: UUID[];
  sourceReceiptId?: UUID;
  taskId?: UUID;
  runId?: UUID;
  idempotencyKey?: string;
  metadata?: Record<string, unknown>;
  toolName?: string;
}

export interface ScratchpadIntakeContext {
  dataset: HubDataset;
  repository: {
    intakeScratchpadNote(request: ScratchpadIntakeRequest): Promise<ScratchpadIntakeResult>;
    findCorrelationPartnerId?(input: FindCorrelationPartnerInput): Promise<UUID | undefined>;
    appendScratchpadNote?(record: ScratchpadNote): ScratchpadNote;
    appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt | Promise<ToolCallReceipt>;
    ensureReceiptsLoaded?(receiptIds: UUID[]): Promise<ToolCallReceipt[]>;
    flush?(): Promise<unknown>;
  };
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  runtimeFamily?: AgentRuntimeFamily;
  agentLabel?: string;
  /** Ambient hook/harness session. It takes precedence over an explicit input fallback. */
  sessionId?: string;
}

export interface SimilarOpenNote {
  id: UUID;
  title: string;
  area?: string;
  occurrenceCount: number;
}

const SIMILAR_OPEN_WINDOW_MS = 30 * 24 * 60 * 60 * 1_000;
const CORRELATION_WINDOW_MS = 10 * 60 * 1_000;
/**
 * Upper bound on the scoped correlation lookup that runs before append-only intake.
 * Correlation is advisory; the note write must never wait on it longer than this.
 */
export const SCRATCHPAD_CORRELATION_LOOKUP_TIMEOUT_MS = 3_000;

function inExactScratchpadScope(
  resource: ScopedResource,
  workspaceId: UUID,
  projectId?: UUID
): boolean {
  if (!inScope(resource, workspaceId, projectId)) return false;
  return projectId
    ? resource.scope === "project" && resource.projectId === projectId
    : resource.scope === "global" && resource.projectId === undefined;
}

function normalizeScratchpadArea(area?: string): string | undefined {
  return normalizeScratchpadAreaV1(area);
}

function scratchpadToolAreaPrefix(area?: string): string | undefined {
  const normalized = normalizeScratchpadArea(area);
  if (!normalized?.startsWith("tool:")) return undefined;
  const segment = normalized.slice("tool:".length).split(":", 1)[0]?.trim();
  return segment ? `tool:${segment}` : undefined;
}

function normalizedScratchpadToolName(toolName: string): string {
  return toolName.normalize("NFC").trim();
}

function noteScratchpadToolName(note: ScratchpadNote): string | undefined {
  const area = normalizeScratchpadArea(note.area);
  if (area?.startsWith("tool:") && area.length > "tool:".length) {
    return normalizedScratchpadToolName(area.slice("tool:".length));
  }
  const metadataToolName = note.metadata?.toolName;
  return typeof metadataToolName === "string"
    ? normalizedScratchpadToolName(metadataToolName) || undefined
    : undefined;
}

function scratchpadAreasMatch(left?: string, right?: string): boolean {
  const normalizedLeft = normalizeScratchpadArea(left);
  const normalizedRight = normalizeScratchpadArea(right);
  if (normalizedLeft === normalizedRight) return true;
  const leftPrefix = scratchpadToolAreaPrefix(normalizedLeft);
  return leftPrefix !== undefined && leftPrefix === scratchpadToolAreaPrefix(normalizedRight);
}

function newestScratchpadInstantFirst(left: bigint | null, right: bigint | null): number {
  if (left !== null && right !== null && left !== right) return left > right ? -1 : 1;
  if ((left === null) !== (right === null)) return left === null ? 1 : -1;
  return 0;
}

function scratchpadLookupClock(value: Date | string, field: string): bigint {
  const millis = scratchpadDateInputMs(value, field);
  return (typeof value === "string" ? isoInstantToEpochNanos(value) : null) ?? BigInt(millis) * 1_000_000n;
}

export interface FindSimilarOpenNotesInput {
  workspaceId: UUID;
  projectId?: UUID;
  kind: ScratchpadNoteKind;
  area?: string;
  excludeNoteId?: UUID;
  now?: Date | string;
  limit?: number;
}

/** Deterministic, zero-model preflight over open canonical notes in the exact intake scope. */
export function findSimilarOpenNotes(
  dataset: HubDataset,
  input: FindSimilarOpenNotesInput
): SimilarOpenNote[] {
  const now = scratchpadLookupClock(input.now ?? new Date(), "similarOpen now");
  const requestedLimit = input.limit ?? 3;
  const limit = Number.isFinite(requestedLimit)
    ? Math.min(10, Math.max(0, Math.floor(requestedLimit)))
    : 3;

  return (dataset.scratchpadNotes ?? [])
    .filter((note) => {
      if (!inExactScratchpadScope(note, input.workspaceId, input.projectId)) return false;
      if (note.id === input.excludeNoteId || note.duplicateOfId !== undefined) return false;
      if (note.kind !== input.kind || !["open", "triaged"].includes(note.status)) return false;
      if (!scratchpadAreasMatch(note.area, input.area)) return false;
      const updatedAt = isoInstantToEpochNanos(note.updatedAt);
      return updatedAt !== null
        && updatedAt >= now - BigInt(SIMILAR_OPEN_WINDOW_MS) * 1_000_000n
        && updatedAt <= now;
    })
    .map((note) => ({ note, time: isoInstantToEpochNanos(note.lastSeenAt ?? note.updatedAt) }))
    .sort((left, right) =>
      (right.note.occurrenceCount ?? 1) - (left.note.occurrenceCount ?? 1)
      || newestScratchpadInstantFirst(left.time, right.time)
      || (left.note.id < right.note.id ? -1 : left.note.id > right.note.id ? 1 : 0)
    )
    .slice(0, limit)
    .map(({ note }) => ({
      id: note.id,
      title: note.title,
      ...(note.area !== undefined ? { area: note.area } : {}),
      occurrenceCount: note.occurrenceCount ?? 1
    }));
}

export interface FindCorrelationPartnerInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  toolName: string;
  excludeNoteId?: UUID;
  now?: Date | string;
  signal?: AbortSignal;
}

/** Find the most recent same-actor canonical tool observation inside the correlation window. */
export function findCorrelationPartner(
  dataset: Pick<HubDataset, "scratchpadNotes">,
  input: FindCorrelationPartnerInput
): ScratchpadNote | undefined {
  const toolName = normalizedScratchpadToolName(input.toolName);
  if (!toolName) return undefined;
  const now = scratchpadLookupClock(input.now ?? new Date(), "correlation now");
  return (dataset.scratchpadNotes ?? [])
    .filter((note) => {
      if (!inExactScratchpadScope(note, input.workspaceId, input.projectId)) return false;
      if (note.id === input.excludeNoteId || note.duplicateOfId !== undefined) return false;
      if (!["open", "triaged"].includes(note.status)) return false;
      if (note.createdBy !== input.actorId && !(note.reporterActorIds ?? []).includes(input.actorId)) {
        return false;
      }
      if (noteScratchpadToolName(note) !== toolName) return false;
      return true;
    })
    .map((note) => ({ note, time: isoInstantToEpochNanos(note.lastSeenAt ?? note.updatedAt) }))
    .filter(({ time }) => time !== null && time >= now - BigInt(CORRELATION_WINDOW_MS) * 1_000_000n && time <= now)
    .sort((left, right) =>
      newestScratchpadInstantFirst(left.time, right.time)
      || (left.note.id < right.note.id ? -1 : left.note.id > right.note.id ? 1 : 0)
    )[0]?.note;
}

export interface ScratchpadIntakeEnvelope {
  noteId: UUID;
  canonicalNoteId: UUID;
  outcome: ScratchpadIntakeResult["outcome"];
  occurrenceCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  similarOpen: SimilarOpenNote[];
}

/**
 * Whether the note's audit receipt reached the store, reported separately from the note
 * itself because the two commit at different moments (see {@link intakeObservation}).
 * `pending` carries the authoritative receipt so a reconciler can persist exactly the row
 * that was owed rather than minting a fresh one with a different hash.
 */
export type ScratchpadIntakeAudit =
  | { status: "recorded"; receipt: ToolCallReceipt }
  | { status: "pending"; receipt: ToolCallReceipt; reason: string };

export const SCRATCHPAD_PENDING_AUDIT_METADATA_KEY = "scratchpadPendingAudit";

export interface ScratchpadPendingAuditMarker {
  version: 1;
  status: "pending";
  /** Most recently marked receipt, retained for v1 readers. */
  receipt: ToolCallReceipt;
  /** Every outstanding receipt for this canonical note, oldest first. */
  receipts?: ToolCallReceipt[];
  markedAt: string;
  canonicalMetadataWasDefined: boolean;
}

export type IntakeObservationResult = ScratchpadIntakeResult & {
  envelope: ScratchpadIntakeEnvelope;
  occurrenceId: UUID;
  receipt: ToolCallReceipt;
  audit: ScratchpadIntakeAudit;
};

function pendingAuditErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Pending markers cross the metadata JSON boundary, while in-memory receipts may
 * carry optional own-properties whose value is `undefined`. Canonical stable JSON
 * drops those transport-absent fields without changing any receipt/hash semantics
 * and returns fresh plain containers for the strict metadata validator.
 */
function durablePendingAuditReceipt(receipt: ToolCallReceipt): ToolCallReceipt {
  return JSON.parse(stableJson(receipt)) as ToolCallReceipt;
}

function assertScratchpadPendingAuditReceipt(note: ScratchpadNote, receipt: unknown): asserts receipt is ToolCallReceipt {
  if (
    !receipt
    || typeof receipt !== "object"
    || Array.isArray(receipt)
    || typeof (receipt as { id?: unknown }).id !== "string"
    || typeof (receipt as { workspaceId?: unknown }).workspaceId !== "string"
    || typeof (receipt as { actorId?: unknown }).actorId !== "string"
    || typeof (receipt as { toolName?: unknown }).toolName !== "string"
    || typeof (receipt as { outputHash?: unknown }).outputHash !== "string"
  ) {
    throw new Error(`Scratchpad note ${note.id} has an invalid pending audit receipt.`);
  }
}

function scratchpadPendingAuditMarker(note: ScratchpadNote): ScratchpadPendingAuditMarker | undefined {
  const marker = note.metadata?.[SCRATCHPAD_PENDING_AUDIT_METADATA_KEY];
  if (marker === undefined) return undefined;
  if (
    !marker
    || typeof marker !== "object"
    || Array.isArray(marker)
    || (marker as { version?: unknown }).version !== 1
    || (marker as { status?: unknown }).status !== "pending"
    || typeof (marker as { markedAt?: unknown }).markedAt !== "string"
    || typeof (marker as { canonicalMetadataWasDefined?: unknown }).canonicalMetadataWasDefined !== "boolean"
  ) {
    throw new Error(`Scratchpad note ${note.id} has an invalid pending audit marker.`);
  }
  const receipt = (marker as { receipt?: unknown }).receipt;
  assertScratchpadPendingAuditReceipt(note, receipt);
  const receipts = (marker as { receipts?: unknown }).receipts;
  if (receipts !== undefined) {
    if (!Array.isArray(receipts) || receipts.length === 0) {
      throw new Error(`Scratchpad note ${note.id} has an invalid pending audit receipt list.`);
    }
    for (const item of receipts) assertScratchpadPendingAuditReceipt(note, item);
    if (!receipts.some((item) => item.id === receipt.id)) {
      throw new Error(`Scratchpad note ${note.id} has an invalid pending audit receipt list.`);
    }
  }
  return marker as ScratchpadPendingAuditMarker;
}

/** Return the durable audit-reconciliation marker carried by a canonical note, when present. */
export function pendingScratchpadAudit(note: ScratchpadNote): ScratchpadPendingAuditMarker | undefined {
  return scratchpadPendingAuditMarker(note);
}

function pendingAuditReceipts(marker: ScratchpadPendingAuditMarker): ToolCallReceipt[] {
  const receipts = marker.receipts ?? [marker.receipt];
  return receipts.filter((receipt, index) =>
    receipts.findIndex((candidate) => candidate.id === receipt.id) === index
  );
}

function withPendingScratchpadAudit(
  note: ScratchpadNote,
  receipt: ToolCallReceipt,
  markedAt: string
): ScratchpadNote {
  const existing = scratchpadPendingAuditMarker(note);
  const canonical = existing ? withoutPendingScratchpadAudit(note) : note;
  const durableReceipt = durablePendingAuditReceipt(receipt);
  const receipts = [
    ...(existing ? pendingAuditReceipts(existing) : []),
    durableReceipt
  ]
    .filter((item, index, all) => all.findIndex((candidate) => candidate.id === item.id) === index)
    .map(durablePendingAuditReceipt);
  return {
    ...canonical,
    metadata: {
      ...(canonical.metadata ?? {}),
      [SCRATCHPAD_PENDING_AUDIT_METADATA_KEY]: {
        version: 1,
        status: "pending",
        // receipt is duplicated for v1 readers, so use an independent JSON
        // clone instead of aliasing the copy in receipts.
        receipt: durablePendingAuditReceipt(durableReceipt),
        receipts,
        markedAt,
        canonicalMetadataWasDefined:
          existing?.canonicalMetadataWasDefined ?? canonical.metadata !== undefined
      } satisfies ScratchpadPendingAuditMarker
    }
  };
}

function withoutPendingScratchpadAudit(note: ScratchpadNote, receiptId?: UUID): ScratchpadNote {
  const marker = scratchpadPendingAuditMarker(note);
  if (!marker) return note;
  const remaining = receiptId === undefined
    ? []
    : pendingAuditReceipts(marker).filter((receipt) => receipt.id !== receiptId);
  if (remaining.length > 0) {
    const receipt = remaining[remaining.length - 1]!;
    return {
      ...note,
      metadata: {
        ...(note.metadata ?? {}),
        [SCRATCHPAD_PENDING_AUDIT_METADATA_KEY]: {
          ...marker,
          receipt: durablePendingAuditReceipt(receipt),
          receipts: remaining.map(durablePendingAuditReceipt)
        } satisfies ScratchpadPendingAuditMarker
      }
    };
  }
  const metadata = { ...(note.metadata ?? {}) };
  delete metadata[SCRATCHPAD_PENDING_AUDIT_METADATA_KEY];
  return {
    ...note,
    metadata: Object.keys(metadata).length > 0 || marker.canonicalMetadataWasDefined
      ? metadata
      : undefined
  };
}

function scratchpadIntakeNow(input: BuildScratchpadIntakeInput, options: BuildScratchpadIntakeOptions): string {
  const requested = options.now ?? input.now;
  return requested instanceof Date ? requested.toISOString() : requested ?? new Date().toISOString();
}

// Linking this write receipt into sourceReceiptIds is deferred to the adapter intake wiring.
function buildScratchpadIntakeReceipt(input: {
  record: ScratchpadNote;
  actorId?: UUID;
  face: ScratchpadIntakeFace;
  toolName?: string;
  idempotencyKey?: string;
}): ToolCallReceipt {
  const common = {
    workspaceId: input.record.workspaceId,
    projectId: input.record.projectId,
    actorId: input.actorId ?? input.record.createdBy,
    riskLevel: "write" as const,
    status: "executed" as const,
    idempotencyKey: input.idempotencyKey?.trim() || undefined,
    outputHash: sha256(input.record)
  };
  if (input.face === "tool-issue") {
    return createReceipt({
      ...common,
      toolName: TOOL_ISSUE_REPORT_TOOL,
      input: {
        reportedToolName: input.toolName,
        surface: input.record.surface,
        severity: input.record.severity
      }
    });
  }
  return createReceipt({
    ...common,
    toolName: SCRATCHPAD_WRITE_TOOL,
    input: {
      kind: input.record.kind,
      area: input.record.area,
      surface: input.record.surface,
      runtimeFamily: input.record.runtimeFamily,
      severity: input.record.severity,
      status: input.record.status
    }
  });
}

/**
 * Build the normalized candidate + occurrence request and its face-specific receipt preview.
 * {@link intakeObservation} rebuilds and persists the authoritative receipt after canonical
 * resolution, because an aggregate or replay can return a different note than this candidate.
 */
export function buildScratchpadIntake(
  input: BuildScratchpadIntakeInput,
  options: BuildScratchpadIntakeOptions = {}
): { request: ScratchpadIntakeRequest; receipt: ToolCallReceipt } {
  if (!isScratchpadEnabled(options.env)) {
    throw new Error("Scratchpad intake is disabled.");
  }
  assertScratchpadInputBounds(input);

  const face = options.face ?? "scratchpad";
  const toolName = input.toolName ? normalizedScratchpadToolName(input.toolName) || undefined : undefined;
  if (face === "tool-issue" && !toolName) {
    throw new Error("A tool issue report requires a non-empty toolName.");
  }
  const body = normalizeScratchpadContentV1(input.body ?? "");
  if (!body) {
    throw new Error(
      face === "tool-issue"
        ? "A tool issue report requires a non-empty report."
        : "A scratchpad note requires a non-empty body."
    );
  }

  const now = scratchpadIntakeNow(input, options);
  const kind = face === "tool-issue" ? "bug" : input.kind ?? "friction";
  const area = face === "tool-issue" ? `tool:${toolName}` : normalizeScratchpadAreaV1(input.area);
  const defaultedSeverity: ScratchpadNoteSeverity | undefined = kind === "bug"
    ? "medium"
    : kind === "praise"
      ? undefined
      : "low";
  const severityDefaulted = face === "scratchpad" &&
    input.severity === undefined &&
    defaultedSeverity !== undefined;
  const severity = face === "tool-issue"
    ? input.severity ?? "medium"
    : input.severity ?? defaultedSeverity;
  const status = face === "tool-issue" ? undefined : input.status;
  const title = face === "tool-issue" ? `Tool issue: ${toolName}` : input.title;
  let metadata: Record<string, unknown> | undefined = face === "tool-issue"
    ? { ...input.metadata, reportKind: "tool-issue", toolName }
    : input.metadata
      ? { ...input.metadata }
      : undefined;
  if (face === "scratchpad") {
    if (metadata) delete metadata.severityDefaulted;
    if (severityDefaulted) metadata = { ...metadata, severityDefaulted: true };
  }
  const labels = normalizeScratchpadLabels(input.labels ?? []);
  const base = createScratchpadNote({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    runtimeFamily: input.runtimeFamily,
    agentLabel: input.agentLabel,
    sessionId: input.sessionId,
    kind,
    area,
    severity,
    status,
    title,
    body,
    sourceReceiptIds: input.sourceReceiptIds,
    idempotencyKey: input.idempotencyKey,
    metadata,
    now
  }).record;
  const contentTitle = face === "scratchpad" && input.title?.trim()
    ? base.title
    : undefined;
  const contentKeyTitle = normalizeScratchpadTitleV2(
    truncateScratchpadTitle(contentTitle)
  );
  // Persist the exact non-scope facets needed by the claim-rehome SQL twin.
  // The display title cannot encode explicit-title presence because title-less notes
  // receive a body-derived display fallback. The metadata key stays `scratchpadContentKeyV2`
  // across key versions: the facets it carries are version-independent, and existing rows
  // (plus the deployed SQL twin) already read that exact key.
  const keyedBase: ScratchpadNote = {
    ...base,
    metadata: normalizeScratchpadMetadata({
      ...(base.metadata ?? {}),
      [SCRATCHPAD_CONTENT_KEY_V2_METADATA_KEY]: {
        toolName: toolName ?? null,
        title: contentKeyTitle ?? null
      }
    })
  };
  const contentKey = computeScratchpadContentKeyV3({
    workspaceId: keyedBase.workspaceId,
    projectId: keyedBase.projectId,
    kind: keyedBase.kind,
    area: keyedBase.area,
    toolName,
    title: contentTitle,
    body: keyedBase.body
  });
  const occurrenceKey = computeScratchpadOccurrenceKeyV1({
    actorId: base.createdBy,
    sessionId: base.sessionId,
    sourceReceiptId: input.sourceReceiptId,
    contentKey,
    at: now
  });
  const record: ScratchpadNote = {
    ...keyedBase,
    contentKey,
    normalizationVersion: SCRATCHPAD_NORMALIZATION_VERSION,
    labels,
    occurrenceCount: 1,
    firstSeenAt: now,
    lastSeenAt: now,
    reporterActorIds: [base.createdBy],
    reporterSurfaces: [base.surface],
    // Correlation is intentionally candidate-side only in v1; canonical back-linking is separate work.
    relatedNoteIds: toolName
      ? [findCorrelationPartner(input.dataset, {
          workspaceId: base.workspaceId,
          projectId: base.projectId,
          actorId: base.createdBy,
          toolName,
          excludeNoteId: base.id,
          now
        })?.id].filter((id): id is UUID => id !== undefined)
      : []
  };
  const occurrence: ScratchpadNoteOccurrence = {
    id: deterministicUuid(occurrenceKey),
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    noteId: record.id,
    occurrenceKey,
    actorId: record.createdBy,
    surface: record.surface,
    sessionId: record.sessionId,
    sourceReceiptId: input.sourceReceiptId,
    taskId: input.taskId,
    runId: input.runId,
    createdAt: now
  };
  const request: ScratchpadIntakeRequest = {
    record,
    contentKey,
    normalizationVersion: SCRATCHPAD_NORMALIZATION_VERSION,
    occurrence
  };
  const receipt = buildScratchpadIntakeReceipt({
    record,
    face,
    toolName,
    idempotencyKey: input.idempotencyKey
  });
  return { request, receipt };
}

type CorrelationLookupOutcome = { settled: true; partnerId: UUID | undefined } | { settled: false };

/** Run the repository correlation lookup under a deadline; any throw, rejection, or timeout is unsettled. */
async function lookupCorrelationPartnerId(
  find: (input: FindCorrelationPartnerInput) => Promise<UUID | undefined>,
  input: FindCorrelationPartnerInput
): Promise<CorrelationLookupOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  const deadline = new Promise<CorrelationLookupOutcome>((resolve) => {
    timer = setTimeout(() => {
      controller.abort(new DOMException("Scratchpad correlation lookup timed out", "TimeoutError"));
      resolve({ settled: false });
    }, SCRATCHPAD_CORRELATION_LOOKUP_TIMEOUT_MS);
  });
  // The rejection handler stays attached even when the deadline wins, so a late failure is
  // never an unhandled rejection.
  const lookup = Promise.resolve()
    .then(() => find({ ...input, signal: controller.signal }))
    .then(
      (partnerId): CorrelationLookupOutcome => ({ settled: true, partnerId }),
      (): CorrelationLookupOutcome => ({ settled: false })
    );
  try {
    return await Promise.race([lookup, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Persist one normalized observation through the scratchpad repository's atomic intake seam. */
export async function intakeObservation(
  context: ScratchpadIntakeContext,
  input: ScratchpadObservationInput,
  options: BuildScratchpadIntakeOptions = {}
): Promise<IntakeObservationResult> {
  const { request } = buildScratchpadIntake({
    dataset: context.dataset,
    workspaceId: context.workspaceId,
    projectId: context.projectId,
    actorId: context.actorId,
    surface: context.surface,
    runtimeFamily: context.runtimeFamily,
    agentLabel: context.agentLabel,
    sessionId: context.sessionId ?? input.sessionId,
    kind: input.kind,
    area: input.area,
    severity: input.severity,
    status: input.status,
    title: input.title,
    body: input.body,
    labels: input.labels,
    sourceReceiptIds: input.sourceReceiptIds,
    sourceReceiptId: input.sourceReceiptId,
    taskId: input.taskId,
    runId: input.runId,
    idempotencyKey: input.idempotencyKey,
    metadata: input.metadata,
    toolName: input.toolName
  }, options);
  if (input.toolName && context.repository.findCorrelationPartnerId) {
    // Best-effort: a failed or slow lookup keeps the builder's snapshot correlation and the
    // note is still written. Only a settled lookup replaces it.
    const lookup = await lookupCorrelationPartnerId(
      context.repository.findCorrelationPartnerId.bind(context.repository),
      {
        workspaceId: context.workspaceId,
        projectId: context.projectId,
        actorId: context.actorId,
        toolName: input.toolName,
        excludeNoteId: request.record.id,
        now: request.record.createdAt
      }
    );
    if (lookup.settled) request.record.relatedNoteIds = lookup.partnerId ? [lookup.partnerId] : [];
  }
  const result = await context.repository.intakeScratchpadNote(request);
  // Adapters with deferred persistence settle the canonical note/occurrence first.
  // A failure here is still a failed intake; no audit marker or receipt is attempted.
  await context.repository.flush?.();
  // The note is durable from here on: the intake seam commits note + occurrence in one
  // transaction and has already returned. The receipt cannot join that transaction because
  // its outputHash covers the CANONICAL note, which only exists once the seam has resolved
  // dedupe/aggregation (see buildScratchpadIntake's note on rebuilding after resolution).
  // So the two writes are ordered, and the gap between them is real — dogfood J8 T1/T10 is
  // exactly that gap observed live: durable content, client-visible error, no audit row.
  // Neither failure mode may be reported dishonestly: a throw here would claim the write
  // failed when the note landed, and swallowing it would claim a clean success for a note
  // with no audit trail. Report the note AND the audit state, and hand the reconciler the
  // authoritative receipt so it can persist the row that was owed.
  // A prior failed occurrence may already have left an operational marker on an
  // aggregated canonical note. It is not canonical content and must never enter
  // the next receipt hash or leak through the adapter response.
  const canonicalNote = withoutPendingScratchpadAudit(result.note);
  const canonicalResult = { ...result, note: canonicalNote };
  const authoritativeReceipt = buildScratchpadIntakeReceipt({
    record: canonicalNote,
    actorId: context.actorId,
    face: options.face ?? "scratchpad",
    toolName: input.toolName?.normalize("NFC").trim() || undefined,
    idempotencyKey: input.idempotencyKey
  });
  let receipt = authoritativeReceipt;
  let audit: ScratchpadIntakeAudit;
  const pendingNote = withPendingScratchpadAudit(
    result.note,
    authoritativeReceipt,
    request.occurrence.createdAt
  );
  if (context.repository.appendScratchpadNote) {
    try {
      context.repository.appendScratchpadNote(pendingNote);
      await context.repository.flush?.();
    } catch (error) {
      audit = {
        status: "pending",
        receipt: authoritativeReceipt,
        reason: `pending audit marker persistence failed: ${pendingAuditErrorMessage(error)}`
      };
      return {
        ...canonicalResult,
        occurrenceId: request.occurrence.id,
        envelope: buildScratchpadIntakeEnvelope(canonicalResult, {
          dataset: context.dataset,
          workspaceId: context.workspaceId,
          projectId: context.projectId,
          now: request.occurrence.createdAt
        }),
        receipt,
        audit
      };
    }
  }
  try {
    receipt = await context.repository.appendReceipt(authoritativeReceipt);
    await context.repository.flush?.();
    audit = { status: "recorded", receipt };
  } catch (error) {
    audit = {
      status: "pending",
      receipt: authoritativeReceipt,
      reason: pendingAuditErrorMessage(error)
    };
  }
  if (audit.status === "recorded" && context.repository.appendScratchpadNote) {
    try {
      context.repository.appendScratchpadNote(
        withoutPendingScratchpadAudit(pendingNote, authoritativeReceipt.id)
      );
      await context.repository.flush?.();
    } catch {
      // The receipt is authoritative and durable. A stale pending marker is safe:
      // reconciliation detects the existing receipt and only clears the marker.
    }
  }
  return {
    ...canonicalResult,
    occurrenceId: request.occurrence.id,
    envelope: buildScratchpadIntakeEnvelope(canonicalResult, {
      dataset: context.dataset,
      workspaceId: context.workspaceId,
      projectId: context.projectId,
      now: request.occurrence.createdAt
    }),
    receipt,
    audit
  };
}

export interface ReconcilePendingScratchpadAuditsInput {
  workspaceId: UUID;
  projectId?: UUID;
  /** Safe by default: callers must opt into receipt/marker writes explicitly. */
  dryRun?: boolean;
}

export interface ReconcilePendingScratchpadAuditsResult {
  dryRun: boolean;
  scanned: number;
  pending: number;
  wouldAppend: number;
  appended: number;
  alreadyRecorded: number;
  cleared: number;
  noteIds: UUID[];
  receiptIds: UUID[];
}

export interface ScratchpadAuditReconcileContext {
  dataset: HubDataset;
  repository: {
    appendScratchpadNote(record: ScratchpadNote): ScratchpadNote;
    appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt | Promise<ToolCallReceipt>;
    ensureReceiptsLoaded?(receiptIds: UUID[]): Promise<ToolCallReceipt[]>;
    flush?(): Promise<unknown>;
  };
}

/**
 * Repair durable scratchpad notes whose authoritative audit receipt was not confirmed.
 *
 * The marker stores the exact receipt minted from the canonical note before the marker
 * itself was added, so reconciliation never rebuilds a receipt from a later aggregate.
 */
export async function reconcilePendingScratchpadAudits(
  context: ScratchpadAuditReconcileContext,
  input: ReconcilePendingScratchpadAuditsInput
): Promise<ReconcilePendingScratchpadAuditsResult> {
  const dryRun = input.dryRun !== false;
  const allNotes = context.dataset.scratchpadNotes ?? [];
  // Unlike user-facing list, reconciliation is a mutation and must not let a
  // project-scoped run sweep workspace-global notes.
  const scopedNotes = allNotes.filter((note) =>
    inExactScratchpadScope(note, input.workspaceId, input.projectId)
  );
  const notes = scopedNotes.filter((note) =>
    note.duplicateOfId === undefined
    && note.metadata?.[SCRATCHPAD_PENDING_AUDIT_METADATA_KEY] !== undefined
  );
  const pending = notes.map((note) => ({
    note,
    marker: scratchpadPendingAuditMarker(note)!
  }));
  const pendingReceipts = pending.flatMap(({ note, marker }) =>
    pendingAuditReceipts(marker).map((receipt) => ({ note, receipt }))
  );
  const receiptIds = pendingReceipts.map(({ receipt }) => receipt.id);
  const loaded = context.repository.ensureReceiptsLoaded
    ? await context.repository.ensureReceiptsLoaded(receiptIds)
    : context.dataset.receipts.filter((receipt) => receiptIds.includes(receipt.id));
  const existingIds = new Set(loaded.map((receipt) => receipt.id));
  let appended = 0;
  let alreadyRecorded = 0;
  let cleared = 0;
  let wouldAppend = 0;

  for (const { note, marker } of pending) {
    const receipts = pendingAuditReceipts(marker);
    for (const receipt of receipts) {
      if (
        receipt.workspaceId !== note.workspaceId
        || (receipt.projectId ?? null) !== (note.projectId ?? null)
        || (
          receipt.actorId !== note.createdBy
          && !(note.reporterActorIds ?? []).includes(receipt.actorId)
        )
        || ![SCRATCHPAD_WRITE_TOOL, TOOL_ISSUE_REPORT_TOOL].includes(receipt.toolName)
      ) {
        throw new Error(`Scratchpad pending audit receipt does not match canonical note ${note.id}.`);
      }
      const exists = existingIds.has(receipt.id);
      if (exists) alreadyRecorded += 1;
      else wouldAppend += 1;
      if (dryRun) continue;

      try {
        if (!exists) {
          await context.repository.appendReceipt(receipt);
          await context.repository.flush?.();
          existingIds.add(receipt.id);
          appended += 1;
        }
      } catch (error) {
        throw new Error(
          `Scratchpad audit reconciliation failed for note ${note.id}: ${pendingAuditErrorMessage(error)}`
        );
      }
    }
    if (dryRun) continue;
    try {
      context.repository.appendScratchpadNote(withoutPendingScratchpadAudit(note));
      await context.repository.flush?.();
      cleared += 1;
    } catch (error) {
      throw new Error(
        `Scratchpad audit reconciliation failed for note ${note.id}: ${pendingAuditErrorMessage(error)}`
      );
    }
  }

  return {
    dryRun,
    scanned: scopedNotes.length,
    pending: pending.length,
    wouldAppend,
    appended,
    alreadyRecorded,
    cleared,
    noteIds: pending.map(({ note }) => note.id),
    receiptIds
  };
}

export interface BuildScratchpadIntakeEnvelopeContext {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  now?: Date | string;
}

/** Convert repository output into the stable unified-intake response shape. */
export function buildScratchpadIntakeEnvelope(
  result: ScratchpadIntakeResult,
  context?: BuildScratchpadIntakeEnvelopeContext
): ScratchpadIntakeEnvelope {
  const firstSeenAt = result.note.firstSeenAt ?? result.note.createdAt;
  const lastSeenAt = result.note.lastSeenAt ?? result.note.updatedAt;
  return {
    noteId: result.note.id,
    canonicalNoteId: result.note.id,
    outcome: result.outcome,
    occurrenceCount: result.note.occurrenceCount ?? 1,
    firstSeenAt,
    lastSeenAt,
    similarOpen: context
      ? findSimilarOpenNotes(context.dataset, {
          workspaceId: context.workspaceId,
          projectId: context.projectId,
          kind: result.note.kind,
          area: result.note.area,
          excludeNoteId: result.note.id,
          now: context.now ?? new Date()
        })
      : []
  };
}

export interface ResolveScratchpadNoteInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  /** The actor performing the resolution — recorded as `metadata.resolution.by`. */
  actorId: UUID;
  /** The note to flip. Must exist within (workspace, project) scope. */
  noteId: UUID;
  /** Target status. Defaults to "resolved". "open" reopens any non-open note with provenance. */
  status?: ScratchpadNoteStatus;
  /** Free-text reason, required for reopen and optional for close/triage transitions. */
  reason?: string;
  now?: string;
}

/**
 * Apply the scratchpad status transition matrix. Open notes can advance toward a non-open state;
 * non-open notes may move laterally, close differently, or return to open through an explicit,
 * reasoned reopen. Resolving to the current non-open status is an idempotent no-op.
 * The note is
 * the same kind of operational, mutable record as {@link CoachSuppression}: an in-place upsert by
 * id that preserves provenance (`createdBy`, `surface`, `createdAt`) and bumps `updatedAt`, with a
 * `metadata.resolution = { at, by, status, reason? }` close stamp or
 * `metadata.reopened = { from, at, by, reason }` latest reopen stamp plus the append-only
 * `metadata.reopenedHistory` collection. Returns the updated record plus
 * a `hub_scratchpad_resolve` write receipt; the store layer persists both via the same upsert path
 * as a write. Throws when the note is not in scope, the transition is invalid, or a reopen omits
 * its reason.
 */
export function resolveScratchpadNote(
  input: ResolveScratchpadNoteInput
): { record: ScratchpadNote; receipt: ToolCallReceipt } {
  const status = input.status ?? "resolved";
  assertScratchpadTextBound(
    "resolution reason",
    input.reason,
    SCRATCHPAD_METADATA_STRING_LIMIT,
    SCRATCHPAD_METADATA_STRING_LIMIT
  );
  const existing = (input.dataset.scratchpadNotes ?? []).find(
    (note) => note.id === input.noteId && inScope(note, input.workspaceId, input.projectId)
  );
  if (!existing) {
    throw new Error(`Scratchpad note ${input.noteId} not found in workspace/project scope.`);
  }
  const allowedTransitions: Record<ScratchpadNoteStatus, readonly ScratchpadNoteStatus[]> = {
    open: ["triaged", "resolved", "wontfix"],
    triaged: ["open", "triaged", "resolved", "wontfix"],
    resolved: ["open", "triaged", "resolved", "wontfix"],
    wontfix: ["open", "triaged", "resolved", "wontfix"]
  };
  if (!allowedTransitions[existing.status].includes(status)) {
    throw new Error(
      `Invalid scratchpad note transition "${existing.status}" -> "${status}". ` +
      "Allowed transitions: open -> triaged|resolved|wontfix; " +
      "any non-open status -> open|triaged|resolved|wontfix (same-status is a no-op)."
    );
  }
  const reason = input.reason?.trim() || undefined;
  if (existing.status === status) {
    const receipt = createReceipt({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      toolName: SCRATCHPAD_RESOLVE_TOOL,
      riskLevel: "write",
      status: "executed",
      outputHash: sha256(existing),
      input: { noteId: existing.id, fromStatus: existing.status, status: existing.status, reason }
    });
    return { record: existing, receipt };
  }
  const now = input.now ?? new Date().toISOString();
  if (status === "open" && !reason) {
    throw new Error("scratchpad reopen requires a non-empty reason.");
  }
  assertScratchpadMetadataBounds(existing.metadata);
  const reopenStamp = status === "open"
    ? {
        from: existing.status,
        at: now,
        by: input.actorId,
        reason: reason!
      }
    : undefined;
  const previousReopenHistory = Array.isArray(existing.metadata?.reopenedHistory)
    ? existing.metadata.reopenedHistory
    : existing.metadata?.reopened === undefined
      ? []
      : Array.isArray(existing.metadata.reopened)
        ? existing.metadata.reopened
        : [existing.metadata.reopened];
  const metadata = reopenStamp
    ? {
        ...(existing.metadata ?? {}),
        reopened: reopenStamp,
        reopenedHistory: [...previousReopenHistory, { ...reopenStamp }]
      }
    : {
        ...(existing.metadata ?? {}),
        resolution: { at: now, by: input.actorId, status, ...(reason ? { reason } : {}) }
      };
  assertScratchpadMetadataBounds(metadata);
  const record: ScratchpadNote = {
    ...existing,
    status,
    // Merge over any prior metadata (e.g. an earlier resolution) and re-run the safe envelope so the
    // stored blob stays redaction-safe. Provenance + createdAt are preserved from `existing`.
    metadata: buildSafeEnvelope(metadata),
    updatedAt: now
  };

  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: SCRATCHPAD_RESOLVE_TOOL,
    riskLevel: "write",
    status: "executed",
    outputHash: sha256(record),
    input: { noteId: record.id, fromStatus: existing.status, status: record.status, reason }
  });

  return { record, receipt };
}
