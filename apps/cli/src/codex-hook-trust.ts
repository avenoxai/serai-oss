import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Codex records hook trust PER FILE + EVENT + INDEX, not per file. `~/.codex/config.toml` holds
 * one `[hooks.state."<hooksJsonPath>:<snake_event>:<groupIndex>:<hookIndex>"]` table per trusted
 * hook, carrying `trusted_hash = "sha256:<64 hex>"` and an optional `enabled` bool. A hook that has
 * no such table is NEW to Codex, and Codex refuses to run it until the operator restarts Codex and
 * runs `/hooks` — it is installed, visible in `hooks.json`, and completely inert.
 *
 * This matters because a newly wired event (CD-7's `SessionEnd`) starts life untrusted on every
 * existing install. Reading this state is the only way the CLI can tell "wired" from "wired and
 * actually running".
 *
 * We deliberately detect only ABSENCE (and an explicit `enabled = false`), never hash validity:
 * the preimage Codex hashes could not be determined (≈40 candidate serializations were tested
 * against 10 known-good records; none matched), and it is version-coupled to the Codex build. A
 * present record therefore proves the operator once trusted this slot — NOT that the current
 * command string still matches. Absence is the only signal we can read honestly.
 */
export type CodexHookTrust =
  /** A trust record exists and is not explicitly disabled. */
  | "trusted"
  /** hooks.json declares the hook, but config.toml has no trust record for its slot. */
  | "untrusted"
  /** A trust record exists and carries `enabled = false`. */
  | "disabled"
  /** config.toml is absent/unreadable, so trust cannot be determined either way. */
  | "unknown";

/**
 * Canonical hook event name -> the snake_case token Codex uses in its trust key. Verified against
 * live records rather than derived from the name: every one of these appears in a real
 * `[hooks.state]` table on a wired host.
 */
const CODEX_TRUST_EVENT_TOKENS: Readonly<Record<string, string>> = {
  SessionStart: "session_start",
  UserPromptSubmit: "user_prompt_submit",
  PreToolUse: "pre_tool_use",
  PermissionRequest: "permission_request",
  PostToolUse: "post_tool_use",
  Stop: "stop",
  SessionEnd: "session_end",
  PreCompact: "pre_compact",
  PostCompact: "post_compact",
  SubagentStart: "subagent_start",
  SubagentStop: "subagent_stop"
};

export function codexTrustEventToken(eventName: string): string | undefined {
  return CODEX_TRUST_EVENT_TOKENS[eventName];
}

/**
 * The exact table name Codex writes for one hook slot. `parseMinimalToml` stores a section name
 * verbatim between the brackets, so the surrounding double quotes are part of the key.
 */
export function codexHookTrustKey(
  hooksPath: string,
  eventName: string,
  groupIndex = 0,
  hookIndex = 0
): string | undefined {
  const token = codexTrustEventToken(eventName);
  if (!token) return undefined;
  return `hooks.state."${hooksPath}:${token}:${groupIndex}:${hookIndex}"`;
}

function isFalseToml(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === "false";
}

/**
 * Resolve trust for one hook slot from an ALREADY PARSED config.
 *
 * Callers must NOT gate this on `MinimalTomlConfig.valid`. A real `~/.codex/config.toml` is large
 * and contains lines the minimal parser rejects, so `valid` is false on essentially every real
 * host; table harvesting is unaffected, and gating on `valid` would make this silently no-op
 * exactly where it matters.
 */
export function codexHookTrustFromTables(
  tables: ReadonlyMap<string, { values: Map<string, string> }>,
  hooksPath: string,
  eventName: string,
  groupIndex = 0,
  hookIndex = 0
): CodexHookTrust {
  const key = codexHookTrustKey(hooksPath, eventName, groupIndex, hookIndex);
  if (!key) return "unknown";
  const table = tables.get(key);
  if (!table) return "untrusted";
  if (isFalseToml(table.values.get("enabled"))) return "disabled";
  // An absent `enabled` means enabled: live hosts omit it on the overwhelming majority of records,
  // including slots whose hooks demonstrably fire, and no record carries `enabled = false`.
  if (!table.values.get("trusted_hash")) return "untrusted";
  return "trusted";
}

export interface CodexTrustProbe {
  trust: CodexHookTrust;
  /** The trust key we looked for, so a diagnostic can name it exactly. */
  key?: string;
  configPath: string;
  hooksPath: string;
}

/**
 * Read trust for one Codex hook slot straight off disk.
 *
 * Parsing is intentionally minimal and local: we only need section names and two keys, so this
 * scans lines rather than importing the full TOML reader from `wire.ts` (which would drag the whole
 * wiring module into the latency-critical hook path).
 */
export function probeCodexHookTrust(
  homeDir: string,
  eventName: string,
  groupIndex = 0,
  hookIndex = 0
): CodexTrustProbe {
  const configPath = join(homeDir, ".codex", "config.toml");
  const hooksPath = join(homeDir, ".codex", "hooks.json");
  const key = codexHookTrustKey(hooksPath, eventName, groupIndex, hookIndex);
  if (!key) return { trust: "unknown", configPath, hooksPath };

  let raw: string;
  try {
    statSync(configPath);
    raw = readFileSync(configPath, "utf8");
  } catch {
    return { trust: "unknown", key, configPath, hooksPath };
  }

  const wanted = `[${key}]`;
  const lines = raw.split(/\r?\n/g);
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]?.trim() !== wanted) continue;
    let trustedHash = false;
    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      const line = lines[cursor]?.trim() ?? "";
      if (line.startsWith("[")) break;
      if (!line) continue;
      const match = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
      if (!match) continue;
      const field = match[1];
      const value = match[2] ?? "";
      if (field === "enabled" && isFalseToml(value)) return { trust: "disabled", key, configPath, hooksPath };
      if (field === "trusted_hash" && value.trim().length > 0) trustedHash = true;
    }
    return { trust: trustedHash ? "trusted" : "untrusted", key, configPath, hooksPath };
  }
  return { trust: "untrusted", key, configPath, hooksPath };
}
