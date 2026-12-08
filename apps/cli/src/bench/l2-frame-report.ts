import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import type {
  L2AgentRunSpec,
  L2ArmTuningOverrideMetadata,
  L2CapsuleRenderer,
  L2ContextDeliveryModel,
  L2CellBootstrapper,
  L2CellSeedDelivery,
  L2CellSeedDeliveryStage,
  L2CellSessionStartDelivery,
  L2SeedDeliveryMode,
  L2SessionStartTransport,
  L2TaskSpec
} from "@serai/bench";
import {
  countTokens,
  createEmptyDataset,
  getRuntimeSupabaseClient,
  hasSupabaseRuntimeEnv,
  resolveHarnessProfiles,
  sha256,
  type AgentHarnessProfile,
  type HubStore,
  type HubTuning
} from "@serai/core";

import { inspectHubCliBundle, type HubCliBundleInfo } from "../bundle-info.js";
import { CANONICAL_HOOKS } from "../harness-canonical.js";
import { HARNESS_PREVIEW_OUT_ENV } from "../harness-preview.js";
import type { OnboardSurface } from "../onboard.js";
import { assertL2LiveCellEnv, captureL2RunnerEnv, l2CellBootstrapEnv } from "./l2-bootstrap-env.js";
import { plantL2ConnectedRepoMemory } from "./l2-scratch-home.js";
import {
  resolveL2ArmRuntimeTuning,
  type L2ArmTuningOverrides
} from "./l2-arm-tuning.js";
import {
  appendSeededHubRecordsToCapsuleWithItems,
  deliverFrameCapsuleOnly,
  deliverShippingSessionStartCapsule,
  formatL2BootstrapPromptCapsuleDiagnostics,
  renderL2BootstrapPromptCapsule,
  renderL2ShippingSessionStartCapsule,
  validateL2BootstrapPromptCapsule,
  type L2BootstrapPromptCapsule,
  type L2BootstrapPromptCapsuleDiagnostics,
  type L2CapsuleItemIdentity,
  type L2DeliveredCapsuleItem
} from "./l2-prompt-capsule.js";
import {
  ensureL2CellProjects,
  l2BenchActorId,
  l2BenchWorkspaceId,
  l2CellProjectId,
  type L2SeedStore
} from "./l2-seed.js";
import {
  loadBenchModule,
  loadL2BatteryForCli
} from "./run.js";

const L2_FRAME_BOOTSTRAP_TIMEOUT_MS = 90_000;
const DEFAULT_FRAME_REPORT_CONCURRENCY = 4;

type JsonObject = Record<string, unknown>;
export type L2FrameReportArm = "hub-incumbent" | "hub-candidate";

export interface L2FrameSeedManifestRecord {
  kind: "memory" | "document" | "fact" | "skill";
  taskId: string;
  key: string;
  sourceId: string;
  decoy: boolean;
  sourceUri?: string;
  documentId?: string;
}

export interface L2FrameReportItem {
  rank: number;
  sourceKind: string;
  sourceId: string;
  title: string;
  score: number | null;
  origin: "frame" | "seed";
  ownDocument: boolean;
  decoy: boolean;
  seededTaskId?: string;
}

export interface L2FrameStageMetrics {
  slots: number;
  items: L2FrameReportItem[];
  ownDocHitAt5: boolean;
  ownDocHitAtSlots: boolean;
  bestOwnDocRank: number | null;
  decoySlots: number;
  decoyShare: number;
}

export interface L2RawFrameMetrics extends L2FrameStageMetrics {
  bodyTokens: number | null;
}

export interface L2DeliveredFrameMetrics extends L2FrameStageMetrics {
  estimatedTokens: number;
  markerDelivery: {
    hits: number;
    total: number;
    rate: number;
    seededHits: number;
    seededTotal: number;
    seededRate: number;
  };
}

export interface L2CompiledFrame {
  rawFrame: JsonObject;
  renderedFrameCapsule: L2BootstrapPromptCapsule;
  deliveredCapsule: L2BootstrapPromptCapsule;
  rawMetrics: L2RawFrameMetrics;
  deliveredMetrics: L2DeliveredFrameMetrics;
  /**
   * Shipping lane only: the delivered injection split at the adapter boundary. `handlerContext`
   * is the session handler's render (`sessionStart.harnessAdditionalContext`); `adapterAppend` is
   * what the installed hook's adapter added after it (since HUBREV-P4: at most one housekeeping
   * pointer line, plus the skills-sync summary), empty when it added nothing, and undefined when the delivered bytes do
   * not start with the handler render (the adapter rewrote it, so no split is claimed).
   */
  sessionStartInjection?: {
    handlerContext: string;
    adapterAppend?: string;
  };
  /** Shipping lane only: how the installed SessionStart hook went (always `rendered` here). */
  sessionStart?: L2CellSessionStartDelivery;
  diagnostics: {
    taskQuery: string;
    rawPayloadBytes: number;
    execution: {
      arm: string;
      degraded: boolean;
      degradedFrom?: string;
      reason?: string;
    };
    capsule: L2BootstrapPromptCapsuleDiagnostics;
    delivery: {
      mode: L2SeedDeliveryMode;
      /** Which renderer produced the delivered bytes (HUBREV-P1). */
      renderer: L2CapsuleRenderer;
      /** Host event sequence used to deliver task-aware context. */
      model: L2ContextDeliveryModel;
      retainedFrameItems: number;
      droppedFrameItems: number;
      appendedSeedItems: number;
    };
    tuning?: L2ArmTuningOverrideMetadata;
  };
}

export interface L2FrameTaskReport {
  taskId: string;
  family: string;
  arm: L2FrameReportArm;
  taskQuery: string;
  execution: L2CompiledFrame["diagnostics"]["execution"];
  raw: L2RawFrameMetrics;
  delivered: L2DeliveredFrameMetrics;
  divergence: {
    ownDocEvicted: boolean;
    ownDocHitAtSlotsChanged: boolean;
    decoyShareDelta: number;
    droppedFrameItems: number;
    appendedSeedItems: number;
  };
  diagnostics: L2CompiledFrame["diagnostics"];
}

interface L2FrameStageRollup {
  ownDocHitAt5Rate: number;
  ownDocHitAtSlotsRate: number;
  meanBestOwnDocRank: number | null;
  meanDecoyShare: number;
  meanTokens: number | null;
}

export interface L2FrameRollup {
  dims: {
    battery: string;
    arm: L2FrameReportArm;
    family?: string;
  };
  taskCount: number;
  raw: L2FrameStageRollup;
  delivered: L2FrameStageRollup & {
    markerDeliveryRate: number;
    seededMarkerDeliveryRate: number;
  };
}

export interface L2FrameReport {
  schemaVersion: 1;
  kind: "bench-l2-frame-report";
  mode: "frame-only";
  runId: string;
  generatedAt: string;
  battery: {
    path: string;
    version: string;
    taskCount: number;
  };
  arm: L2FrameReportArm;
  workspaceId: string;
  tuningVersion: string;
  tuningOverride?: L2ArmTuningOverrideMetadata;
  tasks: L2FrameTaskReport[];
  rollups: {
    overall: L2FrameRollup;
    families: L2FrameRollup[];
  };
  outPath?: string;
}

export interface L2FrameReportRunnerInput {
  runtimeStore: HubStore;
  flushRuntimeStore: () => Promise<void>;
  batteryDir: string;
  arm: string;
  surface: string;
  repoRoot: string;
  cliEntry: string;
  homeDir: string;
  outPath?: string;
  armTuningOverrides?: L2ArmTuningOverrides;
  concurrency?: number;
  now?: () => string;
  verify?: typeof verifyL2BenchSeedContent;
}

interface SeedDocumentRow {
  id?: unknown;
  source_uri?: unknown;
  metadata?: unknown;
}

function asObject(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function rate(numerator: number, denominator: number): number {
  return denominator > 0 ? numerator / denominator : 0;
}

function mean(values: number[]): number | null {
  return values.length > 0 ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function shortProcessOutput(stderr: string, stdout: string): string {
  const combined = [stderr.trim(), stdout.trim()].filter(Boolean).join("\n");
  if (!combined) return "(no output)";
  return combined.length <= 2000 ? combined : `${combined.slice(0, 2000)}...`;
}

export function parseL2FrameReportArm(value: unknown): L2FrameReportArm {
  const normalized = String(value ?? "hub-incumbent").trim();
  if (normalized === "incumbent" || normalized === "hub-incumbent") return "hub-incumbent";
  if (normalized === "candidate" || normalized === "hub-candidate") return "hub-candidate";
  if (normalized.includes(",")) {
    throw new Error("bench-l2 frame-report supports exactly one hubful --arm per invocation.");
  }
  throw new Error(`bench-l2 frame-report --arm must be hub-incumbent or hub-candidate (got "${normalized}").`);
}

/** Keep byte-for-byte aligned with the live-cell query assembled by the bootstrapper. */
export function buildL2FrameTaskQuery(task: Pick<L2TaskSpec, "prompt">): string {
  return `hub-bench L2 cell: ${task.prompt.replace(/\s+/g, " ").trim()}`.slice(0, 400);
}

/**
 * Compare the battery's exact seed bodies with the rows read from the hubful
 * workspace. Matching identifiers are insufficient: the runner appends the task
 * spec's content, so a stale Hub row under the same key would otherwise be mislabeled
 * as Hub-delivered evidence.
 */
export function findL2BenchSeedMismatches(input: {
  tasks: Array<Pick<L2TaskSpec, "taskId" | "hubSeed">>;
  rows: {
    facts: Array<Record<string, unknown>>;
    memories: Array<Record<string, unknown>>;
    documents: Array<Record<string, unknown>>;
    skills: Array<Record<string, unknown>>;
  };
}): Map<string, string[]> {
  const recordIdsForKey = (
    rows: Array<Record<string, unknown>>,
    keyColumn: string,
    key: string
  ): string[] => rows
    .filter((row) => String(row[keyColumn] ?? "") === key && typeof row.id === "string")
    .map((row) => String(row.id))
    .sort();
  const stringArray = (value: unknown): string[] => Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string").sort()
    : [];
  const sameStrings = (left: string[], right: string[]): boolean =>
    left.length === right.length && left.every((value, index) => value === right[index]);
  const expectedConfidence = (entry: { confidence?: number; decoy?: boolean }): number =>
    entry.confidence ?? (entry.decoy ? 0.4 : 0.95);
  const expectedSupersedes = (
    entries: Array<{ slug: string; supersededBySlug?: string }>,
    slug: string,
    rows: Array<Record<string, unknown>>,
    keyColumn: string
  ): string[] => entries
    .filter((entry) => entry.supersededBySlug === slug)
    .flatMap((entry) => recordIdsForKey(rows, keyColumn, entry.slug))
    .sort();
  const metadataString = (row: Record<string, unknown>, key: string): string | undefined => {
    const metadata = row.metadata;
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return undefined;
    const value = (metadata as Record<string, unknown>)[key];
    return typeof value === "string" ? value : undefined;
  };
  const classify = (
    rows: Array<Record<string, unknown>>,
    keyColumn: string,
    key: string,
    contentMatches: (row: Record<string, unknown>) => boolean
  ): "missing" | "stale" | undefined => {
    const keyed = rows.filter((row) => String(row[keyColumn] ?? "") === key);
    if (keyed.length === 0) return "missing";
    return keyed.some(contentMatches) ? undefined : "stale";
  };
  const mismatchesByTask = new Map<string, string[]>();
  for (const task of input.tasks) {
    const seed = task.hubSeed ?? {};
    const mismatches: string[] = [];
    const memories = seed.memories ?? [];
    for (const memory of memories) {
      const supersedes = expectedSupersedes(memories, memory.slug, input.rows.memories, "subject");
      const kind = classify(input.rows.memories, "subject", memory.slug, (row) =>
        typeof row.id === "string" &&
        row.content === memory.content &&
        row.confidence === expectedConfidence(memory) &&
        sameStrings(stringArray(row.supersedes), supersedes)
      );
      if (kind) mismatches.push(`memory:${memory.slug}:${kind}`);
    }
    for (const document of seed.documents ?? []) {
      const sourceUri = `bench-l2://${task.taskId}/${document.path}`;
      const contentHash = sha256(document.content.replace(/\r\n?/g, "\n"));
      const kind = classify(input.rows.documents, "source_uri", sourceUri, (row) =>
        row.content_hash === contentHash &&
        metadataString(row, "authority") === document.authority &&
        metadataString(row, "supersededBy") === document.supersededBySlug
      );
      if (kind) mismatches.push(`document:${document.path}:${kind}`);
    }
    const facts = seed.facts ?? [];
    for (const fact of facts) {
      const supersedes = expectedSupersedes(facts, fact.slug, input.rows.facts, "entity_id");
      const kind = classify(input.rows.facts, "entity_id", fact.slug, (row) =>
        typeof row.id === "string" &&
        row.value === fact.statement &&
        row.confidence === expectedConfidence(fact) &&
        sameStrings(stringArray(row.supersedes), supersedes)
      );
      if (kind) mismatches.push(`fact:${fact.slug}:${kind}`);
    }
    for (const skill of seed.skills ?? []) {
      const kind = classify(input.rows.skills, "name", skill.name, (row) =>
        row.description === skill.description && row.draft_content === skill.instructions
      );
      if (kind) mismatches.push(`skill:${skill.name}:${kind}`);
    }
    if (mismatches.length) mismatchesByTask.set(task.taskId, mismatches);
  }
  return mismatchesByTask;
}

/** Bulk-read seed content once per run and compare it with the battery contract. */
/** One service-role read of a bench workspace's rows; the preflights' only Supabase error path. */
async function readL2BenchWorkspaceRows(input: {
  purpose: string;
  workspaceId: string;
  table: string;
  columns: string;
  filter?: (query: any) => any;
  limit: number;
}): Promise<Array<Record<string, unknown>>> {
  const query = getRuntimeSupabaseClient().from(input.table).select(input.columns).eq("workspace_id", input.workspaceId);
  const { data, error } = await (input.filter ? input.filter(query) : query).limit(input.limit);
  if (error) throw new Error(`bench ${input.purpose} read failed for ${input.table}: ${error.message}`);
  return (data ?? []) as Array<Record<string, unknown>>;
}

export async function verifyL2BenchSeedContent(input: {
  workspaceId: string;
  tasks: Array<Pick<L2TaskSpec, "taskId" | "hubSeed">>;
}): Promise<Map<string, string[]>> {
  const read = async (table: string, columns: string, filter: (query: any) => any): Promise<Array<Record<string, unknown>>> =>
    await readL2BenchWorkspaceRows({ purpose: "seed verification", workspaceId: input.workspaceId, table, columns, filter, limit: 5000 });
  const [facts, memories, documents, skills] = await Promise.all([
    read("facts", "id, entity_id, value, confidence, supersedes", (query) => query.eq("entity_type", "bench-l2").is("invalid_at", null)),
    read("memories", "id, subject, content, confidence, supersedes", (query) => query.eq("namespace", "bench-l2")),
    read("documents", "source_uri, content_hash, metadata", (query) => query.like("source_uri", "bench-l2://%").eq("status", "active")),
    read("skill_candidates", "name, description, draft_content", (query) => query.like("trigger_reason", "bench-l2%"))
  ]);
  return findL2BenchSeedMismatches({ tasks: input.tasks, rows: { facts, memories, documents, skills } });
}

/** Every harness profile row of one workspace, read with the service role (live runs only). */
export async function readL2WorkspaceHarnessProfiles(workspaceId: string): Promise<AgentHarnessProfile[]> {
  const rows = await readL2BenchWorkspaceRows({
    purpose: "harness-profile preflight",
    workspaceId,
    table: "agent_harness_profiles",
    columns: "id, workspace_id, project_id, scope, surface, enabled, events, rules, created_at, updated_at",
    limit: 500
  });
  return rows.map((row) => ({
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    ...(row.project_id ? { projectId: String(row.project_id) } : {}),
    scope: row.scope === "global" ? "global" as const : "project" as const,
    surface: String(row.surface) as AgentHarnessProfile["surface"],
    enabled: row.enabled === true,
    events: (Array.isArray(row.events) ? row.events : []) as AgentHarnessProfile["events"],
    rules: (asObject(row.rules) ?? {}) as AgentHarnessProfile["rules"],
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  }));
}

/**
 * The profile the installed SessionStart hook would resolve for a bench cell, by the same
 * matcher the hook uses (`resolveHarnessProfiles`: enabled, in scope, surface `all` or the run
 * surface, SessionStart among its events). Undefined means the shipping render would be the
 * bare governance line with no context handle.
 */
export function resolveL2GoverningHarnessProfile(input: {
  profiles: readonly AgentHarnessProfile[];
  workspaceId: string;
  projectId?: string;
  surface: string;
}): AgentHarnessProfile | undefined {
  return resolveHarnessProfiles({ ...createEmptyDataset(), harnessProfiles: [...input.profiles] }, {
    workspaceId: input.workspaceId,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    surface: input.surface as AgentHarnessProfile["surface"],
    eventName: "SessionStart"
  })[0];
}

/** What the preflight established before any agent spend, for the run to pin in its report. */
export interface L2RunPreflight {
  /** The harness profile that governs the hubful workspace's SessionStart; absent when not checked. */
  harnessProfile?: AgentHarnessProfile;
}

/** Keep the seed preflight and first frame compile in one testable ordering boundary. */
export async function runL2CellsAfterSeedVerification<T>(input: {
  workspaceId: string;
  tasks: Array<Pick<L2TaskSpec, "taskId" | "hubSeed">>;
  verify?: typeof verifyL2BenchSeedContent;
  /**
   * HUBREV-P1 F5: the hubful workspace must have a harness profile that governs SessionStart
   * for the run surface, or every shipping hub cell fails bootstrap after the hub-off cells
   * have already spent. Checked before anything runs.
   */
  harnessProfileCheck?: {
    surface: string;
    /** A cell project the profile must reach; workspace-wide profiles reach every project. */
    projectId?: string;
    readProfiles: (workspaceId: string) => Promise<AgentHarnessProfile[]>;
  };
  run: (preflight: L2RunPreflight) => Promise<T>;
}): Promise<T> {
  const preflight: L2RunPreflight = {};
  if (input.harnessProfileCheck) {
    const check = input.harnessProfileCheck;
    const profiles = await check.readProfiles(input.workspaceId);
    const governing = resolveL2GoverningHarnessProfile({
      profiles,
      workspaceId: input.workspaceId,
      ...(check.projectId ? { projectId: check.projectId } : {}),
      surface: check.surface
    });
    if (!governing) {
      const disabled = profiles.filter((profile) => !profile.enabled).length;
      throw new Error(
        `bench-l2 run aborted before agent spend: no enabled harness profile governs SessionStart for surface ${check.surface} ` +
        `in workspace ${input.workspaceId} (${profiles.length} profile row(s), ${disabled} disabled), so every shipping hub cell ` +
        "would read the bare governance line. Re-run bench-l2 seed for this battery."
      );
    }
    preflight.harnessProfile = governing;
  }
  if (input.verify) {
    const mismatchesByTask = await input.verify({ workspaceId: input.workspaceId, tasks: input.tasks });
    if (mismatchesByTask.size > 0) {
      const detail = [...mismatchesByTask.entries()]
        .slice(0, 10)
        .map(([taskId, mismatches]) => `${taskId}: ${mismatches.join(", ")}`)
        .join("; ");
      throw new Error(
        `bench-l2 run aborted before agent spend: ${mismatchesByTask.size} task(s) have hubSeed entries missing or stale in workspace ${input.workspaceId}. Re-run bench-l2 seed for this battery. Mismatches (first 10): ${detail}`
      );
    }
  }
  return await input.run(preflight);
}

export function buildL2FrameSeedManifest(
  tasks: Array<Pick<L2TaskSpec, "taskId" | "hubSeed">>,
  documentRows: SeedDocumentRow[] = []
): L2FrameSeedManifestRecord[] {
  const documentRowByUri = new Map(
    documentRows
      .map((row) => {
        const sourceUri = asString(row.source_uri);
        return sourceUri ? [sourceUri, row] as const : undefined;
      })
      .filter((entry): entry is readonly [string, SeedDocumentRow] => Boolean(entry))
  );
  const manifest: L2FrameSeedManifestRecord[] = [];
  for (const task of tasks) {
    for (const entry of task.hubSeed.memories ?? []) {
      manifest.push({
        kind: "memory",
        taskId: task.taskId,
        key: entry.slug,
        sourceId: entry.slug,
        decoy: entry.decoy === true
      });
    }
    for (const entry of task.hubSeed.documents ?? []) {
      const sourceUri = `bench-l2://${task.taskId}/${entry.path}`;
      const row = documentRowByUri.get(sourceUri);
      const metadata = asObject(row?.metadata);
      const metadataTaskId = asString(metadata?.taskId);
      manifest.push({
        kind: "document",
        taskId: metadataTaskId ?? task.taskId,
        key: entry.path,
        sourceId: sourceUri,
        sourceUri,
        decoy: entry.decoy === true,
        ...(asString(row?.id) ? { documentId: asString(row?.id) } : {})
      });
    }
    for (const entry of task.hubSeed.facts ?? []) {
      manifest.push({
        kind: "fact",
        taskId: task.taskId,
        key: entry.slug,
        sourceId: entry.slug,
        decoy: entry.decoy === true
      });
    }
    for (const entry of task.hubSeed.skills ?? []) {
      manifest.push({
        kind: "skill",
        taskId: task.taskId,
        key: entry.name,
        sourceId: entry.name,
        decoy: entry.decoy === true
      });
    }
  }
  return manifest;
}

function seedRecordForItem(
  item: Pick<L2DeliveredCapsuleItem, "sourceKind" | "sourceId" | "title" | "metadata">,
  manifest: L2FrameSeedManifestRecord[]
): L2FrameSeedManifestRecord | undefined {
  const metadata = item.metadata ?? {};
  const seedKind = asString(metadata.seedKind);
  const seedKey = asString(metadata.seedKey);
  const metadataTaskId = asString(metadata.taskId);
  if (seedKind && seedKey) {
    return manifest.find((record) =>
      record.kind === seedKind &&
      record.key === seedKey &&
      (!metadataTaskId || record.taskId === metadataTaskId)
    );
  }

  if (item.sourceKind === "docs" || item.sourceKind === "repo_code") {
    const sourceUris = [
      item.sourceId,
      asString(metadata.sourceUri),
      asString(metadata.source_uri),
      asString(metadata.originalSourceId)
    ].filter((value): value is string => Boolean(value));
    const byUri = manifest.find((record) => record.kind === "document" && sourceUris.includes(record.sourceUri ?? ""));
    if (byUri) return byUri;
    const documentId = asString(metadata.documentId);
    const byDocumentId = documentId
      ? manifest.find((record) => record.kind === "document" && record.documentId === documentId)
      : undefined;
    if (byDocumentId) return byDocumentId;
    const path = asString(metadata.path) ?? asString(metadata.scopePath);
    if (metadataTaskId && path) {
      return manifest.find((record) =>
        record.kind === "document" && record.taskId === metadataTaskId && record.key === path
      );
    }
  }

  if (item.sourceKind === "memories") {
    const subject = asString(metadata.subject);
    if (asString(metadata.namespace) === "bench-l2" && subject) {
      return manifest.find((record) => record.kind === "memory" && record.key === subject);
    }
    const factPath = asString(metadata.scopePath);
    const factKey = factPath?.match(/^facts\/bench-l2\/(.+)$/)?.[1]
      ?? item.title.match(/^bench-l2:([^ ]+)\s/)?.[1];
    if (factKey) return manifest.find((record) => record.kind === "fact" && record.key === factKey);
  }

  if (item.sourceKind === "skills") {
    const skillKey = asString(metadata.seedKey)
      ?? item.title
      ?? asString(metadata.semanticPath);
    return manifest.find((record) => record.kind === "skill" && record.key === skillKey);
  }
  return undefined;
}

function normalizeMetricItems(
  taskId: string,
  items: readonly L2DeliveredCapsuleItem[],
  manifest: L2FrameSeedManifestRecord[]
): L2FrameReportItem[] {
  return items.map((item, index) => {
    const seedRecord = seedRecordForItem(item, manifest);
    const ownDocument = seedRecord?.kind === "document" && seedRecord.taskId === taskId;
    const decoy = item.metadata?.decoy === true || Boolean(
      seedRecord && (seedRecord.decoy || seedRecord.taskId !== taskId)
    );
    return {
      rank: index + 1,
      sourceKind: item.sourceKind,
      sourceId: item.sourceId,
      title: item.title,
      score: item.score,
      origin: item.origin,
      ownDocument,
      decoy,
      ...(seedRecord ? { seededTaskId: seedRecord.taskId } : {})
    };
  });
}

export function computeL2FrameStageMetrics(input: {
  taskId: string;
  items: readonly L2DeliveredCapsuleItem[];
  manifest: L2FrameSeedManifestRecord[];
}): L2FrameStageMetrics {
  const items = normalizeMetricItems(input.taskId, input.items, input.manifest);
  const ownDocumentRanks = items.filter((item) => item.ownDocument).map((item) => item.rank);
  const decoySlots = items.filter((item) => item.decoy).length;
  return {
    slots: items.length,
    items,
    ownDocHitAt5: ownDocumentRanks.some((rankValue) => rankValue <= 5),
    ownDocHitAtSlots: ownDocumentRanks.length > 0,
    bestOwnDocRank: ownDocumentRanks.length > 0 ? Math.min(...ownDocumentRanks) : null,
    decoySlots,
    decoyShare: rate(decoySlots, items.length)
  };
}

function frameItemIdentities(frame: JsonObject): L2CapsuleItemIdentity[] {
  const retrieval = asObject(frame.retrieval);
  return asArray(retrieval?.items)
    .map(asObject)
    .filter((item): item is JsonObject => Boolean(item))
    .map((item, index) => ({
      sourceKind: asString(item.sourceKind) ?? "context",
      sourceId: asString(item.sourceId) ?? asString(item.id) ?? `unknown-${index + 1}`,
      title: asString(item.title) ?? asString(item.semanticPath) ?? asString(item.scopePath) ?? "untitled",
      score: asNumber(item.score) ?? null,
      ...(asObject(item.metadata) ? {
        metadata: {
          ...asObject(item.metadata),
          ...(asString(item.scopePath) ? { scopePath: asString(item.scopePath) } : {}),
          ...(asString(item.semanticPath) ? { semanticPath: asString(item.semanticPath) } : {})
        }
      } : {
        metadata: {
          ...(asString(item.scopePath) ? { scopePath: asString(item.scopePath) } : {}),
          ...(asString(item.semanticPath) ? { semanticPath: asString(item.semanticPath) } : {})
        }
      })
    }));
}

function rawFrameBodyTokens(frame: JsonObject): number | null {
  return asNumber(asObject(frame.diagnostics)?.bodyTokens) ?? null;
}

function retrievalExecution(frame: JsonObject): L2CompiledFrame["diagnostics"]["execution"] {
  const state = asObject(frame.state);
  const summary = asObject(state?.retrievalSummary);
  const execution = asObject(summary?.execution);
  return {
    arm: asString(execution?.arm) ?? "unknown",
    degraded: execution?.degraded === true,
    ...(asString(execution?.degradedFrom) ? { degradedFrom: asString(execution?.degradedFrom) } : {}),
    ...(asString(execution?.reason) ? { reason: asString(execution?.reason) } : {})
  };
}

function parsedSessionStartFrame(payload: string): JsonObject {
  let parsed: JsonObject | undefined;
  try {
    parsed = asObject(JSON.parse(payload));
  } catch {
    throw new Error(`runner session-start returned non-JSON stdout: ${shortProcessOutput("", payload)}`);
  }
  if (parsed?.error) throw new Error(String(parsed.error));
  const frame = asObject(parsed?.frame);
  if (!frame) throw new Error("runner session-start payload is missing frame.");
  return frame;
}

function renderedHookAdditionalContext(payload: string, event: string): string {
  let parsed: JsonObject | undefined;
  try {
    parsed = asObject(JSON.parse(payload));
  } catch {
    throw new Error(`runner ${event} returned non-JSON stdout: ${shortProcessOutput("", payload)}`);
  }
  const hookOutput = asObject(parsed?.hookSpecificOutput);
  const text = hookOutput?.hookEventName === event ? hookOutput.additionalContext : undefined;
  if (typeof text !== "string") {
    throw new Error(`runner ${event} envelope has no hookSpecificOutput.additionalContext`);
  }
  return text;
}

/**
 * Injectable session-start transport. Production always spawns the real CLI;
 * the seam exists so the delivery contract above it (which capsule bytes reach
 * the agent, and what gets attributed to retrieval) is testable without a live
 * hub, a network, or a spawned process.
 */
export type L2SessionStartRunner = (input: {
  repoRoot: string;
  cliEntry: string;
  args: string[];
  workdir: string;
  runEnv: NodeJS.ProcessEnv;
  /** The host's SessionStart payload, piped to stdin exactly as an installed hook receives it. */
  stdin?: string;
  /** Where `--harnessPreview` writes the handler's structured result (SERAI_HARNESS_PREVIEW_OUT). */
  previewResultPath?: string;
  /**
   * The host's own SessionStart timeout. A hook still running at this point is killed and
   * reported as `hostTimedOut`, exactly as the host would drop it.
   */
  hostTimeoutMs?: number;
}) => Promise<string | L2SessionStartRunOutput>;

/**
 * One spawned session-start. On the shipping lane `stdout` is the hook envelope the installed
 * SessionStart hook prints and `previewResult` is the handler's structured result; on the
 * runner-capsule lane `stdout` is the `--json` bootstrap payload itself.
 */
export interface L2SessionStartRunOutput {
  stdout: string;
  previewResult?: string;
  /** Spawn to exit (or to the host-timeout kill). */
  wallMs?: number;
  /** The hook outlived `hostTimeoutMs` and was killed; a host injects nothing in that case. */
  hostTimedOut?: boolean;
  /** How the hook process ran (see `planL2SessionStartSpawn`); absent from runners that do not say. */
  transport?: L2SessionStartTransport;
}

/** The command a SessionStart spawn runs, and which transport that is. */
export interface L2SessionStartSpawnPlan {
  command: string;
  args: string[];
  transport: L2SessionStartTransport;
}

/** The bundle facts the transport choice reads (a subset of `inspectHubCliBundle`). */
export type L2HubCliBundleInspection = Pick<HubCliBundleInfo, "present" | "path" | "embeddedCommit" | "currentHead" | "current">;

/**
 * B-L2-code-identity: run the SessionStart hook the way an installed hook runs — `node` on the
 * built `apps/cli/dist/hub-cli.bundle.mjs` — when that bundle exists, its embedded commit marker
 * is HEAD and its attested inputs still match the source (`inspectHubCliBundle().current`). The
 * hook's in-process deadline counts from process start, so tsx compiling the CLI source on a cold
 * start eats into it (and into the host timeout) in a way the installed hook never does.
 * Otherwise, and whenever the caller names a CLI entry other than the workspace's own
 * `apps/cli/src/index.ts`, fall back to tsx on `cliEntry` and say so: `tsx-source` marks that
 * run's degraded and host-timeout outcomes as upper bounds.
 */
export function planL2SessionStartSpawn(
  input: { repoRoot: string; cliEntry: string; args: string[] },
  inspect: (repoRoot: string, cliRoot: string) => L2HubCliBundleInspection = inspectHubCliBundle
): L2SessionStartSpawnPlan {
  const cliRoot = resolve(input.repoRoot, "apps", "cli");
  // node_modules/.bin/tsx is a `#!/bin/sh` shim on Windows (the .cmd/.ps1 siblings are what
  // cmd.exe can run), so an absolute path to it spawns ENOENT. Invoke the tsx entry through
  // the running interpreter, the same shape the hub-cli-bundle branch below already uses.
  const tsxSource: L2SessionStartSpawnPlan = {
    command: process.execPath,
    args: [resolve(cliRoot, "node_modules", "tsx", "dist", "cli.mjs"), input.cliEntry, ...input.args],
    transport: "tsx-source"
  };
  if (resolve(input.cliEntry) !== resolve(cliRoot, "src", "index.ts")) return tsxSource;
  let bundle: L2HubCliBundleInspection;
  try {
    bundle = inspect(input.repoRoot, cliRoot);
  } catch {
    return tsxSource;
  }
  const commitIsHead = Boolean(bundle.embeddedCommit && bundle.currentHead && bundle.embeddedCommit === bundle.currentHead);
  if (!bundle.present || !commitIsHead || !bundle.current) return tsxSource;
  return { command: process.execPath, args: [bundle.path, ...input.args], transport: "hub-cli-bundle" };
}

function normalizeSessionStartRun(output: string | L2SessionStartRunOutput): L2SessionStartRunOutput {
  return typeof output === "string" ? { stdout: output } : output;
}

async function spawnSessionStart(input: {
  repoRoot: string;
  cliEntry: string;
  args: string[];
  workdir: string;
  runEnv: NodeJS.ProcessEnv;
  stdin?: string;
  previewResultPath?: string;
  hostTimeoutMs?: number;
}): Promise<L2SessionStartRunOutput> {
  // Chosen before the clock starts: inspecting the bundle is bench work, not hook time.
  const plan = planL2SessionStartSpawn(input);
  const startedAt = Date.now();
  return await new Promise<L2SessionStartRunOutput>((resolveBootstrap, rejectBootstrap) => {
    const child = spawn(plan.command, plan.args, {
      cwd: input.workdir,
      env: l2CellBootstrapEnv({
        repoRoot: input.repoRoot,
        runEnv: input.runEnv,
        ...(input.previewResultPath ? { overrides: { [HARNESS_PREVIEW_OUT_ENV]: input.previewResultPath } } : {})
      }),
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stdoutText = "";
    let stderrText = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let hostTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error: Error | undefined, output?: string, hostTimedOut = false) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (hostTimer) clearTimeout(hostTimer);
      if (error) {
        rejectBootstrap(error);
        return;
      }
      const wallMs = Date.now() - startedAt;
      if (hostTimedOut) {
        resolveBootstrap({ stdout: "", wallMs, hostTimedOut: true, transport: plan.transport });
        return;
      }
      const previewResult = input.previewResultPath && existsSync(input.previewResultPath)
        ? readFileSync(input.previewResultPath, "utf8")
        : undefined;
      resolveBootstrap({
        stdout: output ?? "",
        wallMs,
        ...(previewResult !== undefined ? { previewResult } : {}),
        transport: plan.transport
      });
    };
    // The host's timeout comes first when it is the shorter one: past it a real host has
    // already dropped the hook, so what the agent receives is nothing, not a late render.
    if (input.hostTimeoutMs !== undefined && input.hostTimeoutMs < L2_FRAME_BOOTSTRAP_TIMEOUT_MS) {
      hostTimer = setTimeout(() => {
        child.kill("SIGKILL");
        finish(undefined, undefined, true);
      }, input.hostTimeoutMs);
      hostTimer.unref?.();
    }
    timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error(`runner session-start timed out after ${L2_FRAME_BOOTSTRAP_TIMEOUT_MS}ms`));
    }, L2_FRAME_BOOTSTRAP_TIMEOUT_MS);
    timer.unref?.();
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutText += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrText += chunk.toString();
    });
    child.on("error", (error) => finish(error));
    child.on("close", (code) => {
      if (code !== 0) {
        finish(new Error(`runner session-start exited ${code}: ${shortProcessOutput(stderrText, stdoutText)}`));
        return;
      }
      finish(undefined, stdoutText);
    });
    // A hook reads its payload from stdin; a plain session-start reads nothing and sees EOF.
    child.stdin.end(input.stdin ?? "");
  });
}

/**
 * The session-start argv the shipping renderer spawns (HUBREV-P1): the installed
 * SessionStart hook command for this surface, read from CANONICAL_HOOKS (the
 * drift-checked source of truth for what `hub connect` writes), plus
 * `--harnessPreview`, which runs that hook's own adapter and handler read-only and
 * prints the same envelope. A surface without a canonical hook entry uses the
 * generic `session-start --surface <s> --harness` shape every installed hook follows.
 * Binding to the table rather than restating it means a change to the installed
 * SessionStart command reaches the bench with no bench edit.
 */
/**
 * The host timeout the installed SessionStart hook runs under, read from the same
 * `CANONICAL_HOOKS` entry the bench spawns (`timeoutSec`, the value `hub connect` writes
 * into the host config). Undefined when the entry declares none — then only the hook's own
 * in-process deadline, which rides the adapter the preview runs, bounds it.
 */
export function l2SessionStartHostTimeoutMs(surface: string): number | undefined {
  return l2HookHostTimeoutMs(surface, "SessionStart");
}

function l2HookHostTimeoutMs(surface: string, event: "SessionStart" | "UserPromptSubmit"): number | undefined {
  const hook = CANONICAL_HOOKS[surface as OnboardSurface]?.find((entry) => entry.event === event) as
    | { timeoutSec?: unknown }
    | undefined;
  const seconds = hook?.timeoutSec;
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : undefined;
}

/**
 * A shipping SessionStart that reached the agent without a handler render. The cell is not
 * an infra failure: a real agent would have received exactly `delivered` (a
 * `bootstrap=incomplete` line, or nothing at all after a host kill).
 */
export class L2SessionStartNotRendered extends Error {
  constructor(
    readonly outcome: "degraded" | "host-timeout",
    readonly delivered: string,
    readonly wallMs: number,
    readonly hostTimeoutMs?: number,
    readonly transport?: L2SessionStartTransport
  ) {
    super(outcome === "host-timeout"
      ? `runner session-start outlived the host's ${hostTimeoutMs}ms SessionStart timeout; the host would inject nothing`
      : "runner session-start answered bootstrap=incomplete (its SessionStart deadline fired); the agent receives that line");
    this.name = "L2SessionStartNotRendered";
  }
}

/** The documented fallback signal: a `Serai scope:` line that says the bootstrap did not complete. */
function sessionStartBootstrapIncomplete(text: string): boolean {
  return text.split("\n").some((line) => line.startsWith("Serai scope:") && /\bbootstrap=incomplete\b/.test(line));
}

export function l2ShippingSessionStartArgv(surface: string): string[] {
  const canonical = CANONICAL_HOOKS[surface as OnboardSurface]?.find((hook) => hook.event === "SessionStart")?.command;
  const command = canonical ?? `session-start --surface ${surface} --harness`;
  return [...command.split(/\s+/).filter(Boolean), "--harnessPreview"];
}

/** The installed UserPromptSubmit command, using the generic harness shape only as a fallback. */
export function l2ShippingUserPromptArgv(surface: string): string[] {
  const canonical = CANONICAL_HOOKS[surface as OnboardSurface]?.find((hook) => hook.event === "UserPromptSubmit")?.command;
  return (canonical ?? `hook-prompt --surface ${surface} --harness`).split(/\s+/).filter(Boolean);
}

/**
 * Split the delivered SessionStart injection into the handler's render and what the hook
 * adapter appended after it. The adapter composes `[handler render, ...appends].join("\n\n")`
 * (index.ts runSessionStartHarness), so a delivered text that does not start with the handler
 * render is recorded without an append rather than split at a guessed offset.
 */
export function splitShippingInjection(delivered: string, previewResult: string): { handlerContext: string; adapterAppend?: string } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(previewResult);
  } catch {
    return undefined;
  }
  const handlerContext = asString(asObject(asObject(parsed)?.sessionStart)?.harnessAdditionalContext);
  if (handlerContext === undefined) return undefined;
  if (delivered === handlerContext) return { handlerContext, adapterAppend: "" };
  if (handlerContext && delivered.startsWith(`${handlerContext}\n\n`)) {
    return { handlerContext, adapterAppend: delivered.slice(handlerContext.length + 2) };
  }
  return { handlerContext };
}

/**
 * The SessionStart payload a host pipes to the installed hook for a fresh agent session: the
 * cell id is the host session id, the cell workdir is the repo, and `startup` is the source a
 * new session reports (it keeps the full briefing a resumed or compacted session folds).
 */
export function l2SessionStartHookPayload(cellId: string, workdir: string): Record<string, string> {
  return { hook_event_name: "SessionStart", session_id: cellId, cwd: workdir, source: "startup" };
}

export async function compileL2FrameForTask(input: {
  repoRoot: string;
  cliEntry: string;
  runtimeStore: HubStore;
  armTuningOverrides?: L2ArmTuningOverrides;
  resolvedArmTuning?: {
    tuning: HubTuning;
    metadata?: L2ArmTuningOverrideMetadata;
  };
  assignment: {
    cellId: string;
    arm: L2FrameReportArm;
  };
  workspaceId: string;
  projectId: string;
  actorId: string;
  surface: string;
  homeDir: string;
  task: L2TaskSpec;
  runSpec: L2AgentRunSpec;
  manifest: L2FrameSeedManifestRecord[];
  /**
   * Which delivery lane this compile runs. Required, never defaulted: the
   * difference between measuring the retriever and measuring a runner-rescued
   * capsule is not a detail a caller should inherit silently (W-37-9).
   */
  seedDelivery: L2SeedDeliveryMode;
  /**
   * Which renderer produces the delivered bytes. Required for the same reason as
   * `seedDelivery`: measuring the shipping injection versus the runner's own layout
   * is the whole question (HUBREV-P1), not a detail to inherit silently.
   */
  capsuleRenderer: L2CapsuleRenderer;
  /** Defaults to the preregistered task-on-SessionStart protocol. */
  contextDeliveryModel?: L2ContextDeliveryModel;
  /** Defaults to the real spawned CLI; overridden only by tests. */
  sessionStart?: L2SessionStartRunner;
}): Promise<L2CompiledFrame> {
  const shipping = input.capsuleRenderer === "shipping";
  const contextDeliveryModel = input.contextDeliveryModel ?? "session-start-argv";
  if (shipping && input.seedDelivery === "oracle-diagnostic") {
    throw new Error(
      "bench-l2: oracle-diagnostic seed delivery appends to the runner capsule's retrieval list; " +
      "run it with capsuleRenderer runner-capsule, never shipping."
    );
  }
  mkdirSync(join(input.runSpec.workdir, ".serai"), { recursive: true });
  writeFileSync(
    join(input.runSpec.workdir, ".serai", "config.json"),
    `${JSON.stringify({ workspace: input.workspaceId, project: input.projectId, schemaVersion: 1 }, null, 2)}\n`
  );
  if (!existsSync(join(input.runSpec.workdir, ".git"))) {
    spawnSync("git", ["init", "--quiet"], { cwd: input.runSpec.workdir, stdio: "ignore" });
  }
  // A connected repo also commits the Serai memory block (AGENTS.md / CLAUDE.md). Without it the
  // SessionStart hook counts the repo as harness drift and tells the agent so (delta D1).
  if (shipping) {
    plantL2ConnectedRepoMemory({ homeDir: input.homeDir, workdir: input.runSpec.workdir, surface: input.surface, repoRoot: input.repoRoot });
  }

  const resolvedArmTuning = input.resolvedArmTuning ?? await resolveL2ArmRuntimeTuning(
    input.runtimeStore,
    input.workspaceId,
    input.assignment.arm,
    input.armTuningOverrides?.[input.assignment.arm]
  );
  const taskQuery = buildL2FrameTaskQuery(input.task);
  // The preregistered model keeps task/intent on SessionStart argv. The diagnostic model removes
  // both and delivers the task through the installed UserPromptSubmit hook, as a real host does.
  const taskOnSessionStart = !shipping || contextDeliveryModel === "session-start-argv";
  const cellScopeArgs = [
    "--actor",
    input.actorId,
    "--homeDir",
    input.homeDir,
    ...(shipping ? [] : ["--session", input.assignment.cellId]),
    ...(taskOnSessionStart ? ["--task", taskQuery, "--intent", "l2 benchmark"] : []),
    ...(shipping ? [] : ["--json"])
  ];
  const args = shipping
    ? [
        ...l2ShippingSessionStartArgv(input.surface),
        "--workspace",
        input.workspaceId,
        "--project",
        input.projectId,
        ...cellScopeArgs
      ]
    : [
        "session-start",
        "--workspace",
        input.workspaceId,
        "--project",
        input.projectId,
        "--surface",
        input.surface,
        ...cellScopeArgs
      ];
  const previewDir = shipping ? mkdtempSync(join(tmpdir(), "serai-l2-preview-")) : undefined;
  const hostTimeoutMs = shipping ? l2SessionStartHostTimeoutMs(input.surface) : undefined;
  let run: L2SessionStartRunOutput;
  let userPromptRun: L2SessionStartRunOutput | undefined;
  try {
    run = normalizeSessionStartRun(await (input.sessionStart ?? spawnSessionStart)({
      repoRoot: input.repoRoot,
      cliEntry: input.cliEntry,
      args,
      workdir: input.runSpec.workdir,
      runEnv: input.runSpec.env,
      ...(shipping
        ? {
            stdin: JSON.stringify(l2SessionStartHookPayload(input.assignment.cellId, input.runSpec.workdir)),
            previewResultPath: join(previewDir!, "session-start-result.json"),
            ...(hostTimeoutMs !== undefined ? { hostTimeoutMs } : {})
          }
        : {})
    }));
    if (shipping && contextDeliveryModel === "session-start+user-prompt") {
      const promptTimeoutMs = l2HookHostTimeoutMs(input.surface, "UserPromptSubmit");
      userPromptRun = normalizeSessionStartRun(await (input.sessionStart ?? spawnSessionStart)({
        repoRoot: input.repoRoot,
        cliEntry: input.cliEntry,
        args: [
          ...l2ShippingUserPromptArgv(input.surface),
          "--workspace",
          input.workspaceId,
          "--project",
          input.projectId,
          "--actor",
          input.actorId,
          "--homeDir",
          input.homeDir
        ],
        workdir: input.runSpec.workdir,
        runEnv: input.runSpec.env,
        stdin: JSON.stringify({
          hook_event_name: "UserPromptSubmit",
          session_id: input.assignment.cellId,
          cwd: input.runSpec.workdir,
          prompt: input.task.prompt
        }),
        ...(promptTimeoutMs !== undefined ? { hostTimeoutMs: promptTimeoutMs } : {})
      }));
    }
  } finally {
    if (previewDir) rmSync(previewDir, { recursive: true, force: true });
  }
  const wallMs = run.wallMs ?? 0;
  if (shipping && run.hostTimedOut) throw new L2SessionStartNotRendered("host-timeout", "", wallMs, hostTimeoutMs, run.transport);
  if (userPromptRun?.hostTimedOut) {
    throw new Error("runner user-prompt outlived the host UserPromptSubmit timeout; the host would inject nothing");
  }
  const hookOutput = run.stdout.trim();
  if (!hookOutput) throw new Error("runner session-start returned empty stdout");
  if (shipping) {
    const delivered = renderL2ShippingSessionStartCapsule(hookOutput).promptPrefix;
    if (sessionStartBootstrapIncomplete(delivered)) throw new L2SessionStartNotRendered("degraded", delivered, wallMs, hostTimeoutMs, run.transport);
  }
  const payload = shipping ? (run.previewResult ?? "").trim() : hookOutput;
  if (!payload) {
    throw new Error(
      "runner session-start: the SessionStart hook answered without the session handler's result " +
      `(${HARNESS_PREVIEW_OUT_ENV} was not written), so the render cannot be attributed or validated.`
    );
  }

  const rawFrame = parsedSessionStartFrame(payload);
  const rawIdentities = frameItemIdentities(rawFrame);
  const sessionStartCapsule = shipping ? renderL2ShippingSessionStartCapsule(hookOutput) : undefined;
  const userPromptOutput = userPromptRun?.stdout.trim();
  // The installed prompt hook exits successfully with empty stdout when it has no context.
  const userPromptContext = userPromptOutput
    ? renderedHookAdditionalContext(userPromptOutput, "UserPromptSubmit")
    : undefined;
  const shippingPromptPrefix = shipping
    ? [sessionStartCapsule!.promptPrefix, userPromptContext].filter(Boolean).join("\n\n")
    : undefined;
  const renderedFrameCapsule = shipping
    ? {
        promptPrefix: shippingPromptPrefix!,
        estimatedTokens: countTokens(shippingPromptPrefix!, "mixed")
      }
    : renderL2BootstrapPromptCapsule(payload);
  const delivery = shipping
    ? deliverShippingSessionStartCapsule(renderedFrameCapsule, rawIdentities)
    : input.seedDelivery === "oracle-diagnostic"
      ? appendSeededHubRecordsToCapsuleWithItems(
          renderedFrameCapsule,
          input.task,
          rawIdentities,
          resolvedArmTuning.tuning
        )
      : deliverFrameCapsuleOnly(renderedFrameCapsule, rawIdentities);
  const capsuleValidation = validateL2BootstrapPromptCapsule(payload, delivery.capsule, input.task, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface
  }, { seedDelivery: input.seedDelivery, renderer: input.capsuleRenderer, frameItems: rawIdentities });
  if (!capsuleValidation.ok) {
    throw new Error(`runner session-start capsule failed integrity checks: ${capsuleValidation.errors.join("; ")}`);
  }

  const rawItems: L2DeliveredCapsuleItem[] = rawIdentities.map((item, index) => ({
    ...item,
    rank: index + 1,
    origin: "frame"
  }));
  const rawStage = computeL2FrameStageMetrics({
    taskId: input.task.taskId,
    items: rawItems,
    manifest: input.manifest
  });
  const deliveredStage = computeL2FrameStageMetrics({
    taskId: input.task.taskId,
    items: delivery.items,
    manifest: input.manifest
  });
  const markerDiagnostics = capsuleValidation.diagnostics;
  const sessionStartInjection = shipping
    ? splitShippingInjection(sessionStartCapsule!.promptPrefix, payload)
    : undefined;
  const adapterAppend = sessionStartInjection?.adapterAppend;
  const sessionStart: L2CellSessionStartDelivery | undefined = shipping
    ? {
        outcome: "rendered",
        wallMs,
        ...(hostTimeoutMs !== undefined ? { hostTimeoutMs } : {}),
        ...(run.transport ? { transport: run.transport } : {}),
        ...(adapterAppend !== undefined ? { adapterAppendTokens: adapterAppend ? countTokens(adapterAppend, "mixed") : 0 } : {})
      }
    : undefined;
  return {
    rawFrame,
    renderedFrameCapsule,
    deliveredCapsule: delivery.capsule,
    ...(sessionStartInjection ? { sessionStartInjection } : {}),
    ...(sessionStart ? { sessionStart } : {}),
    rawMetrics: {
      ...rawStage,
      bodyTokens: rawFrameBodyTokens(rawFrame)
    },
    deliveredMetrics: {
      ...deliveredStage,
      estimatedTokens: delivery.capsule.estimatedTokens,
      markerDelivery: {
        hits: markerDiagnostics.markerHits,
        total: markerDiagnostics.markerTotal,
        rate: rate(markerDiagnostics.markerHits, markerDiagnostics.markerTotal),
        seededHits: markerDiagnostics.seededMarkerHits,
        seededTotal: markerDiagnostics.seededMarkerTotal,
        seededRate: rate(markerDiagnostics.seededMarkerHits, markerDiagnostics.seededMarkerTotal)
      }
    },
    diagnostics: {
      taskQuery,
      rawPayloadBytes: payload.length,
      execution: retrievalExecution(rawFrame),
      capsule: markerDiagnostics,
      delivery: {
        mode: input.seedDelivery,
        renderer: input.capsuleRenderer,
        model: contextDeliveryModel,
        retainedFrameItems: delivery.retainedFrameItems,
        droppedFrameItems: delivery.droppedFrameItems,
        appendedSeedItems: delivery.appendedSeedItems
      },
      ...(resolvedArmTuning.metadata ? { tuning: resolvedArmTuning.metadata } : {})
    }
  };
}

/**
 * Per-cell attribution projected off the frame metrics the compile step already
 * computed. The ranked item list is deliberately dropped: the durable cell
 * outcome carries the summary, the frame report carries the detail.
 */
function cellSeedDeliveryStage(metrics: L2FrameStageMetrics): L2CellSeedDeliveryStage {
  return {
    slots: metrics.slots,
    ownDocHitAt5: metrics.ownDocHitAt5,
    ownDocHitAtSlots: metrics.ownDocHitAtSlots,
    bestOwnDocRank: metrics.bestOwnDocRank,
    decoySlots: metrics.decoySlots,
    decoyShare: metrics.decoyShare
  };
}

function cellSeedDelivery(compiled: L2CompiledFrame): L2CellSeedDelivery {
  return {
    mode: compiled.diagnostics.delivery.mode,
    presentationFields: compiled.diagnostics.capsule.finalDelivery.presentationFields,
    presentationIntact: compiled.diagnostics.capsule.finalDelivery.presentationIntact,
    seedsAppendedAfterAbstention: compiled.diagnostics.capsule.finalDelivery.presentationFields.includes("abstention")
      && compiled.diagnostics.delivery.appendedSeedItems > 0,
    execution: compiled.diagnostics.execution,
    retainedFrameItems: compiled.diagnostics.delivery.retainedFrameItems,
    droppedFrameItems: compiled.diagnostics.delivery.droppedFrameItems,
    appendedSeedItems: compiled.diagnostics.delivery.appendedSeedItems,
    seededMarkerHits: compiled.diagnostics.capsule.seededMarkerHits,
    seededMarkerTotal: compiled.diagnostics.capsule.seededMarkerTotal,
    raw: cellSeedDeliveryStage(compiled.rawMetrics),
    delivered: cellSeedDeliveryStage(compiled.deliveredMetrics)
  };
}

export function createCliL2CellBootstrapper(input: {
  repoRoot: string;
  cliEntry: string;
  runtimeStore: HubStore;
  armTuningOverrides?: L2ArmTuningOverrides;
  /** Defaults to the real spawned CLI; overridden only by tests. */
  sessionStart?: L2SessionStartRunner;
}): L2CellBootstrapper {
  return async ({ assignment, workspaceId, projectId, actorId, surface, homeDir, task, runSpec, seedDelivery, capsuleRenderer, contextDeliveryModel }) => {
    const arm = assignment.arm === "hub-incumbent" || assignment.arm === "hub-candidate"
      ? assignment.arm
      : undefined;
    if (!arm || !projectId || !actorId || !homeDir) {
      throw new Error("runner session-start bootstrap requires a hubful arm with project, actor, and home scope.");
    }
    const manifest = buildL2FrameSeedManifest([task]);
    let compiled: L2CompiledFrame;
    try {
      compiled = await compileL2FrameForTask({
        ...input,
        assignment: { cellId: assignment.cellId, arm },
        workspaceId,
        projectId,
        actorId,
        surface,
        homeDir,
        task,
        runSpec,
        manifest,
        seedDelivery,
        capsuleRenderer,
        contextDeliveryModel
      });
    } catch (error) {
      if (!(error instanceof L2SessionStartNotRendered)) throw error;
      // HUBREV-P1 F3: what a real agent gets when SessionStart runs out of time. Delivered
      // as-is and recorded; there is no retrieval render to attribute.
      return {
        ...(error.delivered ? { promptPrefix: error.delivered } : {}),
        capsuleRenderer: "shipping",
        deliveredContextTokens: error.delivered ? countTokens(error.delivered, "mixed") : 0,
        sessionStart: {
          outcome: error.outcome,
          wallMs: error.wallMs,
          ...(error.hostTimeoutMs !== undefined ? { hostTimeoutMs: error.hostTimeoutMs } : {}),
          ...(error.transport ? { transport: error.transport } : {})
        },
        evidence: [
          `runner session-start ${error.outcome} after ${error.wallMs}ms: ` +
          (error.outcome === "host-timeout"
            ? `outlived the host's ${error.hostTimeoutMs}ms SessionStart timeout; nothing injected`
            : "answered bootstrap=incomplete; that line is the injection")
        ]
      };
    }
    return {
      promptPrefix: compiled.deliveredCapsule.promptPrefix,
      capsuleRenderer: compiled.diagnostics.delivery.renderer,
      ...(compiled.sessionStart ? { sessionStart: compiled.sessionStart } : {}),
      deliveredContextTokens: compiled.deliveredCapsule.estimatedTokens,
      // W-37-9b: the raw/delivered split was computed one function up and then
      // dropped on this path, which is what made a retrieval miss invisible to
      // the certifying report. Carry it onto the cell outcome instead.
      seedDelivery: cellSeedDelivery(compiled),
      evidence: [
        `runner session-start bootstrap ok (${compiled.diagnostics.rawPayloadBytes} bytes, ${compiled.diagnostics.delivery.renderer} capsule ${compiled.deliveredCapsule.estimatedTokens} tokens)`,
        formatL2BootstrapPromptCapsuleDiagnostics({
          ok: true,
          errors: [],
          diagnostics: compiled.diagnostics.capsule
        }),
        ...(compiled.diagnostics.tuning
          ? [`arm tuning ${compiled.diagnostics.tuning.label} matched ${compiled.diagnostics.tuning.effectiveTuningVersion} (${compiled.diagnostics.tuning.overrideHash})`]
          : [])
      ]
    };
  };
}

async function readL2SeedDocumentRows(workspaceId: string): Promise<SeedDocumentRow[]> {
  const client = getRuntimeSupabaseClient();
  const { data, error } = await client
    .from("documents")
    .select("id, source_uri, metadata")
    .eq("workspace_id", workspaceId)
    .like("source_uri", "bench-l2://%")
    .eq("status", "active")
    .limit(5000);
  if (error) throw new Error(`bench frame manifest read failed for documents: ${error.message}`);
  return (data ?? []) as SeedDocumentRow[];
}

async function mapWithConcurrency<T, R>(
  values: readonly T[],
  concurrency: number,
  worker: (value: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), values.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= values.length) return;
      const value = values[index];
      if (value === undefined) continue;
      results[index] = await worker(value, index);
    }
  });
  await Promise.all(workers);
  return results;
}

function frameStageRollup(
  tasks: L2FrameTaskReport[],
  stage: "raw" | "delivered"
): L2FrameStageRollup {
  const rows = tasks.map((task) => task[stage]);
  const bestRanks = rows
    .map((row) => row.bestOwnDocRank)
    .filter((rankValue): rankValue is number => typeof rankValue === "number");
  const tokens = rows
    .map((row) => stage === "raw" ? (row as L2RawFrameMetrics).bodyTokens : (row as L2DeliveredFrameMetrics).estimatedTokens)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  return {
    ownDocHitAt5Rate: rate(rows.filter((row) => row.ownDocHitAt5).length, rows.length),
    ownDocHitAtSlotsRate: rate(rows.filter((row) => row.ownDocHitAtSlots).length, rows.length),
    meanBestOwnDocRank: mean(bestRanks),
    meanDecoyShare: mean(rows.map((row) => row.decoyShare)) ?? 0,
    meanTokens: mean(tokens)
  };
}

function buildRollup(
  tasks: L2FrameTaskReport[],
  batteryVersion: string,
  arm: L2FrameReportArm,
  family?: string
): L2FrameRollup {
  const deliveredRows = tasks.map((task) => task.delivered.markerDelivery);
  const markerHits = deliveredRows.reduce((sum, row) => sum + row.hits, 0);
  const markerTotal = deliveredRows.reduce((sum, row) => sum + row.total, 0);
  const seededHits = deliveredRows.reduce((sum, row) => sum + row.seededHits, 0);
  const seededTotal = deliveredRows.reduce((sum, row) => sum + row.seededTotal, 0);
  return {
    dims: {
      battery: batteryVersion,
      arm,
      ...(family ? { family } : {})
    },
    taskCount: tasks.length,
    raw: frameStageRollup(tasks, "raw"),
    delivered: {
      ...frameStageRollup(tasks, "delivered"),
      markerDeliveryRate: rate(markerHits, markerTotal),
      seededMarkerDeliveryRate: rate(seededHits, seededTotal)
    }
  };
}

export function buildL2FrameReport(input: {
  runId: string;
  generatedAt: string;
  batteryDir: string;
  batteryVersion: string;
  arm: L2FrameReportArm;
  workspaceId: string;
  tuningVersion: string;
  tuningOverride?: L2ArmTuningOverrideMetadata;
  tasks: L2FrameTaskReport[];
  outPath?: string;
}): L2FrameReport {
  const families = [...new Set(input.tasks.map((task) => task.family))].sort();
  return {
    schemaVersion: 1,
    kind: "bench-l2-frame-report",
    mode: "frame-only",
    runId: input.runId,
    generatedAt: input.generatedAt,
    battery: {
      path: input.batteryDir,
      version: input.batteryVersion,
      taskCount: input.tasks.length
    },
    arm: input.arm,
    workspaceId: input.workspaceId,
    tuningVersion: input.tuningVersion,
    ...(input.tuningOverride ? { tuningOverride: input.tuningOverride } : {}),
    tasks: input.tasks,
    rollups: {
      overall: buildRollup(input.tasks, input.batteryVersion, input.arm),
      families: families.map((family) =>
        buildRollup(
          input.tasks.filter((task) => task.family === family),
          input.batteryVersion,
          input.arm,
          family
        )
      )
    },
    ...(input.outPath ? { outPath: input.outPath } : {})
  };
}

export async function runL2FrameReport(input: L2FrameReportRunnerInput): Promise<L2FrameReport> {
  const arm = parseL2FrameReportArm(input.arm);
  const generatedAt = input.now?.() ?? new Date().toISOString();
  const { buildL2AgentRunSpec, L2_AGENT_DEFAULTS, resolveL2BatteryVersion } = await loadBenchModule();
  const tasks = await loadL2BatteryForCli(input.batteryDir);
  const batteryVersion = resolveL2BatteryVersion(input.batteryDir);
  const workspaceId = l2BenchWorkspaceId(arm);
  const actorId = l2BenchActorId(arm);
  const runId = `bench_l2_frame_${sha256({
    generatedAt,
    batteryVersion,
    arm,
    taskIds: tasks.map((task) => task.taskId)
  }).slice(0, 16)}`;
  const capturedRunEnv = captureL2RunnerEnv(process.env);
  if (!hasSupabaseRuntimeEnv()) {
    assertL2LiveCellEnv(capturedRunEnv);
    throw new Error("bench-l2 frame-report requires a live Supabase backend.");
  }
  assertL2LiveCellEnv(capturedRunEnv);

  const declaredTuning = input.armTuningOverrides?.[arm];
  const resolvedArmTuning = await resolveL2ArmRuntimeTuning(
    input.runtimeStore,
    workspaceId,
    arm,
    declaredTuning
  );
  const assignments = tasks.map((task) => {
    const cellId = `${runId}:${task.taskId}:${arm}:frame`;
    return {
      cellId,
      taskId: task.taskId,
      arm,
      rep: 0,
      projectId: l2CellProjectId({ cellId })
    };
  });

  return await runL2CellsAfterSeedVerification({
    workspaceId,
    tasks,
    verify: input.verify ?? verifyL2BenchSeedContent,
    run: async () => {
      await ensureL2CellProjects(
        input.runtimeStore as unknown as L2SeedStore,
        assignments,
        { [arm]: workspaceId },
        generatedAt
      );
      await input.flushRuntimeStore();
      const documentRows = await readL2SeedDocumentRows(workspaceId);
      const manifest = buildL2FrameSeedManifest(tasks, documentRows);
      const workRoot = mkdtempSync(join(tmpdir(), "serai-l2-frame-report-"));
      const workdirs = assignments.map(() => mkdtempSync(join(workRoot, "cell-")));
      try {
        const reports = await mapWithConcurrency(
          tasks,
          input.concurrency ?? DEFAULT_FRAME_REPORT_CONCURRENCY,
          async (task, index): Promise<L2FrameTaskReport> => {
            const assignment = assignments[index]!;
            const workdir = workdirs[index]!;
            const runSpec = buildL2AgentRunSpec({
              arm,
              task,
              workdir,
              timeoutMs: task.timeoutMinutes * 60_000,
              scope: {
                repoRoot: input.repoRoot,
                cliEntry: input.cliEntry,
                surface: input.surface,
                homeDir: input.homeDir,
                env: capturedRunEnv,
                workRoot,
                siblingWorkdirs: workdirs.filter((candidate) => candidate !== workdir),
                workspaceId,
                projectId: assignment.projectId,
                actorId,
                sessionRef: assignment.cellId
              },
              model: L2_AGENT_DEFAULTS.model,
              reasoningEffort: L2_AGENT_DEFAULTS.reasoningEffort
            });
            const compiled = await compileL2FrameForTask({
              repoRoot: input.repoRoot,
              cliEntry: input.cliEntry,
              runtimeStore: input.runtimeStore,
              resolvedArmTuning,
              armTuningOverrides: input.armTuningOverrides,
              assignment,
              workspaceId,
              projectId: assignment.projectId,
              actorId,
              surface: input.surface,
              homeDir: input.homeDir,
              task,
              runSpec,
              manifest,
              // bench-l2 frame-report IS the oracle diagnostic: its whole output
              // is the raw-versus-delivered divergence (ownDocEvicted,
              // droppedFrameItems, appendedSeedItems). Running it in shipping
              // mode would make delivered == raw and every divergence zero.
              seedDelivery: "oracle-diagnostic",
              // The oracle append edits the runner capsule's numbered retrieval list, which
              // the shipping render does not have.
              capsuleRenderer: "runner-capsule"
            });
            return {
              taskId: task.taskId,
              family: task.family,
              arm,
              taskQuery: compiled.diagnostics.taskQuery,
              execution: compiled.diagnostics.execution,
              raw: compiled.rawMetrics,
              delivered: compiled.deliveredMetrics,
              divergence: {
                ownDocEvicted: compiled.rawMetrics.ownDocHitAtSlots && !compiled.deliveredMetrics.ownDocHitAtSlots,
                ownDocHitAtSlotsChanged: compiled.rawMetrics.ownDocHitAtSlots !== compiled.deliveredMetrics.ownDocHitAtSlots,
                decoyShareDelta: compiled.deliveredMetrics.decoyShare - compiled.rawMetrics.decoyShare,
                droppedFrameItems: compiled.diagnostics.delivery.droppedFrameItems,
                appendedSeedItems: compiled.diagnostics.delivery.appendedSeedItems
              },
              diagnostics: compiled.diagnostics
            };
          }
        );
        const report = buildL2FrameReport({
          runId,
          generatedAt,
          batteryDir: input.batteryDir,
          batteryVersion,
          arm,
          workspaceId,
          tuningVersion: resolvedArmTuning.tuning.tuningVersion,
          tuningOverride: resolvedArmTuning.metadata,
          tasks: reports,
          outPath: input.outPath
        });
        if (input.outPath) {
          mkdirSync(dirname(input.outPath), { recursive: true });
          writeFileSync(input.outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
        }
        return report;
      } finally {
        rmSync(workRoot, { recursive: true, force: true });
      }
    }
  });
}
