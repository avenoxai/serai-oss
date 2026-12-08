import { homedir } from "node:os";
import type { HubStore, UUID } from "@serai/core";
import { assertSurface } from "../cli-validators.js";
import { positionalAfterVerb } from "../dispatch/verb-argv.js";
import { exportVaultDocuments } from "../vault-export.js";
import { connectVaultSource, syncVaultSource, vaultStatus } from "../vault-sync.js";

export interface VaultCommandInput {
  command: string;
  argv: string[];
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
}

function repoUrlFor(input: VaultCommandInput): string | undefined {
  return input.flags.repoUrl ? String(input.flags.repoUrl) : positionalAfterVerb(input.argv, input.command);
}

function exportProfileFor(value: unknown): "obsidian" | "okf" | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const profile = String(value);
  if (profile === "obsidian" || profile === "okf") return profile;
  throw new Error("vault export --exportProfile must be obsidian or okf.");
}

export function handleVaultCommand(input: VaultCommandInput): unknown {
  const { command, flags, runtimeStore, workspaceId, projectId, actorId } = input;

  if (command === "vault-connect" || command === "vault:connect") {
    const repoUrl = repoUrlFor(input);
    if (!repoUrl) throw new Error("vault connect requires a repo URL: hub vault connect <repo-url>.");
    return connectVaultSource({
      store: runtimeStore,
      workspaceId,
      projectId,
      actorId,
      repoUrl,
      branch: flags.branch ? String(flags.branch) : undefined,
      name: flags.name ? String(flags.name) : undefined,
      alias: flags.slug ? String(flags.slug) : undefined,
      homeDir: flags.homeDir ? String(flags.homeDir) : homedir()
    });
  }

  if (command === "vault-sync" || command === "vault:sync") {
    return syncVaultSource({
      store: runtimeStore,
      workspaceId,
      projectId,
      actorId,
      contextSourceId: flags.contextSource ? String(flags.contextSource) : undefined,
      repoUrl: repoUrlFor(input),
      vaultRoot: flags.vaultRoot ? String(flags.vaultRoot) : undefined,
      branch: flags.branch ? String(flags.branch) : undefined,
      apply: flags.apply === true,
      full: flags.full === true,
      head: flags.head ? String(flags.head) : undefined,
      installHook: flags.installHook === true,
      uninstallHook: flags.uninstallHook === true,
      homeDir: flags.homeDir ? String(flags.homeDir) : homedir(),
      maxBytes: flags.maxBytes ? Number(flags.maxBytes) : undefined,
      embedBudgetTokens: flags.embedBudgetTokens !== undefined ? Number(flags.embedBudgetTokens) : undefined
    });
  }

  if (command === "vault-export" || command === "vault:export") {
    return exportVaultDocuments({
      store: runtimeStore,
      workspaceId,
      projectId,
      actorId,
      contextSourceId: flags.contextSource ? String(flags.contextSource) : undefined,
      repoUrl: repoUrlFor(input),
      vaultRoot: flags.vaultRoot ? String(flags.vaultRoot) : undefined,
      branch: flags.branch ? String(flags.branch) : undefined,
      namespace: flags.exportNamespace ? String(flags.exportNamespace) : undefined,
      exportProfile: exportProfileFor(flags.exportProfile),
      apply: flags.apply === true,
      full: flags.full === true,
      noPush: flags.noPush === true,
      homeDir: flags.homeDir ? String(flags.homeDir) : homedir()
    });
  }

  if (command === "vault-status" || command === "vault:status") {
    return vaultStatus({
      store: runtimeStore,
      workspaceId,
      projectId,
      contextSourceId: flags.contextSource ? String(flags.contextSource) : undefined,
      repoUrl: repoUrlFor(input),
      branch: flags.branch ? String(flags.branch) : undefined,
      health: flags.health === true,
      actorId,
      surface: flags.health === true && flags.surface ? assertSurface(String(flags.surface)) : undefined,
      staleAfterDays: flags.staleAfterDays !== undefined ? Number(flags.staleAfterDays) : undefined
    });
  }

  throw new Error(`Unsupported vault command: ${command}`);
}
