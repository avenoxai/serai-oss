import { sha256 } from "./receipt.js";
import { detectSecretSpans, redactDetectedSecretSpans } from "./secret-patterns.js";
import { parseSkillMarkdown } from "./skill-markdown.js";
import { skillContentDigest } from "./skill-sync/content-digest.js";
import { evaluateSkillTrust, skillTrustSourceTierForImportSurface, type SkillTrustDecision } from "./skill-trust.js";
import { slugifySkillName } from "./skills.js";
import type { HubDataset, McpConnection, SkillPackageValidationFinding } from "./types.js";

/**
 * Pure normalization, idempotency, conflict, and secret-extraction logic shared
 * by the `hub import` CLI scanners. Kept FS-free so it is unit-testable without
 * touching the operator's real `~/.claude` / `~/.codex`.
 *
 * Secret discipline: MCP env/header VALUES never enter a normalized record — only
 * keys plus pending vault refs. Token-bearing args are scrubbed with an extended
 * detector because the core `assertNoRawSecrets` gate misses `sbp_` (Supabase) and
 * `AIza` (Google) tokens that appear in real on-disk configs.
 */

export type ImportSurface = "claude-code" | "codex" | "hermes" | "flowly" | "openclaw";
export type McpImportTransport = McpConnection["transport"];

// --------------------------------------------------------------------------
// Skills
// --------------------------------------------------------------------------

/** A raw skill discovered on disk by the CLI scanner (pre-normalization). */
export interface ScannedSkill {
  surface: ImportSurface;
  /** The skill directory name — authoritative skill name when frontmatter lacks one. */
  dirName: string;
  /** Optional category level for surfaces that group skills, e.g. Hermes. */
  category?: string;
  /** The SKILL.md path as found (may be a symlink). */
  sourcePath: string;
  /** Resolved real path, used for symlink dedupe. */
  realpath: string;
  /** Verbatim SKILL.md content. */
  rawBody: string;
  /** Read-only filesystem scanner findings such as symlink escapes. */
  filesystemFindings?: SkillPackageValidationFinding[];
}

export interface ImportedSkillCandidate {
  surface: ImportSurface;
  name: string;
  slug: string;
  description: string;
  triggerReason: string;
  triggers?: string[];
  tags?: string[];
  relatedSkills?: string[];
  version?: string | number;
  category?: string;
  /** Verbatim body -> draftContent. */
  rawBody: string;
  realpath: string;
  sourcePath: string;
  bodySha: string;
  contentSha: string;
  dedupeKey: string;
  metadata: Record<string, unknown>;
  findings: SkillPackageValidationFinding[];
  trustDecision: SkillTrustDecision;
}

export interface SkillConflict {
  slug: string;
  name: string;
  existingSkillId: string;
  reason: string;
}

export interface SkillImportPlan {
  toImport: ImportedSkillCandidate[];
  alreadyImported: Array<{ slug: string; name: string }>;
  conflicts: SkillConflict[];
  blocked: Array<{ slug: string; name: string; reason: string; trustDecision: SkillTrustDecision }>;
  skipped: Array<{ dirName: string; reason: string }>;
}

const NO_DESCRIPTION = "Imported skill (no description found in SKILL.md).";

function importedTrigger(surface: ImportSurface, name: string): string {
  return `Imported from the ${surface} on-disk skill "${name}".`;
}

function scrubDisplayText(value: string): string {
  return redactSecretString(value).clean;
}

export function skillDedupeKey(workspaceId: string, slug: string, bodySha: string): string {
  return `${workspaceId}:${slug}:${bodySha}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function scrubRequiredCredentialFiles(value: unknown): Array<{ path: string; description?: string }> | undefined {
  const entries = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  const refs: Array<{ path: string; description?: string }> = [];
  for (const entry of entries) {
    if (typeof entry === "string" && entry.trim()) refs.push({ path: scrubDisplayText(entry.trim()) });
    else if (isRecord(entry)) {
      const path = typeof entry.path === "string" ? entry.path : typeof entry.file === "string" ? entry.file : undefined;
      if (!path?.trim()) continue;
      const description = typeof entry.description === "string" ? scrubDisplayText(entry.description) : undefined;
      refs.push({ path: scrubDisplayText(path.trim()), ...(description ? { description } : {}) });
    }
  }
  return refs.length ? refs : undefined;
}

function hermesOriginMetadata(frontmatter: Record<string, unknown> | null, category: string | undefined): Record<string, unknown> | undefined {
  if (!frontmatter) return category ? { category } : undefined;
  const {
    required_credential_files: requiredCredentialFiles,
    requiredCredentialFiles: camelRequiredCredentialFiles,
    ...rest
  } = frontmatter;
  const credentialFileReferences = scrubRequiredCredentialFiles(requiredCredentialFiles ?? camelRequiredCredentialFiles);
  return {
    ...(category ? { category } : {}),
    ...rest,
    ...(credentialFileReferences ? { credentialFileReferences } : {})
  };
}

function originMetadata(input: {
  scanned: ScannedSkill;
  bodySha: string;
  importedAt: string;
  rawFrontmatter: Record<string, unknown> | null;
}): Record<string, unknown> {
  const origin: Record<string, unknown> = {
    surface: input.scanned.surface,
    sourcePath: input.scanned.sourcePath,
    realpath: input.scanned.realpath,
    contentSha: input.bodySha,
    importedAt: input.importedAt,
    raw: input.rawFrontmatter ?? {}
  };
  if (input.scanned.category) origin.category = input.scanned.category;
  if (input.scanned.surface === "hermes") {
    const hermes = hermesOriginMetadata(input.rawFrontmatter, input.scanned.category);
    if (hermes) origin.hermes = hermes;
  }
  return { origin };
}

export type NormalizedSkillResult =
  | { ok: true; candidate: ImportedSkillCandidate }
  | { ok: false; dirName: string; reason: string };

export function normalizeImportedSkill(input: { scanned: ScannedSkill; workspaceId: string; now?: string }): NormalizedSkillResult {
  const { scanned } = input;
  if (!scanned.rawBody.trim()) {
    return { ok: false, dirName: scanned.dirName, reason: "empty SKILL.md body" };
  }
  const parsed = parseSkillMarkdown(scanned.rawBody);
  const name = scrubDisplayText(parsed.name?.trim() || scanned.dirName);
  const slug = slugifySkillName(name);
  const description = scrubDisplayText(parsed.description?.trim() || NO_DESCRIPTION);
  const triggerReason = scrubDisplayText(parsed.triggerReason?.trim() || importedTrigger(scanned.surface, name));
  // SKR-16: the ONE canonical digest. Identical to the previous `sha256(scanned.rawBody)` for any
  // body without an `x-serai:` stamp (every body that exists today), and stable across a hub write
  // that adds one — so stamping an installed file can never read back as a local modification.
  const bodySha = skillContentDigest(scanned.rawBody);
  const category = parsed.category ?? scanned.category;
  const trustDecision = evaluateSkillTrust({
    name,
    description,
    content: scanned.rawBody,
    findings: scanned.filesystemFindings,
    sourceTier: skillTrustSourceTierForImportSurface(scanned.surface),
    mutationSite: "import"
  });
  return {
    ok: true,
    candidate: {
      surface: scanned.surface,
      name,
      slug,
      description,
      triggerReason,
      triggers: parsed.triggers,
      tags: parsed.tags,
      relatedSkills: parsed.relatedSkills,
      version: parsed.version,
      category,
      rawBody: scanned.rawBody,
      realpath: scanned.realpath,
      sourcePath: scanned.sourcePath,
      bodySha,
      contentSha: bodySha,
      dedupeKey: skillDedupeKey(input.workspaceId, slug, bodySha),
      metadata: originMetadata({
        scanned,
        bodySha,
        importedAt: input.now ?? new Date().toISOString(),
        rawFrontmatter: parsed.frontmatter
      }),
      findings: trustDecision.findings,
      trustDecision
    }
  };
}

export function detectSkillConflict(
  dataset: HubDataset,
  workspaceId: string,
  candidate: ImportedSkillCandidate
): SkillConflict | { identical: true } | undefined {
  const existing = dataset.skills.find(
    (skill) => skill.workspaceId === workspaceId && slugifySkillName(skill.name) === candidate.slug
  );
  if (!existing) return undefined;
  if ((existing.draftContent ?? "").trim() === candidate.rawBody.trim()) return { identical: true };
  return {
    slug: candidate.slug,
    name: candidate.name,
    existingSkillId: existing.id,
    reason: "a skill with this slug already exists with a different body"
  };
}

export function detectSkillTombstone(dataset: HubDataset, workspaceId: string, candidate: ImportedSkillCandidate): boolean {
  return (dataset.skillTombstones ?? []).some((tombstone) =>
    tombstone.workspaceId === workspaceId &&
    tombstone.slug === candidate.slug &&
    tombstone.bodySha === candidate.bodySha
  );
}

export function planSkillImport(input: {
  dataset: HubDataset;
  workspaceId: string;
  scanned: ScannedSkill[];
}): SkillImportPlan {
  const plan: SkillImportPlan = { toImport: [], alreadyImported: [], conflicts: [], blocked: [], skipped: [] };
  const seen = new Set<string>();
  for (const scanned of input.scanned) {
    const result = normalizeImportedSkill({ scanned, workspaceId: input.workspaceId });
    if (!result.ok) {
      plan.skipped.push({ dirName: result.dirName, reason: result.reason });
      continue;
    }
    const candidate = result.candidate;
    if (seen.has(candidate.dedupeKey)) continue; // duplicate within this scan (e.g. an unresolved symlink)
    seen.add(candidate.dedupeKey);

    if (!candidate.trustDecision.allowed) {
      plan.blocked.push({
        slug: candidate.slug,
        name: candidate.name,
        reason: candidate.trustDecision.reason,
        trustDecision: candidate.trustDecision
      });
      continue;
    }

    if (detectSkillTombstone(input.dataset, input.workspaceId, candidate)) {
      plan.blocked.push({
        slug: candidate.slug,
        name: candidate.name,
        reason: "archived skill body is tombstoned; same-body resurrection is blocked",
        trustDecision: candidate.trustDecision
      });
      continue;
    }

    const conflict = detectSkillConflict(input.dataset, input.workspaceId, candidate);
    if (conflict && "identical" in conflict) {
      plan.alreadyImported.push({ slug: candidate.slug, name: candidate.name });
      continue;
    }
    if (conflict) {
      plan.conflicts.push(conflict);
      continue;
    }
    plan.toImport.push(candidate);
  }
  return plan;
}

// --------------------------------------------------------------------------
// MCP servers
// --------------------------------------------------------------------------

/** A raw MCP server discovered on disk (env/header VALUES may be secrets). */
export interface ScannedMcpServer {
  surface: ImportSurface;
  name: string;
  raw: {
    /** Claude `type`: http | sse | stdio (absent for Codex; inferred). */
    type?: string;
    command?: string;
    args?: string[];
    url?: string;
    env?: Record<string, string>;
    headers?: Record<string, string>;
  };
}

export interface McpSecretTodo {
  connection: string;
  slug: string;
  key: string;
  kind: "env" | "header" | "arg" | "url-param" | "command";
  vaultRef: string;
}

export interface ImportedMcpServer {
  surface: ImportSurface;
  name: string;
  slug: string;
  transport: McpImportTransport;
  /** stdio: JSON descriptor {command,args,envKeys}; http/sse: the URL. */
  endpoint?: string;
  envKeys: string[];
  headerKeys: string[];
}

export interface NormalizedMcpResult {
  server: ImportedMcpServer;
  todos: McpSecretTodo[];
  warnings: string[];
}

export interface McpImportPlan {
  toImport: ImportedMcpServer[];
  alreadyImported: Array<{ name: string; slug: string }>;
  todos: McpSecretTodo[];
  warnings: string[];
}

const SECRET_FLAG_RE = /(?:^|[-_])(?:access[-_]?token|token|api[-_]?key|secret|password|passwd|pwd|auth|bearer|credential|client[-_]?secret|private[-_]?key)$/i;
const SAFE_ENV_KEY_RE = /^[A-Z_][A-Z0-9_]*$/;
const SAFE_HEADER_KEY_RE = /^[A-Za-z][A-Za-z0-9-]*$/;
const RESERVED_ENV_KEYS = new Set([
  "PATH", "NODE_OPTIONS", "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH", "PYTHONPATH", "RUBYOPT", "HOME", "SHELL", "PWD", "TMPDIR", "USER", "LOGNAME"
]);

export function looksSecretValue(value: string): boolean {
  return detectSecretSpans(value).length > 0;
}

function flagName(arg: string): string {
  return arg.replace(/^--?/, "").split("=")[0] ?? "";
}

function isSecretFlag(arg: string): boolean {
  return SECRET_FLAG_RE.test(flagName(arg));
}

function splitInlineArg(arg: string): { key: string; value: string } | undefined {
  const eq = arg.indexOf("=");
  if (eq <= 0) return undefined;
  const key = arg.slice(0, eq);
  const value = arg.slice(eq + 1);
  if (!value) return undefined;
  if (/^--?[A-Za-z0-9_.-]+$/.test(key) || /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return { key, value };
  return undefined;
}

function slugifyMcpName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "").slice(0, 80) || "mcp";
}

function vaultKeySegment(key: string): string {
  return key.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/(^-|-$)/g, "") || "secret";
}

/**
 * A label for a secret slot that is safe to echo (to-vault TODO, warnings, vault
 * ref). If the KEY itself is token-shaped, opaque it with a stable hash so a
 * token-shaped key name never reaches stdout, while staying idempotent across runs.
 */
function safeKeyLabel(key: string): string {
  return looksSecretValue(key) ? `key-${sha256(key).slice(0, 8)}` : key;
}

export function mintPendingVaultRef(slug: string, key: string): string {
  return `vault://pending/mcp/${slug}/${vaultKeySegment(safeKeyLabel(key))}`;
}

/**
 * Defense-in-depth net: consume the shared typed detector and preserve the import
 * surface's legacy anonymous marker.
 */
function redactSecretString(value: string): { clean: string; redacted: boolean } {
  const result = redactDetectedSecretSpans(value, { includeVaultReferences: true });
  const clean = result.text.replace(/\[REDACTED:[^\]]+\]/g, "<redacted>");
  return { clean, redacted: clean !== value };
}

function recordCommandSecret(connection: string, slug: string, key: string, todos: McpSecretTodo[]): void {
  todos.push({ connection, slug, key, kind: "command", vaultRef: mintPendingVaultRef(slug, key) });
}

/** Scrub a stdio command string (a secret can be inlined, e.g. `run --token=...`). */
function scrubCommandSecrets(command: string, connection: string, slug: string, todos: McpSecretTodo[]): string {
  let clean = command
    .replace(
      /(^|\s)(--?[A-Za-z0-9_.-]+)(=)("[^"]*"|'[^']*'|[^\s]+)/g,
      (match, prefix: string, flag: string, eq: string) => {
        if (!isSecretFlag(flag)) return match;
        recordCommandSecret(connection, slug, flagName(flag), todos);
        return `${prefix}${flag}${eq}<redacted>`;
      }
    )
    .replace(
      /(^|\s)([A-Za-z_][A-Za-z0-9_]*)(=)("[^"]*"|'[^']*'|[^\s]+)/g,
      (match, prefix: string, key: string, eq: string, value: string) => {
        if (!isSecretFlag(key) && !looksSecretValue(value)) return match;
        recordCommandSecret(connection, slug, flagName(key), todos);
        return `${prefix}${key}${eq}<redacted>`;
      }
    )
    .replace(
      /(^|\s)(--?[A-Za-z0-9_.-]+)(\s+)("[^"]*"|'[^']*'|[^\s]+)/g,
      (match, prefix: string, flag: string, separator: string, value: string) => {
        if (!isSecretFlag(flag) || value.startsWith("-")) return match;
        recordCommandSecret(connection, slug, flagName(flag), todos);
        return `${prefix}${flag}${separator}<redacted>`;
      }
    );

  const net = redactSecretString(clean);
  clean = net.clean;
  if (net.redacted) {
    recordCommandSecret(connection, slug, "command", todos);
  }
  return clean;
}

/** Scrub an http/sse URL: strip userinfo and redact secret-bearing query params. */
function scrubUrlSecrets(url: string | undefined, connection: string, slug: string, todos: McpSecretTodo[], warnings: string[]): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    let modified = false;
    if (parsed.username || parsed.password) {
      todos.push({ connection, slug, key: "userinfo", kind: "url-param", vaultRef: mintPendingVaultRef(slug, "userinfo") });
      parsed.username = "";
      parsed.password = "";
      modified = true;
    }
    for (const [key, value] of [...parsed.searchParams.entries()]) {
      if (isSecretFlag(key) || looksSecretValue(value)) {
        parsed.searchParams.set(key, "<redacted>");
        todos.push({ connection, slug, key, kind: "url-param", vaultRef: mintPendingVaultRef(slug, key) });
        modified = true;
      }
    }
    // Only re-stringify when we changed something, so a clean URL is passed through
    // verbatim (no trailing-slash / encoding normalization surprises).
    return modified ? parsed.toString() : url;
  } catch {
    const net = redactSecretString(url);
    if (net.redacted) warnings.push(`a secret-shaped value was redacted from the malformed ${connection} URL.`);
    return net.clean;
  }
}

function resolveTransport(raw: ScannedMcpServer["raw"]): McpImportTransport {
  const type = raw.type?.toLowerCase();
  if (type === "http") return "http";
  if (type === "sse") return "sse";
  if (type === "stdio") return "stdio";
  if (raw.command) return "stdio";
  if (raw.url) return "http";
  return "stdio";
}

export function normalizeImportedMcpServer(input: { scanned: ScannedMcpServer }): NormalizedMcpResult {
  const { scanned } = input;
  const slug = slugifyMcpName(scanned.name);
  const todos: McpSecretTodo[] = [];
  const warnings: string[] = [];
  const transport = resolveTransport(scanned.raw);

  // env / header VALUES never leave this function — only keys + pending refs.
  const envKeys: string[] = [];
  for (const key of Object.keys(scanned.raw.env ?? {})) {
    const label = safeKeyLabel(key);
    todos.push({ connection: scanned.name, slug, key: label, kind: "env", vaultRef: mintPendingVaultRef(slug, key) });
    if (SAFE_ENV_KEY_RE.test(key) && !RESERVED_ENV_KEYS.has(key)) envKeys.push(key);
    else warnings.push(`env var "${label}" on ${scanned.name} is not a safe descriptor env key; recorded for vaulting but omitted from the connection.`);
  }

  const headerKeys: string[] = [];
  for (const key of Object.keys(scanned.raw.headers ?? {})) {
    const label = safeKeyLabel(key);
    todos.push({ connection: scanned.name, slug, key: label, kind: "header", vaultRef: mintPendingVaultRef(slug, key) });
    if (SAFE_HEADER_KEY_RE.test(key) && !looksSecretValue(key)) headerKeys.push(key);
    else warnings.push(`header "${label}" on ${scanned.name} is not a safe descriptor header key; recorded for vaulting but omitted from the connection.`);
  }

  let endpoint: string | undefined;
  if (transport === "stdio") {
    const args = scanned.raw.args ?? [];
    const safeArgs: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i] ?? "";
      const previous = i > 0 ? args[i - 1] ?? "" : "";
      const inline = splitInlineArg(arg);
      const inlineKey = inline?.key ?? "";
      const inlineValue = inline?.value ?? "";
      if (inline && (isSecretFlag(inlineKey) || looksSecretValue(inlineValue))) {
        const key = flagName(inlineKey);
        todos.push({ connection: scanned.name, slug, key, kind: "arg", vaultRef: mintPendingVaultRef(slug, key) });
        safeArgs.push(`${inlineKey}=<redacted>`);
      } else if (looksSecretValue(arg) || (isSecretFlag(previous) && arg.length > 0 && !arg.startsWith("-"))) {
        const key = isSecretFlag(previous) ? flagName(previous) : `arg-${i}`;
        todos.push({ connection: scanned.name, slug, key, kind: "arg", vaultRef: mintPendingVaultRef(slug, key) });
        safeArgs.push("<redacted>");
      } else {
        safeArgs.push(arg);
      }
    }
    const command = scrubCommandSecrets(scanned.raw.command ?? "", scanned.name, slug, todos);
    endpoint = JSON.stringify({ command, args: safeArgs, envKeys });
  } else {
    endpoint = scrubUrlSecrets(scanned.raw.url, scanned.name, slug, todos, warnings);
  }

  // Final defense-in-depth net: no known secret-token pattern survives in the
  // stored endpoint, even via a path/host or a positional the per-field logic
  // missed. (A truly opaque, pattern-free, non-flagged secret is an accepted
  // residual — core's own assertNoRawSecrets is equally blind to it.)
  if (endpoint) {
    const net = redactSecretString(endpoint);
    if (net.redacted) {
      endpoint = net.clean;
      warnings.push(`a secret-shaped value was redacted from the ${scanned.name} endpoint; vault it before enabling the connection.`);
    }
  }

  return {
    server: { surface: scanned.surface, name: scanned.name, slug, transport, endpoint, envKeys, headerKeys },
    todos,
    warnings
  };
}

export function planMcpImport(input: {
  dataset: HubDataset;
  workspaceId: string;
  scanned: ScannedMcpServer[];
}): McpImportPlan {
  const plan: McpImportPlan = { toImport: [], alreadyImported: [], todos: [], warnings: [] };
  const seen = new Set<string>();
  for (const scanned of input.scanned) {
    const result = normalizeImportedMcpServer({ scanned });
    if (seen.has(result.server.slug)) continue;
    seen.add(result.server.slug);
    plan.todos.push(...result.todos);
    plan.warnings.push(...result.warnings);

    const existing = input.dataset.mcpConnections.find(
      (connection) => connection.workspaceId === input.workspaceId && slugifyMcpName(connection.name) === result.server.slug
    );
    if (existing) {
      plan.alreadyImported.push({ name: result.server.name, slug: result.server.slug });
      continue;
    }
    plan.toImport.push(result.server);
  }
  return plan;
}
