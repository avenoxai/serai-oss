import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { assertMcpRepoBindingInput } from "./auth.js";
import { hasOwnerBypassGrant, readBoundedRepoFile } from "./bypass-grant.js";

export const FILESYSTEM_MCP_SURFACES = ["codex", "claude-code", "cursor", "hermes", "flowly", "openclaw"] as const;

type FilesystemMcpSurface = (typeof FILESYSTEM_MCP_SURFACES)[number];
type McpRepoUnboundReason = "bypass-env" | "bypass-marker" | "invalid-config" | "no-config-in-repo" | "no-config-at-root";

interface ParsedRepoConfig {
  workspaceId?: string;
  projectId: string;
}

export interface BoundMcpRepoBinding {
  state: "bound";
  root: string;
  lookupRoot: string;
  configPath: string;
  workspaceId?: string;
  projectId: string;
}

export interface UnboundMcpRepoBinding {
  state: "unbound" | "bypassed";
  root: string;
  lookupRoot: string;
  reason: McpRepoUnboundReason;
}

export type McpRepoBinding = BoundMcpRepoBinding | UnboundMcpRepoBinding;

export interface McpRepoUnboundResponse {
  unbound: true;
  reason: McpRepoUnboundReason;
  guidance: string;
}

export type StdioMcpRepoScope =
  | { kind: "not-filesystem" }
  | { kind: "bound"; binding: BoundMcpRepoBinding }
  | { kind: "unbound"; binding: UnboundMcpRepoBinding; response: McpRepoUnboundResponse };

const FILESYSTEM_MCP_SURFACE: Record<FilesystemMcpSurface, true> = {
  codex: true,
  "claude-code": true,
  cursor: true,
  hermes: true,
  flowly: true,
  openclaw: true
};
const NON_FILESYSTEM_MCP_SURFACE: Readonly<Record<string, true>> = {
  mcp: true,
  cli: true,
  skill: true,
  web: true,
  "chatgpt-desktop": true,
  "claude-desktop": true,
  "claude-managed-agent": true
};
const MAX_PARENT_WALK = 64;
let cachedStdioRepoBinding: BoundMcpRepoBinding | undefined;
let cachedStdioLookupRoot: string | undefined;

function normalizedSurface(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return normalized || undefined;
}

function runtimeSurface(value: unknown): string | undefined {
  const normalized = normalizedSurface(value);
  return normalized === "omp" || normalized === "oh-my-pi" || normalized === "ohmypi" ? "codex" : normalized;
}

function trustedMcpProcessSurface(env: NodeJS.ProcessEnv): string | undefined {
  return normalizedSurface(env.SERAI_MCP_SURFACE)
    ?? normalizedSurface(env.SERAI_AGENT_SURFACE)
    ?? normalizedSurface(env.SERAI_SURFACE)
    ?? runtimeSurface(env.SERAI_INVOKING_SURFACE)
    ?? runtimeSurface(env.SERAI_RUNTIME_MEDIUM);
}

/** Public request surface is descriptive only; process metadata owns classification. */
export function filesystemMcpSurface(_inputSurface: unknown, env: NodeJS.ProcessEnv = process.env): FilesystemMcpSurface | undefined {
  const trustedSurface = trustedMcpProcessSurface(env);
  return trustedSurface && Object.hasOwn(FILESYSTEM_MCP_SURFACE, trustedSurface)
    ? trustedSurface as FilesystemMcpSurface
    : undefined;
}

/** Stdio defaults to filesystem scope unless the trusted process stamp is explicitly non-filesystem. */
export function mcpProcessUsesFilesystemScope(env: NodeJS.ProcessEnv = process.env): boolean {
  const trustedSurface = trustedMcpProcessSurface(env);
  return !trustedSurface || !Object.hasOwn(NON_FILESYSTEM_MCP_SURFACE, trustedSurface);
}

function findGitRoot(startDir: string): string | undefined {
  let current = resolve(startDir);
  for (let depth = 0; depth < MAX_PARENT_WALK; depth += 1) {
    if (existsSync(join(current, ".git"))) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return undefined;
}

function findLocalPath(startDir: string, boundary: string, relativeSegments: readonly string[]): string | undefined {
  let current = resolve(startDir);
  const resolvedBoundary = resolve(boundary);
  for (let depth = 0; depth < MAX_PARENT_WALK; depth += 1) {
    const candidate = join(current, ...relativeSegments);
    if (existsSync(candidate)) return candidate;
    if (current === resolvedBoundary) return undefined;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return undefined;
}

function readRepoConfig(configPath: string): ParsedRepoConfig | undefined {
  try {
    const parsed = JSON.parse(readBoundedRepoFile(configPath) ?? "") as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    const projectId = typeof record.project === "string" ? record.project.trim() : "";
    if (!projectId) return undefined;
    const workspaceId = typeof record.workspace === "string" ? record.workspace.trim() : "";
    return { ...(workspaceId ? { workspaceId } : {}), projectId };
  } catch {
    return undefined;
  }
}

/**
 * Resolve only repository-local MCP scope. Bypass and config walks stop at the
 * nearest git root. A directory outside git is always unbound, even when that
 * exact directory contains a management-only .serai/config.json. Only marker
 * consent follows physical paths; scope lookup and returned paths stay lexical.
 * Consent applies only when the lexical git root resolves to the physical one.
 */
export function resolveMcpRepoBinding(
  startDir: string,
  options: { env?: NodeJS.ProcessEnv; home?: string } = {}
): McpRepoBinding {
  const env = options.env ?? process.env;
  const lookupRoot = resolve(startDir);
  const gitRoot = findGitRoot(lookupRoot);
  const root = gitRoot ?? lookupRoot;

  if (gitRoot && env.SERAI_BYPASS === "1") {
    return { state: "bypassed", root, lookupRoot, reason: "bypass-env" };
  }

  // A lexical alias may sit in a different repository. Authorize only the marker
  // in its physical repository, as the CLI does, without changing config scope.
  // Consent may silence only the repository this lookup is lexically bound to:
  // that lexical git root must resolve to the same physical root.
  try {
    const physicalLookup = realpathSync(lookupRoot);
    const physicalRoot = findGitRoot(physicalLookup);
    const sameRepository = gitRoot !== undefined && physicalRoot !== undefined && realpathSync(gitRoot) === physicalRoot;
    const marker = sameRepository ? findLocalPath(physicalLookup, physicalRoot, [".serai-bypass"]) : undefined;
    if (sameRepository && marker && hasOwnerBypassGrant(physicalRoot, marker, options.home ?? homedir())) {
      return { state: "bypassed", root, lookupRoot, reason: "bypass-marker" };
    }
  } catch { /* Unresolvable paths cannot grant bypass. */ }

  if (!gitRoot) {
    return {
      state: "unbound",
      root: lookupRoot,
      lookupRoot,
      reason: "no-config-at-root"
    };
  }

  const configPath = findLocalPath(lookupRoot, root, [".serai", "config.json"]);
  if (!configPath) {
    return {
      state: "unbound",
      root,
      lookupRoot,
      reason: gitRoot ? "no-config-in-repo" : "no-config-at-root"
    };
  }

  const config = readRepoConfig(configPath);
  if (!config) {
    return { state: "unbound", root, lookupRoot, reason: "invalid-config" };
  }

  return {
    state: "bound",
    root,
    lookupRoot,
    configPath,
    workspaceId: config.workspaceId,
    projectId: config.projectId
  };
}

function unboundResponse(binding: UnboundMcpRepoBinding): McpRepoUnboundResponse {
  const bypassed = binding.state === "bypassed";
  return {
    unbound: true,
    reason: binding.reason,
    guidance: bypassed
      ? "Unset SERAI_BYPASS or remove the repository-local .serai-bypass marker to enable scoped Serai tools."
      : "Run `hub connect` from this repository to create a local .serai/config.json before using scoped Serai tools."
  };
}


/** Resolve and pin the filesystem scope for this process's single stdio client. */
export function resolveStdioMcpRepoScope(input: {
  surface?: unknown;
  repoRoot?: unknown;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}): StdioMcpRepoScope {
  const env = input.env ?? process.env;
  const explicitRepoRoot = typeof input.repoRoot === "string" && input.repoRoot.trim()
    ? resolve(input.repoRoot.trim())
    : undefined;
  const trustedSurface = trustedMcpProcessSurface(env);
  const nonFilesystemSurface = Boolean(trustedSurface && Object.hasOwn(NON_FILESYSTEM_MCP_SURFACE, trustedSurface));
  // Stdio itself is trusted transport metadata. An unstamped/manual stdio
  // launch therefore defaults to filesystem scope. Only an explicit, known
  // non-filesystem process surface can opt out; an unknown/typo stamp fails
  // closed into the same repository binding.
  if (nonFilesystemSurface) return { kind: "not-filesystem" };

  // repoRoot is public MCP input, so it is assertion-only. Authority comes from
  // trusted launcher metadata, or from the process's nearest git root when the
  // launcher did not stamp one. Reject before reading either repository config.
  const cwd = resolve(input.cwd ?? process.cwd());
  const envRepoRoot = env.SERAI_REPO_ROOT?.trim();
  const trustedLaunchRoot = cachedStdioLookupRoot
    ?? (envRepoRoot ? resolve(envRepoRoot) : findGitRoot(cwd) ?? cwd);
  if (explicitRepoRoot && explicitRepoRoot !== trustedLaunchRoot) {
    throw new Error(
      `hub_session_start repoRoot ${explicitRepoRoot} does not match trusted MCP launch root ${trustedLaunchRoot}.`
    );
  }

  if (cachedStdioRepoBinding) {
    const current = resolveMcpRepoBinding(cachedStdioRepoBinding.lookupRoot, { env });
    if (current.state !== "bound") {
      return { kind: "unbound", binding: current, response: unboundResponse(current) };
    }
    // The launch root stays pinned, but its authoritative config is live. Adopt
    // a valid replacement atomically so no call can hydrate the stale project.
    cachedStdioRepoBinding = current;
    return { kind: "bound", binding: cachedStdioRepoBinding };
  }

  cachedStdioLookupRoot ??= trustedLaunchRoot;
  const resolved = resolveMcpRepoBinding(cachedStdioLookupRoot, { env });
  if (resolved.state !== "bound") {
    return { kind: "unbound", binding: resolved, response: unboundResponse(resolved) };
  }

  cachedStdioRepoBinding = resolved;
  return { kind: "bound", binding: cachedStdioRepoBinding };
}

/** Assert explicit input scope, inject the repository binding, and discard host-only repoRoot. */
export function applyMcpRepoBinding<T extends Record<string, unknown>>(
  input: T,
  binding: BoundMcpRepoBinding
): T & { projectId: string; workspaceId?: string } {
  assertMcpRepoBindingInput(input, binding);
  const { repoRoot: _repoRoot, ...toolInput } = input;
  return {
    ...toolInput,
    ...(binding.workspaceId ? { workspaceId: binding.workspaceId } : {}),
    projectId: binding.projectId
  } as T & { projectId: string; workspaceId?: string };
}

/** Test/process-lifecycle seam; production stdio serves one client and never resets it. */
export function resetMcpStdioRepoBindingCache(): void {
  cachedStdioRepoBinding = undefined;
  cachedStdioLookupRoot = undefined;
}
