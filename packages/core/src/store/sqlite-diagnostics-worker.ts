import type { BigIntStats } from "node:fs";

import type BetterSqlite3 from "better-sqlite3";
import type { SqliteDiagnosticCategory, SqliteDiagnosticResult, SqliteDiagnosticWorkerInput } from "./sqlite-diagnostics.js";

/**
 * Self-contained so source, compiled core, and a minified CLI bundle all run the same worker.
 * Its compiled function body is passed directly to a Node child, never through a shell.
 */
export function runSqliteDiagnosticWorker(nodeRequire: NodeRequire): void {
  const { closeSync, constants, fstatSync, lstatSync, openSync, readSync, writeSync } = nodeRequire("node:fs") as typeof import("node:fs");
  const { dirname, join, parse } = nodeRequire("node:path") as typeof import("node:path");
  type FileKind = "database" | "wal" | "shm" | "journal";
  type Inventory = Record<FileKind, BigIntStats | undefined>;
  const kinds: FileKind[] = ["database", "wal", "shm", "journal"];
  const suffixes: Record<FileKind, string> = { database: "", wal: "-wal", shm: "-shm", journal: "-journal" };
  const MAX_PROC_LOCK_BYTES = 262_144;

  class InspectionRefusal extends Error {
    constructor(readonly category: SqliteDiagnosticCategory) { super(category); }
  }

  function inspectStat(path: string): BigIntStats | undefined {
    try {
      const stat = lstatSync(path, { bigint: true });
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) throw new InspectionRefusal("unsafe_path");
      return stat;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  function inspectParents(source: string): void {
    const root = parse(source).root;
    for (let path = dirname(source); path !== root; path = dirname(path)) {
      try {
        const stat = lstatSync(path);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new InspectionRefusal("unsafe_path");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }

  function inventory(source: string): Inventory {
    return Object.fromEntries(kinds.map((kind) => [kind, inspectStat(source + suffixes[kind])])) as Inventory;
  }

  function sameStat(a: BigIntStats | undefined, b: BigIntStats | undefined): boolean {
    return !a || !b ? a === b : a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
  }

  function sameInventory(a: Inventory, b: Inventory): boolean {
    return kinds.every((kind) => sameStat(a[kind], b[kind]));
  }

  function readSmallFile(path: string, maximum: number): string | undefined {
    let fd: number | undefined;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
      const buffer = Buffer.alloc(maximum + 1);
      let length = 0;
      while (length < buffer.length) {
        const read = readSync(fd, buffer, length, buffer.length - length, null);
        if (read === 0) return buffer.subarray(0, length).toString("utf8");
        length += read;
      }
      return undefined;
    } catch { return undefined; }
    finally { if (fd !== undefined) closeSync(fd); }
  }

  function linuxDeviceKey(stat: BigIntStats): string {
    // Linux dev_t's split major/minor encoding; /proc/locks prints major:minor in hex.
    const major = ((stat.dev >> 8n) & 0xfffn) | ((stat.dev >> 32n) & 0xfffff000n);
    const minor = (stat.dev & 0xffn) | ((stat.dev >> 12n) & 0xffffff00n);
    return `${major.toString(16)}:${minor.toString(16)}:${stat.ino}`;
  }

  function inspectLocks(files: Inventory): SqliteDiagnosticResult["locks"] {
    if (process.platform !== "linux") return { status: "unavailable", evidence: "none" };
    const text = readSmallFile("/proc/locks", MAX_PROC_LOCK_BYTES);
    if (text === undefined) return { status: "unavailable", evidence: "none" };
    const ids = new Set(kinds.flatMap((kind) => files[kind] ? [linuxDeviceKey(files[kind]!)] : []));
    for (const line of text.split("\n")) {
      if (line.includes(" -> ")) continue; // a waiting lock is not acquired-lock evidence
      const match = /^\d+:\s+\S+\s+\S+\s+(READ|WRITE)\s+\S+\s+([0-9a-f]+):([0-9a-f]+):(\d+)\s+(\d+)\s+(\d+|EOF)$/i.exec(line.trim());
      if (!match) {
        if (line.trim()) return { status: "unavailable", evidence: "none" };
        continue;
      }
      const key = `${BigInt(`0x${match[2]}`).toString(16)}:${BigInt(`0x${match[3]}`).toString(16)}:${BigInt(match[4]!)}`;
      // SHM read-mark slots themselves use exclusive locks; these are ordinary readers. Only
      // write/checkpoint/recovery slots (120..122) denote a writer on the WAL-index file.
      const isShm = files.shm && key === linuxDeviceKey(files.shm);
      const start = BigInt(match[5]!);
      const end = match[6] === "EOF" ? undefined : BigInt(match[6]!);
      const writerSlot = !isShm || (start <= 122n && (end === undefined || end >= 120n));
      if (ids.has(key) && match[1] === "WRITE" && writerSlot) return { status: "writer_observed", evidence: "linux_proc_locks" };
    }
    // This is a point-in-time observation within this PID namespace, never a no-lock guarantee.
    return { status: "no_writer_observed", evidence: "linux_proc_locks" };
  }

  const messages: Record<SqliteDiagnosticCategory, [string, string]> = {
    missing_file: ["The selected database file is absent; it may have been renamed or moved.", "Locate the original database and preserve any remaining WAL/journal sidecars. Do not create a replacement or switch backend to conceal the absence."],
    unsafe_path: ["The selected path or a sidecar uses a symlink, hard link, or non-regular file.", "Use the direct, single-link regular file path and preserve its sidecars. Inspection does not follow ambiguous file aliases."],
    wrong_file: ["The selected file is not a recognizable Serai SQLite store.", "Check the intended local store path. An unrelated database must not be opened as the hub."],
    engine_corruption: ["The captured database failed SQLite engine or file-header checks.", "Preserve the original file set and rehearse a known verified backup in an isolated destination. Inspection performs no repair."],
    unsupported_schema: ["The SQLite schema is newer than this binary supports.", "Use a binary supporting this schema on an isolated recovery copy; do not downgrade or rewrite the selected store."],
    migration_required: ["The stored schema predates this binary's current schema.", "Rehearse compatibility and forward migration only on an isolated copy before an operator-authorized runtime open."],
    identity_mismatch: ["Stored identity metadata does not match the supplied expected digest.", "Locate the intended store and compare the operator-held recovery manifest before using any restore candidate."],
    identity_unavailable: ["A valid seed identity could not be read from the captured store.", "Preserve the file; use isolated recovery proof with the exact original seed or imported genesis. No store identity is inferred from the filename."],
    busy_lock: ["A writer, checkpoint, or recovery lock was observed on the selected file set.", "Allow the owning local operation to finish or stop local clients deliberately, then retry. Do not delete lock, WAL, SHM, or journal files."],
    lock_inspection_unavailable: ["Read-only kernel lock evidence is unavailable on this platform or within its inspection budget.", "Lock state is unknown. Use local process diagnostics and retry after deliberately stopping clients; inspection does not acquire or break SQLite locks."],
    database_budget_exceeded: ["The main database exceeds the configured disk budget.", "Review retention and verified backup capacity. Inspection performs no deletion, compaction, or VACUUM."],
    wal_budget_exceeded: ["The WAL exceeds the configured disk budget.", "Check long-lived readers and available disk space. Plan checkpoint/maintenance separately after preserving a usable backup; do not remove the WAL."],
    scan_budget_exceeded: ["The database exceeds the bounded engine-scan copy budget.", "Inspect an isolated online snapshot with an explicitly larger scan budget and suitable disk capacity; engine status remains unknown."],
    wal_requires_snapshot: ["WAL content is present, so a main-file-only engine check would be incomplete.", "Take an online SQLite backup and inspect/rehearse that isolated snapshot. Inspection does not checkpoint, rebuild SHM, ignore WAL, or open the live runtime."],
    journal_requires_recovery: ["Rollback journal content is present and may require recovery or belong to a writer.", "Preserve the database and journal together. Stop clients deliberately and use an isolated recovery workflow; this inspection will not roll back or repair the source."],
    source_changed: ["The selected file set changed while it was being inspected.", "Treat captured schema, identity, and engine evidence as unknown. Retry on a quiescent file or inspect an isolated online backup."],
    deadline_exceeded: ["Inspection exceeded its hard deadline.", "Retry against an isolated snapshot with a suitable bounded deadline."],
    io_error: ["The selected file set could not be read safely.", "Check filesystem access, file type, and available disk space without changing store authority. Preserve the file and sidecars."],
  };

  function inspect(input: SqliteDiagnosticWorkerInput): SqliteDiagnosticResult {
    const startedAt = Date.now();
    const result: SqliteDiagnosticResult = {
      version: 1, source: input.source, status: "ok", inspectedAt: new Date(startedAt).toISOString(), durationMs: 0, limits: input.limits,
      files: { database: { present: null }, wal: { present: null }, shm: { present: null }, journal: { present: null } },
      schema: { status: "unknown", supportedVersion: input.supportedSchemaVersion },
      engine: { status: "not_checked", scope: "none", check: "none" },
      identity: { status: "unavailable", evidence: "unverified_metadata" },
      locks: { status: "unavailable", evidence: "none" },
      applicationVerification: { status: "not_run", requiresIsolatedRuntimeOpen: true, action: "Use restore rehearsal on an isolated snapshot. For imported stores, reuse store-verify there to prove genesis, current receipt chains, and projection parity; runtime opening can migrate/refresh projections." },
      readyForCutover: false, sourceWritesAttempted: false, sourceOpenedBySqlite: false, isolatedEngineCheckMayWriteScratch: true, findings: []
    };
    const add = (category: SqliteDiagnosticCategory, severity: "warning" | "error" = "error"): void => {
      const [message, action] = messages[category];
      result.findings.push({ category, severity, message, action });
    };
    let fd: number | undefined;
    let captured: Inventory | undefined;
    try {
      inspectParents(input.source);
      captured = inventory(input.source);
      for (const kind of kinds) {
        const stat = captured[kind];
        result.files[kind] = stat ? { present: true, bytes: Number(stat.size), modifiedAt: new Date(Number(stat.mtimeMs)).toISOString() } : { present: false };
      }
      if (!captured.database) throw new InspectionRefusal("missing_file");
      if (captured.database.size > BigInt(input.limits.maxDatabaseBytes)) add("database_budget_exceeded", "warning");
      if ((captured.wal?.size ?? 0n) > BigInt(input.limits.maxWalBytes)) add("wal_budget_exceeded", "warning");
      result.locks = inspectLocks(captured);
      if (result.locks.status === "writer_observed") add("busy_lock", "warning");
      if (result.locks.status === "unavailable") add("lock_inspection_unavailable", "warning");
      fd = openSync(input.source, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
      if (!sameStat(captured.database, fstatSync(fd, { bigint: true }))) throw new InspectionRefusal("source_changed");
      const header = Buffer.alloc(100);
      const headerLength = readSync(fd, header, 0, header.length, 0);
      if (!header.subarray(0, 16).equals(Buffer.from("SQLite format 3\0"))) throw new InspectionRefusal("wrong_file");
      if (headerLength < 100) throw new InspectionRefusal("engine_corruption");
      const encodedPageSize = header.readUInt16BE(16);
      const pageSize = encodedPageSize === 1 ? 65_536 : encodedPageSize;
      if (pageSize < 512 || pageSize > 65_536 || (pageSize & (pageSize - 1)) !== 0 || ![1, 2].includes(header[18]!) || ![1, 2].includes(header[19]!)) throw new InspectionRefusal("engine_corruption");
      const schemaVersion = header.readUInt32BE(60);
      result.header = { pageSize, pageCount: header.readUInt32BE(28), schemaVersion, journalMode: header[18] === 2 || header[19] === 2 ? "wal" : "rollback" };
      // Header versions can lag uncheckpointed WAL. Expose them as header observations, never
      // declare current compatibility until a coherent isolated engine view confirms it.
      if ((captured.wal?.size ?? 0n) > 0n) add("wal_requires_snapshot", "warning");
      if ((captured.journal?.size ?? 0n) > 0n) add("journal_requires_recovery", "warning");
      if (captured.database.size > BigInt(input.limits.maxScanBytes)) add("scan_budget_exceeded", "warning");
      const canScan = !(captured.wal?.size) && !(captured.journal?.size) && captured.database.size <= BigInt(input.limits.maxScanBytes) && result.locks.status !== "writer_observed";
      if (canScan) {
        const copy = join(input.scratchDirectory, "inspection.sqlite");
        const copyFd = openSync(copy, "wx", 0o600);
        try {
          const buffer = Buffer.alloc(65_536);
          const length = Number(captured.database.size);
          for (let offset = 0; offset < length;) {
            const count = readSync(fd, buffer, 0, Math.min(buffer.length, length - offset), offset);
            if (count === 0) throw new InspectionRefusal("source_changed");
            let written = 0;
            while (written < count) written += writeSync(copyFd, buffer, written, count - written, offset + written);
            offset += count;
          }
        } finally { closeSync(copyFd); }
        if (!sameStat(captured.database, fstatSync(fd, { bigint: true })) || !sameInventory(captured, inventory(input.source))) throw new InspectionRefusal("source_changed");
        const Database = nodeRequire(input.sqliteModulePath) as typeof BetterSqlite3;
        // Only the private copy is writable. This permits the engine's real CHECK-constraint
        // verification (readonly connections omit it) and any SHM needed for a WAL header.
        const database = new Database(copy, { fileMustExist: true, timeout: 0 });
        try {
          database.pragma("trusted_schema = OFF");
          result.engine = { status: "failed", scope: "isolated_copy", check: "integrity_check" };
          if (database.pragma("integrity_check(1)", { simple: true }) !== "ok") throw new InspectionRefusal("engine_corruption");
          result.engine.status = "ok";
          const currentVersion = Number(database.pragma("user_version", { simple: true }));
          result.schema.version = currentVersion;
          if (currentVersion > input.supportedSchemaVersion) {
            result.schema.status = "unsupported";
            add("unsupported_schema");
          } else {
            const names = database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('schema_migrations', 'store_events', 'store_seed_identity', 'store_import_manifest') LIMIT 4").all() as { name: string }[];
            const tables = new Set(names.map((row) => row.name));
            if (!tables.has("schema_migrations") || !tables.has("store_events") || currentVersion < 1) throw new InspectionRefusal("wrong_file");
            result.schema.status = currentVersion < input.supportedSchemaVersion ? "migration_required" : "supported";
            if (result.schema.status === "migration_required") add("migration_required", "warning");
            if (tables.has("store_seed_identity")) {
              const seed = database.prepare("SELECT substr(seed_hash, 1, 65) AS value FROM store_seed_identity WHERE singleton=1").get() as { value: string } | undefined;
              if (seed && /^[a-f0-9]{64}$/.test(seed.value)) result.identity.seedHash = seed.value;
            }
            if (tables.has("store_import_manifest")) {
              const manifest = database.prepare("SELECT substr(payload_hash, 1, 65) AS value FROM store_import_manifest WHERE singleton=1").get() as { value: string } | undefined;
              if (manifest && /^[a-f0-9]{64}$/.test(manifest.value)) result.identity.importManifestHash = manifest.value;
            }
            const expected = !!(input.expectedSeedHash || input.expectedImportManifestHash);
            const mismatch = (input.expectedSeedHash && result.identity.seedHash !== input.expectedSeedHash) || (input.expectedImportManifestHash && result.identity.importManifestHash !== input.expectedImportManifestHash);
            result.identity.status = mismatch ? "mismatch" : result.identity.seedHash ? expected ? "matched" : "recorded" : "unavailable";
            if (result.identity.status === "mismatch") add("identity_mismatch");
            if (result.identity.status === "unavailable") add("identity_unavailable", "warning");
          }
        } finally { database.close(); }
      }
      if (!sameStat(captured.database, fstatSync(fd, { bigint: true })) || !sameInventory(captured, inventory(input.source))) throw new InspectionRefusal("source_changed");
    } catch (error) {
      const code = (error as { code?: string }).code;
      const category = error instanceof InspectionRefusal ? error.category
        : code?.startsWith("SQLITE_CORRUPT") || code === "SQLITE_NOTADB" ? "engine_corruption"
        : code === "SQLITE_BUSY" || code === "SQLITE_LOCKED" ? "busy_lock" : "io_error";
      if (category === "source_changed") {
        result.schema = { status: "unknown", supportedVersion: input.supportedSchemaVersion };
        result.identity = { status: "unavailable", evidence: "unverified_metadata" };
        result.engine = { status: "not_checked", scope: "none", check: "none" };
      }
      if (category === "engine_corruption") result.engine.status = "failed";
      add(category);
    } finally {
      if (fd !== undefined) closeSync(fd);
      result.durationMs = Date.now() - startedAt;
      result.status = result.findings.some((finding) => finding.severity === "error") ? "blocked" : result.findings.length ? "warning" : "ok";
    }
    return result;
  }

  // Deliberately not a runtime-store entrypoint: fixed structured input, fixed SQL, secret-safe
  // output, no environment discovery, no extension loading, no backend selection or source write.
  let request = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    request += chunk;
    if (request.length > 32_768) process.exit(2);
  });
  process.stdin.on("end", () => {
    try { process.stdout.write(JSON.stringify(inspect(JSON.parse(request) as SqliteDiagnosticWorkerInput))); }
    catch { process.exitCode = 2; }
  });
}
