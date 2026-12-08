import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { isResourceInScope } from "./context/scope.js";
import { redactSecretsForEmbedding } from "./encryption.js";
import { matchesGlob } from "./glob-match.js";
import { sha256 } from "./receipt.js";
import { countModelTokens, countTokens } from "./tokenizer.js";
import type { ContextSource, DocumentRecord, DocumentRevision, HubDataset, UUID } from "./types.js";

export const CONTEXT_RULE_INJECTION_METADATA_KEY = "contextRuleInjection";
export const CONTEXT_RULE_INJECTION_VERSION = "context-rule-injection.v1";

const DEFAULT_CONTEXT_RULE_TOKEN_CAP = 500;
const DEFAULT_MAX_CONTEXT_RULES = 4;

const SOURCE_PRIORITIES: Record<string, number> = {
  "serai-project-rules": 0,
  "agent-instructions": 10,
  "context-source-rules": 20,
  "source-metadata": 30,
  "document-metadata": 40,
  "global-rules": 80
};

export interface ContextRuleMatch {
  documentId: UUID;
  contextSourceId?: UUID;
  scope: "global" | "project";
  title: string;
  path: string;
  sourceKind: string;
  matchReason: string;
  priority: number;
  content: string;
}

export interface ContextRuleInjectionTelemetry {
  version: typeof CONTEXT_RULE_INJECTION_VERSION;
  cacheKey: string;
  sourceSignature: string;
  candidateCount: number;
  selectedCount: number;
  pathHints: string[];
  rules: Array<Pick<ContextRuleMatch, "documentId" | "contextSourceId" | "scope" | "title" | "path" | "sourceKind" | "matchReason" | "priority">>;
}

export interface ContextRuleInjectionBlock {
  text: string;
  telemetry: ContextRuleInjectionTelemetry;
}

interface ContextRuleSpec {
  enabled: boolean;
  alwaysApply: boolean;
  globs: string[];
  priority?: number;
  sourceKind: string;
}

interface ContextRuleCandidate {
  document: DocumentRecord;
  revision: DocumentRevision;
  source?: ContextSource;
  spec: ContextRuleSpec;
}

export interface ContextRuleSelectionInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  task?: string;
  taskHint?: string;
  pathHints?: string[];
  maxRules?: number;
  tokenCap?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function stringList(value: unknown): string[] {
  if (typeof value === "string" && value.trim()) return [value.trim()];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
}

function booleanField(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function numberField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizePath(value: string): string {
  const raw = value.trim().replaceAll("\\", "/").replace(/\/+/g, "/");
  const absolute = raw.startsWith("/");
  const out: string[] = [];
  for (const segment of raw.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      const previous = out[out.length - 1];
      if (previous && previous !== "..") out.pop();
      else if (!absolute) out.push("..");
      continue;
    }
    out.push(segment);
  }
  const joined = out.join("/");
  return absolute ? (joined ? `/${joined}` : "/") : joined;
}

function toPathCandidates(value: string): string[] {
  const normalized = normalizePath(value);
  const stripped = normalized.replace(/^\/+/, "");
  return [...new Set([normalized, stripped, basename(stripped)])].filter(Boolean);
}

function globMatches(pattern: string, pathHint: string): boolean {
  const normalizedPattern = normalizePath(pattern);
  const normalizedHint = normalizePath(pathHint);
  if (!normalizedPattern || !normalizedHint) return false;
  if (normalizedPattern === "*" || normalizedPattern === "**") return true;
  if (normalizedPattern.endsWith("/**")) {
    const base = normalizedPattern.slice(0, -3);
    if (normalizedHint === base || normalizedHint.startsWith(`${base}/`)) return true;
  }
  // Keep the rule adapter's legacy single-line globstar semantics for prompt path hints.
  return toPathCandidates(normalizedHint).some((candidate) => matchesGlob(normalizedPattern, candidate, false));
}

function matchRule(spec: ContextRuleSpec, pathHints: string[]): string | undefined {
  if (spec.alwaysApply) return "alwaysApply";
  if (spec.globs.length === 0 || pathHints.length === 0) return undefined;
  const positives = spec.globs.filter((pattern) => !pattern.startsWith("!"));
  const negatives = spec.globs.filter((pattern) => pattern.startsWith("!")).map((pattern) => pattern.slice(1));
  for (const pattern of positives) {
    const matched = pathHints.find((hint) => globMatches(pattern, hint));
    if (!matched) continue;
    if (negatives.some((negative) => globMatches(negative, matched))) return undefined;
    return `glob: ${pattern}`;
  }
  return undefined;
}

function metadataRuleSpec(metadata: Record<string, unknown> | undefined, fallbackSourceKind: string): Partial<ContextRuleSpec> | undefined {
  if (!metadata) return undefined;
  const raw = metadata.contextRule ?? metadata.contextRules ?? metadata.seraiContextRule;
  if (raw === false) return { enabled: false };
  const record = raw === true ? {} : isRecord(raw) ? raw : undefined;
  if (raw === undefined && !metadata.ruleGlobs && !metadata.rulePaths && !metadata.applyTo && metadata.alwaysApply !== true) return undefined;
  const source = record ?? metadata;
  const globs = [
    ...stringList(source.globs),
    ...stringList(source.paths),
    ...stringList(source.applyTo),
    ...stringList(source.ruleGlobs),
    ...stringList(source.rulePaths)
  ];
  const explicitAlwaysApply = booleanField(source.alwaysApply);
  return {
    enabled: true,
    alwaysApply: explicitAlwaysApply ?? globs.length === 0,
    globs: [...new Set(globs.map(normalizePath).filter(Boolean))],
    priority: numberField(source.priority) ?? numberField(source.sourcePriority) ?? numberField(source.rulePriority),
    sourceKind: typeof source.sourceKind === "string" && source.sourceKind.trim() ? source.sourceKind.trim() : fallbackSourceKind
  };
}

function conventionRuleSpec(document: DocumentRecord): Partial<ContextRuleSpec> | undefined {
  const path = normalizePath(document.path);
  if (path === "AGENTS.md" || path.endsWith("/AGENTS.md")) {
    return { enabled: true, alwaysApply: true, globs: [], sourceKind: "agent-instructions" };
  }
  if (path.includes(".serai/rules/")) {
    return { enabled: true, alwaysApply: true, globs: [], sourceKind: "serai-project-rules" };
  }
  return undefined;
}

function mergeSpecs(sourceSpec: Partial<ContextRuleSpec> | undefined, documentSpec: Partial<ContextRuleSpec> | undefined): ContextRuleSpec | undefined {
  const convention = documentSpec;
  const enabled = documentSpec?.enabled ?? sourceSpec?.enabled;
  if (!enabled) return undefined;
  const globs = [...new Set([...(sourceSpec?.globs ?? []), ...(documentSpec?.globs ?? [])])];
  const alwaysApply = documentSpec?.alwaysApply ?? sourceSpec?.alwaysApply ?? globs.length === 0;
  return {
    enabled: true,
    alwaysApply,
    globs,
    priority: documentSpec?.priority ?? sourceSpec?.priority,
    sourceKind: convention?.sourceKind ?? sourceSpec?.sourceKind ?? "context-source-rules"
  };
}

function uriParts(value: string): { scheme?: string; authority?: string; path: string } | undefined {
  try {
    const parsed = new URL(value);
    if (parsed.protocol === "file:") return { scheme: "file", path: normalizePath(fileURLToPath(parsed)) };
    return { scheme: parsed.protocol.replace(/:$/, ""), authority: parsed.host, path: normalizePath(parsed.pathname) };
  } catch {
    return { path: normalizePath(value) };
  }
}

function pathContains(root: string, target: string): boolean {
  const normalizedRoot = normalizePath(root).replace(/\/$/, "");
  const normalizedTarget = normalizePath(target);
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(`${normalizedRoot}/`);
}

function uriContains(rootUri: string, sourceUri: string): boolean {
  const root = uriParts(rootUri);
  const source = uriParts(sourceUri);
  if (!root || !source) return false;
  if (root.scheme !== source.scheme || root.authority !== source.authority) return false;
  return pathContains(root.path, source.path);
}

function metadataString(metadata: Record<string, unknown> | undefined, ...keys: string[]): string | undefined {
  if (!metadata) return undefined;
  for (const key of keys) {
    const value = metadata[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function sourceBoundaryAllows(document: DocumentRecord, source?: ContextSource): boolean {
  if (!source) return true;
  if (!uriContains(source.rootUri, document.sourceUri)) return false;
  const rootRealPath = metadataString(source.metadata, "realPath", "rootRealPath", "sourceRootRealPath");
  const documentRealPath = metadataString(document.metadata, "realPath", "sourceRealPath", "documentRealPath");
  if (rootRealPath && documentRealPath && !pathContains(rootRealPath, documentRealPath)) return false;
  return true;
}

function candidateRules(input: ContextRuleSelectionInput): ContextRuleCandidate[] {
  const sourceById = new Map<UUID, ContextSource>();
  for (const source of input.dataset.contextSources) {
    // Preserve Array.find's first-match behavior if malformed hydrated data repeats an id.
    if (!sourceById.has(source.id)) sourceById.set(source.id, source);
  }
  const revisionByDocumentAndId = new Map<UUID, Map<UUID, DocumentRevision>>();
  const latestRevisionByDocument = new Map<UUID, DocumentRevision>();
  for (const revision of input.dataset.documentRevisions) {
    let revisionsById = revisionByDocumentAndId.get(revision.documentId);
    if (!revisionsById) {
      revisionsById = new Map();
      revisionByDocumentAndId.set(revision.documentId, revisionsById);
    }
    if (!revisionsById.has(revision.id)) revisionsById.set(revision.id, revision);
    const latest = latestRevisionByDocument.get(revision.documentId);
    if (!latest || revision.version > latest.version || (revision.version === latest.version && revision.id.localeCompare(latest.id) > 0)) {
      latestRevisionByDocument.set(revision.documentId, revision);
    }
  }
  return input.dataset.documents.flatMap((document): ContextRuleCandidate[] => {
    if (document.status !== "active") return [];
    if (!isResourceInScope(document, input.workspaceId, input.projectId)) return [];
    const source = document.contextSourceId ? sourceById.get(document.contextSourceId) : undefined;
    if (source) {
      if (!source.enabled || !isResourceInScope(source, input.workspaceId, input.projectId)) return [];
      if (!sourceBoundaryAllows(document, source)) return [];
    }
    const sourceSpec = metadataRuleSpec(source?.metadata, source?.projectId ? "context-source-rules" : "global-rules");
    const conventionSpec = conventionRuleSpec(document);
    const metadataSpec = metadataRuleSpec(document.metadata, conventionSpec?.sourceKind ?? "document-metadata");
    const documentSpec = conventionSpec || metadataSpec
      ? {
          ...(conventionSpec ?? {}),
          ...(metadataSpec ?? {}),
          sourceKind: metadataSpec?.sourceKind ?? conventionSpec?.sourceKind
        }
      : undefined;
    const spec = mergeSpecs(sourceSpec, documentSpec);
    if (!spec) return [];
    const revision = revisionByDocumentAndId.get(document.id)?.get(document.currentRevisionId) ?? latestRevisionByDocument.get(document.id);
    if (!revision) return [];
    return [{ document, revision, source, spec }];
  });
}

function extractPathHints(text: string | undefined): string[] {
  if (!text) return [];
  const matches = text.match(/(?:[A-Za-z0-9_.@-]+\/)+[A-Za-z0-9_.@-]+(?:\.[A-Za-z0-9_.@-]+)?|[A-Za-z0-9_.@-]+\.(?:[A-Za-z0-9_.@-]+)/g) ?? [];
  return [...new Set(matches.map((item) => normalizePath(item.replace(/^[`'"]|[`'",.;:)]+$/g, ""))).filter(Boolean))];
}

function effectivePathHints(input: ContextRuleSelectionInput): string[] {
  return [...new Set([...(input.pathHints ?? []), ...extractPathHints(input.task), ...extractPathHints(input.taskHint)].map(normalizePath).filter(Boolean))].sort();
}

function sourcePriority(sourceKind: string): number {
  return SOURCE_PRIORITIES[sourceKind] ?? 50;
}

function matchToRule(candidate: ContextRuleCandidate, pathHints: string[]): ContextRuleMatch | undefined {
  const matchReason = matchRule(candidate.spec, pathHints);
  if (!matchReason) return undefined;
  return {
    documentId: candidate.document.id,
    contextSourceId: candidate.document.contextSourceId,
    scope: candidate.document.scope,
    title: candidate.document.title,
    path: candidate.document.path,
    sourceKind: candidate.spec.sourceKind,
    matchReason,
    priority: candidate.spec.priority ?? sourcePriority(candidate.spec.sourceKind),
    content: redactSecretsForEmbedding(candidate.revision.content).text.trim()
  };
}

function sortRules(left: ContextRuleMatch, right: ContextRuleMatch): number {
  const scopeRank = (rule: ContextRuleMatch) => (rule.scope === "project" ? 0 : 1);
  return (
    scopeRank(left) - scopeRank(right) ||
    left.priority - right.priority ||
    sourcePriority(left.sourceKind) - sourcePriority(right.sourceKind) ||
    left.path.localeCompare(right.path) ||
    left.documentId.localeCompare(right.documentId)
  );
}

export function contextRuleSourceSignature(input: Pick<ContextRuleSelectionInput, "dataset" | "workspaceId" | "projectId">): string {
  const sources = input.dataset.contextSources
    .filter((source) => isResourceInScope(source, input.workspaceId, input.projectId))
    .map((source) => ({
      id: source.id,
      enabled: source.enabled,
      rootUri: source.rootUri,
      updatedAt: source.lastIndexedAt,
      metadata: source.metadata
    }))
    .sort((left, right) => left.id.localeCompare(right.id));
  const documents = input.dataset.documents
    .filter((document) => document.status === "active" && isResourceInScope(document, input.workspaceId, input.projectId))
    .map((document) => ({
      id: document.id,
      contextSourceId: document.contextSourceId,
      sourceUri: document.sourceUri,
      path: document.path,
      currentRevisionId: document.currentRevisionId,
      contentHash: document.contentHash,
      updatedAt: document.updatedAt,
      metadata: document.metadata
    }))
    .sort((left, right) => left.id.localeCompare(right.id));
  return sha256({ workspaceId: input.workspaceId, projectId: input.projectId, sources, documents });
}

export function selectContextRules(input: ContextRuleSelectionInput): {
  cacheKey: string;
  sourceSignature: string;
  pathHints: string[];
  candidateCount: number;
  rules: ContextRuleMatch[];
} {
  const pathHints = effectivePathHints(input);
  const candidates = candidateRules(input);
  const rules = candidates
    .map((candidate) => matchToRule(candidate, pathHints))
    .filter((rule): rule is ContextRuleMatch => Boolean(rule))
    .sort(sortRules)
    .slice(0, input.maxRules ?? DEFAULT_MAX_CONTEXT_RULES);
  const sourceSignature = contextRuleSourceSignature(input);
  const cacheKey = sha256({ sourceSignature, pathHints, maxRules: input.maxRules ?? DEFAULT_MAX_CONTEXT_RULES });
  return { cacheKey, sourceSignature, pathHints, candidateCount: candidates.length, rules };
}

// The exact tokenizer's raw count for a mixed-source text, or undefined when the count came from
// the fallback estimator. `countTokens` is `modelTokensFromRaw` of this value.
function exactRawTokens(text: string): { raw: number; multiplier: number } | undefined {
  const counted = countModelTokens({ text, sourceKind: "mixed" });
  return counted.fallbackLibrary === undefined ? { raw: counted.rawCount, multiplier: counted.multiplier } : undefined;
}

function modelTokensFromRaw(rawTokens: number, multiplier: number): number {
  return Math.max(1, Math.ceil(rawTokens * multiplier));
}

export function renderContextRuleInjectionBlock(input: ContextRuleSelectionInput): ContextRuleInjectionBlock | undefined {
  const selected = selectContextRules(input);
  if (selected.rules.length === 0) return undefined;
  const tokenCap = input.tokenCap ?? DEFAULT_CONTEXT_RULE_TOKEN_CAP;
  const lines = ["Project context rules:"];
  const emitted: ContextRuleMatch[] = [];
  // Raw tokens of the accepted lines joined AND terminated by a newline. Counting a block once
  // instead of re-counting the whole prefix is only sound across a seam where the tokenizer
  // provably starts a new piece, and "block, then newline + next block" is not one: a block
  // ending in punctuation takes the following newline into its last piece and can re-merge into
  // MORE tokens than the two halves counted apart, so that sum under-counts and admits a block
  // the joined text would refuse. Directly AFTER the newline is such a seam: no alternative of
  // the o200k split pattern continues past a line break into the "- " every block starts with,
  // and the pattern has no look-behind, so
  //   tokens(prefix + "\n" + block) = tokens(prefix + "\n") + tokens(block)
  // holds exactly. The running value is undefined once any count came from the fallback
  // estimator (not additive); from then on every decision recounts the joined text.
  let terminatedPrefixRawTokens = exactRawTokens(`${lines[0]!}\n`);
  for (const rule of selected.rules) {
    const header = `- ${rule.title} | path: ${rule.path} | reason: ${rule.matchReason} | source: ${rule.sourceKind}`;
    const body = rule.content.replace(/\s+/g, " ").slice(0, 500);
    const block = `${header}\n  ${body}`;
    const blockRawTokens = terminatedPrefixRawTokens === undefined ? undefined : exactRawTokens(block);
    const joinedTokens = terminatedPrefixRawTokens === undefined || blockRawTokens === undefined
      ? countTokens([...lines, block].join("\n"), "mixed")
      : modelTokensFromRaw(terminatedPrefixRawTokens.raw + blockRawTokens.raw, blockRawTokens.multiplier);
    if (joinedTokens > tokenCap) break;
    lines.push(block);
    emitted.push(rule);
    if (terminatedPrefixRawTokens !== undefined) {
      const terminatedBlock = blockRawTokens === undefined ? undefined : exactRawTokens(`${block}\n`);
      terminatedPrefixRawTokens = terminatedBlock === undefined
        ? undefined
        : { raw: terminatedPrefixRawTokens.raw + terminatedBlock.raw, multiplier: terminatedBlock.multiplier };
    }
  }
  if (emitted.length === 0) return undefined;
  return {
    text: lines.join("\n"),
    telemetry: {
      version: CONTEXT_RULE_INJECTION_VERSION,
      cacheKey: selected.cacheKey,
      sourceSignature: selected.sourceSignature,
      candidateCount: selected.candidateCount,
      selectedCount: emitted.length,
      pathHints: selected.pathHints,
      rules: emitted.map(({ documentId, contextSourceId, scope, title, path, sourceKind, matchReason, priority }) => ({
        documentId,
        contextSourceId,
        scope,
        title,
        path,
        sourceKind,
        matchReason,
        priority
      }))
    }
  };
}
