import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

import { backupSqliteStore, createEmptyDataset, migrateJsonlToSqliteWithDefaultTarget } from "@serai/core";

export async function handleStoreBackupCommand(flags: Record<string, unknown>) {
  const source = typeof flags.source === "string" ? flags.source.trim() : "";
  const destination = typeof flags.destination === "string" ? flags.destination.trim() : "";
  if (!source || !destination) throw new Error("store-backup requires explicit --source and --destination paths.");
  return { status: "created", ...await backupSqliteStore(source, destination) };
}

/** Observation seam for the migration's stage log. The stage has already been recorded when it runs. */
interface StoreMigrateSeams {
  onStage?: (code: string) => void;
}

export async function handleStoreMigrateCommand(flags: Record<string, unknown>, seams: StoreMigrateSeams = {}) {
  const source = typeof flags.source === "string" ? flags.source.trim() : "";
  const destination = typeof flags.destination === "string" ? flags.destination.trim() : "";
  const seed = typeof flags.migrationSeed === "string" ? flags.migrationSeed.trim() : "";
  if (!source || !destination) throw new Error("store-migrate requires explicit --source and --destination paths.");
  if (seed !== "empty") {
    throw new Error("store-migrate requires --migration-seed empty. This is an operator declaration; JSONL does not record a verifiable seed identity, so seeded sources are unsupported.");
  }
  // A typo must not end as a verified, published empty store. The library refuses a missing main
  // source as well; this check keeps the verb's own message and runs before anything else.
  if (!existsSync(resolve(source))) {
    throw new Error("store-migrate source file does not exist; nothing was created.");
  }
  // Only the parsed boolean counts for either flag, and any other value is refused rather than
  // read as false: a caller that passed `dryRun: "true"` asked for a dry run, and treating the
  // string as "not a dry run" would publish a store. A dry run wins over force.
  for (const name of ["dryRun", "force"] as const) {
    if (flags[name] !== undefined && typeof flags[name] !== "boolean") {
      throw new Error("store-migrate --dryRun and --force take no value; nothing was created.");
    }
  }
  const dryRun = flags.dryRun === true;
  const force = flags.force === true;
  const stages: string[] = [];
  try {
    const result = await migrateJsonlToSqliteWithDefaultTarget({
      jsonlPath: source,
      sqlitePath: destination,
      seed: createEmptyDataset(),
      dryRun,
      force,
      log: ({ code }) => {
        stages.push(code);
        seams.onStage?.(code);
      }
    });
    // `result.dryRun` is the library's own account of what it did; the status follows it.
    return { status: result.dryRun ? "dry_run" : "created", seedDeclaration: "empty", stages, ...result };
  } catch (cause) {
    const error = cause instanceof Error ? cause : new Error("JSONL migration failed.");
    Object.assign(error, { stages, migrationStatus: "failed" });
    throw error;
  }
}

export async function handleStoreImportSupabaseCommand(flags: Record<string, unknown>, options: { source?: import("@serai/core").ReadOnlyHubImportSource; env?: NodeJS.ProcessEnv; onProgress?: (message: string) => void } = {}) {
  const destination = typeof flags.destination === "string" ? flags.destination.trim() : "";
  if (!destination) throw new Error("store-import-supabase requires --destination <file>.");
  for (const flag of ["liveSource", "acceptOperationalChurn"]) if (flags[flag] !== undefined && typeof flags[flag] !== "boolean") throw new Error(`--${flag === "liveSource" ? "live-source" : "accept-operational-churn"} must be a boolean flag.`);
  if (!flags.liveSource && (flags.acceptOperationalChurn || flags.liveReadAttempts !== undefined || flags.integrityQuarantine !== undefined)) throw new Error("--accept-operational-churn, --live-read-attempts and --integrity-quarantine require --live-source.");
  const maxRelationReads = flags.liveReadAttempts === undefined ? undefined : Number(flags.liveReadAttempts);
  if (maxRelationReads !== undefined && (!Number.isSafeInteger(maxRelationReads) || maxRelationReads < 2 || maxRelationReads > 10)) throw new Error("--live-read-attempts must be an integer from 2 to 10.");
  const { importSupabaseToSqlite, SupabaseReadOnlyImportSource, validateFrozenSupabaseSourceManifest } = await import("@serai/core");
  let sourceManifest: import("@serai/core").FrozenSupabaseSourceManifest | undefined;
  if (flags.sourceManifest !== undefined) {
    if (typeof flags.sourceManifest !== "string" || !flags.sourceManifest.trim()) throw new Error("--source-manifest requires an explicit independent JSON manifest file.");
    const file = resolve(flags.sourceManifest.trim());
    const info = statSync(file);
    if (!info.isFile() || info.size > 8 * 1024 * 1024) throw new Error("Independent source manifest must be a regular JSON file of at most 8 MiB.");
    const manifestText = readFileSync(file, "utf8");
    let parsed: unknown;
    try { parsed = JSON.parse(manifestText); }
    catch { throw new Error("Independent source manifest contains invalid JSON."); }
    sourceManifest = validateFrozenSupabaseSourceManifest(parsed);
  }
  let integrityQuarantine: import("@serai/core").ImportIntegrityQuarantine | undefined;
  if (flags.integrityQuarantine !== undefined) {
    if (typeof flags.integrityQuarantine !== "string" || !flags.integrityQuarantine.trim()) throw new Error("--integrity-quarantine requires an explicit attestation JSON file.");
    const file = resolve(flags.integrityQuarantine.trim());
    if (!statSync(file).isFile() || statSync(file).size > 4 * 1024 * 1024) throw new Error("Integrity quarantine attestation must be a regular JSON file of at most 4 MiB.");
    try { integrityQuarantine = JSON.parse(readFileSync(file, "utf8")); }
    catch { throw new Error("Integrity quarantine attestation must contain valid JSON."); }
    if (!integrityQuarantine) throw new Error("Invalid integrity quarantine attestation.");
  }
  const env = options.env ?? process.env;
  if (!options.source && (!env.SERAI_IMPORT_SUPABASE_URL || !env.SERAI_IMPORT_SUPABASE_READ_KEY)) throw new Error("Set SERAI_IMPORT_SUPABASE_URL and SERAI_IMPORT_SUPABASE_READ_KEY for an explicit read-only source; runtime credentials are not used.");
  const onProgress = options.onProgress ?? ((message: string) => { process.stderr.write(`[store-import] ${message}\n`); });
  const source = options.source ?? new SupabaseReadOnlyImportSource(env.SERAI_IMPORT_SUPABASE_URL!, env.SERAI_IMPORT_SUPABASE_READ_KEY!, fetch, { onProgress });
  return importSupabaseToSqlite(source, destination, { onProgress, sourceManifest, liveSource: flags.liveSource === true, acceptOperationalChurn: flags.acceptOperationalChurn === true, maxRelationReads, integrityQuarantine });
}

export async function handleStoreVerifyCommand(flags: Record<string, unknown>) {
  const source = typeof flags.source === "string" ? flags.source.trim() : "";
  if (!source) throw new Error("store-verify requires --source <imported.sqlite>.");
  return (await import("@serai/core")).verifySupabaseSqliteImport(source);
}
