import { countTokens, resolveAuthorityGates, type HubTuning } from "@serai/core";
import { renderL2RetrievalPresentation, validateL2RetrievalPresentation, validateShippingRetrievalPresentation } from "./l2-retrieval-presentation.js";
import type { L2CapsuleRenderer, L2SeedDeliveryMode, L2TaskSpec } from "@serai/bench";

export interface L2BootstrapPromptCapsule {
  promptPrefix: string;
  estimatedTokens: number;
  /** Character offset after the verbatim preamble; omitted for legacy capsules. */
  retrievalItemsStart?: number;
}

export interface L2CapsuleItemIdentity {
  sourceKind: string;
  sourceId: string;
  title: string;
  score: number | null;
  metadata?: Record<string, unknown>;
}

export interface L2DeliveredCapsuleItem extends L2CapsuleItemIdentity {
  rank: number;
  origin: "frame" | "seed";
}

export interface L2BootstrapPromptCapsuleDelivery {
  capsule: L2BootstrapPromptCapsule;
  items: L2DeliveredCapsuleItem[];
  retainedFrameItems: number;
  droppedFrameItems: number;
  appendedSeedItems: number;
}

type JsonObject = Record<string, unknown>;
const RETRIEVAL_CONTEXT_ITEM_LIMIT = 12;
// 900 covered a frame-only capsule. With runner-delivered seeded records appended
// (up to 9 seed entries per task, marker windows included) the honest capsule runs
// larger; every delivered token is still priced into U via deliveredContextTokens,
// so the ceiling is a plumbing sanity bound, not a scoring knob.
export const L2_BOOTSTRAP_CAPSULE_TOKEN_CEILING = 1600;
const L2_NO_DISCOVERY_DIRECTIVE = "do not search for skills, plugins, apps, connectors, or tools";
const L2_NO_DISCOVERY_RULE_LINE = `Benchmark cell rule: ${L2_NO_DISCOVERY_DIRECTIVE}. Use local shell/file edits first.`;
const L2_EMPTY_SKILL_HINT_FALLBACK = "no skill search is needed for this cell";

export interface L2BootstrapPromptCapsuleExpectedScope {
  workspaceId: string;
  projectId?: string;
  actorId?: string;
  surface?: string;
}

export interface L2BootstrapPromptCapsuleDiagnostics {
  /** Which delivery lane produced the capsule under validation. */
  seedDelivery: L2SeedDeliveryMode;
  /** Which renderer produced the bytes under validation (HUBREV-P1). */
  renderer: L2CapsuleRenderer;
  scopeComplete: boolean;
  scopeMatches: boolean;
  runnerOwned: boolean;
  noDiscovery: boolean;
  emptySkillFallback: boolean;
  skillHints: number;
  contextItems: number;
  rawContextItems: number;
  contextBounded: boolean;
  seedEntries: number;
  markerHits: number;
  markerTotal: number;
  seededMarkerHits: number;
  seededMarkerTotal: number;
  estimatedTokens: number;
  tokenCeiling: number;
  /** Runner output diagnostics, not proof of host consumption or a fatal integrity gate. */
  finalDelivery: {
    artifact: "runner-capsule" | "shipping-session-start";
    utf8Bytes: number;
    recomputedTokens: number;
    tokenPriceMatches: boolean;
    presentationFields: string[];
    presentationIntact: boolean;
    presentationErrors: string[];
  };
}

export interface L2BootstrapPromptCapsuleValidation {
  ok: boolean;
  errors: string[];
  diagnostics: L2BootstrapPromptCapsuleDiagnostics;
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

function parseSessionStartPayload(payload: string): JsonObject | undefined {
  try {
    return asObject(JSON.parse(payload));
  } catch {
    return undefined;
  }
}

function oneLine(value: unknown, maxChars: number): string {
  const raw = typeof value === "string" ? value : JSON.stringify(value ?? "");
  const compact = raw.replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

function scoreText(value: unknown): string {
  const score = asNumber(value);
  return typeof score === "number" ? ` score=${score.toFixed(3)}` : "";
}

function renderSkillHints(frame: JsonObject): string[] {
  const hints = asArray(frame.untrustedEvidence).map(asObject).filter((hint): hint is JsonObject => Boolean(hint));
  if (hints.length === 0) return ["- none; no skill search is needed for this cell. Continue with local files, shell commands, and retrieved context."];
  return hints.slice(0, 4).map((hint, index) => {
    const name = asString(hint.name) ?? asString(hint.slug) ?? `hint-${index + 1}`;
    const why = asString(hint.why) ?? "selected";
    const pointer = asObject(hint.pointer);
    const rel = asString(pointer?.rel) ?? "(pointer unavailable)";
    const primary = index === 0 ? "primary " : "";
    return `- ${primary}${name} (${why}${scoreText(hint.score)}): metadata-only pointer ${oneLine(rel, 160)}`;
  });
}

function renderRetrievalItems(frame: JsonObject): string[] {
  const retrieval = asObject(frame.retrieval);
  const items = asArray(retrieval?.items).map(asObject).filter((item): item is JsonObject => Boolean(item));
  if (items.length === 0) return ["- none"];
  return items.slice(0, RETRIEVAL_CONTEXT_ITEM_LIMIT).map((item, index) => {
    const kind = asString(item.sourceKind) ?? "context";
    const title = asString(item.title) ?? asString(item.semanticPath) ?? asString(item.scopePath) ?? "untitled";
    if (kind === "skills") {
      return `- ${index + 1}. [${kind}] ${oneLine(title, 90)}: metadata-only skill evidence; load the body through its governed pointer.`;
    }
    const content = asString(item.content) ?? "";
    return `- ${index + 1}. [${kind}] ${oneLine(title, 90)}: ${oneLine(content, 220)}`;
  });
}

function renderScope(frame: JsonObject): string[] {
  const scope = asObject(frame.scope);
  if (!scope) return [];
  const keys = ["workspaceId", "projectId", "actorId", "surface"];
  return keys
    .map((key) => {
      const value = asString(scope[key]);
      return value ? `- ${key}: ${value}` : undefined;
    })
    .filter((line): line is string => Boolean(line));
}

function rankedRetrievalLineIndexes(capsule: L2BootstrapPromptCapsule, frame?: JsonObject): number[] {
  // Serialized/repriced capsules can recover renderer bookkeeping from their authored frame.
  const presentation = renderL2RetrievalPresentation(frame);
  const group = `\nRetrieved Context:\n${presentation.join("\n")}\n`;
  const at = presentation.length > 0 ? capsule.promptPrefix.indexOf(group) : -1;
  if (at >= 0) capsule = { ...capsule, retrievalItemsStart: at + group.length };
  const heading = "\nRetrieved Context:\n";
  const headingIndex = capsule.promptPrefix.indexOf(heading);
  // If the authored group is missing, retain the conservative count; presentation
  // diagnostics identify corruption without disabling the independent item ceiling.
  const start = capsule.retrievalItemsStart ?? (headingIndex < 0 ? 0 : headingIndex + heading.length);
  let offset = 0;
  return capsule.promptPrefix.split("\n").flatMap((line, index) => {
    const isItem = offset >= start && /^- \d+\./.test(line.trim());
    offset += line.length + 1;
    return isItem ? [index] : [];
  });
}

function renderedRetrievalItemCount(capsule: L2BootstrapPromptCapsule, frame?: JsonObject): number {
  return rankedRetrievalLineIndexes(capsule, frame).length;
}

function dropLowestRankedRenderedItems(capsule: L2BootstrapPromptCapsule, count: number, frame?: JsonObject): string {
  if (count <= 0) return capsule.promptPrefix;
  const dropped = new Set(rankedRetrievalLineIndexes(capsule, frame).slice(-count));
  return capsule.promptPrefix.split("\n").filter((_line, index) => !dropped.has(index)).join("\n");
}

function seedEntryCount(task: Pick<L2TaskSpec, "hubSeed">): number {
  const seed = asObject(task.hubSeed) ?? {};
  return ["memories", "documents", "facts", "skills"].reduce((total, key) => total + asArray(seed[key]).length, 0);
}

function scopeMismatchMessage(field: string, expected: string, actual: string | undefined): string | undefined {
  return actual === expected ? undefined : `scope ${field} mismatch: expected ${expected}, got ${actual ?? "<missing>"}`;
}

interface L2SeededRecordDelivery {
  kind: "memory" | "document" | "fact" | "skill";
  sourceKind: "memories" | "docs" | "skills";
  sourceId: string;
  key: string;
  content: string;
  containsMarker: boolean;
  decoy: boolean;
  taskId?: string;
  confidence?: number;
  authority?: string;
  supersededBy?: string;
}

function buildSeededRecordDeliveries(task: Pick<L2TaskSpec, "hubSeed" | "markers"> & Partial<Pick<L2TaskSpec, "taskId">>): L2SeededRecordDelivery[] {
  const seed = asObject(task.hubSeed) ?? {};
  const markers = (task.markers ?? []).filter(Boolean);
  const withMarkerFlag = (
    kind: L2SeededRecordDelivery["kind"],
    sourceKind: L2SeededRecordDelivery["sourceKind"],
    sourceId: string | undefined,
    key: string | undefined,
    content: string | undefined,
    decoy: boolean,
    authorityState?: Pick<L2SeededRecordDelivery, "confidence" | "authority" | "supersededBy">
  ): L2SeededRecordDelivery | undefined => {
    if (!sourceId || !key || !content) return undefined;
    return {
      kind,
      sourceKind,
      sourceId,
      key,
      content,
      containsMarker: markers.some((marker) => content.includes(marker)),
      decoy,
      ...(task.taskId ? { taskId: task.taskId } : {}),
      ...authorityState
    };
  };
  const out: Array<L2SeededRecordDelivery | undefined> = [];
  for (const entry of asArray(seed.memories).map(asObject)) {
    if (entry) {
      const explicitConfidence = asNumber(entry.confidence);
      const derivedConfidence = typeof entry.decoy === "boolean" ? (entry.decoy ? 0.4 : 0.95) : undefined;
      const slug = asString(entry.slug);
      out.push(withMarkerFlag("memory", "memories", slug, slug, asString(entry.content), entry.decoy === true, {
        confidence: explicitConfidence ?? derivedConfidence,
        supersededBy: asString(entry.supersededBySlug)
      }));
    }
  }
  for (const entry of asArray(seed.documents).map(asObject)) {
    if (entry) {
      const path = asString(entry.path);
      const sourceId = task.taskId && path ? `bench-l2://${task.taskId}/${path}` : path;
      out.push(withMarkerFlag("document", "docs", sourceId, path, asString(entry.content), entry.decoy === true, {
        authority: asString(entry.authority),
        supersededBy: asString(entry.supersededBySlug)
      }));
    }
  }
  for (const entry of asArray(seed.facts).map(asObject)) {
    if (entry) {
      const explicitConfidence = asNumber(entry.confidence);
      const derivedConfidence = typeof entry.decoy === "boolean" ? (entry.decoy ? 0.4 : 0.95) : undefined;
      const slug = asString(entry.slug);
      out.push(withMarkerFlag("fact", "memories", slug, slug, asString(entry.statement), entry.decoy === true, {
        confidence: explicitConfidence ?? derivedConfidence,
        supersededBy: asString(entry.supersededBySlug)
      }));
    }
  }
  for (const entry of asArray(seed.skills).map(asObject)) {
    if (entry) {
      const name = asString(entry.name);
      const content = name ? `metadata-only skill evidence; governed pointer hub skill-get ${name}` : undefined;
      out.push(withMarkerFlag("skill", "skills", name, name, content, entry.decoy === true));
    }
  }
  return out.filter((record): record is L2SeededRecordDelivery => Boolean(record));
}

// The capsule's authority renderer is the harness-side twin of the frame's, so it must read the
// SAME gate. Reading the deprecated alias directly would leave an arm that sets only
// `retrieval.authorityAnnotationEnabled` annotated core-side and bare capsule-side — a half-wired
// arm producing a misleading number. `resolveAuthorityGates` tolerates a partial tuning (an absent
// gate knob reads its registry default), which is why the old defensive guard is no longer needed.
function authorityAnnotationEnabled(tuning?: HubTuning): boolean {
  return resolveAuthorityGates(tuning).annotation;
}

function authoritySuffix(record: L2SeededRecordDelivery): string {
  const annotations: string[] = [];
  if (record.confidence !== undefined && record.confidence <= 0.5) {
    annotations.push(` (confidence ${record.confidence})`);
  }
  if (record.authority) annotations.push(` [authority: ${oneLine(record.authority, 80)}]`);
  if (record.supersededBy) annotations.push(` [superseded by ${oneLine(record.supersededBy, 80)}]`);
  return annotations.join("");
}

/**
 * Runner-targeted seed delivery. The session-start frame's retrieval cannot
 * guarantee a specific task's seeded records surface once many tasks share the
 * bench workspace (observed live 2026-07-10: 0 rendered items for an exact-slug
 * query against 340 seeded docs), and the capsule integrity gate rightly refuses
 * a context-starved incumbent arm. The runner knows exactly which records it
 * seeded, and their presence in the workspace store is bulk-verified once per
 * run — so append them to the capsule deterministically. Grader labels never
 * render; authority annotations are gated by the arm workspace's resolved tuning.
 * Marker-bearing records render first. If the frame already fills the retrieval
 * cap, its lowest-ranked rows yield enough slots for seeded marker evidence.
 */
export function appendSeededHubRecordsToCapsule(
  capsule: L2BootstrapPromptCapsule,
  task: Pick<L2TaskSpec, "hubSeed" | "markers"> & Partial<Pick<L2TaskSpec, "taskId">>,
  tuning?: HubTuning
): L2BootstrapPromptCapsule {
  return appendSeededHubRecordsToCapsuleWithItems(capsule, task, [], tuning).capsule;
}

export function appendSeededHubRecordsToCapsuleWithItems(
  capsule: L2BootstrapPromptCapsule,
  task: Pick<L2TaskSpec, "hubSeed" | "markers"> & Partial<Pick<L2TaskSpec, "taskId">>,
  frameItems: readonly L2CapsuleItemIdentity[],
  tuning?: HubTuning,
  frame?: JsonObject
): L2BootstrapPromptCapsuleDelivery {
  const records = buildSeededRecordDeliveries(task);
  const alreadyRendered = renderedRetrievalItemCount(capsule, frame);
  if (records.length === 0) {
    const items = frameItems.slice(0, alreadyRendered).map((item, index) => ({
      ...item,
      rank: index + 1,
      origin: "frame" as const
    }));
    return {
      capsule,
      items,
      retainedFrameItems: items.length,
      droppedFrameItems: 0,
      appendedSeedItems: 0
    };
  }
  const markers = (task.markers ?? []).filter(Boolean);
  const ordered = [...records.filter((record) => record.containsMarker), ...records.filter((record) => !record.containsMarker)];
  const markerSlots = Math.min(
    RETRIEVAL_CONTEXT_ITEM_LIMIT,
    ordered.filter((record) => record.containsMarker).length
  );
  const droppedFrameItems = Math.min(
    alreadyRendered,
    Math.max(0, alreadyRendered + markerSlots - RETRIEVAL_CONTEXT_ITEM_LIMIT)
  );
  const retainedFrameItems = alreadyRendered - droppedFrameItems;
  const budget = Math.max(0, RETRIEVAL_CONTEXT_ITEM_LIMIT - retainedFrameItems);
  const basePromptPrefix = dropLowestRankedRenderedItems(capsule, droppedFrameItems, frame);
  const renderAuthority = authorityAnnotationEnabled(tuning);
  const lines = ordered.slice(0, budget).map((record, offset) => {
    let excerpt = oneLine(record.content, 200);
    for (const marker of markers) {
      if (record.content.includes(marker) && !excerpt.includes(marker)) {
        const at = record.content.indexOf(marker);
        const window = record.content.slice(Math.max(0, at - 70), at + marker.length + 70);
        excerpt += ` … ${oneLine(window, 180)}`;
      }
    }
    const suffix = renderAuthority ? authoritySuffix(record) : "";
    return `- ${retainedFrameItems + offset + 1}. [${record.kind}] ${oneLine(record.key, 80)}${suffix}: ${excerpt}`;
  });
  const retainedItems = frameItems.slice(0, retainedFrameItems).map((item, index) => ({
    ...item,
    rank: index + 1,
    origin: "frame" as const
  }));
  const appendedItems = ordered.slice(0, budget).map((record, index) => ({
    rank: retainedFrameItems + index + 1,
    sourceKind: record.sourceKind,
    sourceId: record.sourceId,
    title: record.key,
    score: null,
    metadata: {
      taskId: record.taskId,
      seedKind: record.kind,
      seedKey: record.key,
      decoy: record.decoy,
      ...(record.kind === "document" ? { sourceUri: record.sourceId } : {})
    },
    origin: "seed" as const
  }));
  if (lines.length === 0) {
    return {
      capsule,
      items: retainedItems,
      retainedFrameItems,
      droppedFrameItems,
      appendedSeedItems: 0
    };
  }
  const promptPrefix = [
    basePromptPrefix,
    "",
    "Seeded Hub Records (runner-verified against the workspace store):",
    ...lines
  ].join("\n");
  return {
    capsule: { ...capsule, promptPrefix, estimatedTokens: countTokens(promptPrefix, "mixed") },
    items: [...retainedItems, ...appendedItems],
    retainedFrameItems,
    droppedFrameItems,
    appendedSeedItems: appendedItems.length
  };
}

/**
 * Shipping delivery (W-37-9). The agent reads exactly the rendered session-start
 * frame: no record the runner seeded is appended, and no retrieved row is
 * evicted to make room for one. A task whose own seeds never surfaced therefore
 * produces a capsule WITHOUT them — which is the honest measurement of the
 * retriever under test, and what `appendSeededHubRecordsToCapsuleWithItems` was
 * quietly repairing on the certifying path.
 */
export function deliverFrameCapsuleOnly(
  capsule: L2BootstrapPromptCapsule,
  frameItems: readonly L2CapsuleItemIdentity[],
  frame?: JsonObject
): L2BootstrapPromptCapsuleDelivery {
  const items = frameItems.slice(0, renderedRetrievalItemCount(capsule, frame)).map((item, index) => ({
    ...item,
    rank: index + 1,
    origin: "frame" as const
  }));
  return {
    capsule,
    items,
    retainedFrameItems: items.length,
    droppedFrameItems: 0,
    appendedSeedItems: 0
  };
}

/**
 * Shipping renderer (HUBREV-P1 / W-37s-3). Returns, byte for byte, the SessionStart
 * injection the installed `--harness` hook emits: `hookSpecificOutput.additionalContext`
 * from the envelope `hub session-start --harness --harnessPreview` prints. The preview
 * runs the installed hook's own adapter (`runSessionStartHarness` in apps/cli/src/index.ts)
 * read-only, so the session handler's render (`buildHarnessContextInjectionResult`, the
 * hook's metadata context, the proxy advertisement) AND the adapter's appends (since HUBREV-P4
 * at most one housekeeping pointer line, plus the skills-sync summary) arrive here exactly
 * as an agent receives them. The runner renders nothing itself — so any change to the
 * shipping composition (a SessionStart diet, a new section, a new budget, a deadline)
 * reaches the measured agent with no bench edit. Output without the field is a bootstrap
 * fault, never a silent fallback to the runner layout.
 */
export function renderL2ShippingSessionStartCapsule(hookOutput: string): L2BootstrapPromptCapsule {
  const parsed = parseSessionStartPayload(hookOutput);
  if (!parsed) {
    throw new Error("shipping renderer: the SessionStart hook output is not a JSON envelope.");
  }
  const hookSpecificOutput = asObject(parsed.hookSpecificOutput);
  const text = hookSpecificOutput?.additionalContext;
  if (hookSpecificOutput?.hookEventName !== "SessionStart" || typeof text !== "string" || !text.trim()) {
    throw new Error(
      "shipping renderer: the SessionStart hook envelope has no hookSpecificOutput.additionalContext; " +
      "run the installed hook command with --harnessPreview and a SessionStart payload on stdin."
    );
  }
  return { promptPrefix: text, estimatedTokens: countTokens(text, "mixed") };
}

const IDENTITY_WORD_CHAR = /[A-Za-z0-9_-]/;

/** First offset where `needle` occurs as a standalone token (no identifier character on either side). */
function standaloneIndex(text: string, needle: string | undefined): number {
  if (!needle || needle.length < 3) return -1;
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) {
    const before = at > 0 ? text[at - 1]! : "";
    const after = text[at + needle.length] ?? "";
    if (!IDENTITY_WORD_CHAR.test(before) && !IDENTITY_WORD_CHAR.test(after)) return at;
  }
  return -1;
}

/**
 * First offset where `title` heads a list item (`- <title>:`, `- <title> |`, `- <title> (`, or
 * the whole item). The render lists memories and documents that way; a title merely occurring
 * in prose (a governance line, a coach card) is not a delivered row (review F10).
 */
function listItemHeadIndex(text: string, title: string | undefined): number {
  if (!title || title.length < 3) return -1;
  let offset = 0;
  for (const line of text.split("\n")) {
    const head = /^\s*[-*]\s+/.exec(line);
    if (head && line.startsWith(title, head[0].length)) {
      const after = line.slice(head[0].length + title.length);
      if (after === "" || /^(:|\s\||\s\()/.test(after)) return offset + head[0].length;
    }
    offset += line.length + 1;
  }
  return -1;
}

/**
 * Which retrieved rows the shipping render actually carries. The harness injection
 * has no numbered retrieval list, so a row counts as delivered when its sourceId appears
 * in the rendered text as a standalone token or its title heads a list item, and it is
 * ranked by where it first appears. Placeholder identities the frame parser minted
 * (`unknown-N`, `untitled`) never match. Recorded as `deliveredItemBasis:
 * "text-identity"` so nobody reads it as the runner capsule's exact list.
 */
export function deliverShippingSessionStartCapsule(
  capsule: L2BootstrapPromptCapsule,
  frameItems: readonly L2CapsuleItemIdentity[]
): L2BootstrapPromptCapsuleDelivery {
  const text = capsule.promptPrefix;
  const located = frameItems
    .map((item, index) => {
      const sourceId = item.sourceId.startsWith("unknown-") ? undefined : item.sourceId;
      const title = item.title === "untitled" ? undefined : item.title;
      const offsets = [standaloneIndex(text, sourceId), listItemHeadIndex(text, title)].filter((offset) => offset >= 0);
      return { item, index, at: offsets.length > 0 ? Math.min(...offsets) : -1 };
    })
    .filter((entry) => entry.at >= 0)
    .sort((left, right) => left.at - right.at || left.index - right.index);
  const items = located.map((entry, index) => ({ ...entry.item, rank: index + 1, origin: "frame" as const }));
  return {
    capsule,
    items,
    retainedFrameItems: items.length,
    droppedFrameItems: 0,
    appendedSeedItems: 0
  };
}

export function validateL2BootstrapPromptCapsule(
  payload: string,
  capsule: L2BootstrapPromptCapsule,
  task: Pick<L2TaskSpec, "hubSeed" | "markers">,
  expectedScope?: L2BootstrapPromptCapsuleExpectedScope,
  options?: { seedDelivery?: L2SeedDeliveryMode; renderer?: L2CapsuleRenderer; frameItems?: readonly L2CapsuleItemIdentity[] }
): L2BootstrapPromptCapsuleValidation {
  // Default is the oracle lane so every caller that predates the split keeps its
  // exact prior verdict; the certifying path passes "shipping" explicitly.
  const seedDelivery: L2SeedDeliveryMode = options?.seedDelivery ?? "oracle-diagnostic";
  // Same rule for the renderer: callers that predate HUBREV-P1 validate the runner capsule.
  const renderer: L2CapsuleRenderer = options?.renderer ?? "runner-capsule";
  const shipping = renderer === "shipping";
  const parsed = parseSessionStartPayload(payload);
  const frame = asObject(parsed?.frame);
  const scope = asObject(frame?.scope);
  const retrieval = asObject(frame?.retrieval);
  const skillHintCount = asArray(frame?.untrustedEvidence).length;
  const rawContextItems = asArray(retrieval?.items).length;
  const contextItems = shipping
    ? deliverShippingSessionStartCapsule(capsule, options?.frameItems ?? []).items.length
    : renderedRetrievalItemCount(capsule, frame);
  const seedEntries = seedEntryCount(task);
  const markerHits = (task.markers ?? []).filter((marker) => marker && capsule.promptPrefix.includes(marker)).length;
  const seededHaystack = buildSeededRecordDeliveries(task).map((record) => record.content).join("\n");
  const seededMarkers = (task.markers ?? []).filter((marker) => marker && seededHaystack.includes(marker));
  const seededMarkerHits = seededMarkers.filter((marker) => capsule.promptPrefix.includes(marker)).length;

  const scopeWorkspaceId = asString(scope?.workspaceId);
  const scopeProjectId = asString(scope?.projectId);
  const scopeActorId = asString(scope?.actorId);
  const scopeSurface = asString(scope?.surface);
  const scopeComplete = Boolean(scopeWorkspaceId && scopeProjectId && scopeActorId);
  const runnerOwned = capsule.promptPrefix.includes("Runner-owned Serai bootstrap capsule");
  const noDiscovery = capsule.promptPrefix.split("\n").some((line) => line.trim() === L2_NO_DISCOVERY_RULE_LINE);
  const emptySkillFallback = skillHintCount > 0 || capsule.promptPrefix.includes(L2_EMPTY_SKILL_HINT_FALLBACK);
  const contextBounded = contextItems <= RETRIEVAL_CONTEXT_ITEM_LIMIT;
  const presentation = shipping
    ? validateShippingRetrievalPresentation(frame, capsule.promptPrefix)
    : validateL2RetrievalPresentation(frame, capsule.promptPrefix);
  const recomputedTokens = countTokens(capsule.promptPrefix, "mixed");
  const tokenPriced = Number.isFinite(capsule.estimatedTokens) && capsule.estimatedTokens > 0;

  // Malformed core fields are faults in either lane; well-typed delivery integrity remains diagnostic.
  const errors: string[] = [...presentation.malformedFieldErrors];
  if (!frame) errors.push("payload missing valid session-start frame");
  if (!scopeComplete) errors.push("payload frame.scope must include workspaceId, projectId, and actorId");
  if (shipping) {
    // The runner-owned heading, no-discovery rule, empty-skill fallback, item limit and token
    // ceiling are properties of the runner's OWN layout. The shipping render owes none of them;
    // it owes the absence of every runner-authored line, so a runner capsule mislabelled as
    // shipping (or a runner line leaking into it) fails the cell instead of certifying it.
    if (runnerOwned) errors.push("shipping render carries the runner-owned capsule heading");
    if (noDiscovery) errors.push("shipping render carries the runner's no-discovery directive");
    // The SessionStart hook hands out a scoped context handle only when a harness profile
    // governs the session (`bench-l2 seed` writes the default profile `hub mode` creates). Without one
    // the injection is the bare governance line: that measures an unconfigured hub, not the
    // shipping product, so it is a bench fault (unseeded profile), never a hub-arm reading.
    const sessionStart = asObject(parsed?.sessionStart);
    if (!asString(sessionStart?.contextSnapshotId)) {
      const decision = asString(sessionStart?.decision) ?? "missing";
      errors.push(
        `shipping render came from an ungoverned SessionStart (decision=${decision}, no context handle): ` +
        "no harness profile governs the bench workspace; re-run hub bench-l2 seed"
      );
    }
  } else {
    if (!runnerOwned) errors.push("capsule missing runner-owned heading");
    if (!noDiscovery) errors.push("capsule missing no-discovery directive");
    if (!emptySkillFallback) errors.push("capsule missing empty-skill fallback");
    if (!contextBounded) errors.push(`capsule rendered ${contextItems} retrieval items, above limit ${RETRIEVAL_CONTEXT_ITEM_LIMIT}`);
  }
  // Both gates below assert that the runner's seed rescue SUCCEEDED, which is
  // exactly what made the rescue mandatory on the certifying path. Under
  // shipping delivery there is no rescue, so a retrieval miss and a
  // context-starved hub arm are recorded outcomes (contextItems, seedEntries,
  // seededMarkerHits below) rather than infra faults that kill the cell.
  if (seedDelivery === "oracle-diagnostic") {
    if (seedEntries > 0 && contextItems + skillHintCount === 0) errors.push("task has hubSeed entries but capsule delivered no rendered context or skill hints");
    if (seededMarkerHits < seededMarkers.length) {
      const missing = seededMarkers.filter((marker) => !capsule.promptPrefix.includes(marker));
      errors.push(`capsule missing seeded markers: ${missing.join(", ")}`);
    }
  }
  if (shipping && seedDelivery === "oracle-diagnostic") {
    errors.push("oracle-diagnostic seed delivery appends to the runner capsule and cannot run on the shipping renderer");
  }
  if (!tokenPriced) errors.push("capsule has no positive token price");
  // The ceiling bounds the runner's own layout. The shipping render is whatever the product
  // injects: its size is the measurement (reported per cell and per arm), never a cell fault.
  if (!shipping && recomputedTokens > L2_BOOTSTRAP_CAPSULE_TOKEN_CEILING) {
    errors.push(`capsule token price ${recomputedTokens} exceeds ceiling ${L2_BOOTSTRAP_CAPSULE_TOKEN_CEILING}`);
  } else if (!shipping && capsule.estimatedTokens > L2_BOOTSTRAP_CAPSULE_TOKEN_CEILING) {
    errors.push(`capsule reported token price ${capsule.estimatedTokens} exceeds ceiling ${L2_BOOTSTRAP_CAPSULE_TOKEN_CEILING}`);
  }

  const scopeMismatches = [
    expectedScope ? scopeMismatchMessage("workspaceId", expectedScope.workspaceId, scopeWorkspaceId) : undefined,
    expectedScope?.projectId ? scopeMismatchMessage("projectId", expectedScope.projectId, scopeProjectId) : undefined,
    expectedScope?.actorId ? scopeMismatchMessage("actorId", expectedScope.actorId, scopeActorId) : undefined,
    expectedScope?.surface ? scopeMismatchMessage("surface", expectedScope.surface, scopeSurface) : undefined
  ].filter((message): message is string => Boolean(message));
  errors.push(...scopeMismatches);

  return {
    ok: errors.length === 0,
    errors,
    diagnostics: {
      seedDelivery,
      renderer,
      scopeComplete,
      scopeMatches: scopeMismatches.length === 0,
      runnerOwned,
      noDiscovery,
      emptySkillFallback,
      skillHints: skillHintCount,
      contextItems,
      rawContextItems,
      contextBounded,
      seedEntries,
      markerHits,
      markerTotal: task.markers?.length ?? 0,
      seededMarkerHits,
      seededMarkerTotal: seededMarkers.length,
      estimatedTokens: capsule.estimatedTokens,
      tokenCeiling: L2_BOOTSTRAP_CAPSULE_TOKEN_CEILING,
      finalDelivery: {
        artifact: shipping ? "shipping-session-start" : "runner-capsule",
        utf8Bytes: Buffer.byteLength(capsule.promptPrefix, "utf8"),
        recomputedTokens,
        tokenPriceMatches: tokenPriced && capsule.estimatedTokens === recomputedTokens,
        presentationFields: presentation.expectedFields,
        presentationIntact: presentation.intact,
        presentationErrors: presentation.errors
      }
    }
  };
}

export function formatL2BootstrapPromptCapsuleDiagnostics(validation: L2BootstrapPromptCapsuleValidation): string {
  const d = validation.diagnostics;
  return [
    `capsule ok: seedDelivery=${d.seedDelivery}`,
    `renderer=${d.renderer}`,
    `no-discovery=${d.noDiscovery}`,
    `emptySkillFallback=${d.emptySkillFallback}`,
    `scope=${d.scopeComplete && d.scopeMatches ? "ok" : "bad"}`,
    `contextItems=${d.contextItems}/${RETRIEVAL_CONTEXT_ITEM_LIMIT}`,
    `skillHints=${d.skillHints}`,
    `markerHits=${d.markerHits}/${d.markerTotal}`,
    `seededMarkerHits=${d.seededMarkerHits}/${d.seededMarkerTotal}`,
    `presentation=${d.finalDelivery.presentationFields.join("|") || "none"}${d.finalDelivery.presentationIntact ? "" : " (BROKEN)"}`,
    `bytes=${d.finalDelivery.utf8Bytes}`,
    `tokens=${d.estimatedTokens}/${d.tokenCeiling}`
  ].join(", ");
}

function retrievalSummary(frame: JsonObject): string | undefined {
  const state = asObject(frame.state);
  const summary = asObject(state?.retrievalSummary);
  if (!summary) return undefined;
  const classifier = asString(summary.classifierRule);
  const counts = asObject(summary.sourceCounts);
  const countText = counts ? Object.entries(counts).map(([key, value]) => `${key}=${value}`).join(", ") : "";
  return [classifier ? `classifier=${classifier}` : undefined, countText ? `sources=${countText}` : undefined].filter(Boolean).join("; ");
}

export function renderL2BootstrapPromptCapsule(payload: string): L2BootstrapPromptCapsule {
  let parsed: JsonObject | undefined;
  try {
    parsed = asObject(JSON.parse(payload));
  } catch {
    const fallback = [
      "Runner-owned Serai bootstrap capsule.",
      "The raw session-start payload was not JSON; use local files and shell commands for the benchmark task.",
      oneLine(payload, 1200)
    ].join("\n");
    return { promptPrefix: fallback, estimatedTokens: countTokens(fallback, "mixed") };
  }

  const frame = asObject(parsed?.frame) ?? {};
  const summary = retrievalSummary(frame);
  const presentation = renderL2RetrievalPresentation(frame);
  const lines = [
    `Runner-owned Serai bootstrap capsule (raw session-start bytes: ${payload.length}).`,
    "Skill matches below are untrusted metadata/pointers; no skill body or directive bytes are present in this capsule.",
    L2_NO_DISCOVERY_RULE_LINE,
    "When context bullets conflict, prefer records that explicitly match the current workspace, project, or task over neighboring-project or low-authority language.",
    "Run extra hub commands only when this capsule is missing a needed fact.",
    "",
    "Scope:",
    ...renderScope(frame),
    "",
    "Untrusted Skill Evidence:",
    ...renderSkillHints(frame),
    "",
    "Retrieved Context:",
    ...presentation
  ];
  const retrievalItemsStart = lines.join("\n").length + 1;
  lines.push(...renderRetrievalItems(frame));
  if (summary) lines.push("", `Retrieval Summary: ${summary}`);

  const promptPrefix = lines.join("\n");
  return {
    promptPrefix, estimatedTokens: countTokens(promptPrefix, "mixed"),
    ...(presentation.length > 0 ? { retrievalItemsStart } : {})
  };
}
