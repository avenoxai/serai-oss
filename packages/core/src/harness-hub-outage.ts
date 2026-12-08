/**
 * The fail-closed hub-outage rule set: the raw offline deny for a catalog-dependent call, and the
 * opacity check that keeps it binding under advisory posture. Split out of harness-enforcement.ts
 * (A-HENF-1); the three classifier helpers it needs are passed in rather than imported, because
 * imports from harness-enforcement.ts must stay type-only (a runtime edge would be an ESM cycle on
 * the hook hot path; apps/cli/test/hook-import-graph.test.ts pins it).
 */
import { isAbsolute, relative, resolve, sep } from "node:path";
import { containsRawSecret } from "./mcp-config.js";
import { matchesSecretPath } from "./path-guards.js";
import type { HarnessPreToolDecision } from "./harness-enforcement.js";
import type { HookEvaluationInput } from "./types.js";

export interface HubOutageDependencies {
  extractToolFilePaths(value: unknown): string[];
  isLikelyExternalConnectorCall(toolName: string): boolean;
  isSeraiHubTool(toolName: string): boolean;
}

interface HubOutageInputString {
  value: string;
  commandLike: boolean;
}

interface HubOutageInputScan {
  strings: HubOutageInputString[];
  credentialKeyWithValue: boolean;
}

const HUB_OUTAGE_CREDENTIAL_KEY = /token|secret|key|password|authorization|api[_-]?key/i;
const HUB_OUTAGE_COMMAND_KEY = /^(?:command|cmd|script|query|sql|statement|arg|args|argv|arguments)$/i;
const HUB_OUTAGE_REMOTE_TARGET = /(?:https?|ssh):\/\/|git@/i;
const HUB_OUTAGE_NETWORK_CLIENT =
  /\b(?:curl|wget|ssh|scp|rsync|nc|gh|aws|gcloud)\b|\bdocker\s+push\b|\bnpm\s+publish\b|\bgit\s+(?:push|fetch)\b/i;
const HUB_OUTAGE_DESTRUCTIVE_VERB =
  /\brm\s+-(?=[a-z]*r)(?=[a-z]*f)[a-z]+\b|\bdrop\s+table\b|\btruncate\b|\bdelete\s+from\b|\brevoke\b|\bgit\s+push\b[^\n]*(?:--force(?:-with-lease)?|-f)\b|\bgit\s+reset\s+--hard\b|\bterraform\s+destroy\b|\bkubectl\s+delete\b/i;
const HUB_OUTAGE_SENSITIVE_HOME_PATH = /(^|\/)(?:\.serai|\.ssh|\.codex)(?:\/|$)/i;
const HUB_OUTAGE_GIT_CONFIG_PATH = /(^|\/)\.git\/config$/i;

function hubOutageValueIsNonEmpty(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

/**
 * Parse the JSON-shaped tool payload once for the outage risk checks. A malformed,
 * cyclic, accessor-backed, or otherwise non-JSON value returns undefined so the
 * caller fails closed instead of treating an uninspectable payload as inert.
 */
function scanHubOutageToolInput(toolInput: unknown): HubOutageInputScan | undefined {
  if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) return undefined;
  const strings: HubOutageInputString[] = [];
  let credentialKeyWithValue = false;
  const seen = new WeakSet<object>();

  const visit = (value: unknown, commandLike: boolean): boolean => {
    if (typeof value === "string") {
      strings.push({ value, commandLike });
      return true;
    }
    if (value === null || typeof value === "boolean") return true;
    if (typeof value === "number") return Number.isFinite(value);
    if (typeof value !== "object") return false;
    if (seen.has(value)) return false;
    seen.add(value);

    if (Array.isArray(value)) return value.every((item) => visit(item, commandLike));
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (HUB_OUTAGE_CREDENTIAL_KEY.test(key) && hubOutageValueIsNonEmpty(child)) {
        credentialKeyWithValue = true;
      }
      if (!visit(child, commandLike || HUB_OUTAGE_COMMAND_KEY.test(key))) return false;
    }
    return true;
  };

  try {
    if (!visit(toolInput, false)) return undefined;
    return { strings, credentialKeyWithValue };
  } catch {
    return undefined;
  }
}

function hubOutageToolNameIsExplicitlyNonLocal(toolName: string | undefined, dependencies: HubOutageDependencies): boolean {
  const key = (toolName ?? "").trim().toLowerCase();
  if (!key) return true;
  return key.includes("__") ||
    dependencies.isLikelyExternalConnectorCall(key) ||
    dependencies.isSeraiHubTool(key) ||
    /^(?:mcp|connector|provider|server)(?:[.:/]|$)/.test(key);
}

function hubOutagePathIsOpaque(filePath: string, input: HookEvaluationInput): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  if (matchesSecretPath(normalized) || HUB_OUTAGE_SENSITIVE_HOME_PATH.test(normalized) || HUB_OUTAGE_GIT_CONFIG_PATH.test(normalized)) {
    return true;
  }

  try {
    const resolution = input.toolPathResolutions?.find((item) => item.originalPath === filePath);
    if (resolution?.error) return true;
    const projectRoot = input.cwd?.trim();
    if (!projectRoot) return true;
    const root = resolve(projectRoot);
    const resolvedPath = resolve(root, resolution?.resolvedPath ?? filePath);
    const normalizedResolved = resolvedPath.replace(/\\/g, "/");
    if (
      matchesSecretPath(normalizedResolved) ||
      HUB_OUTAGE_SENSITIVE_HOME_PATH.test(normalizedResolved) ||
      HUB_OUTAGE_GIT_CONFIG_PATH.test(normalizedResolved)
    ) {
      return true;
    }
    const projectRelative = relative(root, resolvedPath);
    return projectRelative === ".." || projectRelative.startsWith(`..${sep}`) || isAbsolute(projectRelative);
  } catch {
    return true;
  }
}

/**
 * Decide whether an offline catalog-dependent call still binds under advisory
 * posture. A plain unrecognized name is deliberately not enough: that is the
 * potentially-local population this split makes reachable. Explicit connector /
 * transport shapes and observable egress, destructive, credential, or path risk
 * stay opaque. Any payload we cannot inspect is opaque by construction.
 */
export function hubOutageCallIsOpaque(
  input: HookEvaluationInput,
  dependencies: HubOutageDependencies
): boolean {
  if (hubOutageToolNameIsExplicitlyNonLocal(input.toolName, dependencies)) return true;
  const scan = scanHubOutageToolInput(input.toolInput);
  if (!scan) return true;
  if (scan.credentialKeyWithValue) return true;
  if (scan.strings.some((item) => HUB_OUTAGE_REMOTE_TARGET.test(item.value) || containsRawSecret(item.value))) return true;
  if (scan.strings.some((item) => item.commandLike && (
    HUB_OUTAGE_NETWORK_CLIENT.test(item.value) || HUB_OUTAGE_DESTRUCTIVE_VERB.test(item.value)
  ))) {
    return true;
  }

  const filePaths = new Set(dependencies.extractToolFilePaths(input.toolInput));
  if (input.toolPathResolutions !== undefined && !Array.isArray(input.toolPathResolutions)) return true;
  for (const resolution of input.toolPathResolutions ?? []) {
    if (!resolution || typeof resolution.originalPath !== "string" ||
      (resolution.resolvedPath !== undefined && typeof resolution.resolvedPath !== "string") ||
      (resolution.error !== undefined && typeof resolution.error !== "string")) {
      return true;
    }
    filePaths.add(resolution.originalPath);
  }
  return [...filePaths].some((filePath) => hubOutagePathIsOpaque(filePath, input));
}

/**
 * The decision for a tool that quick-classification flagged as `needs-dataset`
 * (a possibly hub-governed catalog tool) when the hub could not be reached, so
 * the dataset is unavailable to classify it.
 *
 * Fail-closed classification (dogfood-recon R5) and posture enforcement
 * (backlog A9) are separate layers. This raw deny is the binding-mode
 * recommendation: it prevents an external or destructive catalog tool from
 * slipping through merely because the hub blipped. The posture layer preserves
 * it for opaque calls under every mode, while advisory/yolo may downgrade an
 * inspectable inert call through the normal audited advisory path.
 *
 * `deny` (not `ask`) is deliberate: the raw result must express the binding
 * recommendation consistently before the independently selected posture applies.
 */
export function harnessUnreachableDecision(toolName: string): HarnessPreToolDecision {
  return {
    permission: "deny",
    category: "hub-unreachable",
    reason: `Serai hub unreachable; "${toolName || "tool"}" is hub-governed and cannot be authorized offline. Run \`hub doctor\` to restore the binding, then retry.`,
    persist: false
  };
}
