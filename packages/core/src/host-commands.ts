import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import {
  DB_COST_SNAPSHOT_PAGINATION,
  DB_COST_SNAPSHOT_STATEMENTS,
  renderDbCostSnapshotStatement
} from "./db-cost-snapshot-templates.js";
import { containsRawSecret, isVaultCredentialRef } from "./mcp-config.js";
import { sha256, stableJson } from "./receipt.js";
import type {
  AgentSurface,
  RiskLevel,
  ToolCatalogEntry,
  UUID
} from "./types.js";

export * from "./db-cost-snapshot-templates.js";

export const HOST_COMMAND_REQUEST_VERSION = 0;
export const HOST_COMMAND_MAX_ARGC = 128;
export const HOST_COMMAND_MAX_ARG_BYTES = 4096;
export const HOST_COMMAND_MAX_CANONICAL_BYTES = 32768;
export const HOST_COMMAND_MAX_CREDENTIAL_SLOTS = 16;
export const HOST_COMMAND_DEFAULT_TIMEOUT_MS = 30_000;
export const HOST_COMMAND_MAX_TIMEOUT_MS = 120_000;
export const HOST_COMMAND_MAX_OUTPUT_BYTES = 65_536;
export const HOST_COMMAND_FLEET_MAX_TIMEOUT_MS = 86_400_000;
export const HOST_COMMAND_FLEET_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

export const FLEET_REMOTE_SSH_BASE_ARGS_V0 = [
  "-T",
  "-o", "BatchMode=yes",
  "-o", "ConnectTimeout=10",
  "-o", "ServerAliveInterval=15",
  "-o", "ServerAliveCountMax=4"
] as const;

export const FLEET_GIT_SSH_ARGS_V0 = [
  "-o", "BatchMode=yes",
  "-o", "ConnectTimeout=10",
  "-o", "ServerAliveInterval=15",
  "-o", "ServerAliveCountMax=4",
  "-T"
] as const;

export type FleetRemoteVerbV1 = "plan" | "launch" | "run" | "attend" | "status" | "doctor" | "halt" | "resume";

export type FleetSshScriptRequestV1 =
  | {
      rendererId: "probe";
      params: {
        repoPath: string;
        envFile: string;
        providers: Array<"codex" | "claude">;
      };
    }
  | {
      rendererId: "sync";
      params: {
        repoPath: string;
        envFile: string;
        surfaces: Array<"codex" | "claude-code">;
        requiredCommit?: string;
      };
    }
  | { rendererId: "store-assertion"; params: { envFile: string } }
  | {
      rendererId: "mint-token";
      params: {
        repoPath: string;
        envFile: string;
        userId: string;
        actorId: string;
        expiresSeconds: number;
      };
    }
  | {
      rendererId: "harness-update";
      params: {
        repoPath: string;
        envFile: string;
        surfaces: Array<"codex" | "claude-code">;
      };
    }
  | { rendererId: "sync-skills"; params: { repoPath: string; envFile: string } }
  | { rendererId: "read-file"; params: { artifactRoot: string; path: string } }
  | {
      rendererId: "fleet-command";
      params: {
        repoPath: string;
        envFile: string;
        verb: FleetRemoteVerbV1;
        args: string[];
        slice?: string;
      };
    }
  | {
      rendererId: "collect-lane";
      params: {
        worktreePath: string;
        baseCommit: string;
        branch: string;
        publish: boolean;
      };
    };

export type HostCredentialReferenceV0 =
  | { kind: "vault"; ref: `vault://${string}` }
  | { kind: "host-env"; name: string };

export interface HostCommandRequestV0 {
  version: 0;
  command: string;
  argv: string[];
  credentialRefs?: Record<string, HostCredentialReferenceV0>;
  timeoutMs?: number;
}

export type HostCommandResolverId =
  | "db-q-v1"
  | "db-cost-snapshot-v1"
  | "git-v1"
  | "gh-v1"
  | "ssh-script-v1"
  | "ssh-v1"
  | "supabase-cli-v1";

export interface HostCommandBoundFileV0 {
  path: string;
  sha256: string;
}

export interface HostCommandCredentialSlotV0 {
  slot: string;
  targetEnv: string;
  sourceKind: "vault" | "host-env";
  sourceRefHash: string;
}

export interface HostCommandApprovedArtifactTargetV0 {
  kind: "approved-artifact";
  rootHash: string;
  relativePath: string;
  targetHash: string;
}

export interface NormalizedHostCommandDescriptorV0 {
  version: 0;
  resolverId: HostCommandResolverId;
  hostId: string;
  executablePath: string;
  executableSha256: string;
  argv: string[];
  argvHash: string;
  boundFiles: HostCommandBoundFileV0[];
  credentials: HostCommandCredentialSlotV0[];
  timeoutMs: number;
  outputLimitBytes: number;
  riskLevel: RiskLevel;
  inspection: Record<string, string | number | boolean>;
  targetIdentity?: HostCommandApprovedArtifactTargetV0;
  workingDirectory?: string;
  environment?: Record<string, string>;
}

export interface HostCommandSafeEnvelopeV0 {
  version: 0;
  resolverId: HostCommandResolverId;
  commandBasename: string;
  hostIdHash: string;
  descriptorHash: string;
  argvHash: string;
  argCount: number;
  credentialCount: number;
  credentialKinds: Array<"vault" | "host-env">;
  boundFileHashes: string[];
  timeoutMs: number;
  outputLimitBytes: number;
  workingDirectoryHash?: string;
  environmentHash?: string;
  targetIdentity?: HostCommandApprovedArtifactTargetV0;
}

export interface HostCommandScopeV0 {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  sessionId?: UUID;
  runId?: UUID;
}

export interface HostCommandCredentialPolicyV0 {
  slot: string;
  targetEnv: string;
  required?: boolean;
  allowedSourceKinds?: Array<"vault" | "host-env">;
  allowedVaultRefs?: string[];
  allowedVaultPrefixes?: string[];
  allowedHostEnvNames?: string[];
}

export interface HostCommandResolverProfileV0 {
  resolverId: HostCommandResolverId;
  executablePath: string;
  executableSha256: string;
  boundFiles?: HostCommandBoundFileV0[];
  credentialSlots?: HostCommandCredentialPolicyV0[];
  allowedDestinations?: string[];
  allowedArtifactRoots?: string[];
  allowedHosts?: string[];
  enabled?: boolean;
  allowRawIndexDefinitions?: boolean;
  workingDirectory?: string;
  outputLimitBytes?: number;
}

export interface HostCommandResolveInputV0 {
  request: HostCommandRequestV0;
  scope: HostCommandScopeV0;
  hostId: string;
  profile: HostCommandResolverProfileV0;
}

export interface HostCommandResolverOutputV0 {
  argv: string[];
  credentials: HostCommandCredentialSlotV0[];
  riskLevel: RiskLevel;
  inspection: Record<string, string | number | boolean>;
  targetIdentity?: HostCommandApprovedArtifactTargetV0;
  timeoutMs?: number;
  outputLimitBytes?: number;
  workingDirectory?: string;
  environment?: Record<string, string>;
}

export interface HostCommandResolveResultV0 {
  descriptor: NormalizedHostCommandDescriptorV0;
  descriptorHash: string;
  canonicalJson: string;
}

export interface HostCommandResolverV0 {
  readonly id: HostCommandResolverId;
  matches(request: HostCommandRequestV0, profile: HostCommandResolverProfileV0): boolean;
  resolve(input: HostCommandResolveInputV0): HostCommandResolverOutputV0;
}

export interface HostCommandNormalizationRuntimeV0 {
  hostId(): string | Promise<string>;
  profiles(): readonly HostCommandResolverProfileV0[] | Promise<readonly HostCommandResolverProfileV0[]>;
  realpath(path: string): string | Promise<string>;
  sha256File(path: string): string | Promise<string>;
}

export interface ClaimedHostCommandExecutionV0 {
  ticketId: UUID;
  finalReceiptId: UUID;
  scope: HostCommandScopeV0;
  descriptor: NormalizedHostCommandDescriptorV0;
  descriptorHash: string;
  credentialRefs: Record<string, HostCredentialReferenceV0>;
  claimSecret: string;
  expiresAt: string;
}

export interface HostCommandExecutionResultV0 {
  durationMs: number;
  exitCode?: number;
  signal?: string;
  stdout?: string;
  stderr?: string;
  error?: string;
  truncated?: boolean;
}

export interface HostCommandRuntimeAdapterV0 {
  hostId(): string | Promise<string>;
  normalize(request: HostCommandRequestV0, scope: HostCommandScopeV0): Promise<HostCommandResolveResultV0>;
  /**
   * Run a claimed command. `options.signal` belongs to the caller that started this execution and
   * is the only way to stop it early: an abort terminates the child's process group the way the
   * timeout does and the result carries `error: "cancelled"`. Nothing else (consent, approvals,
   * another actor) holds a handle on an in-flight child.
   */
  executeClaimed(
    claim: ClaimedHostCommandExecutionV0,
    options?: { signal?: AbortSignal }
  ): Promise<HostCommandExecutionResultV0>;
}

export class HostCommandValidationError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "HostCommandValidationError";
  }
}

function fail(code: string, message: string): never {
  throw new HostCommandValidationError(code, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertClosedKeys(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const allow = new Set(allowed);
  if (Object.keys(record).some((key) => !allow.has(key))) {
    fail("invalid_host_command", `${label} contains an unknown field.`);
  }
}

function hasUnsafeUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit === 0 || unit < 0x20 || (unit >= 0x7f && unit <= 0x9f)) return true;
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function rawUtf8Sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function basename(path: string): string {
  const normalized = path.replaceAll("\\", "/");
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith("/");
}

function isSha256(value: string): boolean {
  if (value.length !== 64) return false;
  for (const char of value) {
    const code = char.charCodeAt(0);
    const digit = code >= 48 && code <= 57;
    const lower = code >= 97 && code <= 102;
    if (!digit && !lower) return false;
  }
  return true;
}

function isSafeEnvName(value: string): boolean {
  if (!value || value.length > 128) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const upper = code >= 65 && code <= 90;
    const digit = code >= 48 && code <= 57;
    if (!upper && !(index > 0 && digit) && charAt(value, index) !== "_") return false;
  }
  return true;
}

function charAt(value: string, index: number): string {
  return value.slice(index, index + 1);
}

const FORBIDDEN_ENV_TARGETS = new Set([
  "PATH", "HOME", "SHELL", "ENV", "BASH_ENV", "BROWSER", "CDPATH", "EDITOR", "IFS",
  "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH", "NODE_OPTIONS",
  "PYTHONPATH", "RUBYOPT", "PERL5OPT", "PAGER", "VISUAL", "XDG_CONFIG_HOME",
  "GH_BROWSER", "GH_CONFIG_DIR", "GH_EDITOR", "GH_HOST", "GH_PAGER", "GH_REPO",
  "GIT_ASKPASS", "GIT_CONFIG", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_EDITOR",
  "GIT_EXEC_PATH", "GIT_EXTERNAL_DIFF", "GIT_PAGER", "GIT_PROXY_COMMAND", "GIT_SEQUENCE_EDITOR",
  "GIT_SSH", "GIT_SSH_COMMAND", "LESSCLOSE", "LESSOPEN", "SSH_ASKPASS", "SSH_CONFIG_FILE"
]);

const CREDENTIAL_TARGETS_BY_RESOLVER: Record<HostCommandResolverId, ReadonlySet<string>> = {
  "db-q-v1": new Set(["SUPABASE_PROJECT_REF", "SUPABASE_ACCESS_TOKEN"]),
  "db-cost-snapshot-v1": new Set(["SUPABASE_PROJECT_REF", "SUPABASE_ACCESS_TOKEN"]),
  "git-v1": new Set(),
  "gh-v1": new Set(["GH_TOKEN"]),
  "ssh-script-v1": new Set(),
  "ssh-v1": new Set(["SSH_AUTH_SOCK"]),
  "supabase-cli-v1": new Set(["SUPABASE_ACCESS_TOKEN"])
};

function isForbiddenEnvTarget(value: string): boolean {
  return FORBIDDEN_ENV_TARGETS.has(value) || value.startsWith("GIT_CONFIG_");
}

function isFleetResolverCommand(command: string): boolean {
  return command === "fleet-ssh-script" || command === "fleet-git";
}

export function hostCommandMaxTimeoutMsV0(resolverId: HostCommandResolverId): number {
  return resolverId === "ssh-script-v1" || resolverId === "git-v1"
    ? HOST_COMMAND_FLEET_MAX_TIMEOUT_MS
    : HOST_COMMAND_MAX_TIMEOUT_MS;
}

export function hostCommandOutputLimitAllowedV0(
  resolverId: HostCommandResolverId,
  outputLimitBytes: number
): boolean {
  const maximum = resolverId === "ssh-script-v1" || resolverId === "git-v1"
    ? HOST_COMMAND_FLEET_MAX_OUTPUT_BYTES
    : HOST_COMMAND_MAX_OUTPUT_BYTES;
  return Number.isInteger(outputLimitBytes) && outputLimitBytes > 0 && outputLimitBytes <= maximum;
}

function parseRequest(value: unknown): HostCommandRequestV0 {
  if (!isRecord(value)) fail("invalid_host_command", "Host command request must be an object.");
  assertClosedKeys(value, ["version", "command", "argv", "credentialRefs", "timeoutMs"], "Host command request");
  if (value.version !== HOST_COMMAND_REQUEST_VERSION) fail("invalid_host_command", "Unsupported host command request version.");
  if (typeof value.command !== "string" || !value.command) fail("invalid_host_command", "Host command is required.");
  if (value.command.includes("/") || value.command.includes("\\") || value.command !== basename(value.command)) {
    fail("invalid_host_command", "Host command must be a resolver-owned basename, not a path.");
  }
  if (!Array.isArray(value.argv) || value.argv.some((arg) => typeof arg !== "string")) {
    fail("invalid_host_command", "Host command argv must be an array of strings.");
  }
  if (value.argv.length > HOST_COMMAND_MAX_ARGC) fail("invalid_host_command", "Host command argument count exceeds the limit.");
  if (value.argv.some((arg) => utf8Bytes(arg) > HOST_COMMAND_MAX_ARG_BYTES)) {
    fail("invalid_host_command", "Host command argument exceeds the byte limit.");
  }
  let timeoutMs: number | undefined;
  if (value.timeoutMs !== undefined) {
    const maximum = isFleetResolverCommand(value.command)
      ? HOST_COMMAND_FLEET_MAX_TIMEOUT_MS
      : HOST_COMMAND_MAX_TIMEOUT_MS;
    if (typeof value.timeoutMs !== "number" || !Number.isInteger(value.timeoutMs) || value.timeoutMs <= 0 || value.timeoutMs > maximum) {
      fail("invalid_host_command", "Host command timeout is outside the allowed range.");
    }
    timeoutMs = value.timeoutMs;
  }
  let credentialRefs: Record<string, HostCredentialReferenceV0> | undefined;
  if (value.credentialRefs !== undefined) {
    if (!isRecord(value.credentialRefs)) fail("invalid_host_command", "credentialRefs must be an object.");
    if (Object.keys(value.credentialRefs).length > HOST_COMMAND_MAX_CREDENTIAL_SLOTS) {
      fail("invalid_host_command", "Host command credential slot count exceeds the limit.");
    }
    credentialRefs = {};
    const normalizedSlots = new Set<string>();
    for (const [slot, rawRef] of Object.entries(value.credentialRefs)) {
      const normalized = slot.trim().toLowerCase();
      if (!normalized || normalizedSlots.has(normalized)) {
        fail("credential_reference_not_allowed", "Credential slot is empty or duplicates another normalized slot.");
      }
      normalizedSlots.add(normalized);
      if (!isRecord(rawRef)) fail("credential_reference_not_allowed", "Credential reference must be an object.");
      if (rawRef.kind === "vault") {
        assertClosedKeys(rawRef, ["kind", "ref"], "Vault credential reference");
        if (typeof rawRef.ref !== "string" || !isVaultCredentialRef(rawRef.ref)) {
          fail("credential_reference_not_allowed", "Vault credential reference is invalid.");
        }
        credentialRefs[slot] = { kind: "vault", ref: rawRef.ref as `vault://${string}` };
      } else if (rawRef.kind === "host-env") {
        assertClosedKeys(rawRef, ["kind", "name"], "Host environment credential reference");
        if (typeof rawRef.name !== "string" || !isSafeEnvName(rawRef.name)) {
          fail("credential_reference_not_allowed", "Host environment credential reference is invalid.");
        }
        credentialRefs[slot] = { kind: "host-env", name: rawRef.name };
      } else {
        fail("credential_reference_not_allowed", "Credential reference kind is unsupported.");
      }
    }
  }
  const request: HostCommandRequestV0 = {
    version: 0,
    command: value.command,
    argv: [...value.argv],
    ...(credentialRefs === undefined ? {} : { credentialRefs }),
    ...(timeoutMs === undefined ? {} : { timeoutMs })
  };
  // No exemptions: fleet-ssh-script params travel as stableJson, which escapes
  // control characters, so no argv slot legitimately carries a raw newline.
  const strings = [request.command, ...request.argv];
  if (strings.some((value) => hasUnsafeUnicode(value))) {
    fail("invalid_host_command", "Host command contains unsafe text.");
  }
  if (containsRawSecret({ command: request.command, argv: request.argv })) {
    fail("invalid_host_command", "Host command contains secret-looking input.");
  }
  if (utf8Bytes(stableJson(request)) > HOST_COMMAND_MAX_CANONICAL_BYTES) {
    fail("invalid_host_command", "Host command canonical request exceeds the byte limit.");
  }
  return request;
}

function normalizeCredentials(
  request: HostCommandRequestV0,
  policies: readonly HostCommandCredentialPolicyV0[],
  resolverId: HostCommandResolverId
): HostCommandCredentialSlotV0[] {
  const refs = request.credentialRefs ?? {};
  const bySlot = new Map<string, HostCommandCredentialPolicyV0>();
  for (const policy of policies) {
    const slot = policy.slot.trim().toLowerCase();
    if (
      !slot ||
      bySlot.has(slot) ||
      !isSafeEnvName(policy.targetEnv) ||
      isForbiddenEnvTarget(policy.targetEnv) ||
      !CREDENTIAL_TARGETS_BY_RESOLVER[resolverId].has(policy.targetEnv)
    ) {
      fail("credential_reference_not_allowed", "Resolver credential policy is invalid.");
    }
    bySlot.set(slot, policy);
  }
  const supplied = new Map<string, HostCredentialReferenceV0>();
  for (const [slot, ref] of Object.entries(refs)) supplied.set(slot.trim().toLowerCase(), ref);
  for (const policy of policies) {
    if ((policy.required ?? true) && !supplied.has(policy.slot.trim().toLowerCase())) {
      fail("credential_reference_not_allowed", "A required credential slot is missing.");
    }
  }
  for (const slot of supplied.keys()) {
    if (!bySlot.has(slot)) fail("credential_reference_not_allowed", "Credential slot is not allowed by the resolver.");
  }
  const credentials: HostCommandCredentialSlotV0[] = [];
  for (const [slot, ref] of [...supplied.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    const policy = bySlot.get(slot)!;
    if (policy.allowedSourceKinds && !policy.allowedSourceKinds.includes(ref.kind)) {
      fail("credential_reference_not_allowed", "Credential source kind is not allowed for the slot.");
    }
    const source = ref.kind === "vault" ? ref.ref : ref.name;
    const allowed = ref.kind === "vault"
      ? Boolean(policy.allowedVaultRefs?.includes(source) || policy.allowedVaultPrefixes?.some((prefix) => source.startsWith(prefix)))
      : Boolean(policy.allowedHostEnvNames?.includes(source));
    if (!allowed) fail("credential_reference_not_allowed", "Credential reference is not allowlisted for the slot.");
    credentials.push({
      slot,
      targetEnv: policy.targetEnv,
      sourceKind: ref.kind,
      sourceRefHash: sha256({ kind: ref.kind, source })
    });
  }
  return credentials;
}

interface SqlToken {
  kind: "word" | "quoted" | "number" | "symbol" | "operator";
  text: string;
  depth: number;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let index = 0;
  let depth = 0;
  while (index < sql.length) {
    const code = sql.charCodeAt(index);
    if (code === 32 || code === 9 || code === 10 || code === 13) {
      index += 1;
      continue;
    }
    if (sql.startsWith("--", index) || sql.startsWith("/*", index) || sql.startsWith("$", index)) {
      fail("unsupported_host_command_shape", "SQL comments and uncertain quoting are not supported.");
    }
    if (code === 39 || code === 34) {
      const quote = code;
      let cursor = index + 1;
      let closed = false;
      while (cursor < sql.length) {
        if (sql.charCodeAt(cursor) === quote) {
          if (sql.charCodeAt(cursor + 1) === quote) {
            cursor += 2;
            continue;
          }
          closed = true;
          cursor += 1;
          break;
        }
        cursor += 1;
      }
      if (!closed) fail("unsupported_host_command_shape", "SQL quoting is incomplete.");
      tokens.push({ kind: "quoted", text: sql.slice(index, cursor), depth });
      index = cursor;
      continue;
    }
    if (isAsciiLetter(code)) {
      let cursor = index + 1;
      while (cursor < sql.length) {
        const next = sql.charCodeAt(cursor);
        if (!isAsciiLetter(next) && !isAsciiDigit(next) && next !== 36) break;
        cursor += 1;
      }
      tokens.push({ kind: "word", text: sql.slice(index, cursor).toLowerCase(), depth });
      index = cursor;
      continue;
    }
    if (isAsciiDigit(code)) {
      let cursor = index + 1;
      while (cursor < sql.length && (isAsciiDigit(sql.charCodeAt(cursor)) || sql.charCodeAt(cursor) === 46)) cursor += 1;
      tokens.push({ kind: "number", text: sql.slice(index, cursor), depth });
      index = cursor;
      continue;
    }
    const char = charAt(sql, index);
    if (char === "(") {
      tokens.push({ kind: "symbol", text: char, depth });
      depth += 1;
      index += 1;
      continue;
    }
    if (char === ")") {
      depth -= 1;
      if (depth < 0) fail("unsupported_host_command_shape", "SQL parentheses are unbalanced.");
      tokens.push({ kind: "symbol", text: char, depth });
      index += 1;
      continue;
    }
    if (",.;*+-/%=<>&!|[]:".includes(char)) {
      tokens.push({ kind: char === ";" || char === "," || char === "." ? "symbol" : "operator", text: char, depth });
      index += 1;
      continue;
    }
    fail("unsupported_host_command_shape", "SQL contains unsupported syntax.");
  }
  if (depth !== 0) fail("unsupported_host_command_shape", "SQL parentheses are unbalanced.");
  return tokens;
}

const SQL_FORBIDDEN_WORDS = new Set([
  "insert", "update", "delete", "merge", "create", "alter", "drop", "truncate",
  "grant", "revoke", "copy", "call", "do", "execute", "prepare", "deallocate",
  "begin", "commit", "rollback", "savepoint", "release", "lock", "vacuum", "analyze",
  "refresh", "reindex", "cluster", "comment", "security", "listen", "notify", "unlisten",
  "set", "reset", "discard", "checkpoint", "into", "for"
]);

const SQL_DANGEROUS_FUNCTIONS = new Set([
  "pg_read_file", "pg_read_binary_file", "pg_ls_dir", "pg_stat_file", "pg_read_file_v2",
  "lo_import", "lo_export", "dblink", "dblink_exec", "postgres_fdw_handler", "file_fdw_handler",
  "pg_terminate_backend", "pg_cancel_backend", "pg_reload_conf", "pg_rotate_logfile",
  "set_config", "nextval", "setval", "http_get", "http_post", "http_put", "http_delete",
  "query_export_to_s3"
]);

// Read-only relation-size introspection. These are pure catalog readers: they take an oid or a
// regclass/text name and return a byte count (or a formatted string) — no I/O outside the
// catalog, no session state, nothing writable. They are allowlisted because the sanctioned
// read-only tool previously refused them, which forced a reviewer measuring table growth onto
// `pg_class.relpages` arithmetic that silently EXCLUDES TOAST and therefore under-reports every
// relation with a large text/vector column (autoskill-0912 L5 §6 F2, GAP-1).
const SQL_ALLOWED_SIZE_FUNCTIONS = [
  "pg_total_relation_size", "pg_relation_size", "pg_indexes_size", "pg_table_size",
  "pg_size_pretty", "pg_database_size"
] as const;

const SQL_ALLOWED_FUNCTIONS = new Set([
  "count", "sum", "min", "max", "avg", "coalesce", "nullif", "lower", "upper",
  "length", "char_length", "substring", "trim", "date_trunc", "date_part", "extract",
  "now", "to_char", "greatest", "least", "round", "floor", "ceil", "abs", "json_build_object",
  "jsonb_build_object", "json_agg", "jsonb_agg", "array_agg",
  ...SQL_ALLOWED_SIZE_FUNCTIONS
]);

/** The read-only size functions the db-q guard accepts. Exported so a test can pin the exact set
 * rather than re-listing it, and so a future caller cannot widen it by accident. */
export const READ_ONLY_DB_QUERY_SIZE_FUNCTIONS_V1: readonly string[] = SQL_ALLOWED_SIZE_FUNCTIONS;

export function assertReadOnlyDbQueryV1(sql: string): void {
  const tokens = tokenizeSql(sql);
  if (!tokens.length) fail("unsupported_host_command_shape", "SQL query is empty.");
  const semicolons = tokens.filter((token) => token.text === ";");
  if (semicolons.length > 1 || (semicolons.length === 1 && tokens.at(-1)?.text !== ";")) {
    fail("unsupported_host_command_shape", "SQL must contain exactly one statement.");
  }
  const statement = semicolons.length ? tokens.slice(0, -1) : tokens;
  if (!statement.length) fail("unsupported_host_command_shape", "SQL query is empty.");
  const words = statement.filter((token) => token.kind === "word");
  if (words.some((token) => SQL_FORBIDDEN_WORDS.has(token.text))) {
    fail("unsupported_host_command_shape", "SQL is not provably read-only.");
  }
  if (words.some((token) => SQL_DANGEROUS_FUNCTIONS.has(token.text))) {
    fail("unsupported_host_command_shape", "SQL function is outside the read-only allowlist.");
  }
  const first = statement.find((token) => token.kind === "word");
  if (first?.text !== "select" && first?.text !== "with") {
    fail("unsupported_host_command_shape", "SQL must be SELECT or WITH ... SELECT.");
  }
  if (first.text === "with") {
    if (words[1]?.text === "recursive") fail("unsupported_host_command_shape", "SQL recursive CTEs are not supported.");
    const topLevelSelect = statement.find((token, index) => index > 0 && token.kind === "word" && token.text === "select" && token.depth === 0);
    const hasCteAs = statement.some((token) => token.kind === "word" && token.text === "as" && token.depth === 0);
    if (!topLevelSelect || !hasCteAs) fail("unsupported_host_command_shape", "WITH query is not provably a SELECT.");
  }
  for (let index = 0; index < statement.length - 1; index += 1) {
    const token = statement[index]!;
    const next = statement[index + 1]!;
    if (token.kind === "quoted" && token.text.startsWith('"') && next.text === "(") {
      fail("unsupported_host_command_shape", "SQL quoted function calls cannot be proven safe.");
    }
    if (token.kind !== "word" || next.text !== "(") continue;
    if (!SQL_ALLOWED_FUNCTIONS.has(token.text) && !["select", "from", "where", "case", "when", "as", "in", "exists", "over", "filter"].includes(token.text)) {
      fail("unsupported_host_command_shape", "SQL function call cannot be proven safe.");
    }
  }
}

function commandIs(request: HostCommandRequestV0, names: readonly string[]): boolean {
  return names.includes(request.command.toLowerCase());
}

export function isHostCommandResolverProfileEnabledV0(profile: HostCommandResolverProfileV0): boolean {
  return profile.resolverId === "db-cost-snapshot-v1"
    ? profile.enabled === true
    : profile.enabled !== false;
}

function assertExactDbCostCredentialProfile(profile: HostCommandResolverProfileV0): void {
  const expected = new Map([
    ["project-ref", "SUPABASE_PROJECT_REF"],
    ["access-token", "SUPABASE_ACCESS_TOKEN"]
  ] as const);
  const policies = profile.credentialSlots ?? [];
  const seenReferences = new Set<string>();
  if (policies.length !== expected.size) {
    fail("execution_scope_drift", "db-cost-snapshot-v1 requires the two exact Supabase credential slots.");
  }
  const seen = new Set<string>();
  for (const policy of policies) {
    const targetEnv = expected.get(policy.slot as "project-ref" | "access-token");
    const exactVaultRefs = policy.allowedVaultRefs ?? [];
    const exactHostEnvNames = policy.allowedHostEnvNames ?? [];
    const kinds = policy.allowedSourceKinds ?? [
      ...(exactVaultRefs.length ? ["vault" as const] : []),
      ...(exactHostEnvNames.length ? ["host-env" as const] : [])
    ];
    const references = [...exactVaultRefs, ...exactHostEnvNames];
    if (
      !targetEnv ||
      policy.targetEnv !== targetEnv ||
      policy.required === false ||
      seen.has(policy.slot) ||
      (policy.allowedVaultPrefixes?.length ?? 0) !== 0 ||
      new Set(kinds).size !== kinds.length ||
      new Set(exactVaultRefs).size !== exactVaultRefs.length ||
      new Set(exactHostEnvNames).size !== exactHostEnvNames.length ||
      exactVaultRefs.some((ref) => !isVaultCredentialRef(ref)) ||
      exactHostEnvNames.some((name) => !isSafeEnvName(name)) ||
      references.length !== 1 ||
      kinds.length === 0 ||
      (kinds.includes("vault") !== (exactVaultRefs.length > 0)) ||
      (kinds.includes("host-env") !== (exactHostEnvNames.length > 0)) ||
      references.some((reference) => seenReferences.has(reference))
    ) {
      fail("execution_scope_drift", "db-cost-snapshot-v1 credential references must use exact profile allowlists.");
    }
    seen.add(policy.slot);
    references.forEach((reference) => seenReferences.add(reference));
  }
}

function resolveDbCostSnapshot(input: HostCommandResolveInputV0): HostCommandResolverOutputV0 {
  const boundFiles = input.profile.boundFiles ?? [];
  if (
    boundFiles.length !== 1 ||
    basename(boundFiles[0]!.path) !== "db-q.mjs" ||
    (input.profile.allowedDestinations?.length ?? 0) !== 0 ||
    (input.profile.allowedHosts?.length ?? 0) !== 0
  ) {
    fail("execution_scope_drift", "db-cost-snapshot-v1 requires one exact pinned db-q.mjs bound file.");
  }
  assertExactDbCostCredentialProfile(input.profile);
  if (input.request.command !== "db-cost-snapshot") {
    fail("unsupported_host_command_shape", "db-cost-snapshot-v1 accepts only the exact db-cost-snapshot command.");
  }

  const statementId = input.request.argv[0];
  const statement = statementId === undefined
    ? undefined
    : DB_COST_SNAPSHOT_STATEMENTS[statementId as keyof typeof DB_COST_SNAPSHOT_STATEMENTS];
  if (!statement || statement.id !== statementId) {
    fail("unsupported_host_command_shape", "The db-cost statement id is not registered.");
  }
  const pagination = DB_COST_SNAPSHOT_PAGINATION[statementId as keyof typeof DB_COST_SNAPSHOT_PAGINATION];
  let offset: number | undefined;
  if (pagination) {
    if (input.request.argv.length !== 2) {
      fail("unsupported_host_command_shape", "The paginated db-cost statement requires exactly one offset.");
    }
    const rawOffset = input.request.argv[1]!;
    if (!/^(?:0|[1-9][0-9]*)$/u.test(rawOffset)) {
      fail("unsupported_host_command_shape", "The db-cost offset is not canonical.");
    }
    offset = Number(rawOffset);
    if (!Number.isSafeInteger(offset) || String(offset) !== rawOffset || !pagination.rendered.some((item) => item.offset === offset)) {
      fail("unsupported_host_command_shape", "The db-cost offset is not registered.");
    }
  } else if (input.request.argv.length !== 1) {
    fail("unsupported_host_command_shape", "The db-cost statement does not accept an offset or extra arguments.");
  }
  if (statementId === "Q22_NAMED_RAW_INDEX_DEFINITIONS" && input.profile.allowRawIndexDefinitions !== true) {
    fail("unsupported_host_command_shape", "Raw index definitions are disabled for this db-cost profile.");
  }
  if (input.request.timeoutMs !== undefined && input.request.timeoutMs > statement.clientBudgetMs) {
    fail("unsupported_host_command_shape", "The db-cost statement timeout exceeds its manifest client budget.");
  }

  let rendered: ReturnType<typeof renderDbCostSnapshotStatement>;
  try {
    rendered = renderDbCostSnapshotStatement(statementId, offset);
  } catch {
    fail("unsupported_host_command_shape", "The db-cost statement rendering is not registered.");
  }
  if (utf8Bytes(rendered.sql) !== rendered.bytes || rawUtf8Sha256(rendered.sql) !== rendered.sha256) {
    fail("execution_scope_drift", "The compiled db-cost statement integrity check failed.");
  }
  return {
    argv: [boundFiles[0]!.path, rendered.sql],
    credentials: normalizeCredentials(input.request, input.profile.credentialSlots ?? [], input.profile.resolverId),
    riskLevel: "read",
    timeoutMs: input.request.timeoutMs ?? statement.clientBudgetMs,
    inspection: {
      family: "database-cost-snapshot",
      statementId,
      sqlSha256: rendered.sha256,
      paginated: Boolean(pagination),
      ...(offset === undefined ? {} : { offset })
    }
  };
}

function resolveDbQuery(input: HostCommandResolveInputV0): HostCommandResolverOutputV0 {
  const script = input.profile.boundFiles?.[0];
  if (!script) fail("execution_scope_drift", "db-q-v1 requires a pinned bound script.");
  let sql: string | undefined;
  if (commandIs(input.request, ["db-q", "db-q.mjs"]) && input.request.argv.length === 1) {
    sql = input.request.argv[0];
  } else if (commandIs(input.request, ["node"]) && input.request.argv.length === 2 && basename(input.request.argv[0] ?? "") === "db-q.mjs") {
    sql = input.request.argv[1];
  }
  if (sql === undefined) fail("unsupported_host_command_shape", "db-q-v1 accepts one SQL argument.");
  assertReadOnlyDbQueryV1(sql);
  return {
    argv: [script.path, sql],
    credentials: normalizeCredentials(input.request, input.profile.credentialSlots ?? [], input.profile.resolverId),
    riskLevel: "read",
    inspection: { family: "database-read", singleStatement: true, readOnly: true }
  };
}

const GH_READ_FAMILIES = new Set(["api", "repo", "pr", "issue", "run", "release", "workflow"]);
const GH_FORBIDDEN = new Set(["alias", "extension", "auth", "config", "browse", "codespace"]);

function allowedGhHosts(profile: HostCommandResolverProfileV0): Set<string> {
  const hosts = new Set<string>();
  for (const rawHost of profile.allowedHosts ?? []) {
    const host = rawHost.toLowerCase();
    let parsed: URL;
    try {
      parsed = new URL(`https://${rawHost}/`);
    } catch {
      fail("execution_scope_drift", "gh resolver host allowlist is invalid.");
    }
    if (
      !rawHost ||
      rawHost !== rawHost.trim() ||
      parsed.username ||
      parsed.password ||
      parsed.host.toLowerCase() !== host ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash ||
      hosts.has(host)
    ) {
      fail("execution_scope_drift", "gh resolver host allowlist is invalid.");
    }
    hosts.add(host);
  }
  return hosts;
}

function assertGhHostAllowed(host: string, allowedHosts: ReadonlySet<string>): void {
  if (!allowedHosts.has(host.toLowerCase())) {
    fail("unsupported_host_command_shape", "GitHub host is not allowlisted.");
  }
}

function assertGhRepositorySelector(value: string, hosts: ReadonlySet<string>): boolean {
  if (value.includes("\\")) fail("unsupported_host_command_shape", "GitHub repository selector must not contain backslashes.");
  const parts = value.split("/");
  if (parts.length === 2 && parts.every(Boolean)) return false;
  if (parts.length === 3 && parts.every(Boolean)) {
    assertGhHostAllowed(parts[0]!, hosts);
    return true;
  }
  fail("unsupported_host_command_shape", "GitHub repository selector is invalid.");
}

function ghObjectUrlArgumentIndex(argv: readonly string[], family: string): number | undefined {
  if (!new Set(["pr", "issue"]).has(family) || argv[1]?.toLowerCase() !== "view") return undefined;
  const valueFlags = new Set(["-q", "--jq", "--json", "-t", "--template", "-R", "--repo"]);
  for (let index = 2; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (valueFlags.has(arg)) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return index;
  }
  return undefined;
}

function assertGhAuthority(argv: readonly string[], family: string, hosts: ReadonlySet<string>): void {
  if (family === "api" && argv[1]?.includes("\\")) {
    fail("unsupported_host_command_shape", "GitHub API endpoint must not contain backslashes.");
  }
  let selectsExplicitHost = false;
  let selectsImplicitHost = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    let repository: string | undefined;
    if (arg === "--repo" || arg === "-R") {
      repository = argv[index + 1];
      index += 1;
    } else if (arg.startsWith("--repo=")) {
      repository = arg.slice("--repo=".length);
    } else if (arg.startsWith("-R") && arg.length > 2) {
      repository = arg.slice(2).replace(/^=/, "");
    }
    if (repository !== undefined) {
      const explicit = assertGhRepositorySelector(repository, hosts);
      selectsExplicitHost ||= explicit;
      selectsImplicitHost ||= !explicit;
    }
  }

  if (family === "repo" && argv[1]?.toLowerCase() === "view") {
    const valueFlags = new Set(["-b", "--branch", "-q", "--jq", "--json", "-t", "--template"]);
    for (let index = 2; index < argv.length; index += 1) {
      const arg = argv[index]!;
      if (valueFlags.has(arg)) {
        index += 1;
        continue;
      }
      if (arg.startsWith("-")) continue;
      const explicit = assertGhRepositorySelector(arg, hosts);
      selectsExplicitHost ||= explicit;
      selectsImplicitHost ||= !explicit;
      break;
    }
  }

  const objectUrlIndex = ghObjectUrlArgumentIndex(argv, family);
  for (let index = family === "api" ? 1 : 2; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!/^https?:\/\//i.test(arg)) continue;
    if (arg.includes("\\")) fail("unsupported_host_command_shape", "GitHub URL must not contain backslashes.");
    let url: URL;
    try {
      url = new URL(arg);
    } catch {
      fail("unsupported_host_command_shape", "GitHub URL is invalid.");
    }
    if (url.protocol !== "https:" || url.username || url.password || url.port) {
      fail("unsupported_host_command_shape", "GitHub URL authority is not allowlisted.");
    }
    // gh's public REST endpoint belongs to the github.com profile authority.
    const host = family === "api" && url.hostname === "api.github.com" ? "github.com" : url.hostname;
    assertGhHostAllowed(host, hosts);
    if (index === objectUrlIndex) selectsExplicitHost = true;
  }
  if (!selectsExplicitHost || selectsImplicitHost) assertGhHostAllowed("github.com", hosts);
}

function resolveGh(input: HostCommandResolveInputV0): HostCommandResolverOutputV0 {
  const argv = input.request.argv;
  const family = argv[0]?.toLowerCase();
  if (!family || !GH_READ_FAMILIES.has(family) || GH_FORBIDDEN.has(family)) {
    fail("unsupported_host_command_shape", "gh command family is not allowlisted.");
  }
  if (argv.some((arg) => arg === "--web" || arg === "--editor" || arg === "--config" || arg === "--hostname" || arg.startsWith("--hostname="))) {
    fail("unsupported_host_command_shape", "gh option is not allowlisted.");
  }
  assertGhAuthority(argv, family, allowedGhHosts(input.profile));
  if (family === "api") {
    for (let index = 0; index < argv.length; index += 1) {
      const arg = argv[index]!;
      const method = arg === "-X" || arg === "--method"
        ? argv[index + 1]
        : arg.startsWith("--method=")
          ? arg.slice("--method=".length)
          : arg.startsWith("-X") && arg.length > 2
            ? arg.slice(2)
            : undefined;
      if (method !== undefined && method.toUpperCase() !== "GET") {
        fail("unsupported_host_command_shape", "gh api method must be GET.");
      }
    }
    if (argv.some((arg) =>
      arg === "--input" || arg.startsWith("--input=") ||
      arg === "--raw-field" || arg.startsWith("--raw-field=") ||
      arg === "--field" || arg.startsWith("--field=") ||
      arg === "-f" || (arg.startsWith("-f") && arg.length > 2) ||
      arg === "-F" || (arg.startsWith("-F") && arg.length > 2)
    )) {
      fail("unsupported_host_command_shape", "gh api mutation inputs are not allowlisted.");
    }
  } else {
    const action = argv[1]?.toLowerCase();
    if (action && !["list", "view", "status", "checks"].includes(action)) {
      fail("unsupported_host_command_shape", "gh action is not read-only.");
    }
  }
  return {
    argv: [...argv],
    credentials: normalizeCredentials(input.request, input.profile.credentialSlots ?? [], input.profile.resolverId),
    riskLevel: "read",
    inspection: { family: `gh-${family}`, readOnly: true }
  };
}

function posixShellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function buildFleetGitSshCommandV0(sshExecutablePath: string): string {
  return [posixShellQuote(sshExecutablePath), ...FLEET_GIT_SSH_ARGS_V0].join(" ");
}

const FLEET_SSH_RENDERER_IDS = new Set([
  "probe",
  "sync",
  "store-assertion",
  "mint-token",
  "harness-update",
  "sync-skills",
  "read-file",
  "fleet-command",
  "collect-lane"
]);
const FLEET_REMOTE_VERBS = new Set(["plan", "launch", "run", "attend", "status", "doctor", "halt", "resume"]);
const FLEET_FULL_COMMIT_SHA = /^[0-9a-f]{40}$/;
const FLEET_SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._\/-]*$/;
const FLEET_SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]*$/;
const FLEET_FORBIDDEN_ARTIFACT_ROOTS = [
  "/", "/bin", "/boot", "/dev", "/etc", "/proc", "/root", "/run", "/sbin", "/sys", "/usr", "/var/log", "/var/run"
] as const;
const FLEET_SECRET_ARTIFACT_NAME = /^(?:\.env(?:\..*)?|\.mcp\.json|\.netrc|\.npmrc|\.pypirc|auth\.json|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?)$|(?:credential|secret|token)|\.(?:key|keystore|p12|pem|pfx)$/iu;

function fleetParams(value: unknown, allowed: readonly string[], label: string): Record<string, unknown> {
  if (!isRecord(value)) fail("unsupported_host_command_shape", `${label} parameters must be an object.`);
  assertClosedKeys(value, allowed, `${label} parameters`);
  return value;
}

function fleetString(value: unknown, label: string, options: { maxBytes?: number; pattern?: RegExp } = {}): string {
  if (
    typeof value !== "string" || value.length === 0 || hasUnsafeUnicode(value) ||
    utf8Bytes(value) > (options.maxBytes ?? HOST_COMMAND_MAX_ARG_BYTES) ||
    (options.pattern !== undefined && !options.pattern.test(value))
  ) {
    fail("unsupported_host_command_shape", `${label} is invalid.`);
  }
  return value;
}

function fleetAbsolutePath(value: unknown, label: string): string {
  const path = fleetString(value, label);
  if (!posix.isAbsolute(path) || posix.normalize(path) !== path) {
    fail("unsupported_host_command_shape", `${label} must be a normalized absolute POSIX path.`);
  }
  return path;
}

function fleetArtifactPath(artifactRoot: string, targetPath: string): { relativePath: string } {
  const forbidden = FLEET_FORBIDDEN_ARTIFACT_ROOTS.find((root) =>
    artifactRoot === root || artifactRoot.startsWith(`${root}/`)
  );
  if (forbidden) {
    fail("unsupported_host_command_shape", "read-file artifact root is a protected system path.");
  }
  const relativePath = posix.relative(artifactRoot, targetPath);
  if (!relativePath || relativePath === ".." || relativePath.startsWith("../") || posix.isAbsolute(relativePath)) {
    fail("unsupported_host_command_shape", "read-file path must stay inside its declared artifact root.");
  }
  if (targetPath.split("/").some((part) => FLEET_SECRET_ARTIFACT_NAME.test(part))) {
    fail("unsupported_host_command_shape", "read-file path names a secret-bearing artifact.");
  }
  if (utf8Bytes(artifactRoot) + utf8Bytes(targetPath) > HOST_COMMAND_MAX_ARG_BYTES / 4) {
    fail("unsupported_host_command_shape", "read-file artifact identity exceeds the renderer byte budget.");
  }
  return { relativePath };
}

function fleetEnumArray<T extends string>(
  value: unknown,
  label: string,
  allowed: readonly T[]
): T[] {
  if (
    !Array.isArray(value) || value.length === 0 || value.length > allowed.length ||
    value.some((entry) => typeof entry !== "string" || !allowed.includes(entry as T)) ||
    new Set(value).size !== value.length
  ) {
    fail("unsupported_host_command_shape", `${label} is invalid.`);
  }
  return value as T[];
}

function fleetArgs(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > HOST_COMMAND_MAX_ARGC) {
    fail("unsupported_host_command_shape", "fleet-command args are invalid.");
  }
  return value.map((entry, index) => fleetString(entry, `fleet-command arg ${index}`));
}

function fleetShellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function parseFleetSshScriptRequestV1(value: unknown): FleetSshScriptRequestV1 {
  if (!isRecord(value)) fail("unsupported_host_command_shape", "fleet ssh renderer request must be an object.");
  assertClosedKeys(value, ["rendererId", "params"], "fleet ssh renderer request");
  const rendererId = fleetString(value.rendererId, "fleet ssh renderer id", { pattern: /^[a-z][a-z-]*$/ });
  if (!FLEET_SSH_RENDERER_IDS.has(rendererId)) {
    fail("unsupported_host_command_shape", "fleet ssh renderer id is not allowlisted.");
  }

  if (rendererId === "probe") {
    const params = fleetParams(value.params, ["repoPath", "envFile", "providers"], rendererId);
    return {
      rendererId,
      params: {
        repoPath: fleetAbsolutePath(params.repoPath, "probe repoPath"),
        envFile: fleetAbsolutePath(params.envFile, "probe envFile"),
        providers: fleetEnumArray(params.providers, "probe providers", ["codex", "claude"] as const)
      }
    };
  }
  if (rendererId === "sync") {
    const params = fleetParams(value.params, ["repoPath", "envFile", "surfaces", "requiredCommit"], rendererId);
    const requiredCommit = params.requiredCommit === undefined
      ? undefined
      : fleetString(params.requiredCommit, "sync requiredCommit", { pattern: FLEET_FULL_COMMIT_SHA });
    return {
      rendererId,
      params: {
        repoPath: fleetAbsolutePath(params.repoPath, "sync repoPath"),
        envFile: fleetAbsolutePath(params.envFile, "sync envFile"),
        surfaces: fleetEnumArray(params.surfaces, "sync surfaces", ["codex", "claude-code"] as const),
        ...(requiredCommit === undefined ? {} : { requiredCommit })
      }
    };
  }
  if (rendererId === "store-assertion") {
    const params = fleetParams(value.params, ["envFile"], rendererId);
    return { rendererId, params: { envFile: fleetAbsolutePath(params.envFile, "store-assertion envFile") } };
  }
  if (rendererId === "mint-token") {
    const params = fleetParams(value.params, ["repoPath", "envFile", "userId", "actorId", "expiresSeconds"], rendererId);
    if (!Number.isInteger(params.expiresSeconds) || Number(params.expiresSeconds) < 60 || Number(params.expiresSeconds) > 86_400) {
      fail("unsupported_host_command_shape", "mint-token expiresSeconds is invalid.");
    }
    return {
      rendererId,
      params: {
        repoPath: fleetAbsolutePath(params.repoPath, "mint-token repoPath"),
        envFile: fleetAbsolutePath(params.envFile, "mint-token envFile"),
        userId: fleetString(params.userId, "mint-token userId", { pattern: FLEET_SAFE_ID }),
        actorId: fleetString(params.actorId, "mint-token actorId", { pattern: FLEET_SAFE_ID }),
        expiresSeconds: Number(params.expiresSeconds)
      }
    };
  }
  if (rendererId === "harness-update") {
    const params = fleetParams(value.params, ["repoPath", "envFile", "surfaces"], rendererId);
    return {
      rendererId,
      params: {
        repoPath: fleetAbsolutePath(params.repoPath, "harness-update repoPath"),
        envFile: fleetAbsolutePath(params.envFile, "harness-update envFile"),
        surfaces: fleetEnumArray(params.surfaces, "harness-update surfaces", ["codex", "claude-code"] as const)
      }
    };
  }
  if (rendererId === "sync-skills") {
    const params = fleetParams(value.params, ["repoPath", "envFile"], rendererId);
    return {
      rendererId,
      params: {
        repoPath: fleetAbsolutePath(params.repoPath, "sync-skills repoPath"),
        envFile: fleetAbsolutePath(params.envFile, "sync-skills envFile")
      }
    };
  }
  if (rendererId === "read-file") {
    const params = fleetParams(value.params, ["artifactRoot", "path"], rendererId);
    const artifactRoot = fleetAbsolutePath(params.artifactRoot, "read-file artifactRoot");
    const path = fleetAbsolutePath(params.path, "read-file path");
    fleetArtifactPath(artifactRoot, path);
    return { rendererId, params: { artifactRoot, path } };
  }
  if (rendererId === "fleet-command") {
    const params = fleetParams(value.params, ["repoPath", "envFile", "verb", "args", "slice"], rendererId);
    const verb = fleetString(params.verb, "fleet-command verb");
    if (!FLEET_REMOTE_VERBS.has(verb)) {
      fail("unsupported_host_command_shape", "fleet-command verb is not allowlisted.");
    }
    const slice = params.slice === undefined
      ? undefined
      : fleetString(params.slice, "fleet-command slice", { maxBytes: 256, pattern: FLEET_SAFE_ID });
    return {
      rendererId,
      params: {
        repoPath: fleetAbsolutePath(params.repoPath, "fleet-command repoPath"),
        envFile: fleetAbsolutePath(params.envFile, "fleet-command envFile"),
        verb: verb as FleetRemoteVerbV1,
        args: fleetArgs(params.args),
        ...(slice === undefined ? {} : { slice })
      }
    } as FleetSshScriptRequestV1;
  }

  const params = fleetParams(value.params, ["worktreePath", "baseCommit", "branch", "publish"], rendererId);
  const branch = fleetString(params.branch, "collect-lane branch", { pattern: FLEET_SAFE_REF });
  if (branch.includes("..") || branch.endsWith(".") || branch.endsWith(".lock")) {
    fail("unsupported_host_command_shape", "collect-lane branch is invalid.");
  }
  if (typeof params.publish !== "boolean") {
    fail("unsupported_host_command_shape", "collect-lane publish is invalid.");
  }
  return {
    rendererId: "collect-lane",
    params: {
      worktreePath: fleetAbsolutePath(params.worktreePath, "collect-lane worktreePath"),
      baseCommit: fleetString(params.baseCommit, "collect-lane baseCommit", { pattern: FLEET_FULL_COMMIT_SHA }),
      branch,
      publish: params.publish
    }
  };
}

/** One remote line: how many codex models_cache entries lack `supports_reasoning_summaries`. */
const CODEX_MODELS_CACHE_PROBE =
  "node -e 'const fs=require(\"fs\");"
  + "const p=(process.env.CODEX_HOME||(process.env.HOME+\"/.codex\"))+\"/models_cache.json\";"
  + "try{const d=JSON.parse(fs.readFileSync(p,\"utf8\"));"
  + "const values=function(v){if(Array.isArray(v))return v;"
  + "if(!v||typeof v!==\"object\")return null;"
  + "if(Object.prototype.hasOwnProperty.call(v,\"models\")){const n=v.models;"
  + "return Array.isArray(n)?n:n&&typeof n===\"object\"?Object.values(n):null}"
  + "return Object.values(v)};const m=values(d);"
  + "if(!m||m.length===0||m.some(function(x){return !x||typeof x!==\"object\"||Array.isArray(x)}))throw new Error(\"schema\");"
  + "console.log(m.filter(function(x){return x&&typeof x===\"object\"&&x.supports_reasoning_summaries===undefined}).length)}"
  + "catch(e){console.log(e&&e.code===\"ENOENT\"?\"absent\":\"unreadable\")}'";

export function renderFleetSshScriptV1(value: FleetSshScriptRequestV1): string {
  const request = parseFleetSshScriptRequestV1(value);
  if (request.rendererId === "probe") {
    const codexDeclared = request.params.providers.includes("codex");
    const command = [
      "set -eu",
      "set -a",
      `. ${fleetShellQuote(request.params.envFile)}`,
      "set +a",
      `git -C ${fleetShellQuote(request.params.repoPath)} rev-parse --short HEAD`,
      "node --version",
      codexDeclared ? "codex --version" : "printf 'not-declared\\n'",
      `if test -f ${fleetShellQuote(posix.join(request.params.repoPath, "apps/cli/dist/hub-cli.bundle.mjs"))}; then printf 'true\\n'; else printf 'false\\n'; fi`,
      codexDeclared
        ? `stat -c %Y "\${CODEX_HOME:-$HOME/.codex}/auth.json" 2>/dev/null || printf '0\\n'`
        : "printf '0\\n'",
      `if test -x "$HOME/.local/bin/hub"; then printf 'true\\n'; else printf 'false\\n'; fi`,
      codexDeclared
        ? `if test -f "$HOME/.serai/agent.codex.json"; then printf 'true\\n'; else printf 'false\\n'; fi`
        : "printf 'false\\n'",
      `if test -n "\${SUPABASE_SERVICE_ROLE_KEY:-}" && { test -n "\${SUPABASE_URL:-}" || test -n "\${NEXT_PUBLIC_SUPABASE_URL:-}"; }; then printf 'true\\n'; else printf 'false\\n'; fi`,
      `if test -n "\${SERAI_HUB_TOKEN:-}"; then printf 'true\\n'; else printf 'false\\n'; fi`,
      // Codex models_cache health (G063). Two writers (a newer codex, and 0.144.3 itself)
      // can leave entries WITHOUT `supports_reasoning_summaries`, which the 0.144.3 renewal
      // parser requires — the fault that stalls or mass-kills lanes hours in. Count entries
      // missing the field; anything above zero is a lane-death risk. `absent` is healthy
      // (codex regenerates on demand); `unreadable` is the same fault class as a missing
      // field. Code-owned constant text with no interpolation, single-quoted with a body
      // that contains no single quote so it survives the ssh round-trip intact.
      codexDeclared ? CODEX_MODELS_CACHE_PROBE : "printf 'not-declared\\n'"
    ];
    if (request.params.providers.includes("claude")) {
      command.push(
        "if command -v claude >/dev/null 2>&1; then claude --version; else printf 'missing\\n'; fi",
        "if command -v claude >/dev/null 2>&1 && claude auth status --json >/dev/null 2>&1; then printf 'true\\n'; else printf 'false\\n'; fi",
        `if test -f "$HOME/.serai/agent.claude-code.json"; then printf 'true\\n'; else printf 'false\\n'; fi`
      );
    }
    return command.join("\n");
  }
  if (request.rendererId === "sync") {
    const requiredCommit = request.params.requiredCommit;
    const steps: Array<{ name: string; command: string }> = [
      { name: "fetch", command: "git fetch origin" },
      ...(requiredCommit
        ? [{
            name: "require-sha",
            command: `git cat-file -e ${fleetShellQuote(`${requiredCommit}^{commit}`)} || { printf '__SERAI_ERROR__require_sha_missing\\n' >&2; exit 44; }`
          }, {
            name: "require-origin-main",
            command: `test "$(git rev-parse ${fleetShellQuote("origin/main^{commit}")})" = "$(git rev-parse ${fleetShellQuote(`${requiredCommit}^{commit}`)})" || { printf '__SERAI_ERROR__require_sha_mismatch\\n' >&2; exit 45; }`
          }]
        : []),
      { name: "checkout-main", command: "git checkout main" },
      { name: "pull-main", command: "git pull --ff-only origin main" },
      ...(requiredCommit
        ? [{
            name: "require-head",
            command: `test "$(git rev-parse ${fleetShellQuote("HEAD^{commit}")})" = "$(git rev-parse ${fleetShellQuote(`${requiredCommit}^{commit}`)})" || { printf '__SERAI_ERROR__require_sha_mismatch\\n' >&2; exit 45; }`
          }]
        : []),
      { name: "install", command: "corepack pnpm install --prefer-offline" },
      { name: "build-core", command: "corepack pnpm --filter @serai/core build" },
      { name: "build-bench", command: "corepack pnpm --filter @serai/bench build" },
      { name: "build-mcp-server", command: "corepack pnpm --filter @serai/mcp-server build" },
      { name: "build-cli-bundle", command: "corepack pnpm --filter @serai/cli build" },
      {
        name: "harness-update",
        command: `node apps/cli/dist/hub-cli.bundle.mjs update --surfaces ${request.params.surfaces.join(",")} --json || printf '__SERAI_HARNESS_WARN__%s\\n' "$?" >&2`
      }
    ];
    const timed = (name: string, command: string): string[] => {
      const timer = `__serai_${name.replaceAll("-", "_")}_start`;
      return [
        `${timer}=$(date +%s%3N)`,
        command,
        `printf '__SERAI_STEP__${name}:%s\\n' "$(( $(date +%s%3N) - ${timer} ))"`
      ];
    };
    return [
      "set -euo pipefail",
      `cd ${fleetShellQuote(request.params.repoPath)}`,
      "set -a",
      `. ${fleetShellQuote(request.params.envFile)}`,
      "set +a",
      "printf '__SERAI_BEFORE__%s\\n' \"$(git rev-parse --short HEAD 2>/dev/null || printf missing)\"",
      ...steps.flatMap((step) => timed(step.name, step.command)),
      "printf '__SERAI_AFTER__%s\\n' \"$(git rev-parse --short HEAD)\""
    ].join("\n");
  }
  if (request.rendererId === "store-assertion") {
    return [
      "set -eu",
      `test -f ${fleetShellQuote(request.params.envFile)} || exit 44`,
      "set -a",
      `. ${fleetShellQuote(request.params.envFile)}`,
      "set +a",
      `if test -n "\${SUPABASE_SERVICE_ROLE_KEY:-}" && { test -n "\${SUPABASE_URL:-}" || test -n "\${NEXT_PUBLIC_SUPABASE_URL:-}"; } && [ "\${SERAI_RUNTIME_MODE:-}" != demo ] && [ "\${SERAI_FORCE_DEMO:-}" != 1 ] && [ "\${VEGRUN_FORCE_DEMO:-}" != 1 ]; then printf '__SERAI_STORE_OK__1\\n'; else exit 45; fi`
    ].join("\n");
  }
  if (request.rendererId === "mint-token") {
    return [
      `cd ${fleetShellQuote(request.params.repoPath)} &&`,
      "node scripts/fleet-host-mint-token.mjs",
      `--env-file ${fleetShellQuote(request.params.envFile)}`,
      `--config ${fleetShellQuote(posix.join(request.params.repoPath, ".serai/config.json"))}`,
      `--user ${fleetShellQuote(request.params.userId)}`,
      `--actor ${fleetShellQuote(request.params.actorId)}`,
      `--expires-seconds ${request.params.expiresSeconds}`
    ].join(" ");
  }
  if (request.rendererId === "harness-update") {
    return `cd ${fleetShellQuote(request.params.repoPath)} && set -a && . ${fleetShellQuote(request.params.envFile)} && set +a && node apps/cli/dist/hub-cli.bundle.mjs update --surfaces ${request.params.surfaces.join(",")} --json`;
  }
  if (request.rendererId === "sync-skills") {
    return `cd ${fleetShellQuote(request.params.repoPath)} && set -a && . ${fleetShellQuote(request.params.envFile)} && set +a && node apps/cli/dist/hub-cli.bundle.mjs sync-skills --pull --apply --json`;
  }
  if (request.rendererId === "read-file") {
    return [
      "set -eu",
      `__serai_artifact_root=$(realpath ${fleetShellQuote(request.params.artifactRoot)}) || { printf '__SERAI_ARTIFACT_ROOT_VIOLATION__root\\n' >&2; exit 44; }`,
      `test "$__serai_artifact_root" = ${fleetShellQuote(request.params.artifactRoot)} || { printf '__SERAI_ARTIFACT_ROOT_VIOLATION__root_identity\\n' >&2; exit 45; }`,
      `__serai_artifact_target=$(realpath ${fleetShellQuote(request.params.path)}) || { printf '__SERAI_ARTIFACT_ROOT_VIOLATION__target\\n' >&2; exit 44; }`,
      `test "$__serai_artifact_target" = ${fleetShellQuote(request.params.path)} || { printf '__SERAI_ARTIFACT_ROOT_VIOLATION__target_identity\\n' >&2; exit 45; }`,
      `case "$__serai_artifact_target" in "$__serai_artifact_root"/*) ;; *) printf '__SERAI_ARTIFACT_ROOT_VIOLATION__escape\\n' >&2; exit 46 ;; esac`,
      `test -f "$__serai_artifact_target" || { printf '__SERAI_ARTIFACT_ROOT_VIOLATION__not_file\\n' >&2; exit 47; }`,
      `cat -- "$__serai_artifact_target"`
    ].join("\n");
  }
  if (request.rendererId === "fleet-command") {
    const fenced = request.params.slice && (request.params.verb === "run" || request.params.verb === "resume")
      ? `systemd-run --scope --slice=${fleetShellQuote(request.params.slice)} --collect --quiet `
      : "";
    const remoteArgs = request.params.args.map(fleetShellQuote).join(" ");
    return [
      `cd ${fleetShellQuote(request.params.repoPath)} && set -a`,
      `. ${fleetShellQuote(request.params.envFile)}`,
      "set +a",
      `${fenced}node apps/cli/dist/hub-cli.bundle.mjs fleet ${request.params.verb}${remoteArgs ? ` ${remoteArgs}` : ""}`
    ].join("; ");
  }
  if (request.rendererId === "collect-lane") {
    const collect = request.params;
    const range = `${collect.baseCommit}..HEAD`;
    return [
      "set -euo pipefail",
      `__serai_count=$(git -C ${fleetShellQuote(collect.worktreePath)} rev-list ${fleetShellQuote(range)} --count)`,
      "__serai_sha=''",
      ...(collect.publish ? [
        "if [ \"$__serai_count\" -gt 0 ]; then",
        `  git -C ${fleetShellQuote(collect.worktreePath)} branch -f ${fleetShellQuote(collect.branch)} HEAD >/dev/null`,
        `  __serai_sha=$(git -C ${fleetShellQuote(collect.worktreePath)} rev-parse HEAD)`,
        "fi"
      ] : []),
      "printf '__SERAI_COLLECT__%s\\t%s\\n' \"$__serai_count\" \"$__serai_sha\""
    ].join("\n");
  }
  throw new Error(`unknown fleet ssh renderer: ${(request as { rendererId: string }).rendererId}`);
}

export function fleetSshScriptRequestArgvV1(destination: string, value: FleetSshScriptRequestV1): string[] {
  const request = parseFleetSshScriptRequestV1(value);
  return [destination, request.rendererId, stableJson(request.params)];
}

function resolveFleetSshScript(input: HostCommandResolveInputV0): HostCommandResolverOutputV0 {
  const [destination, rendererId, paramsJson, ...extra] = input.request.argv;
  if (!destination || !rendererId || !paramsJson || extra.length > 0) {
    fail("unsupported_host_command_shape", "fleet ssh script requires one destination, renderer id, and canonical parameter object.");
  }
  if (destination.includes("\\") || !input.profile.allowedDestinations?.includes(destination)) {
    fail("unsupported_host_command_shape", "fleet ssh destination is not allowlisted.");
  }
  let rawParams: unknown;
  try {
    rawParams = JSON.parse(paramsJson) as unknown;
  } catch {
    fail("unsupported_host_command_shape", "fleet ssh renderer parameters must be valid canonical JSON.");
  }
  const request = parseFleetSshScriptRequestV1({ rendererId, params: rawParams });
  if (stableJson(request.params) !== paramsJson) {
    fail("unsupported_host_command_shape", "fleet ssh renderer parameters must use canonical JSON.");
  }
  const remoteScript = renderFleetSshScriptV1(request);
  const targetIdentity = request.rendererId === "read-file"
    ? (() => {
        if (!input.profile.allowedArtifactRoots?.includes(request.params.artifactRoot)) {
          fail("unsupported_host_command_shape", "read-file artifact root is not allowlisted by the resolver profile.");
        }
        const { relativePath } = fleetArtifactPath(request.params.artifactRoot, request.params.path);
        return {
          kind: "approved-artifact" as const,
          rootHash: sha256(request.params.artifactRoot),
          relativePath,
          targetHash: sha256(request.params.path)
        };
      })()
    : undefined;
  return {
    argv: [...FLEET_REMOTE_SSH_BASE_ARGS_V0, destination, remoteScript],
    credentials: normalizeCredentials(input.request, input.profile.credentialSlots ?? [], input.profile.resolverId),
    riskLevel: "external",
    inspection: {
      family: `fleet-remote-ssh-${request.rendererId}`,
      rendererId: request.rendererId,
      remoteScriptHash: sha256(remoteScript),
      destinationHash: sha256(destination),
      localShell: false,
      remoteShell: true,
      hardenedArgv: true
    },
    ...(targetIdentity === undefined ? {} : { targetIdentity }),
    ...(input.profile.outputLimitBytes === undefined ? {} : { outputLimitBytes: input.profile.outputLimitBytes })
  };
}

const FLEET_GIT_REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const FLEET_GIT_REFSPEC = /^\+refs\/heads\/fleet\/([A-Za-z0-9][A-Za-z0-9._-]*)\/\*:refs\/remotes\/([A-Za-z0-9][A-Za-z0-9._-]*)\/fleet\/([A-Za-z0-9][A-Za-z0-9._-]*)\/\*$/;

function allowedFleetGitDestination(profile: HostCommandResolverProfileV0, value: string): boolean {
  return !value.includes("\\") && profile.allowedDestinations?.includes(value) === true;
}

function fleetGitFamily(input: HostCommandResolveInputV0): string {
  const argv = input.request.argv;
  if (
    argv.length === 4 && argv[0] === "merge-base" && argv[1] === "--is-ancestor" &&
    argv[2] === "HEAD" && argv[3] === "origin/main" &&
    allowedFleetGitDestination(input.profile, "origin")
  ) return "merge-base-is-ancestor";

  if (argv[0] === "fetch" && argv.length === 3) {
    const remote = argv[1];
    const ref = argv[2];
    if (!remote || !FLEET_GIT_REMOTE_NAME.test(remote) || !allowedFleetGitDestination(input.profile, remote)) {
      fail("unsupported_host_command_shape", "fleet git fetch remote is not allowlisted.");
    }
    if (remote === "origin" && ref === "main") return "fetch-main";
    const refspec = ref?.match(FLEET_GIT_REFSPEC);
    if (refspec && refspec[1] === refspec[3] && refspec[2] === remote) return "fetch-fleet-branches";
    fail("unsupported_host_command_shape", "fleet git fetch refspec is not allowlisted.");
  }

  if (argv[0] === "remote" && argv.length === 3 && argv[1] === "get-url") {
    const remote = argv[2];
    if (remote && FLEET_GIT_REMOTE_NAME.test(remote) && allowedFleetGitDestination(input.profile, remote)) {
      return "remote-get-url";
    }
    fail("unsupported_host_command_shape", "fleet git remote is not allowlisted.");
  }

  if (argv[0] === "remote" && argv.length === 4 && (argv[1] === "add" || argv[1] === "set-url")) {
    const remote = argv[2];
    const url = argv[3];
    if (
      remote && url && FLEET_GIT_REMOTE_NAME.test(remote) && url.startsWith("ssh://") &&
      allowedFleetGitDestination(input.profile, remote) && allowedFleetGitDestination(input.profile, url)
    ) return argv[1] === "add" ? "remote-add" : "remote-set-url";
    fail("unsupported_host_command_shape", "fleet git remote URL is not allowlisted.");
  }

  fail("unsupported_host_command_shape", "fleet git command shape is not allowlisted.");
}

function resolveFleetGit(input: HostCommandResolveInputV0): HostCommandResolverOutputV0 {
  const boundFiles = input.profile.boundFiles ?? [];
  if (boundFiles.length !== 1 || !input.profile.workingDirectory) {
    fail("unsupported_host_command_shape", "fleet git requires one pinned ssh executable and one working directory.");
  }
  const family = fleetGitFamily(input);
  const gitSshCommand = buildFleetGitSshCommandV0(boundFiles[0]!.path);
  return {
    argv: [...input.request.argv],
    credentials: normalizeCredentials(input.request, input.profile.credentialSlots ?? [], input.profile.resolverId),
    riskLevel: "external",
    inspection: {
      family: `fleet-git-${family}`,
      gitSshExecutableSha256: boundFiles[0]!.sha256,
      gitSshCommandHash: sha256(gitSshCommand),
      gitSshPinned: true,
      localShell: false
    },
    workingDirectory: input.profile.workingDirectory,
    environment: {
      GIT_TERMINAL_PROMPT: "0",
      GIT_SSH_COMMAND: gitSshCommand
    },
    ...(input.profile.outputLimitBytes === undefined ? {} : { outputLimitBytes: input.profile.outputLimitBytes })
  };
}

// OpenSSH sends the remote argv through the remote account's shell, so a token
// character denylist is not a command-family policy. Keep v0 deliberately
// typed: each allowed remote operation must have an exact, reviewed shape.
function isAllowlistedSshRemoteCommand(argv: readonly string[]): boolean {
  return argv.length === 1 && argv[0] === "uptime";
}

function resolveSsh(input: HostCommandResolveInputV0): HostCommandResolverOutputV0 {
  const argv = input.request.argv;
  if (!argv.length) fail("unsupported_host_command_shape", "ssh destination is required.");
  if (argv[0]?.startsWith("-")) {
    fail("unsupported_host_command_shape", "ssh option is not allowlisted.");
  }
  const destinationIndex = 0;
  const destination = argv[destinationIndex];
  if (!destination || destination.includes("\\") || !input.profile.allowedDestinations?.includes(destination)) {
    fail("unsupported_host_command_shape", "ssh destination is not allowlisted.");
  }
  const remoteArgv = argv.slice(destinationIndex + 1);
  if (!isAllowlistedSshRemoteCommand(remoteArgv)) {
    fail("unsupported_host_command_shape", "ssh remote command shape is not allowlisted.");
  }
  return {
    argv: [...argv],
    credentials: normalizeCredentials(input.request, input.profile.credentialSlots ?? [], input.profile.resolverId),
    riskLevel: "external",
    inspection: { family: "ssh-remote-command", destinationHash: sha256(destination), safeTokens: true }
  };
}

const SUPABASE_ALLOWED = new Set(["projects:list", "functions:list", "migration:list"]);
const SUPABASE_PERMANENTLY_DENIED_COMMANDS = new Set(["status"]);
const SUPABASE_FORBIDDEN_WORDS = new Set(["login", "link", "unlink", "deploy", "push", "reset", "repair", "apply", "secrets"]);

/**
 * Policy-only seam shared by the production resolver and its allowlist-evolution
 * regression. `allowedFamilies` is not request/profile input, so callers cannot
 * use this helper to widen host-command authority.
 * @internal
 */
export function resolveSupabaseCommandFamilyV0(
  argv: readonly string[],
  allowedFamilies: ReadonlySet<string> = SUPABASE_ALLOWED
): string {
  if (!argv.length) {
    fail("unsupported_host_command_shape", "Supabase command family is forbidden.");
  }
  if (SUPABASE_PERMANENTLY_DENIED_COMMANDS.has(argv[0]!.toLowerCase())) {
    fail(
      "unsupported_host_command_shape",
      "Supabase status is permanently denied because its output can expose local service credentials; use hub health for Serai readiness or the Supabase dashboard for provider status."
    );
  }
  if (argv.some((arg) => SUPABASE_FORBIDDEN_WORDS.has(arg.toLowerCase()))) {
    fail("unsupported_host_command_shape", "Supabase command family is forbidden.");
  }
  const family = `${argv[0]}:${argv[1] ?? ""}`;
  if (!allowedFamilies.has(family)) fail("unsupported_host_command_shape", "Supabase command family is not allowlisted.");
  return family;
}

function resolveSupabase(input: HostCommandResolveInputV0): HostCommandResolverOutputV0 {
  const argv = input.request.argv;
  const family = resolveSupabaseCommandFamilyV0(argv);
  if (argv.some((arg) => arg === "--password" || arg.startsWith("--password=") || arg === "--access-token" || arg.startsWith("--access-token=") || arg === "--workdir" || arg.startsWith("--workdir="))) {
    fail("unsupported_host_command_shape", "Supabase option is not allowlisted.");
  }
  return {
    argv: [...argv],
    credentials: normalizeCredentials(input.request, input.profile.credentialSlots ?? [], input.profile.resolverId),
    riskLevel: "external",
    inspection: { family: `supabase-${family.replace(":", "-")}`, deploy: false }
  };
}

export const BUILTIN_HOST_COMMAND_RESOLVERS: readonly HostCommandResolverV0[] = [
  {
    id: "db-q-v1",
    matches: (request, profile) => profile.resolverId === "db-q-v1" && commandIs(request, ["db-q", "db-q.mjs", "node"]),
    resolve: resolveDbQuery
  },
  {
    id: "db-cost-snapshot-v1",
    matches: (request, profile) => profile.resolverId === "db-cost-snapshot-v1" && request.command === "db-cost-snapshot",
    resolve: resolveDbCostSnapshot
  },
  {
    id: "git-v1",
    matches: (request, profile) => profile.resolverId === "git-v1" && request.command === "fleet-git",
    resolve: resolveFleetGit
  },
  {
    id: "gh-v1",
    matches: (request, profile) => profile.resolverId === "gh-v1" && commandIs(request, ["gh"]),
    resolve: resolveGh
  },
  {
    id: "ssh-script-v1",
    matches: (request, profile) => profile.resolverId === "ssh-script-v1" && request.command === "fleet-ssh-script",
    resolve: resolveFleetSshScript
  },
  {
    id: "ssh-v1",
    matches: (request, profile) => profile.resolverId === "ssh-v1" && commandIs(request, ["ssh"]),
    resolve: resolveSsh
  },
  {
    id: "supabase-cli-v1",
    matches: (request, profile) => profile.resolverId === "supabase-cli-v1" && commandIs(request, ["supabase"]),
    resolve: resolveSupabase
  }
] as const;

export async function normalizeHostCommandV0(input: {
  request: unknown;
  scope: HostCommandScopeV0;
  runtime: HostCommandNormalizationRuntimeV0;
  resolvers?: readonly HostCommandResolverV0[];
}): Promise<HostCommandResolveResultV0> {
  const request = parseRequest(input.request);
  const profiles = (await input.runtime.profiles()).filter(isHostCommandResolverProfileEnabledV0);
  const resolvers = input.resolvers ?? BUILTIN_HOST_COMMAND_RESOLVERS;
  const matches = resolvers.flatMap((resolver) => profiles
    .filter((profile) => profile.resolverId === resolver.id && resolver.matches(request, profile))
    .map((profile) => ({ resolver, profile })));
  if (matches.length !== 1) fail("unsupported_host_command_shape", "Host command must match exactly one resolver profile.");
  const { resolver, profile } = matches[0]!;
  if (
    ((profile.allowedArtifactRoots?.length ?? 0) > 0 && resolver.id !== "ssh-script-v1") ||
    profile.allowedArtifactRoots?.some((root) =>
      !posix.isAbsolute(root) || posix.normalize(root) !== root || hasUnsafeUnicode(root)
    ) ||
    new Set(profile.allowedArtifactRoots ?? []).size !== (profile.allowedArtifactRoots?.length ?? 0)
  ) {
    fail("execution_scope_drift", "Resolver artifact-root allowlist is invalid.");
  }
  if (!isAbsolutePath(profile.executablePath) || !isSha256(profile.executableSha256)) {
    fail("execution_scope_drift", "Resolver executable pin is invalid.");
  }
  const resolvedExecutable = await input.runtime.realpath(profile.executablePath);
  // A realpath mismatch is either a config error (the pin names a symlink such as a
  // package-manager bin link) or a swapped path. Nothing here can tell which, so the refusal
  // names the contract and the tamper reading instead of telling the operator to re-pin.
  if (resolvedExecutable !== profile.executablePath) {
    fail(
      "execution_scope_drift",
      "Resolver executable path changed: executablePath does not resolve to itself. Secure profiles pin the resolved real path (not a symlink such as a package-manager bin link) with that file's SHA-256; if the pin already named a real file, treat this as possible tampering and verify the new target before re-pinning."
    );
  }
  const executableSha256 = await input.runtime.sha256File(profile.executablePath);
  if (executableSha256 !== profile.executableSha256) fail("execution_scope_drift", "Resolver executable hash changed.");
  const hostId = await input.runtime.hostId();
  if (!hostId || hasUnsafeUnicode(hostId)) fail("execution_scope_drift", "Host identity is unavailable.");
  const output = resolver.resolve({ request, scope: input.scope, hostId, profile });
  const unsafeResolverOutput = (arg: string, index: number): boolean =>
    (resolver.id === "db-cost-snapshot-v1" && index === 1) ||
    (resolver.id === "ssh-script-v1" && index === output.argv.length - 1)
      ? hasUnsafeUnicode(arg.replaceAll("\n", ""))
      : hasUnsafeUnicode(arg);
  if (output.argv.length > HOST_COMMAND_MAX_ARGC || output.argv.some((arg, index) => utf8Bytes(arg) > HOST_COMMAND_MAX_ARG_BYTES || unsafeResolverOutput(arg, index))) {
    fail("invalid_host_command", "Resolver output violates argument bounds.");
  }
  if (output.workingDirectory !== undefined) {
    if (!isAbsolutePath(output.workingDirectory)) fail("execution_scope_drift", "Resolver working directory pin is invalid.");
    const realWorkingDirectory = await input.runtime.realpath(output.workingDirectory);
    if (realWorkingDirectory !== output.workingDirectory) fail("execution_scope_drift", "Resolver working directory changed.");
  }
  if (output.environment !== undefined) {
    const entries = Object.entries(output.environment);
    const exactFleetGitEnvironment = resolver.id === "git-v1" &&
      entries.length === 2 &&
      output.environment.GIT_TERMINAL_PROMPT === "0" &&
      output.environment.GIT_SSH_COMMAND === buildFleetGitSshCommandV0(profile.boundFiles?.[0]?.path ?? "");
    if (!exactFleetGitEnvironment || entries.some(([name, value]) => !name || hasUnsafeUnicode(name) || hasUnsafeUnicode(value))) {
      fail("invalid_host_command", "Resolver output environment is not allowlisted.");
    }
  }
  if (output.targetIdentity !== undefined) {
    const target = output.targetIdentity;
    if (
      resolver.id !== "ssh-script-v1" || target.kind !== "approved-artifact" ||
      !isSha256(target.rootHash) || !isSha256(target.targetHash) ||
      !target.relativePath || posix.isAbsolute(target.relativePath) ||
      posix.normalize(target.relativePath) !== target.relativePath ||
      target.relativePath === ".." || target.relativePath.startsWith("../") ||
      hasUnsafeUnicode(target.relativePath)
    ) {
      fail("invalid_host_command", "Resolver output artifact target identity is invalid.");
    }
  }
  const boundFiles: HostCommandBoundFileV0[] = [];
  for (const bound of profile.boundFiles ?? []) {
    if (!isAbsolutePath(bound.path) || !isSha256(bound.sha256)) fail("execution_scope_drift", "Bound file pin is invalid.");
    const real = await input.runtime.realpath(bound.path);
    if (real !== bound.path) fail("execution_scope_drift", "Bound file path changed.");
    const actual = await input.runtime.sha256File(bound.path);
    if (actual !== bound.sha256) fail("execution_scope_drift", "Bound file hash changed.");
    boundFiles.push({ path: bound.path, sha256: actual });
  }
  const timeoutMs = output.timeoutMs ?? request.timeoutMs ?? HOST_COMMAND_DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > hostCommandMaxTimeoutMsV0(resolver.id)) {
    fail("invalid_host_command", "Resolver output timeout is outside the allowed range.");
  }
  const outputLimitBytes = output.outputLimitBytes ?? HOST_COMMAND_MAX_OUTPUT_BYTES;
  if (!hostCommandOutputLimitAllowedV0(resolver.id, outputLimitBytes)) {
    fail("invalid_host_command", "Resolver output limit is outside the allowed range.");
  }
  const descriptor: NormalizedHostCommandDescriptorV0 = {
    version: 0,
    resolverId: resolver.id,
    hostId,
    executablePath: profile.executablePath,
    executableSha256,
    argv: output.argv,
    argvHash: sha256(output.argv),
    boundFiles,
    credentials: output.credentials,
    timeoutMs,
    outputLimitBytes,
    riskLevel: output.riskLevel,
    inspection: output.inspection,
    ...(output.targetIdentity === undefined ? {} : { targetIdentity: output.targetIdentity }),
    ...(output.workingDirectory === undefined ? {} : { workingDirectory: output.workingDirectory }),
    ...(output.environment === undefined ? {} : { environment: output.environment })
  };
  const canonicalJson = stableJson(descriptor);
  if (utf8Bytes(canonicalJson) > HOST_COMMAND_MAX_CANONICAL_BYTES) {
    fail("invalid_host_command", "Host command canonical descriptor exceeds the byte limit.");
  }
  return { descriptor, descriptorHash: sha256(descriptor), canonicalJson };
}

export async function revalidateHostCommandExecutionScopeV0(input: {
  descriptor: NormalizedHostCommandDescriptorV0;
  runtime: Pick<HostCommandNormalizationRuntimeV0, "hostId" | "realpath" | "sha256File">;
}): Promise<void> {
  const hostId = await input.runtime.hostId();
  if (hostId !== input.descriptor.hostId) fail("execution_scope_drift", "Host identity changed before execution.");
  if (await input.runtime.realpath(input.descriptor.executablePath) !== input.descriptor.executablePath) {
    fail("execution_scope_drift", "Executable path changed before execution.");
  }
  if (await input.runtime.sha256File(input.descriptor.executablePath) !== input.descriptor.executableSha256) {
    fail("execution_scope_drift", "Executable hash changed before execution.");
  }
  for (const bound of input.descriptor.boundFiles) {
    if (await input.runtime.realpath(bound.path) !== bound.path || await input.runtime.sha256File(bound.path) !== bound.sha256) {
      fail("execution_scope_drift", "Bound file changed before execution.");
    }
  }
  if (
    input.descriptor.workingDirectory !== undefined &&
    await input.runtime.realpath(input.descriptor.workingDirectory) !== input.descriptor.workingDirectory
  ) fail("execution_scope_drift", "Working directory changed before execution.");
}

export function hostCommandSafeEnvelopeV0(
  descriptor: NormalizedHostCommandDescriptorV0,
  descriptorHash = sha256(descriptor)
): HostCommandSafeEnvelopeV0 {
  return {
    version: 0,
    resolverId: descriptor.resolverId,
    commandBasename: basename(descriptor.executablePath),
    hostIdHash: sha256(descriptor.hostId),
    descriptorHash,
    argvHash: descriptor.argvHash,
    argCount: descriptor.argv.length,
    credentialCount: descriptor.credentials.length,
    credentialKinds: descriptor.credentials.map((credential) => credential.sourceKind),
    boundFileHashes: descriptor.boundFiles.map((file) => file.sha256),
    timeoutMs: descriptor.timeoutMs,
    outputLimitBytes: descriptor.outputLimitBytes,
    ...(descriptor.targetIdentity === undefined ? {} : { targetIdentity: descriptor.targetIdentity }),
    ...(descriptor.workingDirectory === undefined ? {} : { workingDirectoryHash: sha256(descriptor.workingDirectory) }),
    ...(descriptor.environment === undefined ? {} : { environmentHash: sha256(descriptor.environment) })
  };
}

export function buildEphemeralHostCommandToolV0(input: {
  workspaceId: UUID;
  projectId?: UUID;
  descriptor: NormalizedHostCommandDescriptorV0;
}): ToolCatalogEntry {
  const name = `host.command.${input.descriptor.resolverId}`;
  const credentialProperties = Object.fromEntries(input.descriptor.credentials.map((credential) => [
    credential.slot,
    {
      oneOf: [
        {
          type: "object",
          additionalProperties: false,
          required: ["kind", "ref"],
          properties: { kind: { const: "vault" }, ref: { type: "string", pattern: "^vault://" } }
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["kind", "name"],
          properties: { kind: { const: "host-env" }, name: { type: "string" } }
        }
      ]
    }
  ]));
  return {
    id: name,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: input.projectId ? "project" : "global",
    provider: "manual",
    providerToolSlug: input.descriptor.resolverId,
    name,
    namespace: "host.command",
    description: `Governed host command resolver ${input.descriptor.resolverId}.`,
    riskLevel: input.descriptor.riskLevel,
    requiresApproval: true,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["version", "command", "argv"],
      properties: {
        version: { const: 0 },
        command: { type: "string" },
        argv: { type: "array", items: { type: "string" }, maxItems: HOST_COMMAND_MAX_ARGC },
        credentialRefs: {
          type: "object",
          additionalProperties: false,
          required: input.descriptor.credentials.map((credential) => credential.slot),
          properties: credentialProperties
        },
        timeoutMs: { type: "integer", minimum: 1, maximum: hostCommandMaxTimeoutMsV0(input.descriptor.resolverId) }
      }
    },
    executorBackend: "host-command",
    status: "active",
    metadata: {
      ephemeral: true,
      persisted: false,
      resolverId: input.descriptor.resolverId,
      inspection: input.descriptor.inspection
    }
  };
}
