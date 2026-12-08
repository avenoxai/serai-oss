import { secretRedactionPatterns, seraiSecretPatterns } from "./secret-patterns.js";
import type { ExtensionRuntimeDescriptor, McpStreamableHttpDescriptor, McpStdioDescriptor } from "./types.js";

// G054 (triage-0821): every vendor-prefix shape needs a LEFT boundary. Without one,
// the two-letter-prefix shape matches inside an ordinary hyphenated word — several real
// repo paths contain it, so even `git add` of such a file classified as
// credential_exposure and denied.
// `(?<![A-Za-z0-9])` rather than `\b`: a real carrier is often `OPENAI_` + the prefix, and
// a word boundary would silently STOP detecting that, which would be a relaxation.
const RAW_SECRET_VALUE_PATTERNS: RegExp[] = [
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}/,
  /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{16,}/,
  /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9_]{16,}/,
  /(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{16,}/,
  /bearer\s+[A-Za-z0-9._-]{16,}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  ...secretRedactionPatterns.map(({ pattern }) => new RegExp(pattern.source, pattern.flags.replaceAll("g", ""))),
  // T1-4: Serai's own token formats must hard-block in descriptors like any provider's.
  ...seraiSecretPatterns()
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${field} must be an array of strings.`);
  }
  return value;
}

const CREDENTIAL_ENV_KEY_PATTERN = /^[A-Z_][A-Z0-9_]*$/;
const RESERVED_CREDENTIAL_ENV_KEYS = new Set([
  "PATH",
  "NODE_OPTIONS",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "PYTHONPATH",
  "RUBYOPT",
  "HOME",
  "SHELL",
  "PWD",
  "TMPDIR",
  "USER",
  "LOGNAME"
]);
export const LOCAL_MCP_STDIO_ALLOWLIST_ENV = "SERAI_LOCAL_MCP_STDIO_ALLOWLIST";
export const MCP_STDIO_HOST_ALLOWLIST_FAILURE = "stdio MCP descriptor command/args are not host-allowlisted";

export class McpStdioHostAllowlistError extends Error {
  readonly code = "mcp_stdio_host_not_allowlisted";
}

export function isMcpStdioHostAllowlistError(error: unknown): boolean {
  for (let current = error; current instanceof Error; current = current.cause) {
    if (current instanceof McpStdioHostAllowlistError) return true;
  }
  return false;
}

interface LocalMcpStdioAllowlistEntry {
  command: string;
  args: string[];
}

export function assertSafeCredentialEnvKeys(keys: string[], field = "stdio MCP descriptor envKeys"): string[] {
  for (const key of keys) {
    if (!CREDENTIAL_ENV_KEY_PATTERN.test(key)) throw new Error(`${field} must contain safe environment variable names.`);
    if (RESERVED_CREDENTIAL_ENV_KEYS.has(key)) throw new Error(`${field} cannot target reserved environment variable ${key}.`);
  }
  return keys;
}

function normalizeAllowlistEntry(value: unknown): LocalMcpStdioAllowlistEntry | undefined {
  if (!isRecord(value)) return undefined;
  const command = typeof value.command === "string" ? value.command.trim() : "";
  if (!command) return undefined;
  if (value.args !== undefined && (!Array.isArray(value.args) || value.args.some((item) => typeof item !== "string"))) {
    return undefined;
  }
  return {
    command,
    args: value.args === undefined ? [] : value.args
  };
}

function readLocalMcpStdioAllowlist(): LocalMcpStdioAllowlistEntry[] {
  const raw = process.env[LOCAL_MCP_STDIO_ALLOWLIST_ENV];
  if (!raw?.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry) => {
      const normalized = normalizeAllowlistEntry(entry);
      return normalized ? [normalized] : [];
    });
  } catch {
    return [];
  }
}

export function serializeLocalMcpStdioAllowlist(entries: Array<{ command: string; args?: string[] }>): string {
  return JSON.stringify(entries.map((entry) => ({
    command: entry.command,
    args: entry.args ?? []
  })));
}

export function isHostAllowlistedLocalMcpStdioDescriptor(input: { command: string; args?: string[] }): boolean {
  const command = input.command.trim();
  const args = input.args ?? [];
  return readLocalMcpStdioAllowlist().some((entry) =>
    entry.command === command &&
    entry.args.length === args.length &&
    entry.args.every((arg, index) => arg === args[index])
  );
}

export function credentialRequirementKeyForEnvKey(envKey: string): string {
  return envKey.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
}

export function containsRawSecret(value: unknown): boolean {
  if (typeof value === "string") return RAW_SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value));
  if (Array.isArray(value)) return value.some(containsRawSecret);
  if (!isRecord(value)) return false;
  return Object.values(value).some(containsRawSecret);
}

export function assertNoRawSecrets(value: unknown, label = "configuration"): void {
  if (containsRawSecret(value)) {
    throw new Error(`${label} contains a raw secret. Store credentials as vault:// credential refs.`);
  }
}

export function isVaultCredentialRef(value: string): boolean {
  return /^vault:\/\/[a-z0-9._~:/?#\[\]@!$&'()*+,;=%-]+$/i.test(value);
}

export function assertCredentialRefs(refs: Record<string, string>): void {
  for (const [key, value] of Object.entries(refs)) {
    if (!isVaultCredentialRef(value)) {
      throw new Error(`credentialRefs.${key} must be a vault:// reference.`);
    }
  }
}

const LOOPBACK_IPV4_LITERAL = /^127\.(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){2}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

// Plaintext `http:` is allowed only for hosts that are loopback by LITERAL name: exactly
// `localhost`, an IPv4 literal in 127.0.0.0/8, or the IPv6 loopback. `*.localhost` subdomains and
// the root-dotted `localhost.` are deliberately excluded: Node resolves them through the system
// resolver, which is not obliged to pin them to loopback (wildcard dev DNS, a corporate resolver,
// or a resolver that skips the hosts entry for an absolute name can send them anywhere), so they
// must use https like any other name.
export function isLoopbackHttpHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  if (normalized === "localhost") return true;
  if (normalized === "::1" || normalized === "[::1]") return true;
  return LOOPBACK_IPV4_LITERAL.test(normalized);
}

export function validateMcpRuntimeDescriptor(value: unknown): ExtensionRuntimeDescriptor {
  if (!isRecord(value)) throw new Error("MCP descriptor must be an object.");
  assertNoRawSecrets(value, "MCP descriptor");

  if ("env" in value || "envs" in value || "headers" in value) {
    throw new Error("MCP descriptor cannot persist raw env/header values; use envKeys/headerKeys plus credential refs.");
  }

  const transport = value.transport;
  if (transport === "stdio") {
    if (typeof value.command !== "string" || value.command.trim().length === 0) {
      throw new Error("stdio MCP descriptor requires a non-empty command.");
    }
    if ("cwd" in value) {
      throw new Error("stdio MCP descriptor cannot persist cwd; host allowlist controls process location.");
    }
    const args = stringArray(value.args, "stdio MCP descriptor args") ?? [];
    const descriptor: McpStdioDescriptor = {
      transport: "stdio",
      command: value.command.trim(),
      args,
      envKeys: assertSafeCredentialEnvKeys(stringArray(value.envKeys, "stdio MCP descriptor envKeys") ?? []),
      timeoutMs: typeof value.timeoutMs === "number" ? value.timeoutMs : undefined
    };
    if (!isHostAllowlistedLocalMcpStdioDescriptor(descriptor)) {
      throw new McpStdioHostAllowlistError(
        `${MCP_STDIO_HOST_ALLOWLIST_FAILURE}. Configure ${LOCAL_MCP_STDIO_ALLOWLIST_ENV} ` +
        "on the host with a JSON array containing this exact command and args."
      );
    }
    if (descriptor.timeoutMs !== undefined && (!Number.isInteger(descriptor.timeoutMs) || descriptor.timeoutMs <= 0)) {
      throw new Error("stdio MCP descriptor timeoutMs must be a positive integer.");
    }
    return descriptor;
  }

  if (transport === "streamable-http") {
    if (typeof value.url !== "string" || value.url.trim().length === 0) {
      throw new Error("streamable HTTP MCP descriptor requires a non-empty url.");
    }
    if (value.url.includes("\\")) throw new Error("streamable HTTP MCP descriptor url must not contain backslashes.");
    const url = new URL(value.url);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new Error("streamable HTTP MCP descriptor url must be http or https.");
    }
    if (url.protocol === "http:" && !isLoopbackHttpHost(url.hostname)) {
      throw new Error("streamable HTTP MCP descriptor url must use https unless it targets a loopback host.");
    }
    const descriptor: McpStreamableHttpDescriptor = {
      transport: "streamable-http",
      url: url.toString(),
      headerKeys: stringArray(value.headerKeys, "streamable HTTP MCP descriptor headerKeys") ?? [],
      timeoutMs: typeof value.timeoutMs === "number" ? value.timeoutMs : undefined
    };
    if (descriptor.timeoutMs !== undefined && (!Number.isInteger(descriptor.timeoutMs) || descriptor.timeoutMs <= 0)) {
      throw new Error("streamable HTTP MCP descriptor timeoutMs must be a positive integer.");
    }
    return descriptor;
  }

  throw new Error("MCP descriptor transport must be stdio or streamable-http.");
}
