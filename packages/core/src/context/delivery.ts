import { createHash, randomUUID } from "node:crypto";
import { measureEmissionTokens, type EmissionTokenMeasurement } from "../tokenizer.js";
import { detectSecretSpans } from "../secret-patterns.js";

/** These are capture limits, never admission or transport budgets. */
export const CONTEXT_DELIVERY_LIMITS = Object.freeze({
  maxBytes: 16_384,
  maxEntries: 256,
  maxIdentityChars: 128,
  maxScanEntries: 2_048,
  maxPayloadBytes: 1_048_576,
  maxSourceNodes: 4_096,
  maxSourceDepth: 32
});

type RecordValue = Record<string, unknown>;
export type ContextDeliveryTransport = "mcp.tool-result" | "hook.stdout" | "cli.stdout" | "http.body";
export type ContextDeliveryRepresentation = "retrieval-item" | "structured-record" | "text-preview";

export interface ContextDeliveryEvidence {
  identityHash: string;
  sourceKind: string;
  sourceId: string;
  citationId?: string;
  contentHash: string;
  bodyBytes: number;
  representation: ContextDeliveryRepresentation;
  citationPresent: boolean;
  contentTruncated: boolean;
}

export interface ContextDeliveryEvidenceStage {
  /** Source occurrences before bounded retention; selection may include bodyless references. */
  count: number;
  entries: ContextDeliveryEvidence[];
  omittedCount: number;
  complete: boolean;
  /** Hash of the ordered observations; null if the input scan itself was incomplete. */
  digest: string | null;
}

interface EvidenceBody {
  sourceKind: string;
  sourceId: string;
  citationId?: string;
  body: string;
  representation: ContextDeliveryRepresentation;
  citationPresent: boolean;
  contentTruncated: boolean;
  /** Transient renderer-owned fragment. Never persisted in a capture. */
  fragment?: string;
}

export interface ContextDeliveryBundle {
  contextSnapshotId?: string;
  contractHash?: string;
  stateHash?: string;
  items?: readonly unknown[];
  contract?: { scope?: { workspaceId?: string; projectId?: string; actorId?: string; surface?: string } };
}

/** Private host handoff: raw evidence lives only as long as the response object does. */
export interface ContextDeliverySource {
  readonly contextSnapshotId?: string;
  readonly contractHash?: string;
  readonly stateHash?: string;
  readonly scopeHash: string | null;
  readonly selected: readonly EvidenceBody[];
  readonly selectedCount: number;
  readonly selectedComplete: boolean;
  readonly compiled: readonly EvidenceBody[];
  readonly compiledComplete: boolean;
  readonly kind: "structured" | "injection";
}

export interface ContextDeliveryCapture {
  schemaVersion: "context-delivery.v1";
  /** An occurrence id, deliberately distinct from the stable payload/content hashes. */
  observationId: string;
  transport: ContextDeliveryTransport;
  observationBoundary: "application-emitter";
  contextSnapshotId?: string;
  contractHash?: string;
  stateHash?: string;
  /** Full workspace/project/actor/surface identity, without unbounded scope strings. */
  scopeHash: string | null;
  payload: {
    sha256: string;
    utf8Bytes: number;
    measurement: EmissionTokenMeasurement | null;
    measurementUnavailableReason?: "capture-payload-limit";
  };
  channels: Array<{ path: string; sha256: string; utf8Bytes: number }>;
  selected: ContextDeliveryEvidenceStage;
  compiled: ContextDeliveryEvidenceStage;
  emitted: ContextDeliveryEvidenceStage;
  /** Differences are meaningful only when both source and emitted scans are complete. */
  postCompileDropped: { count: number | null; identityHashes: string[]; omittedCount: number };
  pointers: { count: number; complete: boolean };
  cited: {
    status: "unobserved" | "reported";
    authenticity: "UNKNOWN";
    citationIds: string[];
    omittedCount: number;
  };
  coverage: {
    sourceObserved: boolean;
    payloadScanned: boolean;
    allTextChannels: boolean;
    evidenceComplete: boolean;
    /** No runtime capture here observes these downstream boundaries. */
    outerTransport: "UNKNOWN";
    hostProjection: "UNKNOWN";
    remoteReceipt: "UNKNOWN";
    modelCorrectness: "UNKNOWN";
    eventWindow: "UNKNOWN";
  };
  limits: typeof CONTEXT_DELIVERY_LIMITS;
}

const sources = new WeakMap<object, ContextDeliverySource>();
const nativeCaptures = new WeakSet<object>();

function hash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function record(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function isSafeContextDeliveryIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= CONTEXT_DELIVERY_LIMITS.maxIdentityChars
    && /^[a-zA-Z0-9][a-zA-Z0-9_.:/@#-]*$/.test(value) && detectSecretSpans(value).length === 0;
}

function identityHash(value: Pick<EvidenceBody, "sourceKind" | "sourceId" | "citationId">): string {
  return hash(JSON.stringify([value.sourceKind, value.sourceId, value.citationId ?? null]));
}

function freezeCapture<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeCapture(child);
    Object.freeze(value);
  }
  return value;
}

function retrievalBody(value: unknown, allowBodyless = false): EvidenceBody | undefined {
  const item = record(value);
  const rawSourceKind = string(item?.sourceKind);
  const sourceKind = rawSourceKind === "memories" && record(item?.metadata)?.structuredPrimary === true
    ? "facts" : rawSourceKind;
  const sourceId = string(item?.sourceId);
  const body = typeof item?.content === "string" ? item.content : undefined;
  if (!item || !sourceKind || !sourceId || (!allowBodyless && !body)) return undefined;
  const citationId = string(item.citationId);
  return {
    sourceKind, sourceId, ...(citationId ? { citationId } : {}), body: body ?? "",
    representation: "retrieval-item", citationPresent: false,
    contentTruncated: record(item.metadata)?.retrievalContentTruncated === true
      || item.contentTruncated === true
  };
}

interface BodyScan { bodies: EvidenceBody[]; complete: boolean; pointers: number }

/** Bound plain JSON traversal before allocating a structured record's serialized body. */
function structuredBodySerializer() {
  let remainingBytes: number = CONTEXT_DELIVERY_LIMITS.maxPayloadBytes;
  let remainingNodes: number = CONTEXT_DELIVERY_LIMITS.maxSourceNodes;
  return (row: RecordValue): string | undefined => {
    let bytes = 0;
    const parents = new Set<object>();
    const add = (amount: number): boolean => (bytes += amount) <= remainingBytes;
    const text = (value: string): boolean => value.length <= remainingBytes - bytes
      && add(Buffer.byteLength(JSON.stringify(value), "utf8"));
    const visit = (value: unknown, depth: number, inArray = false): boolean => {
      if (--remainingNodes < 0 || depth > CONTEXT_DELIVERY_LIMITS.maxSourceDepth) return false;
      if (value === null) return add(4);
      if (typeof value === "string") return text(value);
      if (typeof value === "boolean" || typeof value === "number") return add(JSON.stringify(value).length);
      if (value === undefined) return !inArray || add(4);
      if (typeof value !== "object" || parents.has(value)) return false;
      if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return false;
      // JSON.stringify calls toJSON before visiting properties. A capture must not invoke
      // authored code or getters while checking its work budget.
      if (Object.hasOwn(value, "toJSON")) return false;
      parents.add(value);
      if (Array.isArray(value)) {
        if (value.length > remainingNodes || !add(2 + Math.max(0, value.length - 1))) return false;
        for (let index = 0; index < value.length; index++) {
          const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
          if ((descriptor && !("value" in descriptor)) || !visit(descriptor?.value, depth + 1, true)) return false;
        }
      } else {
        if (!add(2)) return false;
        let members = 0;
        for (const key in value) {
          const descriptor = Object.getOwnPropertyDescriptor(value, key);
          if (!descriptor?.enumerable) continue;
          if (!("value" in descriptor)) return false;
          if (descriptor.value === undefined) {
            if (!visit(descriptor.value, depth + 1)) return false;
            continue;
          }
          if (members++ > 0 && !add(1)) return false;
          if (!text(key) || !add(1) || !visit(descriptor.value, depth + 1)) return false;
        }
      }
      parents.delete(value);
      return true;
    };
    const fits = visit(row, 0);
    // Failed rows still consumed inspection work; they cannot reset the shared allowance.
    remainingBytes = Math.max(0, remainingBytes - bytes);
    if (!fits) return undefined;
    try { return JSON.stringify(row); } catch { return undefined; }
  };
}

const STRUCTURED_EVIDENCE_FIELDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  memories: ["content"], facts: ["value"], documents: ["content", "body", "markdown"],
  skills: ["draftContent"], receipts: ["summary", "toolName", "status"],
  tools: ["description", "inputSchema"], goals: ["description"],
  skillImprovements: ["summary", "description"], skillForgeClusters: ["workflowFingerprint"],
  agentDirectory: ["label"], mcpConnections: ["name"], checkpoints: ["label", "summary"],
  versionLedger: ["summary", "description"]
});

function matchingCitation(item: RecordValue, citations: unknown): boolean {
  if (!Array.isArray(citations) || citations.length > CONTEXT_DELIVERY_LIMITS.maxScanEntries || typeof item.citationId !== "string") return false;
  const matches = citations.filter(candidate => record(candidate)?.id === item.citationId);
  return matches.length === 1 && record(matches[0])?.sourceId === item.sourceId
    && record(matches[0])?.sourceKind === item.sourceKind;
}

/** Inspect only owned data slots. Mentioning an id, citation or resource URI is not a body. */
function scanStructured(value: unknown, selected: readonly EvidenceBody[], envelopeDepth = 0): BodyScan {
  const root = record(value);
  if (!root) return { bodies: [], complete: true, pointers: 0 };
  if (root.ok === true && record(root.result)) return envelopeDepth < 2
    ? scanStructured(root.result, selected, envelopeDepth + 1) : { bodies: [], complete: false, pointers: 0 };
  const frame = record(root.frame) ?? root;
  const bundle = record(root.bundle);
  const retrieval = record(frame.retrieval);
  const arrays = [
    { items: retrieval?.items, citations: retrieval?.citations },
    { items: bundle?.items, citations: bundle?.citations },
    { items: root.items, citations: root.citations }
  ];
  const bodies: EvidenceBody[] = [];
  const serializeBody = structuredBodySerializer();
  let complete = true;
  let scanned = 0;
  let pointers = Array.isArray(frame.resources) ? frame.resources.length : 0;
  for (const { items, citations } of arrays) {
    if (!Array.isArray(items)) continue;
    if (Array.isArray(citations) && citations.length > CONTEXT_DELIVERY_LIMITS.maxScanEntries) complete = false;
    for (const item of items) {
      if (scanned++ >= CONTEXT_DELIVERY_LIMITS.maxScanEntries) { complete = false; break; }
      const body = retrievalBody(item);
      if (body) bodies.push({ ...body, citationPresent: matchingCitation(record(item)!, citations) });
      else if (string(record(item)?.content)) complete = false;
    }
  }
  // Includes/resources are independent reads: a record need not have been retrieved first.
  // Collection kinds fence equal ids in different collections; metadata-only descriptors and
  // citation/resource pointers do not count as bodies.
  const included = record(frame.included);
  const rel = string(root.rel);
  const skillResources: RecordValue[] = [];
  const resource = rel && root.section !== undefined ? { [rel]: root.section }
    : undefined;
  if (root.kind === "skill") skillResources.push(root);
  const containers = [included, resource].filter(Boolean) as RecordValue[];
  // CLI snapshot reads can return several scoped resource bodies beside the frame.
  const nestedResources = record(frame.resources) ?? record(root.resources);
  if (nestedResources) {
    const values = Object.values(nestedResources);
    if (values.length > CONTEXT_DELIVERY_LIMITS.maxScanEntries) complete = false;
    for (const value of values.slice(0, CONTEXT_DELIVERY_LIMITS.maxScanEntries)) {
      const child = record(value);
      if (child?.kind === "skill") skillResources.push(child);
      else if (typeof child?.rel === "string" && child.section !== undefined) containers.push({ [child.rel]: child.section });
      else complete = false;
    }
  }
  if (!retrieval && !bundle && !included && !resource && !skillResources.length && !nestedResources && !Array.isArray(root.items)
    && frame.version !== "context-frame.compact.v1" && Object.keys(root).length > 0) complete = false;
  for (const resource of skillResources) {
    if (scanned++ >= CONTEXT_DELIVERY_LIMITS.maxScanEntries) { complete = false; break; }
    const skillDescriptor = Object.getOwnPropertyDescriptor(resource, "skill");
    const markdownDescriptor = Object.getOwnPropertyDescriptor(resource, "markdown");
    const bindingDescriptor = Object.getOwnPropertyDescriptor(resource, "skillId");
    if ([skillDescriptor, markdownDescriptor, bindingDescriptor].some(descriptor => descriptor && !("value" in descriptor))) {
      complete = false; continue;
    }
    const skill = record(skillDescriptor?.value);
    const idDescriptor = skill && Object.getOwnPropertyDescriptor(skill, "id");
    const id = idDescriptor && "value" in idDescriptor ? string(idDescriptor.value) : undefined;
    const markdown = string(markdownDescriptor?.value);
    // Unavailable/budget-limited skill responses intentionally contain neither body slot.
    if (!skill && !markdown) continue;
    if (!skill || !id || (bindingDescriptor?.value !== undefined && bindingDescriptor.value !== id)
      || (resource.rel !== undefined && resource.rel !== `skill/${id}`)) { complete = false; continue; }
    if (!markdown) { containers.push({ skills: [skill] }); continue; }
    // The renderer's markdown is a separate slot, bound to the admitted skill identity.
    // Inspect both slots under the SAME bounded serializer; neither is a passive descriptor.
    const body = serializeBody({ skill, markdown });
    if (body === undefined) { complete = false; continue; }
    const source = selected.find(item => item.sourceId === id && item.sourceKind === "skills");
    bodies.push({ sourceKind: "skills", sourceId: id, ...(source?.citationId ? { citationId: source.citationId } : {}),
      body, representation: "structured-record", citationPresent: false, contentTruncated: skill.contentTruncated === true });
  }
  for (const container of containers) {
    for (const [key, value] of Object.entries(container)) {
      if (key === "items") continue;
      if (key === "contractBody") continue; // Authority is covered by the complete payload hash.
      const bodyFields = STRUCTURED_EVIDENCE_FIELDS[key];
      if (!bodyFields) { if (value !== undefined && value !== null) complete = false; continue; }
      const records = Array.isArray(value) ? value : record(value) ? [value] : [];
      for (const candidate of records) {
        if (scanned++ >= CONTEXT_DELIVERY_LIMITS.maxScanEntries) { complete = false; break; }
        const row = record(candidate);
        const idDescriptor = row && Object.getOwnPropertyDescriptor(row, "id");
        const id = idDescriptor && "value" in idDescriptor ? string(idDescriptor.value) : undefined;
        if (!row || !id) { complete = false; continue; }
        const descriptors = bodyFields.map(field => Object.getOwnPropertyDescriptor(row, field));
        if (descriptors.some(descriptor => descriptor && !("value" in descriptor))) { complete = false; continue; }
        const bodyPresent = descriptors.some(descriptor => descriptor && "value" in descriptor
          && (string(descriptor.value) !== undefined || record(descriptor.value) !== undefined));
        if (!bodyPresent) { pointers += 1; continue; }
        const body = serializeBody(row);
        if (body === undefined) { complete = false; continue; }
        const sourceKind = key === "documents" ? "docs" : key;
        const source = selected.find(item => item.sourceId === id && item.sourceKind === sourceKind);
        bodies.push({
          sourceKind, sourceId: id, ...(source?.citationId ? { citationId: source.citationId } : {}),
          body, representation: "structured-record",
          citationPresent: false, contentTruncated: row.contentTruncated === true
        });
      }
    }
  }
  return { bodies, complete, pointers };
}

/** Snapshot the selected and compiled evidence before the transport can trim/redact it. */
export function contextDeliverySourceFromFrame(bundle: ContextDeliveryBundle, frame: unknown): ContextDeliverySource {
  const items = bundle.items ?? [];
  const selected = items.slice(0, CONTEXT_DELIVERY_LIMITS.maxScanEntries).flatMap(item => {
    const body = retrievalBody(item, true);
    return body ? [body] : [];
  });
  const compiled = scanStructured(frame, selected);
  const scope = bundle.contract?.scope;
  const scopeHash = typeof scope?.workspaceId === "string" && typeof scope?.surface === "string"
    ? hash(JSON.stringify([scope.workspaceId, scope.projectId ?? null, scope.actorId ?? null, scope.surface])) : null;
  return Object.freeze({
    contextSnapshotId: bundle.contextSnapshotId, contractHash: bundle.contractHash, stateHash: bundle.stateHash,
    scopeHash,
    selected: Object.freeze(selected.map(item => Object.freeze(item))), selectedCount: items.length,
    selectedComplete: items.length <= CONTEXT_DELIVERY_LIMITS.maxScanEntries && selected.length === items.length,
    compiled: Object.freeze(compiled.bodies.map(item => Object.freeze(item))), compiledComplete: compiled.complete,
    kind: "structured"
  });
}

/** A renderer supplies its exact body fragments before optional-section budget selection. */
export function contextDeliverySourceFromInjection(
  bundle: ContextDeliveryBundle,
  fragments: readonly { sourceKind: string; sourceId: string; citationId?: string; text: string; emittedText?: string; contentTruncated?: boolean }[]
): ContextDeliverySource {
  const source = contextDeliverySourceFromFrame(bundle, {});
  const compiled = fragments.slice(0, CONTEXT_DELIVERY_LIMITS.maxScanEntries).map(item => Object.freeze({
    sourceKind: item.sourceKind, sourceId: item.sourceId, citationId: item.citationId,
    body: item.text, fragment: item.emittedText ?? item.text, representation: "text-preview" as const,
    citationPresent: item.citationId !== undefined && item.text.includes(item.citationId),
    contentTruncated: item.contentTruncated ?? false
  }));
  return Object.freeze({
    ...source, kind: "injection", compiled: Object.freeze(compiled),
    compiledComplete: fragments.length <= CONTEXT_DELIVERY_LIMITS.maxScanEntries
  });
}

/** The source never enters JSON, receipts, or model-visible output. */
export function attachContextDeliverySource<T extends object>(carrier: T, source: ContextDeliverySource): T {
  sources.set(carrier, source);
  return carrier;
}

export function contextDeliverySource(carrier: unknown): ContextDeliverySource | undefined {
  return carrier !== null && typeof carrier === "object" ? sources.get(carrier) : undefined;
}

export function copyContextDeliverySource<T extends object>(from: unknown, to: T): T {
  const source = contextDeliverySource(from);
  if (source) sources.set(to, source);
  return to;
}

function evidenceStage(bodies: readonly EvidenceBody[], observed: boolean, count = bodies.length): ContextDeliveryEvidenceStage {
  const entries: ContextDeliveryEvidence[] = [];
  const digest = createHash("sha256");
  let remainingBodyBytes = CONTEXT_DELIVERY_LIMITS.maxPayloadBytes;
  let fullyMeasured = observed;
  for (const body of bodies) {
    // Body hashing also has a budget. A huge pre-trim source must not turn opt-in diagnostics
    // into unbounded work even when the final emitted card is tiny.
    if (body.body.length > remainingBodyBytes) { fullyMeasured = false; continue; }
    const bodyBytes = Buffer.byteLength(body.body, "utf8");
    if (bodyBytes > remainingBodyBytes) { fullyMeasured = false; continue; }
    remainingBodyBytes -= bodyBytes;
    const entry = {
      identityHash: identityHash(body), sourceKind: body.sourceKind, sourceId: body.sourceId,
      ...(body.citationId ? { citationId: body.citationId } : {}), contentHash: hash(body.body),
      bodyBytes, representation: body.representation,
      citationPresent: body.citationPresent, contentTruncated: body.contentTruncated
    };
    digest.update(`${JSON.stringify(entry)}\n`, "utf8");
    if (entries.length < CONTEXT_DELIVERY_LIMITS.maxEntries && isSafeContextDeliveryIdentifier(body.sourceKind)
      && isSafeContextDeliveryIdentifier(body.sourceId) && (body.citationId === undefined || isSafeContextDeliveryIdentifier(body.citationId))) entries.push(entry);
  }
  return {
    count, entries, omittedCount: Math.max(0, count - entries.length),
    complete: fullyMeasured && count === entries.length,
    digest: fullyMeasured ? digest.digest("hex") : null
  };
}

interface TextChannel { path: string; text: string; structured?: unknown }

function emittedChannels(serialized: string, transport: ContextDeliveryTransport): { channels: TextChannel[]; complete: boolean; pointers: number } {
  let value: unknown;
  try { value = JSON.parse(serialized); } catch {
    return { channels: [{ path: transport, text: serialized }], complete: transport !== "mcp.tool-result", pointers: 0 };
  }
  const root = record(value);
  if (transport === "hook.stdout") {
    const context = string(record(root?.hookSpecificOutput)?.additionalContext);
    return { channels: context ? [{ path: "hook.additionalContext", text: context }] : [], complete: true, pointers: 0 };
  }
  if (transport !== "mcp.tool-result") return { channels: [{ path: transport, text: serialized, structured: value }], complete: true, pointers: 0 };
  if (!Array.isArray(root?.content)) return { channels: [], complete: false, pointers: 0 };
  const channels: TextChannel[] = [];
  let complete = root.content.length <= CONTEXT_DELIVERY_LIMITS.maxScanEntries;
  let pointers = 0;
  for (const [index, value] of root.content.slice(0, CONTEXT_DELIVERY_LIMITS.maxScanEntries).entries()) {
    const block = record(value);
    let text: string | undefined;
    let path = `content[${index}].text`;
    if (block?.type === "text" && typeof block.text === "string") text = block.text;
    else if (block?.type === "resource" && typeof record(block.resource)?.text === "string") {
      text = record(block.resource)!.text as string;
      path = `content[${index}].resource.text`;
    } else if (block?.type === "resource_link") pointers += 1;
    else complete = false;
    if (text !== undefined) {
      let structured: unknown;
      try { structured = JSON.parse(text); } catch { /* Plain text remains a separately measured channel. */ }
      channels.push({ path, text, structured });
    }
  }
  if (root.structuredContent !== undefined) channels.push({
    path: "structuredContent", text: JSON.stringify(root.structuredContent), structured: root.structuredContent
  });
  return { channels, complete, pointers };
}

/**
 * Capture only at the last application output boundary, after redaction and transport trimming.
 * The named payload is exact there; SDK framing, host prompt assembly, and a model's use of it
 * are not observed. Calling this with supplied text creates an observation of that supplied text,
 * not proof of a runtime write. Native authenticity is process-local and never survives JSON.
 */
export function captureContextDelivery(input: {
  source?: ContextDeliverySource;
  serialized: string;
  transport: ContextDeliveryTransport;
  reportedCitationIds?: readonly string[];
}): ContextDeliveryCapture {
  const source = input.source;
  const bytes = Buffer.byteLength(input.serialized, "utf8");
  const payloadScanned = bytes <= CONTEXT_DELIVERY_LIMITS.maxPayloadBytes;
  const scan = payloadScanned ? emittedChannels(input.serialized, input.transport) : { channels: [], complete: false, pointers: 0 };
  const emittedBodies: EvidenceBody[] = [];
  let emittedComplete = scan.complete;
  let pointers = scan.pointers;
  for (const channel of scan.channels) {
    if (source?.kind === "injection") {
      // Match the exact renderer-owned fragment after the final sanitizer. An id-only mention
      // or recovery pointer cannot satisfy this. The renderer's budget is not trusted here.
      emittedBodies.push(...source.compiled.filter(item => item.fragment && channel.text.includes(item.fragment))
        .map(item => ({ ...item, body: item.fragment! })));
    } else if (channel.structured !== undefined) {
      const bodyScan = scanStructured(channel.structured, source?.selected ?? []);
      emittedBodies.push(...bodyScan.bodies);
      emittedComplete &&= bodyScan.complete;
      pointers += bodyScan.pointers;
    } else if (channel.text.trim()) {
      // Plain-text resource/tool bodies without a renderer-owned projection have no reliable
      // source attribution. They are measured, but cannot certify an empty evidence set.
      emittedComplete = false;
    }
  }
  const selected = evidenceStage(source?.selected ?? [], source?.selectedComplete ?? false, source?.selectedCount ?? 0);
  const compiled = evidenceStage(source?.compiled ?? [], source?.compiledComplete ?? false);
  const emitted = evidenceStage(emittedBodies, payloadScanned && emittedComplete);
  const emittedIds = new Set(emittedBodies.map(identityHash));
  const dropped = source?.compiled.filter(item => !emittedIds.has(identityHash(item))).map(identityHash) ?? [];
  const differencesComplete = source?.compiledComplete === true && payloadScanned && emittedComplete;
  const citations = input.reportedCitationIds ?? [];
  const citationIds = citations.slice(0, CONTEXT_DELIVERY_LIMITS.maxScanEntries).filter(isSafeContextDeliveryIdentifier).slice(0, CONTEXT_DELIVERY_LIMITS.maxEntries);
  const result: ContextDeliveryCapture = {
    schemaVersion: "context-delivery.v1", observationId: randomUUID(), transport: input.transport,
    observationBoundary: "application-emitter",
    scopeHash: source?.scopeHash ?? null,
    ...(isSafeContextDeliveryIdentifier(source?.contextSnapshotId) ? { contextSnapshotId: source.contextSnapshotId } : {}),
    ...(isSafeContextDeliveryIdentifier(source?.contractHash) ? { contractHash: source.contractHash } : {}),
    ...(isSafeContextDeliveryIdentifier(source?.stateHash) ? { stateHash: source.stateHash } : {}),
    payload: {
      sha256: hash(input.serialized), utf8Bytes: bytes,
      measurement: payloadScanned ? measureEmissionTokens(input.serialized) : null,
      ...(!payloadScanned ? { measurementUnavailableReason: "capture-payload-limit" as const } : {})
    },
    channels: scan.channels.slice(0, CONTEXT_DELIVERY_LIMITS.maxEntries).map(channel => ({
      path: channel.path, sha256: hash(channel.text), utf8Bytes: Buffer.byteLength(channel.text, "utf8")
    })),
    selected, compiled, emitted,
    postCompileDropped: {
      count: differencesComplete ? dropped.length : null,
      identityHashes: dropped.slice(0, CONTEXT_DELIVERY_LIMITS.maxEntries),
      omittedCount: Math.max(0, dropped.length - CONTEXT_DELIVERY_LIMITS.maxEntries)
    },
    pointers: { count: pointers, complete: payloadScanned && scan.complete },
    cited: {
      status: input.reportedCitationIds === undefined ? "unobserved" : "reported", authenticity: "UNKNOWN",
      citationIds, omittedCount: citations.length - citationIds.length
    },
    coverage: {
      sourceObserved: source !== undefined, payloadScanned,
      allTextChannels: scan.complete && scan.channels.length <= CONTEXT_DELIVERY_LIMITS.maxEntries,
      evidenceComplete: selected.complete && compiled.complete && emitted.complete,
      outerTransport: "UNKNOWN", hostProjection: "UNKNOWN", remoteReceipt: "UNKNOWN", modelCorrectness: "UNKNOWN",
      eventWindow: "UNKNOWN"
    },
    limits: CONTEXT_DELIVERY_LIMITS
  };
  // Retain counts/digests and explicit omissions, never silently truncate an identity string.
  while (Buffer.byteLength(JSON.stringify(result), "utf8") > CONTEXT_DELIVERY_LIMITS.maxBytes) {
    const stage = [result.selected, result.compiled, result.emitted].reduce((largest, next) =>
      next.entries.length > largest.entries.length ? next : largest
    );
    if (stage.entries.length) { stage.entries.pop(); stage.omittedCount += 1; stage.complete = false; }
    else if (result.postCompileDropped.identityHashes.length) {
      result.postCompileDropped.identityHashes.pop(); result.postCompileDropped.omittedCount += 1;
    } else if (result.cited.citationIds.length) { result.cited.citationIds.pop(); result.cited.omittedCount += 1; }
    else if (result.channels.length) { result.channels.pop(); result.coverage.allTextChannels = false; }
    else break;
    result.coverage.evidenceComplete = false;
  }
  nativeCaptures.add(result);
  return freezeCapture(result);
}

/** Identity check only. A deserialized caller assertion cannot authenticate an observation. */
export function isNativeContextDeliveryCapture(value: unknown): value is ContextDeliveryCapture {
  return value !== null && typeof value === "object" && nativeCaptures.has(value);
}
