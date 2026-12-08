import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hubCommand, shellQuote } from "./hub-invocation.js";
import { gitHooksPath } from "./vault-git.js";

const START = "# <serai:vault-sync:start>";
const END = "# <serai:vault-sync:end>";
const HOOKS = ["post-commit", "post-merge", "post-rewrite"] as const;

export interface VaultHookInstallResult {
  hook: string;
  path: string;
  action: "created" | "updated" | "unchanged";
}

function ownedBlock(command: string): string {
  return [START, command, END].join("\n");
}

function mergeOwnedBlock(existing: string, block: string): { content: string; action: "updated" | "unchanged" } {
  const pattern = new RegExp(`${START.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?${END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "m");
  if (pattern.test(existing)) {
    // A quoted path or id can still contain String.replace tokens such as $& or $$.
    // Return the block literally so reinstalling never expands them into hook contents.
    const next = existing.replace(pattern, () => block);
    return { content: next.endsWith("\n") ? next : `${next}\n`, action: next === existing ? "unchanged" : "updated" };
  }
  const prefix = existing.trimEnd();
  return { content: `${prefix}${prefix ? "\n\n" : ""}${block}\n`, action: "updated" };
}

export function installVaultHooks(input: { repoRoot: string; contextSourceId: string; vaultRoot?: string }): VaultHookInstallResult[] {
  const hooksDir = gitHooksPath(input.repoRoot);
  mkdirSync(hooksDir, { recursive: true });
  // Shell-quote every interpolated value: these strings are written into an executable hook script
  // (chmod 0o755) that runs on every commit/merge, so an unsanitized contextSourceId or vaultRoot
  // (e.g. a path containing `$(...)`) would be a command-injection vector. shellQuote passes plain
  // ids/paths through untouched and single-quotes anything with metacharacters. The
  // `$(git rev-parse HEAD)` substitution stays intentionally unquoted — it is a fixed literal, not
  // user input, and must be evaluated at hook-run time.
  const vaultRootArg = input.vaultRoot ? ` --vaultRoot ${shellQuote(input.vaultRoot)}` : "";
  const command = `${hubCommand(`vault sync --apply --contextSource ${shellQuote(input.contextSourceId)}${vaultRootArg} --head "$(git rev-parse HEAD)"`)} >/dev/null 2>&1 || true`;
  const block = ownedBlock(command);
  const results: VaultHookInstallResult[] = [];
  for (const hook of HOOKS) {
    const path = join(hooksDir, hook);
    const exists = existsSync(path);
    const existing = exists ? readFileSync(path, "utf8") : "#!/bin/sh\n";
    const merged = mergeOwnedBlock(existing, block);
    if (!exists || merged.action !== "unchanged") {
      writeFileSync(path, merged.content, "utf8");
      chmodSync(path, 0o755);
    }
    results.push({ hook, path, action: exists ? merged.action : "created" });
  }
  return results;
}

export function uninstallVaultHooks(input: { repoRoot: string }): VaultHookInstallResult[] {
  const hooksDir = gitHooksPath(input.repoRoot);
  const results: VaultHookInstallResult[] = [];
  const pattern = new RegExp(`\\n?${START.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?${END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n?`, "m");
  for (const hook of HOOKS) {
    const path = join(hooksDir, hook);
    if (!existsSync(path)) continue;
    const existing = readFileSync(path, "utf8");
    const next = existing.replace(pattern, "\n").replace(/\n{3,}/g, "\n\n");
    if (next !== existing) {
      writeFileSync(path, next.endsWith("\n") ? next : `${next}\n`, "utf8");
      results.push({ hook, path, action: "updated" });
    } else {
      results.push({ hook, path, action: "unchanged" });
    }
  }
  return results;
}
