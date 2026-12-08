import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  MIGRATION_HASH_QUERY_SHA256,
  buildMigrationEvidence,
  capturedMigrationEvidence,
  compareAuthoredInventory,
  compareMigrationContent,
  declaredMigrationLedger,
  loadMigrationDeclaration,
  loadMigrationSources,
  migrationSourceInventory,
  sha256,
  validateMigrationDeclaration
} from "./migration-evidence.mjs";
import { loadExpectedMigrationState } from "./check-migration-content-drift.mjs";
import { loadEnumIntent } from "./check-catalog-drift.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const synthetic = JSON.parse(readFileSync(join(here, "fixtures", "migration-evidence-synthetic.json"), "utf8"));
const clock = Date.parse("2026-01-04T13:00:00.000Z");

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "serai-migration-evidence-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "supabase", "migrations"), { recursive: true });
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "docs"));
  for (const row of synthetic.sources) {
    writeFileSync(join(root, "supabase", "migrations", `${row.version}_${row.name}.sql`), row.sql);
  }
  const sources = loadMigrationSources(root);
  const authored = migrationSourceInventory(sources);
  const declaration = {
    schemaVersion: 1, kind: "serai-migration-declaration", authored,
    applied: {
      evidenceClass: "documented-operator-summary", observedOn: "2026-01-04", count: 2, head: sources[1].version,
      source: { path: "docs/fixture.md", revision: "fixture", section: "Synthetic operator claim" }
    },
    pending: [authored.migrations[2]]
  };
  writeFileSync(join(root, "scripts", "migration-evidence.json"), `${JSON.stringify(declaration)}\n`);
  // A stale or missing narrative must never choose what the current caller accepts.
  writeFileSync(join(root, "docs", "DB_PLAN.md"), "Deliberately not a deployment ledger.\n");
  return { root, sources, declaration, ledgerCapture: structuredClone(synthetic.ledger), queueCapture: structuredClone(synthetic.queue), now: clock };
}

function recapture(capture, payload) {
  return capturedMigrationEvidence({ ...capture, payload });
}

function reasons(report) {
  return report.findings.map((finding) => finding.reason);
}

test("committed declaration records the October 10 operator apply and the one file authored since, without inventing a live read", () => {
  const declaration = loadMigrationDeclaration(repoRoot);
  const sources = loadMigrationSources(repoRoot);
  const report = buildMigrationEvidence({ sources, declaration, now: clock });
  assert.equal(report.outcome, "declaration-consistent");
  assert.equal(declaration.applied.evidenceClass, "documented-operator-summary");
  assert.equal(declaration.applied.observedOn, "2026-10-10");
  assert.equal(declaration.applied.count, 269);
  assert.equal(declaration.applied.head, "20261009131445");
  assert.equal(report.source.count, declaration.authored.migrations.length);
  assert.equal(report.source.digest, declaration.authored.digest);
  assert.ok(report.rows.every((row) => row.capturedApplied === "unknown"));
  assert.equal(report.compatibility.recordedMigrationContent, "unknown");
  assert.equal(report.compatibility.effectiveMigrationChain, "unknown");
  assert.equal(report.compatibility.supabaseObjectPresence, "not-attested");
  assert.equal(report.compatibility.backendEnforcement, "not-attested");
  assert.equal(report.compatibility.sqliteGenesisCompatibility, "not-attested");
  assert.deepEqual(report.authority, { liveVerificationPerformed: false, applyAuthorized: false, readsFormDatabaseSnapshot: false });
  // The October 10 apply cleared the seven older files; the one file authored since stays declared pending.
  assert.deepEqual(declaration.pending.map((row) => row.version), ["20261011120000"]);
});

test("reconciling the applied queue clears ledger findings while preserving an independent content finding", () => {
  const declaration = loadMigrationDeclaration(repoRoot);
  const sources = loadMigrationSources(repoRoot);
  // Synthetic ledger only: the original Git-source candidate hash is not a live observation.
  // The synthetic ledger holds exactly the declared-applied set, so a file authored after the
  // apply stays pending instead of reading as applied.
  const stillPending = new Set(declaration.pending.map((row) => row.version));
  const applied = sources.filter((row) => !stillPending.has(row.version));
  const ledger = applied.map((row) => ({ version: row.version, name: row.name,
    statement_count: row.statementCount,
    content_hash: row.version === "20260825120100" ? "698e671b7af4374c6df418de86555bf2" : row.contentHash }));
  const previouslyPending = applied.slice(-7).map((row) => ({ version: row.version, name: row.name }));
  const stale = compareMigrationContent(sources, ledger, {
    count: 262, head: "20260924030000", pending: previouslyPending, summarySource: "migration-declaration"
  });
  assert.equal(stale.drift.filter((row) => row.reason === "documented-pending-version-applied").length, 7);
  assert.ok(stale.drift.some((row) => row.reason === "migration-declaration-ledger-summary-mismatch"));
  const reconciled = compareMigrationContent(sources, ledger, declaredMigrationLedger(declaration));
  assert.equal(reconciled.outcome, "drift");
  assert.deepEqual(reconciled.pending, [...stillPending]);
  assert.deepEqual(reconciled.drift, [{ version: "20260825120100", reason: "content-changed" }]);
});

test("the actual content and catalog callers use the same source/declaration inventory", (t) => {
  const input = fixture(t);
  const expected = loadExpectedMigrationState(input.root);
  assert.deepEqual(expected.documentedLedger, declaredMigrationLedger(input.declaration));
  assert.deepEqual(expected.authoredDrift, []);
  assert.deepEqual(migrationSourceInventory(expected.localRows), input.declaration.authored);
  assert.deepEqual(loadEnumIntent(input.root), [{ schema: "public", name: "sample_state", values: [
    { value: "ready", versions: [input.sources[0].version] }, { value: "done", versions: [input.sources[1].version] }
  ] }]);
  rmSync(join(input.root, "docs", "DB_PLAN.md"));
  assert.deepEqual(loadExpectedMigrationState(input.root).authoredDrift, []);
});

test("source identities preserve raw bytes while CLI hashes normalize only their existing contract", (t) => {
  const input = fixture(t);
  const path = join(input.root, "supabase", "migrations", input.sources[0].file);
  writeFileSync(path, input.sources[0].sql.replaceAll("\n", "\r\n"));
  const after = loadMigrationSources(input.root);
  assert.equal(after[0].contentHash, input.sources[0].contentHash);
  assert.notEqual(after[0].sha256, input.sources[0].sha256);
  assert.notEqual(migrationSourceInventory(after).digest, input.declaration.authored.digest);
  assert.deepEqual(compareAuthoredInventory(after, input.declaration), [{
    version: input.sources[0].version, file: input.sources[0].file, reason: "declared-source-bytes-changed"
  }]);
});

test("source SQL preserves a UTF-8 BOM and every hashed byte for the execution runner", (t) => {
  const input = fixture(t);
  const path = join(input.root, "supabase", "migrations", input.sources[0].file);
  const bytes = Buffer.from(`\ufeff${input.sources[0].sql}`, "utf8");
  writeFileSync(path, bytes);
  const [record] = loadMigrationSources(input.root);
  assert.equal(record.sql.charCodeAt(0), 0xfeff);
  assert.deepEqual(Buffer.from(record.sql, "utf8"), bytes);
  assert.equal(sha256(record.sql), record.sha256);
});

test("direct source arrays cannot conceal duplicate versions or reorder the applied chain", (t) => {
  const input = fixture(t);
  const duplicates = [input.sources[0], input.sources[0], ...input.sources.slice(1)];
  assert.throws(() => buildMigrationEvidence({ ...input, sources: duplicates }), /unsorted or repeats/u);
  assert.throws(() => compareAuthoredInventory(duplicates, input.declaration), /unsorted or repeats/u);
  assert.throws(() => buildMigrationEvidence({ ...input, sources: [...input.sources].reverse() }), /unsorted or repeats/u);
});

test("source, declaration and queue identities require strings without regex coercion", (t) => {
  const input = fixture(t);
  const source = input.sources[0];
  for (const patch of [
    { version: Number(source.version) }, { version: [source.version] },
    { file: [source.file] }, { sha256: [source.sha256] }
  ]) {
    const sources = [{ ...source, ...patch }, ...input.sources.slice(1)];
    assert.throws(() => migrationSourceInventory(sources), /invalid version|filename does not match|no SHA-256/u);
    assert.throws(() => compareAuthoredInventory(sources, input.declaration), /invalid version|filename does not match|no SHA-256/u);
    const declaration = structuredClone(input.declaration);
    Object.assign(declaration.authored.migrations[0], patch);
    assert.throws(() => validateMigrationDeclaration(declaration), /invalid version|filename does not match|no SHA-256/u);
  }
  const numericHead = structuredClone(input.declaration);
  numericHead.applied.head = Number(numericHead.applied.head);
  assert.throws(() => validateMigrationDeclaration(numericHead), /invalid applied count\/head/u);
  const numericPending = structuredClone(input.declaration);
  numericPending.pending[0].version = Number(numericPending.pending[0].version);
  assert.throws(() => validateMigrationDeclaration(numericPending), /invalid version/u);
  const pending = input.declaration.pending[0];
  for (const payload of [
    { mode: "list", pending: [Number(pending.version)], files: [pending.file] },
    { mode: "list", pending: [pending.version], files: [[pending.file]] },
    { mode: "plan", ok: true, applied: false, plan: [{ ...pending, version: Number(pending.version) }] }
  ]) {
    assert.throws(() => buildMigrationEvidence({ ...input, queueCapture: recapture(input.queueCapture, payload) }), /queue capture has an invalid version\/filename/u);
  }
});

test("dropped, renamed, added and edited migrations identify their source version", (t) => {
  const input = fixture(t);
  const directory = join(input.root, "supabase", "migrations");
  rmSync(join(directory, input.sources[0].file));
  renameSync(join(directory, input.sources[1].file), join(directory, `${input.sources[1].version}_renamed.sql`));
  writeFileSync(join(directory, input.sources[2].file), "select 999;\n");
  writeFileSync(join(directory, "20260104000000_new.sql"), "select 4;\n");
  const report = buildMigrationEvidence({ ...input, sources: loadMigrationSources(input.root), ledgerCapture: undefined, queueCapture: undefined });
  assert.equal(report.outcome, "disagreement");
  assert.deepEqual(reasons(report).sort(), ["authored-version-undeclared", "declared-source-bytes-changed", "declared-source-missing", "declared-source-renamed"]);
  assert.ok(report.findings.every((finding) => /^\d{14}$/u.test(finding.version)));
});

test("source loader refuses duplicate versions, malformed migration names and symlinked SQL", (t) => {
  const input = fixture(t);
  const directory = join(input.root, "supabase", "migrations");
  const duplicate = join(directory, `${input.sources[0].version}_duplicate.sql`);
  writeFileSync(duplicate, "select 1;");
  assert.throws(() => loadMigrationSources(input.root), /duplicate local migration version/u);
  rmSync(duplicate);
  writeFileSync(join(directory, "no_version.sql"), "select 1;");
  assert.throws(() => loadMigrationSources(input.root), /invalid migration filename/u);
  rmSync(join(directory, "no_version.sql"));
  rmSync(join(directory, input.sources[0].file));
  symlinkSync(join(directory, input.sources[1].file), join(directory, input.sources[0].file));
  assert.throws(() => loadMigrationSources(input.root), /not a regular file/u);
});

test("declaration tampering and same-count queue changes cannot hide behind the head", (t) => {
  const { declaration } = fixture(t);
  const changedBytes = structuredClone(declaration);
  changedBytes.authored.migrations[0].sha256 = "0".repeat(64);
  assert.throws(() => validateMigrationDeclaration(changedBytes), /own entries/u);
  const duplicate = structuredClone(declaration);
  duplicate.pending.push(duplicate.pending[0]);
  assert.throws(() => validateMigrationDeclaration(duplicate), /unsorted or repeats/u);
  const differentPending = structuredClone(declaration);
  differentPending.pending[0] = differentPending.authored.migrations[0];
  assert.throws(() => validateMigrationDeclaration(differentPending), /aggregate and operator-pending set disagree/u);
  const changedPendingBytes = structuredClone(declaration);
  changedPendingBytes.pending[0] = { ...changedPendingBytes.pending[0], sha256: "f".repeat(64) };
  assert.throws(() => validateMigrationDeclaration(changedPendingBytes), /does not match declared authored bytes/u);
});

test("golden synthetic captures replay offline with explicit provenance and unknown enforcement", (t) => {
  const input = fixture(t);
  const report = buildMigrationEvidence(input);
  assert.equal(input.ledgerCapture.querySha256, MIGRATION_HASH_QUERY_SHA256);
  assert.equal(report.outcome, "captured-evidence-consistent");
  assert.deepEqual(report.findings, []);
  assert.equal(report.compatibility.recordedMigrationContent, "match-at-capture");
  assert.equal(report.compatibility.queueMembership, "match-at-capture");
  assert.ok(report.evidence.every((item) => item.provenance === "synthetic-fixture"));
  assert.deepEqual(report.rows.map((row) => row.capturedApplied), [true, true, false]);
  assert.equal(report.authority.liveVerificationPerformed, false);
  assert.equal(report.authority.applyAuthorized, false);
  assert.equal(report.compatibility.backendEnforcement, "not-attested");
});

test("numeric ledger versions cannot compare cleanly while reporting different captured membership", (t) => {
  const input = fixture(t);
  for (const transform of [Number, (version) => [version]]) {
    const rows = input.ledgerCapture.payload.map((row) => ({ ...row, version: transform(row.version) }));
    const ledgerCapture = recapture(input.ledgerCapture, rows);
    assert.throws(() => buildMigrationEvidence({ ...input, ledgerCapture }), /ledger capture has an invalid version\/name/u);
  }
});

test("duplicates and equal-count/equal-head ledger substitutions identify every mismatch", (t) => {
  const input = fixture(t);
  const rows = structuredClone(input.ledgerCapture.payload);
  rows[0].version = "20260101120000";
  const report = buildMigrationEvidence({ ...input, ledgerCapture: recapture(input.ledgerCapture, rows) });
  assert.equal(report.outcome, "disagreement");
  assert.ok(reasons(report).includes("applied-version-missing-locally"));
  assert.ok(reasons(report).includes("local-version-not-applied"));
  assert.ok(!reasons(report).includes("migration-declaration-ledger-summary-mismatch"));
  const duplicate = compareMigrationContent(input.sources, [...input.ledgerCapture.payload, input.ledgerCapture.payload[0]], declaredMigrationLedger(input.declaration));
  assert.ok(duplicate.drift.some((finding) => finding.reason === "duplicate-applied-version"));
});

test("edited applied content, unavailable statements and incomplete row totals remain distinct", (t) => {
  const input = fixture(t);
  const changed = structuredClone(input.ledgerCapture.payload);
  changed[0].content_hash = "0".repeat(32);
  assert.ok(reasons(buildMigrationEvidence({ ...input, ledgerCapture: recapture(input.ledgerCapture, changed) })).includes("content-changed"));
  const missing = structuredClone(input.ledgerCapture.payload);
  missing[0].content_hash = null;
  missing[0].statement_count = null;
  const incomplete = buildMigrationEvidence({ ...input, ledgerCapture: recapture(input.ledgerCapture, missing) });
  assert.equal(incomplete.outcome, "incomplete");
  assert.equal(incomplete.compatibility.recordedMigrationContent, "incomplete");
  assert.ok(incomplete.gaps.some((gap) => gap.reason === "statement-content-unavailable"));
  const truncated = structuredClone(input.ledgerCapture.payload);
  truncated[0].inventory_total = 99;
  const result = buildMigrationEvidence({ ...input, ledgerCapture: recapture(input.ledgerCapture, truncated) });
  assert.equal(result.outcome, "incomplete");
  assert.ok(result.gaps.some((gap) => gap.reason === "ledger-inventory-incomplete"));
  const empty = buildMigrationEvidence({ ...input, ledgerCapture: recapture(input.ledgerCapture, []) });
  assert.ok(empty.gaps.some((gap) => gap.reason === "empty-ledger-has-no-completeness-witness"));
  assert.ok(empty.rows.every((row) => row.capturedApplied === "unknown"));
});

test("pending captures reject a proper subset, foreign target, added version and changed plan bytes", (t) => {
  const input = fixture(t);
  const subset = recapture(input.queueCapture, { mode: "list", pending: [], files: [] });
  const result = buildMigrationEvidence({ ...input, queueCapture: subset });
  assert.ok(reasons(result).includes("declared-pending-missing-from-queue"));
  assert.ok(reasons(result).includes("ledger-queue-disagreement"));
  const foreign = { ...input.queueCapture, targetFingerprint: sha256("different-target") };
  assert.ok(reasons(buildMigrationEvidence({ ...input, queueCapture: foreign })).includes("capture-target-mismatch"));
  const extra = recapture(input.queueCapture, { mode: "list", pending: [input.sources[0].version, input.sources[2].version], files: [input.sources[0].file, input.sources[2].file] });
  assert.ok(reasons(buildMigrationEvidence({ ...input, queueCapture: extra })).includes("queue-version-not-declared-pending"));
  const plan = recapture(input.queueCapture, { mode: "plan", ok: true, applied: false, plan: [{ ...input.declaration.pending[0], sha256: "0".repeat(64) }] });
  assert.ok(reasons(buildMigrationEvidence({ ...input, queueCapture: plan })).includes("queue-plan-bytes-mismatch"));
  const exact = recapture(input.queueCapture, { mode: "plan", ok: true, applied: false, plan: input.declaration.pending });
  assert.equal(buildMigrationEvidence({ ...input, queueCapture: exact }).outcome, "captured-evidence-consistent");
});

test("stale, future, wrong-source and tampered captures cannot produce a compatibility match", (t) => {
  const input = fixture(t);
  for (const [patch, reason] of [
    [{ capturedAt: "2026-01-01T12:00:00.000Z" }, "stale-capture"],
    [{ capturedAt: "2026-01-05T12:00:00.000Z" }, "future-capture"],
    [{ sourceDigest: "0".repeat(64) }, "capture-source-epoch-mismatch"]
  ]) {
    const report = buildMigrationEvidence({ ...input, ledgerCapture: { ...input.ledgerCapture, ...patch } });
    assert.ok(reasons(report).includes(reason));
    assert.equal(report.compatibility.recordedMigrationContent, "disagreement");
  }
  const tampered = structuredClone(input.ledgerCapture);
  tampered.payload.pop();
  assert.throws(() => buildMigrationEvidence({ ...input, ledgerCapture: tampered }), /payload digest mismatch/u);
  assert.throws(() => buildMigrationEvidence({ ...input, ledgerCapture: { ...input.ledgerCapture, querySha256: "0".repeat(64) } }), /query identity differs/u);
  assert.throws(() => buildMigrationEvidence({ ...input, ledgerCapture: { ...input.ledgerCapture, provenance: "live-verified" } }), /distinguish operator-capture/u);
});

test("queue evidence must be an unapplied exact-list/plan payload and cannot be an apply receipt", (t) => {
  const input = fixture(t);
  for (const payload of [
    { mode: "apply", ok: true, applied: true, plan: input.declaration.pending },
    { mode: "plan", ok: false, applied: false, plan: input.declaration.pending },
    { ...input.queueCapture.payload, ok: false },
    { ...input.queueCapture.payload, applied: true },
    { ...input.queueCapture.payload, ok: false, applied: true },
    { mode: "list", pending: [input.sources[2].version], files: [] }
  ]) {
    assert.throws(() => buildMigrationEvidence({ ...input, queueCapture: recapture(input.queueCapture, payload) }), /queue (capture|plan|list)/u);
  }
});

test("effective-chain evidence is source-bound and never replaces live or SQLite guarantees", (t) => {
  const input = fixture(t);
  const effective = {
    formatVersion: 1, evidenceClass: "disposable-postgres-effective-chain", sourceInventory: input.declaration.authored,
    completeChain: true, ok: true, engine: { implementation: "fixture-engine", version: "fixture-version", connections: 1 },
    bootstrap: { evidenceClass: "explicit-platform-fixture", sha256: "a".repeat(64) },
    catalogDigest: "b".repeat(64), appliedMigrations: input.declaration.authored.migrations,
    checks: [{ name: "fixture-check", status: "passed", assertions: 1 }], failures: [], coverageGaps: ["Synthetic test report only"]
  };
  const report = buildMigrationEvidence({ ...input, effective });
  assert.equal(report.outcome, "captured-evidence-consistent");
  assert.equal(report.compatibility.effectiveMigrationChain, "checked-on-disposable-engine");
  assert.equal(report.compatibility.backendEnforcement, "not-attested");
  assert.equal(report.compatibility.sqliteGenesisCompatibility, "not-attested");
  assert.deepEqual(report.evidence.at(-1).coverageGaps, ["Synthetic test report only"]);
  assert.deepEqual(report.evidence.at(-1).bootstrap, effective.bootstrap);
  for (const [patch, reason] of [
    [{ sourceInventory: { ...effective.sourceInventory, digest: "0".repeat(64) } }, "effective-source-epoch-mismatch"],
    [{ sourceInventory: { ...effective.sourceInventory, algorithm: "md5" } }, "effective-source-inventory-mismatch"],
    [{ sourceInventory: { ...effective.sourceInventory, migrations: [] } }, "effective-source-inventory-mismatch"],
    [{ sourceInventory: { ...effective.sourceInventory, migrations: effective.sourceInventory.migrations.map((row) => ({ ...row, version: Number(row.version) })) } }, "effective-source-inventory-mismatch"],
    [{ completeChain: false }, "effective-chain-incomplete"],
    [{ ok: false, failures: [{ migration: input.sources[1].file }] }, "effective-checks-failed"],
    [{ appliedMigrations: effective.appliedMigrations.slice(1) }, "effective-applied-chain-mismatch"],
    [{ checks: [] }, "effective-completion-evidence-missing"],
    [{ checks: [{ name: "contradictory-check", status: "failed" }] }, "effective-checks-failed"]
  ]) {
    const result = buildMigrationEvidence({ ...input, effective: { ...effective, ...patch } });
    assert.ok(reasons(result).includes(reason));
    assert.equal(result.compatibility.effectiveMigrationChain, "disagreement");
  }
  for (const patch of [
    { bootstrap: undefined }, { bootstrap: { evidenceClass: "explicit-platform-fixture", sha256: "invalid" } },
    { bootstrap: { ...effective.bootstrap, sha256: [effective.bootstrap.sha256] } },
    { engine: {} }, { checks: {} }, { checks: [{ name: "unsupported", status: "unknown" }] },
    { catalogDigest: "invalid" }, { catalogDigest: [effective.catalogDigest] }, { coverageGaps: {} }
  ]) {
    assert.throws(() => buildMigrationEvidence({ ...input, effective: { ...effective, ...patch } }), /effective-chain evidence/u);
  }
});

test("offline CLI replays captured files with an explicit clock and no database configuration", (t) => {
  const input = fixture(t);
  const ledger = join(input.root, "ledger.json");
  const queue = join(input.root, "queue.json");
  writeFileSync(ledger, JSON.stringify(input.ledgerCapture));
  writeFileSync(queue, JSON.stringify(input.queueCapture));
  const run = (args) => spawnSync(process.execPath, [join(here, "migration-evidence.mjs"), "--root", input.root,
    "--ledger", ledger, "--queue", queue, "--now", new Date(clock).toISOString(), "--json", ...args], { encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
  const clean = run([]);
  assert.equal(clean.status, 0, clean.stderr);
  assert.equal(JSON.parse(clean.stdout).outcome, "captured-evidence-consistent");
  assert.equal(JSON.parse(clean.stdout).authority.liveVerificationPerformed, false);
  const stale = run(["--max-age-hours", "0"]);
  assert.equal(stale.status, 1, stale.stderr);
  assert.ok(reasons(JSON.parse(stale.stdout)).includes("stale-capture"));
  writeFileSync(queue, JSON.stringify(recapture(input.queueCapture, { mode: "list", pending: [], files: [] })));
  const mismatch = run([]);
  assert.equal(mismatch.status, 1, mismatch.stderr);
  assert.equal(JSON.parse(mismatch.stdout).outcome, "disagreement");
});
