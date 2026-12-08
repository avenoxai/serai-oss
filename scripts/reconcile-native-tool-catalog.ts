#!/usr/bin/env node
// Single authoritative native tool-catalog reconcile CLI.
//
// The diff/apply engine lives in packages/core/src/tool-catalog-reconcile.ts. This
// wrapper only parses the dry-run (default), --check, and plan-hash-fenced --apply
// modes, hydrates the authoritative store, and renders the plan/result. Deploy uses
// the same CLI through @serai/core's repo-pinned tsx binary, so there is no second
// catalog diff implementation or stale dist prerequisite.
//
// Boundary: scripts/check-catalog-drift.mjs is intentionally separate. It compares
// live PostgreSQL RLS policies, integrity triggers, and migration-declared enum order
// against scripts/catalog-intent.json; it does not inspect tool_catalog_entries.
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { loadEnvFile } from "node:process";
import { fileURLToPath } from "node:url";

import {
  applyToolCatalogReconcile,
  createDemoDataset,
  createRuntimeStore,
  planToolCatalogReconcile,
  type RuntimeStoreExtras,
  type UUID
} from "../packages/core/src/index.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

interface Arguments {
  workspaceId?: UUID;
  projectId?: UUID;
  actorId?: UUID;
  apply: boolean;
  check: boolean;
  expectedPlanHash?: string;
  help: boolean;
}

function valueAfter(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  if (index === -1) return undefined;
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value.`);
  return value;
}

function parseArguments(argv: string[]): Arguments {
  const normalized = argv.filter((token) => token !== "--");
  const known = new Set([
    "--workspace",
    "--project",
    "--actor",
    "--apply",
    "--check",
    "--expect-plan",
    "--help",
    "-h"
  ]);
  for (let index = 0; index < normalized.length; index += 1) {
    const token = normalized[index]!;
    if (!known.has(token)) throw new Error(`Unknown argument: ${token}.`);
    if (["--workspace", "--project", "--actor", "--expect-plan"].includes(token)) index += 1;
  }
  const apply = normalized.includes("--apply");
  const check = normalized.includes("--check");
  if (apply && check) throw new Error("--apply and --check are mutually exclusive.");
  const expectedPlanHash = valueAfter(normalized, "--expect-plan");
  if (apply && !expectedPlanHash) {
    throw new Error("--apply requires --expect-plan <planHash> from a prior dry run.");
  }
  if (!apply && expectedPlanHash) throw new Error("--expect-plan is only valid with --apply.");
  return {
    workspaceId: valueAfter(normalized, "--workspace"),
    projectId: valueAfter(normalized, "--project"),
    actorId: valueAfter(normalized, "--actor"),
    apply,
    check,
    expectedPlanHash,
    help: normalized.includes("--help") || normalized.includes("-h")
  };
}

function boundScope(): { workspaceId?: UUID; projectId?: UUID } {
  const configPath = resolve(repoRoot, ".serai", "config.json");
  if (!existsSync(configPath)) return {};
  const config = JSON.parse(readFileSync(configPath, "utf8")) as { workspace?: unknown; project?: unknown };
  return {
    workspaceId: typeof config.workspace === "string" ? config.workspace : undefined,
    projectId: typeof config.project === "string" ? config.project : undefined
  };
}

function printHelp(): void {
  process.stdout.write(`Usage: pnpm catalog:reconcile [options]\n\n` +
    `Dry-run is the default. Apply requires the exact plan hash printed by a prior dry run.\n\n` +
    `Options:\n` +
    `  --workspace <id>       Workspace (defaults to .serai/config.json)\n` +
    `  --project <id>         Project (defaults to .serai/config.json)\n` +
    `  --actor <id>           Applying actor; required with --apply\n` +
    `  --check                No writes; exit 1 on seed-owned add/update/conflict drift\n` +
    `  --apply                Apply adds/updates; never delete live-only rows\n` +
    `  --expect-plan <hash>    Exact planHash reviewed in the dry run\n` +
    `  --help                 Show this help\n`);
}

function planSummary(plan: ReturnType<typeof planToolCatalogReconcile>) {
  return {
    workspaceId: plan.workspaceId,
    projectId: plan.projectId,
    seedCount: plan.seedCount,
    seedHubToolCount: plan.seedHubToolCount,
    seedHash: plan.seedHash,
    planHash: plan.planHash,
    counts: {
      add: plan.add.length,
      update: plan.update.length,
      unchanged: plan.unchanged.length,
      liveOnly: plan.liveOnly.length,
      conflicts: plan.conflicts.length
    },
    add: plan.add.map((change) => change.name),
    update: plan.update.map((change) => ({ name: change.name, changedFields: change.changedFields })),
    liveOnly: plan.liveOnly.map((tool) => ({ id: tool.id, name: tool.name, scope: tool.scope })),
    conflicts: plan.conflicts,
    hasDrift: plan.hasDrift
  };
}

export const TOOL_CATALOG_RECONCILE_REFRESH_SECTIONS = [
  "capabilities",
  "receipts",
  "versionLedger"
] as const;

// A local SQLite store is authoritative without a refresh: it replays its whole canonical
// journal when opened and catches up on other writers' events under BEGIN IMMEDIATE before
// every write. It has no catalog compare-and-apply primitive, so apply takes the generic
// path: replan after the attempt receipt, append, then refuse if the post-commit plan moved.
function isLocalAuthoritativeStore(store: RuntimeStoreExtras): boolean {
  return store.capabilities.backendKind === "sqlite";
}

export async function hydrateCatalog(
  store: RuntimeStoreExtras,
  workspaceId: UUID,
  projectId: UUID
): Promise<void> {
  if (!store.refresh) {
    if (process.env.SERAI_RUNTIME_MODE === "demo") return;
    if (isLocalAuthoritativeStore(store)) {
      if ("syncFromDisk" in store && typeof store.syncFromDisk === "function") store.syncFromDisk();
      return;
    }
    throw new Error("Catalog reconcile requires an authoritative Supabase refresh or a local SQLite store outside demo mode.");
  }
  await store.refresh(
    { workspaceId, projectId },
    {
      sections: [...TOOL_CATALOG_RECONCILE_REFRESH_SECTIONS],
      requiredSections: [...TOOL_CATALOG_RECONCILE_REFRESH_SECTIONS],
      degradeOnError: false
    }
  );
}

async function main(): Promise<void> {
  const args = parseArguments(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const envPath = resolve(repoRoot, ".env");
  if (existsSync(envPath)) loadEnvFile(envPath);

  const binding = boundScope();
  const workspaceId = args.workspaceId ?? binding.workspaceId;
  const projectId = args.projectId ?? binding.projectId;
  if (!workspaceId || !projectId) {
    throw new Error("Missing scope: pass --workspace/--project or run from a bound repo.");
  }
  if (args.apply && !args.actorId) throw new Error("--apply requires --actor <id> for receipt attribution.");

  const demoMode = process.env.SERAI_RUNTIME_MODE === "demo";
  const store = createRuntimeStore(demoMode ? createDemoDataset() : undefined);
  if (!demoMode && store.capabilities.backendKind !== "supabase" && !isLocalAuthoritativeStore(store)) {
    throw new Error(
      `Catalog reconcile requires the Supabase runtime or a local SQLite store outside demo mode; resolved ${store.capabilities.backendKind}.`
    );
  }

  await hydrateCatalog(store, workspaceId, projectId);
  const plan = planToolCatalogReconcile({ dataset: store.snapshot(), workspaceId, projectId });
  if (!args.apply) {
    process.stdout.write(`${JSON.stringify({ mode: args.check ? "check" : "dry-run", ...planSummary(plan) }, null, 2)}\n`);
    if (args.check && plan.hasDrift) process.exitCode = 1;
    return;
  }

  const result = await applyToolCatalogReconcile(store, {
    workspaceId,
    projectId,
    actorId: args.actorId!,
    expectedPlanHash: args.expectedPlanHash!,
    plan
  });

  await hydrateCatalog(store, workspaceId, projectId);
  const verification = planToolCatalogReconcile({ dataset: store.snapshot(), workspaceId, projectId });
  if (verification.add.length > 0 || verification.update.length > 0 || verification.conflicts.length > 0) {
    throw new Error(
      `Post-apply verification failed: ${verification.add.length} add, ${verification.update.length} update, ` +
      `${verification.conflicts.length} conflict remain.`
    );
  }

  process.stdout.write(`${JSON.stringify({
    mode: "apply",
    status: result.status,
    reviewedPlanHash: plan.planHash,
    applied: result.applied.map((change) => ({ action: change.action, name: change.name })),
    attemptReceiptId: result.attemptReceipt?.id,
    receiptId: result.receipt?.id,
    versionIds: result.versions.map((version) => version.id),
    verification: planSummary(verification)
  }, null, 2)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${JSON.stringify({
      error: "tool_catalog_reconcile_failed",
      message: error instanceof Error ? error.message : String(error)
    })}\n`);
    process.exitCode = 1;
  });
}
