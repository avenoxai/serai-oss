#!/usr/bin/env node
// Offline evidence, not deployment authority. Importing this module does no I/O.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cliSplit } from "./supabase-cli-splitter.mjs";
import { isMainModule } from "./lib/script-entry.mjs";

export const MIGRATION_FILE = /^([0-9]{14})_([A-Za-z0-9][A-Za-z0-9_-]*)\.sql$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const CONTENT_HASH = /^[a-f0-9]{32}$/u;
const VERSION = /^[0-9]{14}$/u;
const CAPTURE_KINDS = new Set(["supabase-migration-ledger", "exact-pending-queue"]);

export function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function normalizeLineEndings(value) {
  return String(value).replace(/\r\n?/gu, "\n");
}

export function splitMigrationStatements(sql) {
  return cliSplit(normalizeLineEndings(sql));
}

export function hashStatementList(statements) {
  const md5 = (value) => createHash("md5").update(value, "utf8").digest("hex");
  return md5(statements.map((statement) => md5(normalizeLineEndings(statement))).join(":"));
}

export function migrationRecord(version, name, sql) {
  const statements = splitMigrationStatements(sql);
  return { version, name, statementCount: statements.length, contentHash: hashStatementList(statements) };
}

function sortedVersions(values) {
  return [...values].sort((left, right) => left.localeCompare(right));
}

function sourceFiles(directory) {
  if (!lstatSync(directory).isDirectory()) throw new Error("migration directory is not a regular directory");
  return readdirSync(directory).filter((file) => file.endsWith(".sql")).sort();
}

function readRegularFile(path, file) {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!fstatSync(descriptor).isFile()) throw new Error(`migration is not a regular file: ${file}`);
    return readFileSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/**
 * One shared, ordered source inventory for catalog, content and execution tools.
 * Two byte reads detect a changing worktree; this is not the exact-push immutable
 * snapshot and cannot authorize a mutation. SQL is retained only in memory.
 */
export function loadMigrationSources(repoRoot) {
  const directory = join(repoRoot, "supabase", "migrations");
  const files = sourceFiles(directory);
  const versions = new Set();
  const records = files.map((file) => {
    const match = file.match(MIGRATION_FILE);
    if (!match) throw new Error(`invalid migration filename: ${file}`);
    const [, version, name] = match;
    if (versions.has(version)) throw new Error(`duplicate local migration version ${version}: ${file}`);
    versions.add(version);
    const path = join(directory, file);
    if (!lstatSync(path).isFile()) throw new Error(`migration is not a regular file: ${file}`);
    const bytes = readRegularFile(path, file);
    const sql = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return { ...migrationRecord(version, name, sql), file, sql, sha256: sha256(bytes), byteLength: bytes.length };
  });
  if (JSON.stringify(sourceFiles(directory)) !== JSON.stringify(files)) {
    throw new Error("migration queue changed while reading authored sources");
  }
  for (const record of records) {
    const path = join(directory, record.file);
    if (!lstatSync(path).isFile() || sha256(readRegularFile(path, record.file)) !== record.sha256) {
      throw new Error(`migration changed while reading authored sources: ${record.file}`);
    }
  }
  if (JSON.stringify(sourceFiles(directory)) !== JSON.stringify(files)) {
    throw new Error("migration queue changed while verifying authored sources");
  }
  return records;
}

function sourceIdentity(record) {
  return { version: record.version, file: record.file, sha256: record.sha256 };
}

/** Raw-byte identity is deliberately distinct from the CLI-normalized MD5. */
export function migrationSourceInventory(records) {
  validateIdentities(records, "source inventory", false);
  const migrations = [...records].sort((a, b) => a.version.localeCompare(b.version)).map(sourceIdentity);
  validateIdentities(migrations, "source inventory");
  return {
    algorithm: "sha256",
    digest: sha256(JSON.stringify(migrations.map(({ version, file, sha256: hash }) => [version, file, hash]))),
    count: migrations.length,
    head: migrations.at(-1)?.version ?? null,
    migrations
  };
}

function requireValue(condition, message) {
  if (!condition) throw new Error(`migration evidence: ${message}`);
}

function matchesString(value, pattern) {
  return typeof value === "string" && pattern.test(value);
}

function validateIdentities(records, label, ordered = true) {
  requireValue(Array.isArray(records), `${label} must be an array`);
  let previous = "";
  for (const record of records) {
    requireValue(record && matchesString(record.version, VERSION), `${label} contains an invalid version`);
    const match = typeof record.file === "string" ? record.file.match(MIGRATION_FILE) : null;
    requireValue(match?.[1] === record.version, `${label} filename does not match version ${record.version}`);
    requireValue(matchesString(record.sha256, SHA256), `${label} has no SHA-256 for ${record.file}`);
    requireValue(!ordered || record.version > previous, `${label} is unsorted or repeats version ${record.version}`);
    previous = record.version;
  }
}

export function validateMigrationDeclaration(declaration) {
  requireValue(declaration?.schemaVersion === 1 && declaration.kind === "serai-migration-declaration", "unsupported declaration format");
  const authored = declaration.authored;
  requireValue(authored?.algorithm === "sha256", "declaration requires authored SHA-256 identity");
  validateIdentities(authored.migrations, "authored inventory");
  const actual = migrationSourceInventory(authored.migrations);
  requireValue(authored.digest === actual.digest && authored.count === actual.count && authored.head === actual.head,
    "declaration authored digest/count/head does not match its own entries");
  const applied = declaration.applied;
  requireValue(applied?.evidenceClass === "documented-operator-summary", "applied summary must name its evidence class");
  requireValue(matchesString(applied.observedOn, /^\d{4}-\d{2}-\d{2}$/u) && Number.isFinite(Date.parse(applied.observedOn)), "applied summary needs its historical observation date");
  requireValue(applied.source?.path && applied.source?.revision && applied.source?.section, "applied summary requires source provenance");
  requireValue(Number.isInteger(applied.count) && applied.count >= 0 && (applied.count === 0 ? applied.head === null : matchesString(applied.head, VERSION)),
    "invalid applied count/head declaration");
  validateIdentities(declaration.pending, "operator-pending declaration");
  const authoredByVersion = new Map(authored.migrations.map((row) => [row.version, row]));
  for (const row of declaration.pending) {
    const source = authoredByVersion.get(row.version);
    requireValue(source?.file === row.file && source?.sha256 === row.sha256,
      `operator-pending ${row.version} does not match declared authored bytes`);
  }
  const pendingVersions = new Set(declaration.pending.map((row) => row.version));
  const declaredRemainder = authored.migrations.filter((row) => !pendingVersions.has(row.version));
  requireValue(applied.count === declaredRemainder.length && applied.head === (declaredRemainder.at(-1)?.version ?? null),
    "applied aggregate and operator-pending set disagree with authored inventory");
  return declaration;
}

export function loadMigrationDeclaration(repoRoot) {
  return validateMigrationDeclaration(JSON.parse(readFileSync(join(repoRoot, "scripts", "migration-evidence.json"), "utf8")));
}

// Legacy narrative parsing is diagnostic only. The JSON declaration remains the
// single authority for pending allowances; these exports keep historical tests compatible.
const LEDGER_SUMMARY = /Live ledger:\s*\*\*(\d+) applied migrations\*\*, latest `(\d+)`/u;
const PENDING_MARKER = /operator-pending/iu;
const DOCUMENTED_MIGRATION_FILE = /`([0-9]{14})_([A-Za-z0-9][A-Za-z0-9_-]*)\.sql`/gu;

export function parseDbPlanLedger(markdown) {
  const current = String(markdown).split("<!-- superseded historical detail retained below")[0];
  const match = current.match(LEDGER_SUMMARY);
  if (!match) throw new Error("docs/DB_PLAN.md current ledger summary is missing");
  return { count: Number(match[1]), head: match[2] };
}

// The pending allowance is an explicit list, never a "newer than the head" rule: a
// version is pending only when the CURRENT ledger paragraph says "operator-pending"
// and names the migration file in full (`<version>_<name>.sql`). Bare version numbers,
// files named in older parity blocks and files at or below the documented head grant
// nothing.
export function parseDbPlanPending(markdown) {
  const current = String(markdown).split("<!-- superseded historical detail retained below")[0];
  const match = current.match(LEDGER_SUMMARY);
  if (!match) throw new Error("docs/DB_PLAN.md current ledger summary is missing");
  const head = match[2];
  const previousBreak = current.lastIndexOf("\n\n", match.index);
  const nextBreak = current.indexOf("\n\n", match.index);
  const paragraph = current.slice(
    previousBreak === -1 ? 0 : previousBreak,
    nextBreak === -1 ? undefined : nextBreak
  );
  const pending = new Map();
  if (!PENDING_MARKER.test(paragraph)) return [];
  for (const [, version, name] of paragraph.matchAll(DOCUMENTED_MIGRATION_FILE)) {
    if (version <= head) continue;
    if (pending.has(version) && pending.get(version) !== name) {
      throw new Error(`docs/DB_PLAN.md documents pending version ${version} under two different names`);
    }
    pending.set(version, name);
  }
  return [...pending]
    .map(([version, name]) => ({ version, name }))
    .sort((left, right) => left.version.localeCompare(right.version));
}

/** Shape retained for existing pure content consumers; prose is not read here. */
export function declaredMigrationLedger(declaration) {
  validateMigrationDeclaration(declaration);
  return {
    count: declaration.applied.count,
    head: declaration.applied.head ?? "",
    pending: declaration.pending.map(({ version, file }) => ({ version, name: file.slice(15, -4) })),
    summarySource: "migration-declaration"
  };
}

export function compareAuthoredInventory(records, declaration) {
  validateIdentities(records, "authored source records");
  validateMigrationDeclaration(declaration);
  const current = new Map(records.map((row) => [row.version, row]));
  const expected = new Map(declaration.authored.migrations.map((row) => [row.version, row]));
  const findings = [];
  for (const [version, row] of expected) {
    const actual = current.get(version);
    if (!actual) findings.push({ version, file: row.file, reason: "declared-source-missing" });
    else {
      if (actual.file !== row.file) findings.push({ version, file: actual.file, reason: "declared-source-renamed" });
      if (actual.sha256 !== row.sha256) findings.push({ version, file: actual.file, reason: "declared-source-bytes-changed" });
    }
  }
  for (const [version, row] of current) {
    if (!expected.has(version)) findings.push({ version, file: row.file, reason: "authored-version-undeclared" });
  }
  return findings;
}

export const MIGRATION_HASH_SQL = `
select m.version,
       coalesce(m.name, '') as name,
       count(*) over () as inventory_total,
       cardinality(m.statements) as statement_count,
       pg_column_size(m.statements) as storage_bytes,
       case
         when m.statements is null then null
         else md5(coalesce((
           select string_agg(
             md5(replace(replace(s.statement, chr(13) || chr(10), chr(10)), chr(13), chr(10))),
             ':' order by s.ordinality
           )
           from unnest(m.statements) with ordinality as s(statement, ordinality)
         ), ''))
       end as content_hash
from supabase_migrations.schema_migrations m
order by m.version`;

export const MIGRATION_HASH_QUERY_SHA256 = sha256(MIGRATION_HASH_SQL);

/** Pure legacy-compatible comparison, shared by live and captured-ledger callers. */
export function compareMigrationContent(localRows, liveRows, documentedLedger) {
  const local = new Map(localRows.map((row) => [row.version, row]));
  const live = new Map(liveRows.map((row) => [String(row.version), row]));
  const documentedPending = new Map((documentedLedger.pending ?? []).map((row) => [String(row.version), String(row.name)]));
  const drift = [];
  const pending = [];
  const unavailable = [];
  const coveredVersions = [];
  for (const [label, rows] of [["local", localRows], ["applied", liveRows]]) {
    const seen = new Set();
    for (const row of rows) {
      const version = String(row.version);
      if (seen.has(version)) drift.push({ version, reason: `duplicate-${label}-version` });
      seen.add(version);
    }
  }
  for (const [version, row] of live) {
    const expected = local.get(version);
    const contentHash = String(row.content_hash ?? row.contentHash ?? "");
    if (!expected) { drift.push({ version, reason: "applied-version-missing-locally" }); continue; }
    if (expected.name !== String(row.name ?? "")) drift.push({ version, reason: "name-changed" });
    if (!CONTENT_HASH.test(contentHash)) { unavailable.push(version); continue; }
    coveredVersions.push(version);
    if (expected.contentHash !== contentHash) drift.push({ version, reason: "content-changed" });
    const statementCount = Number(row.statement_count ?? row.statementCount);
    if (Number.isFinite(statementCount) && expected.statementCount !== statementCount) drift.push({ version, reason: "statement-count-changed" });
  }
  for (const [version, row] of local) {
    if (live.has(version)) continue;
    if (!documentedPending.has(version)) drift.push({ version, reason: "local-version-not-applied" });
    else if (documentedPending.get(version) !== row.name) drift.push({ version, reason: "documented-pending-name-mismatch" });
    else pending.push(version);
  }
  for (const version of documentedPending.keys()) {
    if (live.has(version)) drift.push({ version, reason: "documented-pending-version-applied" });
    else if (!local.has(version)) drift.push({ version, reason: "documented-pending-version-missing-locally" });
  }
  const liveHead = sortedVersions(live.keys()).at(-1) ?? "";
  if (documentedLedger.count !== live.size || documentedLedger.head !== liveHead) {
    drift.push({ version: liveHead || "(none)", reason: `${documentedLedger.summarySource ?? "db-plan"}-ledger-summary-mismatch` });
  }
  coveredVersions.sort();
  pending.sort();
  return {
    outcome: drift.length > 0 ? "drift" : unavailable.length > 0 ? "prerequisite-missing" : "clean",
    drift, pending,
    coverage: { covered: coveredVersions.length, applied: live.size, first: coveredVersions[0] ?? null, last: coveredVersions.at(-1) ?? null, unavailable },
    liveHead
  };
}

/** Wrapping an existing file supplies provenance; it never claims a new read. */
export function capturedMigrationEvidence({ kind, capturedAt, sourceDigest, targetFingerprint, provenance, payload }) {
  requireValue(CAPTURE_KINDS.has(kind), "unsupported capture kind");
  return {
    schemaVersion: 1, kind, capturedAt, sourceDigest, targetFingerprint, provenance,
    ...(kind === "supabase-migration-ledger" ? { querySha256: MIGRATION_HASH_QUERY_SHA256 } : {}),
    payloadSha256: sha256(JSON.stringify(payload)), payload
  };
}

function inspectCapture(capture, kind, sourceDigest, now, maxAgeMs) {
  requireValue(capture?.schemaVersion === 1 && capture.kind === kind, `expected ${kind} capture`);
  requireValue(["operator-capture", "synthetic-fixture"].includes(capture.provenance), "capture must distinguish operator-capture from synthetic-fixture");
  requireValue(matchesString(capture.sourceDigest, SHA256) && matchesString(capture.targetFingerprint, SHA256), "capture requires source digest and opaque target fingerprint");
  const capturedMs = Date.parse(capture.capturedAt);
  requireValue(typeof capture.capturedAt === "string" && /T.*(?:Z|[+-]\d{2}:\d{2})$/u.test(capture.capturedAt) && Number.isFinite(capturedMs), "capture needs an ISO timestamp with timezone");
  requireValue(capture.payloadSha256 === sha256(JSON.stringify(capture.payload)), "capture payload digest mismatch");
  const ageMs = now - capturedMs;
  const freshness = ageMs < 0 ? "future" : ageMs > maxAgeMs ? "stale" : "within-age-budget";
  const findings = [];
  if (capture.sourceDigest !== sourceDigest) findings.push({ origin: kind, reason: "capture-source-epoch-mismatch" });
  if (freshness !== "within-age-budget") findings.push({ origin: kind, reason: `${freshness}-capture` });
  return {
    findings,
    evidence: { evidenceClass: kind, provenance: capture.provenance, capturedAt: capture.capturedAt, targetFingerprint: capture.targetFingerprint,
      payloadSha256: capture.payloadSha256, sourceDigest: capture.sourceDigest, freshness, ageMs }
  };
}

function capturedQueueRows(payload) {
  requireValue(payload && (payload.mode === "list" || payload.mode === "plan"), "queue capture must be exact --list --json or a successful unapplied plan");
  requireValue((payload.ok === undefined || payload.ok === true) && (payload.applied === undefined || payload.applied === false),
    "queue capture declares failure or application");
  if (payload.mode === "list") {
    requireValue(Array.isArray(payload.pending) && Array.isArray(payload.files) && payload.pending.length === payload.files.length,
      "queue list requires one filename per pending version");
    return payload.pending.map((version, i) => ({ version, file: payload.files[i] }));
  }
  requireValue(payload.ok === true && payload.applied === false && Array.isArray(payload.plan), "queue plan is not a successful unapplied exact plan");
  return payload.plan;
}

/**
 * Reconcile claims without upgrading their evidence class. A ledger row attests
 * recorded migration content, not object presence, RLS, CAS or SQLite genesis.
 */
export function buildMigrationEvidence({ sources, declaration, ledgerCapture, queueCapture, effective, now = Date.now(), maxAgeMs = 86_400_000 }) {
  requireValue(Number.isFinite(now) && Number.isFinite(maxAgeMs) && maxAgeMs >= 0, "invalid evidence clock/age budget");
  const authored = migrationSourceInventory(sources);
  const findings = compareAuthoredInventory(sources, declaration).map((finding) => ({ origin: "authored", ...finding }));
  const evidence = [];
  const gaps = [];
  let contentResult;
  let queueRows;
  if (ledgerCapture) {
    const inspected = inspectCapture(ledgerCapture, "supabase-migration-ledger", authored.digest, now, maxAgeMs);
    findings.push(...inspected.findings);
    evidence.push(inspected.evidence);
    requireValue(ledgerCapture.querySha256 === MIGRATION_HASH_QUERY_SHA256, "ledger capture query identity differs from the current hash query");
    requireValue(Array.isArray(ledgerCapture.payload), "ledger capture is not a row list");
    for (const row of ledgerCapture.payload) {
      requireValue(row && matchesString(row.version, VERSION) && typeof row.name === "string", "ledger capture has an invalid version/name");
      if (Number(row.inventory_total) !== ledgerCapture.payload.length) gaps.push({ evidenceClass: "supabase-migration-ledger", reason: "ledger-inventory-incomplete", version: row.version });
      if (!Number.isInteger(row.statement_count) || row.statement_count < 0) gaps.push({ evidenceClass: "supabase-migration-ledger", reason: "statement-count-unavailable", version: row.version });
    }
    // An empty array carries no independent server count. It must not silently
    // prove an empty target, even if the declaration also contains zero rows.
    if (ledgerCapture.payload.length === 0) gaps.push({ evidenceClass: "supabase-migration-ledger", reason: "empty-ledger-has-no-completeness-witness" });
    contentResult = compareMigrationContent(sources, ledgerCapture.payload, declaredMigrationLedger(declaration));
    findings.push(...contentResult.drift.map((finding) => ({ origin: "supabase-migration-ledger", ...finding })));
    gaps.push(...contentResult.coverage.unavailable.map((version) => ({ evidenceClass: "supabase-migration-ledger", reason: "statement-content-unavailable", version })));
  } else gaps.push({ evidenceClass: "supabase-migration-ledger", reason: "not-captured" });

  if (queueCapture) {
    const inspected = inspectCapture(queueCapture, "exact-pending-queue", authored.digest, now, maxAgeMs);
    findings.push(...inspected.findings);
    evidence.push(inspected.evidence);
    queueRows = capturedQueueRows(queueCapture.payload);
    const expected = new Map(declaration.pending.map((row) => [row.version, row]));
    const seen = new Set();
    let previous = "";
    for (const row of queueRows) {
      requireValue(row && matchesString(row.version, VERSION) && matchesString(row.file, MIGRATION_FILE), "queue capture has an invalid version/filename");
      if (row.version <= previous || seen.has(row.version)) findings.push({ origin: "exact-pending-queue", version: row.version, reason: "queue-unsorted-or-duplicate" });
      previous = row.version;
      seen.add(row.version);
      const match = expected.get(row.version);
      if (!match) findings.push({ origin: "exact-pending-queue", version: row.version, reason: "queue-version-not-declared-pending" });
      else if (row.file !== match.file) findings.push({ origin: "exact-pending-queue", version: row.version, reason: "queue-filename-mismatch" });
      if (queueCapture.payload.mode === "plan" && row.sha256 !== match?.sha256) findings.push({ origin: "exact-pending-queue", version: row.version, reason: "queue-plan-bytes-mismatch" });
    }
    for (const version of expected.keys()) {
      if (!seen.has(version)) findings.push({ origin: "exact-pending-queue", version, reason: "declared-pending-missing-from-queue" });
    }
    if (contentResult && JSON.stringify(sortedVersions(seen)) !== JSON.stringify(contentResult.pending)) {
      findings.push({ origin: "cross-evidence", reason: "ledger-queue-disagreement" });
    }
  } else gaps.push({ evidenceClass: "exact-pending-queue", reason: "not-captured" });
  if (ledgerCapture && queueCapture && ledgerCapture.targetFingerprint !== queueCapture.targetFingerprint) {
    findings.push({ origin: "cross-evidence", reason: "capture-target-mismatch" });
  }
  if (effective) {
    requireValue(effective.formatVersion === 1 && effective.evidenceClass === "disposable-postgres-effective-chain", "unsupported effective-chain evidence format");
    requireValue(effective.bootstrap?.evidenceClass === "explicit-platform-fixture" && matchesString(effective.bootstrap.sha256, SHA256),
      "effective-chain evidence requires the platform bootstrap SHA-256");
    requireValue(typeof effective.engine?.implementation === "string" && effective.engine.implementation.length > 0
      && (effective.engine.version === null || (typeof effective.engine.version === "string" && effective.engine.version.length > 0))
      && Number.isInteger(effective.engine.connections) && effective.engine.connections > 0,
    "effective-chain evidence requires engine implementation, version and connection count");
    requireValue(Array.isArray(effective.failures) && effective.failures.every((failure) => failure && typeof failure === "object")
      && Array.isArray(effective.coverageGaps) && effective.coverageGaps.every((gap) => typeof gap === "string"),
    "effective-chain evidence requires failures and explicit coverage gaps");
    requireValue(Array.isArray(effective.checks) && effective.checks.every((check) => check && typeof check.name === "string"
      && check.name.length > 0 && ["passed", "failed"].includes(check.status)
      && (check.assertions === undefined || (Number.isInteger(check.assertions) && check.assertions >= 0))),
    "effective-chain evidence contains invalid checks");
    requireValue(effective.catalogDigest === null || matchesString(effective.catalogDigest, SHA256), "effective-chain evidence has an invalid catalog digest");
    const binding = effective.sourceInventory;
    if (binding?.digest !== authored.digest || binding?.count !== authored.count || binding?.head !== authored.head) {
      findings.push({ origin: "disposable-postgres-effective-chain", reason: "effective-source-epoch-mismatch" });
    }
    if (binding?.algorithm !== "sha256" || !Array.isArray(binding.migrations) || binding.migrations.length !== authored.count
      || binding.migrations.some((row, index) => row?.version !== authored.migrations[index].version
        || row?.file !== authored.migrations[index].file || row?.sha256 !== authored.migrations[index].sha256)) {
      findings.push({ origin: "disposable-postgres-effective-chain", reason: "effective-source-inventory-mismatch" });
    }
    if (effective.completeChain !== true) findings.push({ origin: "disposable-postgres-effective-chain", reason: "effective-chain-incomplete" });
    if (effective.ok !== true || effective.failures.length > 0 || effective.checks.some((check) => check.status !== "passed")) {
      findings.push({ origin: "disposable-postgres-effective-chain", reason: "effective-checks-failed" });
    }
    if (effective.checks.length === 0 || !matchesString(effective.catalogDigest, SHA256) || typeof effective.engine.version !== "string") {
      findings.push({ origin: "disposable-postgres-effective-chain", reason: "effective-completion-evidence-missing" });
    }
    const applied = effective.appliedMigrations;
    if (!Array.isArray(applied) || applied.length !== authored.count || applied.some((row, index) =>
      row?.version !== authored.migrations[index].version || row?.file !== authored.migrations[index].file || row?.sha256 !== authored.migrations[index].sha256)) {
      findings.push({ origin: "disposable-postgres-effective-chain", reason: "effective-applied-chain-mismatch" });
    }
    evidence.push({ evidenceClass: effective.evidenceClass, sourceDigest: binding?.digest ?? null, engine: effective.engine,
      bootstrap: effective.bootstrap, catalogDigest: effective.catalogDigest, completeChain: effective.completeChain,
      ok: effective.ok, checks: effective.checks, failures: effective.failures, coverageGaps: effective.coverageGaps });
  } else gaps.push({ evidenceClass: "disposable-postgres-effective-chain", reason: "not-captured" });
  const observed = new Map((ledgerCapture?.payload ?? []).map((row) => [row.version, row]));
  const declaredPending = new Set(declaration.pending.map((row) => row.version));
  const capturedIncomplete = gaps.some((gap) => gap.reason !== "not-captured");
  const outcome = findings.length > 0 ? "disagreement" : capturedIncomplete ? "incomplete" : ledgerCapture || queueCapture || effective ? "captured-evidence-consistent" : "declaration-consistent";
  return {
    schemaVersion: 1, outcome, evaluatedAt: new Date(now).toISOString(), source: authored,
    appliedDeclaration: declaration.applied,
    evidence, findings, gaps,
    rows: sources.map((row) => ({ ...sourceIdentity(row), statementCount: row.statementCount, contentHash: row.contentHash,
      declaredPending: declaredPending.has(row.version),
      capturedApplied: !ledgerCapture ? "unknown" : observed.has(row.version) ? true
        : gaps.some((gap) => gap.evidenceClass === "supabase-migration-ledger"
          && ["ledger-inventory-incomplete", "empty-ledger-has-no-completeness-witness"].includes(gap.reason)) ? "unknown" : false })),
    compatibility: {
      authoredBytes: findings.some((finding) => finding.origin === "authored") ? "disagreement" : "match",
      recordedMigrationContent: !contentResult ? "unknown"
        : findings.some((finding) => ["supabase-migration-ledger", "cross-evidence"].includes(finding.origin)) ? "disagreement"
          : gaps.some((gap) => gap.evidenceClass === "supabase-migration-ledger") ? "incomplete" : "match-at-capture",
      queueMembership: queueRows ? (findings.some((finding) => ["exact-pending-queue", "cross-evidence"].includes(finding.origin)) ? "disagreement" : "match-at-capture") : "unknown",
      effectiveMigrationChain: effective ? (findings.some((finding) => finding.origin === "disposable-postgres-effective-chain") ? "disagreement" : "checked-on-disposable-engine") : "unknown",
      supabaseObjectPresence: "not-attested",
      backendEnforcement: "not-attested",
      sqliteGenesisCompatibility: "not-attested"
    },
    authority: { liveVerificationPerformed: false, applyAuthorized: false, readsFormDatabaseSnapshot: false },
    limitations: [
      "The documented applied aggregate supplies no per-version content or live catalog proof.",
      "Captures are replayed as supplied; their provenance is declared, not independently authenticated.",
      "Independent ledger and queue reads are not a database snapshot; age budgets do not prevent source drift after capture.",
      "Exact-set authorization remains exclusively with the unchanged operator apply path."
    ]
  };
}

const USAGE = `Usage: node scripts/migration-evidence.mjs [--ledger <capture.json>] [--queue <capture.json>] [--effective <report.json>]
       [--declaration <declaration.json>] [--root <checkout>] [--now <ISO>] [--max-age-hours <hours>] [--json]

Offline only. With no captures, checks reviewed authored bytes and the declared pending set;
applied content and backend enforcement remain unknown. Never connects to a database or applies SQL.
Exit 0 = evidence consistent at its stated level, 1 = disagreement, 2 = malformed/incomplete evidence.`;

export function main(argv = process.argv.slice(2)) {
  const options = { root: join(dirname(fileURLToPath(import.meta.url)), ".."), json: false, now: Date.now(), maxAgeMs: 86_400_000 };
  try {
    for (let i = 0; i < argv.length; i += 1) {
      const arg = argv[i];
      if (arg === "--help" || arg === "-h") { console.log(USAGE); return 0; }
      if (arg === "--json") { options.json = true; continue; }
      requireValue(["--ledger", "--queue", "--effective", "--declaration", "--root", "--now", "--max-age-hours"].includes(arg) && argv[i + 1] && !argv[i + 1].startsWith("--"), `unknown or incomplete option ${arg}`);
      const value = argv[++i];
      if (arg === "--now") options.now = Date.parse(value);
      else if (arg === "--max-age-hours") options.maxAgeMs = Number(value) * 3_600_000;
      else options[arg.slice(2)] = value;
    }
    const root = resolve(options.root);
    const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
    const report = buildMigrationEvidence({
      sources: loadMigrationSources(root),
      declaration: options.declaration ? readJson(options.declaration) : loadMigrationDeclaration(root),
      ledgerCapture: options.ledger ? readJson(options.ledger) : undefined,
      queueCapture: options.queue ? readJson(options.queue) : undefined,
      effective: options.effective ? readJson(options.effective) : undefined,
      now: options.now, maxAgeMs: options.maxAgeMs
    });
    if (options.json) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(`migration-evidence: ${report.outcome}; ${report.source.count} authored; ${report.appliedDeclaration.count} documented applied; ${report.rows.filter((row) => row.declaredPending).length} declared operator-pending.`);
      console.log(`source SHA-256: ${report.source.digest}`);
      console.log(`recorded migration content: ${report.compatibility.recordedMigrationContent}; object presence/enforcement/SQLite genesis: not attested; apply authorization: none.`);
      for (const finding of report.findings) console.error(`  - ${finding.origin} ${finding.version ?? ""}: ${finding.reason}`);
      for (const gap of report.gaps) console.log(`  gap: ${gap.evidenceClass} ${gap.version ?? ""}: ${gap.reason}`);
    }
    return report.outcome === "disagreement" ? 1 : report.outcome === "incomplete" ? 2 : 0;
  } catch (error) {
    console.error(`migration-evidence unavailable: ${error.message}`);
    return 2;
  }
}

if (isMainModule(import.meta.url)) process.exitCode = main();
