import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";

const fsProbe = vi.hoisted(() => ({ active: false, failFsync: false, failFileFsync: false, events: [] as string[],
  // STOREBACKUP-3: a separate trace, so the event lists the tests below pin exactly stay as they are.
  traceSteps: false, steps: [] as string[], beforeLink: undefined as (() => void) | undefined,
  // STOREBACKUP-2: replace the reserved temporary name on its Nth lstat (0 = never).
  swapReservedNameOnLstat: 0, reservedNameLstats: 0,
  // Opens of the reserved name after its exclusive create: the pre-publication flush is the only one.
  reservedNameReopens: 0,
  // Directory flushes before the temporary file is reserved are the parent-creation flushes. They
  // are counted apart, so the publication event lists the tests below pin exactly stay as they are.
  reserved: false, parentFlushes: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    lstatSync(path: Parameters<typeof actual.lstatSync>[0], options?: Parameters<typeof actual.lstatSync>[1]) {
      if (fsProbe.swapReservedNameOnLstat > 0 && String(path).endsWith(".tmp")
        && ++fsProbe.reservedNameLstats === fsProbe.swapReservedNameOnLstat) {
        actual.unlinkSync(path);
        actual.writeFileSync(path, "swapped", { mode: 0o600 });
      }
      return actual.lstatSync(path, options as never);
    },
    openSync(path: Parameters<typeof actual.openSync>[0], flags?: Parameters<typeof actual.openSync>[1], mode?: Parameters<typeof actual.openSync>[2]) {
      // The private temporary file is the only exclusive create the backup performs.
      if (flags === "wx") fsProbe.reserved = true;
      if (fsProbe.traceSteps && flags === "wx") fsProbe.steps.push("temporary-reserve");
      if (flags !== "wx" && String(path).endsWith(".tmp")) fsProbe.reservedNameReopens += 1;
      return actual.openSync(path, flags as never, mode);
    },
    linkSync(source: string, destination: string) {
      if (fsProbe.traceSteps) fsProbe.steps.push("link-attempt");
      fsProbe.beforeLink?.();
      actual.linkSync(source, destination);
      if (fsProbe.active) fsProbe.events.push("link");
    },
    fstatSync(fd: number, options?: Parameters<typeof actual.fstatSync>[1]) {
      const result = actual.fstatSync(fd, options as never);
      if (fsProbe.active && result.isDirectory()) fsProbe.events.push("directory-fstat");
      return result;
    },
    fsyncSync(fd: number) {
      if (fsProbe.active) {
        // Maintainer follow-up to PR #541: the snapshot file is flushed too, so the probe names
        // which of the two descriptors each call flushed instead of requiring a directory.
        const directory = actual.fstatSync(fd).isDirectory();
        if (directory && !fsProbe.reserved) { fsProbe.parentFlushes += 1; actual.fsyncSync(fd); return; }
        fsProbe.events.push(directory ? "directory-fsync" : "file-fsync");
        if (directory && fsProbe.failFsync) throw Object.assign(new Error("fixture fsync failure"), { code: "EIO" });
        if (!directory && fsProbe.failFileFsync) throw Object.assign(new Error("fixture file fsync failure"), { code: "EIO" });
      }
      actual.fsyncSync(fd);
    }
  };
});
import { hashClaimCode, hashSecret } from "../src/agent-enrollment.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt } from "../src/receipt.js";
import { fsyncDirectory } from "../src/store/file-lock.js";
import { backupSqliteStore, type SqliteBackupDirectoryFs } from "../src/store/sqlite-backup.js";
import { SqliteHubStore } from "../src/store/sqlite.js";

const roots: string[] = [];
const stores: SqliteHubStore[] = [];

/**
 * Whether this account may create a symbolic link. Windows refuses it with EPERM unless the
 * account holds the symlink privilege (elevation or Developer Mode); any other failure is a real
 * fixture fault and is rethrown instead of being read as "not capable".
 */
const canCreateSymlinks = (() => {
  const probe = mkdtempSync(join(tmpdir(), "serai-sqlite-backup-symlink-probe-"));
  try {
    writeFileSync(join(probe, "target"), "probe");
    symlinkSync(join(probe, "target"), join(probe, "alias"));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return false;
    throw error;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

/**
 * Owner-only publication. POSIX carries it in the mode bits and they are pinned exactly. NTFS has
 * no mode bits: Node projects 0o666 (or 0o444 for a read-only attribute) for every path there, so
 * on win32 the assertion is the part that still exists: the right kind of path, usable by its owner.
 */
function expectOwnerOnly(path: string, kind: "file" | "directory"): void {
  const stats = statSync(path);
  expect(kind === "file" ? stats.isFile() : stats.isDirectory()).toBe(true);
  expect(stats.mode & 0o600).toBe(0o600);
  if (process.platform !== "win32") expect(stats.mode & 0o777).toBe(kind === "file" ? 0o600 : 0o700);
}
afterEach(() => {
  fsProbe.active = false; fsProbe.failFsync = false; fsProbe.failFileFsync = false; fsProbe.events = [];
  fsProbe.traceSteps = false; fsProbe.steps = []; fsProbe.beforeLink = undefined;
  fsProbe.swapReservedNameOnLstat = 0;
  fsProbe.reservedNameLstats = 0; fsProbe.reservedNameReopens = 0;
  fsProbe.reserved = false; fsProbe.parentFlushes = 0;
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) { try { store.close(); } catch { /* already closed */ } }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("SQLite online backup and cold restore acceptance", () => {
  it("preserves WAL-backed identity, receipt chains, finalized consumption and uncertain reservations in a new process", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-backup-")); roots.push(directory);
    const home = join(directory, "home"); mkdirSync(home, { mode: 0o700 });
    const livePath = join(directory, "live.sqlite");
    const backupDirectory = join(directory, "snapshot");
    const backupPath = join(backupDirectory, "hub.sqlite");
    const seed = createDemoDataset();
    const seedPath = join(directory, "fixture-seed.json"); writeFileSync(seedPath, JSON.stringify(seed), { mode: 0o600 });
    const store = new SqliteHubStore(seed, livePath); stores.push(store);
    const tokenHash = hashSecret("fixture-backup-enrollment");
    const enrolled = await store.enrollAgent({
      surface: "codex", label: "Backup fixture", displayName: "Backup fixture",
      tokenHash, tokenPreview: "fixture", claimCodeHash: hashClaimCode("FIXTURE-BACKUP"), claimCodePreview: "fixture"
    });
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", sessionId: "backup_fixture_session" };
    const consumedId = randomUUID(); const heldId = randomUUID();
    for (const id of [consumedId, heldId]) store.appendApproval({
      id, ...scope, toolName: "fixture.backup_effect", reason: "Backup acceptance fixture", riskLevel: "write",
      status: "approved", requestedAt: new Date().toISOString(), decidedBy: scope.actorId, decidedAt: new Date().toISOString()
    });
    const firstId = randomUUID();
    expect(await store.reserveApprovalConsumption(consumedId, firstId)).toBeTruthy();
    const first = store.appendReceipt(createReceipt({ id: firstId, ...scope, approvalId: consumedId,
      toolName: "fixture.backup_effect", riskLevel: "write", status: "executed", input: { marker: "before-backup" } }));
    expect(store.consumeApproval(consumedId, first.id)?.consumedReceiptId).toBe(first.id);
    const heldReservationId = randomUUID();
    expect(await store.reserveApprovalConsumption(heldId, heldReservationId)).toBeTruthy();
    // Keep the writer open and prove there are live WAL bytes: copying the main file alone
    // would not be a valid backup procedure for this acceptance case.
    expect(existsSync(livePath + "-wal")).toBe(true);
    expect(statSync(livePath + "-wal").size).toBeGreaterThan(0);
    expect(existsSync(backupPath)).toBe(false);
    await backupSqliteStore(livePath, backupPath);
    expectOwnerOnly(backupDirectory, "directory");
    expectOwnerOnly(backupPath, "file");
    const later = store.appendReceipt(createReceipt({ ...scope, toolName: "fixture.after_backup", riskLevel: "read", status: "executed", input: {} }));
    expect(later.previousReceiptHash).toBe(first.receiptHash);

    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      const [coreUrl, path, seedPath, consumedId, heldId, tokenHash, firstId, laterId] = process.argv.slice(1);
      const { SqliteHubStore, createEmptyDataset, createReceipt, hashReceipt } = await import(coreUrl);
      const { readFileSync } = await import('node:fs');
      let wrongSeedRejected = false;
      try { new SqliteHubStore(createEmptyDataset(), path).close(); }
      catch (error) { wrongSeedRejected = /seed does not match/.test(error.message); }
      const store = new SqliteHubStore(JSON.parse(readFileSync(seedPath, 'utf8')), path);
      try {
        const snapshot = store.snapshot();
        const first = snapshot.receipts.find(r => r.id === firstId);
        const { receiptHash, ...unsigned } = first;
        const identity = await store.resolveAgentEnrollment(tokenHash);
        const consumedReplay = await store.reserveApprovalConsumption(consumedId, 'fixture-new-consumed-reservation');
        const heldReplay = await store.reserveApprovalConsumption(heldId, 'fixture-new-held-reservation');
        const next = store.appendReceipt(createReceipt({ workspaceId:'ws_demo', projectId:'proj_serai', actorId:'agent_codex', sessionId:'backup_fixture_session', toolName:'fixture.restored_work', riskLevel:'read', status:'executed', input:{} }));
        process.stdout.write(JSON.stringify({ wrongSeedRejected, identity:identity?.enrollmentId, hashValid:hashReceipt(unsigned)===receiptHash,
          consumedReplayAllowed:Boolean(consumedReplay), heldReplayAllowed:Boolean(heldReplay),
          containsPostBackupReceipt:snapshot.receipts.some(r=>r.id===laterId), nextPreviousHash:next.previousReceiptHash,
          heldReservation:snapshot.approvals.find(a=>a.id===heldId)?.consumptionReservationId }));
      } finally { store.close(); }
    `, new URL("../dist/index.js", import.meta.url).href, backupPath, seedPath, consumedId, heldId, tokenHash, first.id, later.id], {
      env: {
        // devNull is "/dev/null" on POSIX and the NUL device on Windows, where "/dev/null" names no file.
        PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, OPENSSL_CONF: devNull, NO_COLOR: "1",
        // A Windows process started without SystemRoot cannot load its system providers. POSIX adds nothing.
        ...(process.platform === "win32" && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot, SystemDrive: process.env.SystemDrive ?? "C:" } : {})
      },
      encoding: "utf8", timeout: 20_000, maxBuffer: 64 * 1024
    });
    expect(child.error).toBeUndefined(); expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({
      wrongSeedRejected: true, identity: enrolled.enrollment.id, hashValid: true, consumedReplayAllowed: false, heldReplayAllowed: false,
      containsPostBackupReceipt: false, nextPreviousHash: first.receiptHash, heldReservation: heldReservationId
    });
    const check = new Database(backupPath, { readonly: true, fileMustExist: true });
    try {
      expect(check.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(check.pragma("foreign_key_check")).toEqual([]);
    } finally { check.close(); }
    // Restoring elsewhere and continuing there never rewrites the source timeline.
    expect(store.snapshot().receipts.find((receipt) => receipt.id === later.id)?.previousReceiptHash).toBe(first.receiptHash);
  });

  // The collision contract has three occupants. Only the file symlink needs a privilege, so it is
  // the only one that may be skipped; the other two run on every host, unprivileged Windows included.
  it("never overwrites an existing destination file and cleans its private temporary file", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-backup-collision-")); roots.push(directory);
    const livePath = join(directory, "live.sqlite");
    const store = new SqliteHubStore(createDemoDataset(), livePath); stores.push(store);
    const destination = join(directory, "snapshot", "hub.sqlite");
    mkdirSync(join(directory, "snapshot"), { mode: 0o700 });
    writeFileSync(destination, "unrelated", { mode: 0o600 });
    await expect(backupSqliteStore(livePath, destination)).rejects.toMatchObject({ code: "EEXIST" });
    expect(readFileSync(destination, "utf8")).toBe("unrelated");
    expect(readdirSync(join(directory, "snapshot"))).toEqual(["hub.sqlite"]);
  });

  it.skipIf(!canCreateSymlinks)("never overwrites or follows a destination symlink and cleans its private temporary file (skipped only where this account cannot create a symlink)", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-backup-symlink-")); roots.push(directory);
    const livePath = join(directory, "live.sqlite");
    const store = new SqliteHubStore(createDemoDataset(), livePath); stores.push(store);
    const destination = join(directory, "snapshot", "hub.sqlite");
    mkdirSync(join(directory, "snapshot"), { mode: 0o700 });
    const unrelated = join(directory, "unrelated"); writeFileSync(unrelated, "keep");
    symlinkSync(unrelated, destination);
    await expect(backupSqliteStore(livePath, destination)).rejects.toMatchObject({ code: "EEXIST" });
    expect(lstatSync(destination).isSymbolicLink()).toBe(true);
    expect(readFileSync(unrelated, "utf8")).toBe("keep");
    expect(readdirSync(join(directory, "snapshot"))).toEqual(["hub.sqlite"]);
  });

  // STOREBACKUP-3: the copy used to run first and an occupied destination only failed at the
  // final link, after a full snapshot had been written beside it and removed again.
  it.each([
    ["a file", (destination: string) => writeFileSync(destination, "unrelated", { mode: 0o600 })],
    ["a directory", (destination: string) => mkdirSync(destination)]
  ])("refuses a destination occupied by %s before reserving a temporary file or copying", async (_label, occupy) => {
    const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-backup-early-")); roots.push(directory);
    const livePath = join(directory, "live.sqlite");
    const store = new SqliteHubStore(createDemoDataset(), livePath); stores.push(store);
    const destination = join(directory, "snapshot", "hub.sqlite");
    mkdirSync(join(directory, "snapshot"), { mode: 0o700 });
    occupy(destination);
    const before = lstatSync(destination);
    fsProbe.traceSteps = true;
    await expect(backupSqliteStore(livePath, destination)).rejects.toMatchObject({
      code: "EEXIST",
      message: expect.stringMatching(/^SQLite backup destination already exists; nothing was written: /)
    });
    expect(fsProbe.steps).toEqual([]);
    expect(lstatSync(destination).isDirectory()).toBe(before.isDirectory());
    expect(lstatSync(destination).mtimeMs).toBe(before.mtimeMs);
    expect(readdirSync(join(directory, "snapshot"))).toEqual(["hub.sqlite"]);
  });

  it.skipIf(!canCreateSymlinks)("refuses a dangling destination symlink before reserving a temporary file and leaves the link in place (skipped only where this account cannot create a symlink)", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-backup-dangling-")); roots.push(directory);
    const livePath = join(directory, "live.sqlite");
    const store = new SqliteHubStore(createDemoDataset(), livePath); stores.push(store);
    const destination = join(directory, "snapshot", "hub.sqlite");
    mkdirSync(join(directory, "snapshot"), { mode: 0o700 });
    const missing = join(directory, "missing.sqlite");
    symlinkSync(missing, destination);
    fsProbe.traceSteps = true;
    await expect(backupSqliteStore(livePath, destination)).rejects.toMatchObject({ code: "EEXIST" });
    expect(fsProbe.steps).toEqual([]);
    expect(lstatSync(destination).isSymbolicLink()).toBe(true);
    expect(existsSync(missing)).toBe(false);
    expect(readdirSync(join(directory, "snapshot"))).toEqual(["hub.sqlite"]);
  });

  // A real read-only directory, not a probe: nothing can be created there at all, so the answer
  // names the occupied destination only if the refusal comes before the first write. Mode bits do
  // not bind root, and NTFS has none, so the case runs where they are enforced.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("names the occupied destination, not a write failure, in a directory it could not write to", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-backup-readonly-")); roots.push(directory);
    const livePath = join(directory, "live.sqlite");
    const store = new SqliteHubStore(createDemoDataset(), livePath); stores.push(store);
    const snapshotDirectory = join(directory, "snapshot");
    const destination = join(snapshotDirectory, "hub.sqlite");
    mkdirSync(snapshotDirectory, { mode: 0o700 });
    writeFileSync(destination, "unrelated", { mode: 0o600 });
    chmodSync(snapshotDirectory, 0o500);
    try {
      await expect(backupSqliteStore(livePath, destination)).rejects.toMatchObject({ code: "EEXIST" });
      expect(readFileSync(destination, "utf8")).toBe("unrelated");
      expect(readdirSync(snapshotDirectory)).toEqual(["hub.sqlite"]);
    } finally {
      chmodSync(snapshotDirectory, 0o700);
    }
  });

  it("keeps the link as the backstop for a destination that appears while the snapshot is copied", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-backup-race-")); roots.push(directory);
    const livePath = join(directory, "live.sqlite");
    const store = new SqliteHubStore(createDemoDataset(), livePath); stores.push(store);
    const destination = join(directory, "snapshot", "hub.sqlite");
    mkdirSync(join(directory, "snapshot"), { mode: 0o700 });
    fsProbe.traceSteps = true;
    fsProbe.beforeLink = () => writeFileSync(destination, "arrived late", { mode: 0o600 });
    await expect(backupSqliteStore(livePath, destination)).rejects.toMatchObject({ code: "EEXIST", syscall: "link" });
    expect(fsProbe.steps).toEqual(["temporary-reserve", "link-attempt"]);
    expect(readFileSync(destination, "utf8")).toBe("arrived late");
    expect(readdirSync(join(directory, "snapshot"))).toEqual(["hub.sqlite"]);
  });

  // STOREBACKUP-2: in a destination directory other accounts can write to, the reserved temporary
  // name can be unlinked and re-created by someone else. The name is checked against the inode the
  // backup reserved before the snapshot is opened and again immediately before it is published.
  it.each([
    [1, "before the snapshot is opened", 0],
    [2, "immediately before publication", 1]
  ])("refuses a reserved temporary name replaced by check %i (%s) and publishes nothing", async (check, _when, reopens) => {
    const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-backup-temp-swap-")); roots.push(directory);
    const livePath = join(directory, "live.sqlite");
    const store = new SqliteHubStore(createDemoDataset(), livePath); stores.push(store);
    const snapshotDirectory = join(directory, "snapshot");
    const destination = join(snapshotDirectory, "hub.sqlite");
    mkdirSync(snapshotDirectory, { mode: 0o777 });
    fsProbe.traceSteps = true;
    fsProbe.swapReservedNameOnLstat = check;

    await expect(backupSqliteStore(livePath, destination)).rejects.toThrow(
      /^SQLite backup temporary file changed while the snapshot was being created\.$/u
    );
    expect(fsProbe.reservedNameLstats).toBe(check);
    // The first check runs before the snapshot is flushed; the second runs after it.
    expect(fsProbe.reservedNameReopens).toBe(reopens);
    expect(fsProbe.steps).toEqual(["temporary-reserve"]);
    expect(existsSync(destination)).toBe(false);
    expect(readdirSync(snapshotDirectory)).toEqual([]);
  });

  it("checks the reserved temporary name twice on an undisturbed backup and still publishes it", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-backup-temp-kept-")); roots.push(directory);
    const livePath = join(directory, "live.sqlite");
    const store = new SqliteHubStore(createDemoDataset(), livePath); stores.push(store);
    const destination = join(directory, "snapshot", "hub.sqlite");
    // A count the backup never reaches: the probe only counts, it replaces nothing.
    fsProbe.swapReservedNameOnLstat = Number.MAX_SAFE_INTEGER;

    await expect(backupSqliteStore(livePath, destination)).resolves.toMatchObject({ destination });
    expect(fsProbe.reservedNameLstats).toBe(2);
    expect(readdirSync(join(directory, "snapshot"))).toEqual(["hub.sqlite"]);
  });

  // A directory alias needs no privilege anywhere: Windows makes an NTFS junction, and POSIX
  // ignores the type argument and makes an ordinary symlink to the directory.
  it("never publishes over or through a directory alias at the destination", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-backup-alias-")); roots.push(directory);
    const livePath = join(directory, "live.sqlite");
    const store = new SqliteHubStore(createDemoDataset(), livePath); stores.push(store);
    const destination = join(directory, "snapshot", "hub.sqlite");
    mkdirSync(join(directory, "snapshot"), { mode: 0o700 });
    const elsewhere = join(directory, "elsewhere"); mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "keep"), "keep");
    symlinkSync(elsewhere, destination, "junction");
    await expect(backupSqliteStore(livePath, destination)).rejects.toMatchObject({ code: "EEXIST" });
    expect(lstatSync(destination).isSymbolicLink()).toBe(true);
    expect(readdirSync(elsewhere)).toEqual(["keep"]);
    expect(readFileSync(join(elsewhere, "keep"), "utf8")).toBe("keep");
    expect(readdirSync(join(directory, "snapshot"))).toEqual(["hub.sqlite"]);
  });

  // Maintainer follow-up to PR #523. The driver copies 100 pages per event-loop turn by default and
  // SQLite restarts a backup whenever another connection commits between two steps, so a store
  // that keeps writing never let the multi-step copy finish. The fixture is plain SQLite on
  // purpose: the property belongs to the backup helper, not to the hub schema.
  it("finishes with one transactionally consistent snapshot while another process keeps committing", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-backup-writer-")); roots.push(directory);
    const livePath = join(directory, "live.sqlite");
    const destination = join(directory, "snapshot", "hub.sqlite");
    const fillerRows = 3_000;
    const seed = new Database(livePath);
    try {
      seed.pragma("journal_mode = WAL");
      seed.exec("create table filler(id integer primary key, body blob); create table left_side(n integer); create table right_side(n integer); insert into left_side values (0); insert into right_side values (0)");
      const insert = seed.prepare("insert into filler(body) values (zeroblob(4000))");
      seed.transaction(() => { for (let row = 0; row < fillerRows; row += 1) insert.run(); })();
      // Far more than the driver's 100-page default step, so the copy needs many steps unless told otherwise.
      expect(Number(seed.pragma("page_count", { simple: true }))).toBeGreaterThan(2_000);
    } finally { seed.close(); }

    // Both counters move in ONE transaction: a snapshot that shows them unequal is torn.
    const writer = spawn(process.execPath, ["-e", `
      const [testUrl, path] = process.argv.slice(1);
      const Database = require('node:module').createRequire(testUrl)('better-sqlite3');
      const database = new Database(path, { fileMustExist: true });
      database.pragma('busy_timeout = 5000');
      database.pragma('synchronous = OFF');
      const bump = database.transaction(() => {
        database.exec('update left_side set n = n + 1');
        database.exec('update right_side set n = n + 1');
      });
      bump();
      process.stdout.write('ready\\n');
      const deadline = Date.now() + 60000;
      while (Date.now() < deadline) bump();
    `, import.meta.url, livePath], { stdio: ["ignore", "pipe", "pipe"] });
    let writerStderr = "";
    writer.stderr.on("data", (chunk: Buffer) => { writerStderr += chunk.toString(); });
    let pending: Promise<unknown> | undefined;
    const observer = new Database(livePath, { readonly: true, fileMustExist: true });
    try {
      await new Promise<void>((resolveReady, rejectReady) => {
        writer.stdout.once("data", () => resolveReady());
        writer.once("exit", (code) => rejectReady(new Error("writer exited before it was ready (" + code + "): " + writerStderr)));
      });
      const committedBefore = Number(observer.prepare("select n from left_side").pluck().get());
      const backup = backupSqliteStore(livePath, destination);
      pending = backup.catch(() => undefined);
      let timer: NodeJS.Timeout | undefined;
      const outcome = await Promise.race([
        backup.then(() => "finished" as const),
        new Promise<"still-running">((resolveTimeout) => { timer = setTimeout(() => resolveTimeout("still-running"), 15_000); })
      ]);
      clearTimeout(timer);
      const committedAfter = Number(observer.prepare("select n from left_side").pluck().get());
      expect(writer.exitCode, writerStderr).toBeNull();
      expect(outcome).toBe("finished");
      // The writer really was committing around the backup, and was never stopped for it.
      expect(committedBefore).toBeGreaterThan(0);
      expect(committedAfter).toBeGreaterThan(committedBefore);

      // Checked before the snapshot is opened: reading a WAL-mode copy creates its own sidecars.
      expect(readdirSync(join(directory, "snapshot"))).toEqual(["hub.sqlite"]);
      expectOwnerOnly(destination, "file");
      const snapshot = new Database(destination, { readonly: true, fileMustExist: true });
      try {
        expect(snapshot.pragma("integrity_check", { simple: true })).toBe("ok");
        expect(snapshot.prepare("select count(*) from filler").pluck().get()).toBe(fillerRows);
        const left = Number(snapshot.prepare("select n from left_side").pluck().get());
        expect(snapshot.prepare("select n from right_side").pluck().get()).toBe(left);
        expect(left).toBeGreaterThanOrEqual(committedBefore);
        expect(left).toBeLessThanOrEqual(committedAfter);
      } finally { snapshot.close(); }
    } finally {
      observer.close();
      // The kill is asynchronous. Until the writer is really gone it holds the database open, and
      // Windows refuses to remove a directory with an open file in it (EPERM in afterEach).
      const writerGone = writer.exitCode !== null || writer.signalCode !== null
        ? Promise.resolve()
        : new Promise<void>((resolveExit) => { writer.once("exit", () => resolveExit()); });
      writer.kill("SIGKILL");
      await writerGone;
      // A backup that was still running must settle before the fixture directory is removed.
      await pending;
    }
  }, 120_000);

  it("leaves nothing behind when the source does not exist", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-backup-missing-")); roots.push(directory);
    const missing = join(directory, "missing.sqlite");
    await expect(backupSqliteStore(missing, join(directory, "new", "nested", "hub.sqlite"))).rejects.toThrow(/unable to open database file/);
    expect(existsSync(missing)).toBe(false);
    expect(readdirSync(directory)).toEqual([]);
  });

  it("refuses to back a store up onto itself", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-backup-self-")); roots.push(directory);
    const livePath = join(directory, "live.sqlite");
    const seed = new Database(livePath);
    try { seed.exec("create table proof(value text); insert into proof values ('kept')"); } finally { seed.close(); }
    await expect(backupSqliteStore(livePath, livePath)).rejects.toMatchObject({ code: "EEXIST" });
    const reopened = new Database(livePath, { readonly: true, fileMustExist: true });
    try { expect(reopened.prepare("select value from proof").pluck().get()).toBe("kept"); } finally { reopened.close(); }
    expect(readdirSync(directory)).toEqual(["live.sqlite"]);
  });

  it("rejects a real integrity_check failure before publishing and preserves the source", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-backup-corrupt-")); roots.push(directory);
    const source = join(directory, "live.sqlite");
    const destination = join(directory, "snapshot", "hub.sqlite");
    const database = new Database(source);
    database.exec("CREATE TABLE guarded (value INTEGER CHECK (value > 0)); PRAGMA ignore_check_constraints = ON; INSERT INTO guarded VALUES (-1);");
    database.close();

    await expect(backupSqliteStore(source, destination)).rejects.toThrow(/integrity_check failed: CHECK constraint failed/u);
    expect(existsSync(destination)).toBe(false);
    const sourceCheck = new Database(source, { readonly: true, fileMustExist: true });
    try {
      expect(sourceCheck.prepare("SELECT value FROM guarded").pluck().get()).toBe(-1);
    } finally { sourceCheck.close(); }
    expect(readdirSync(join(directory, "snapshot"))).toEqual([]);
  });

  it("fsyncs the actual publication directory after linking and before reporting success", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-backup-fsync-")); roots.push(directory);
    const source = join(directory, "live.sqlite");
    const destination = join(directory, "snapshot", "hub.sqlite");
    const database = new Database(source); database.exec("CREATE TABLE data (value TEXT); INSERT INTO data VALUES ('real fixture');"); database.close();
    fsProbe.active = true;

    await backupSqliteStore(source, destination);
    fsProbe.events.push("success");

    // The order is the invariant: flush the file, link it, flush the directory entry, then report.
    // NTFS cannot fsync a directory handle, so the product skips that one step on win32 and the
    // host's real sequence is asserted there; the POSIX sequence stays exact.
    const directoryFlush = process.platform === "win32" ? [] : ["directory-fstat", "directory-fsync"];
    expect(fsProbe.events).toEqual(["file-fsync", "link", ...directoryFlush, "success"]);
    const restored = new Database(destination, { readonly: true });
    try {
      expect(restored.prepare("SELECT value FROM data").pluck().get()).toBe("real fixture");
    } finally { restored.close(); }
  });

  // There is no directory fsync on NTFS, so there is nothing after the link that can fail there.
  it.skipIf(process.platform === "win32")("truthfully reports a destination when directory fsync fails after publication (POSIX only: win32 has no directory fsync to fail)", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-backup-partial-")); roots.push(directory);
    const source = join(directory, "live.sqlite");
    const destination = join(directory, "snapshot", "hub.sqlite");
    const database = new Database(source); database.exec("CREATE TABLE data (value INTEGER); INSERT INTO data VALUES (7);"); database.close();
    fsProbe.active = true; fsProbe.failFsync = true;

    await expect(backupSqliteStore(source, destination)).rejects.toMatchObject({
      name: "SqliteBackupPublicationError", destination, destinationExists: true,
      cause: { code: "EIO", message: "fixture fsync failure" }
    });
    expect(fsProbe.events).toEqual(["file-fsync", "link", "directory-fstat", "directory-fsync"]);
    expect(existsSync(destination)).toBe(true);
    expect(readdirSync(join(directory, "snapshot"))).toEqual(["hub.sqlite"]);
  });
  // Maintainer follow-ups to PR #541.
  it("publishes nothing and leaves no temporary file when the snapshot cannot be flushed", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-backup-flush-")); roots.push(directory);
    const source = join(directory, "live.sqlite");
    const destination = join(directory, "snapshot", "hub.sqlite");
    const database = new Database(source);
    try { database.pragma("journal_mode = WAL"); database.exec("CREATE TABLE data (value INTEGER); INSERT INTO data VALUES (7);"); } finally { database.close(); }
    fsProbe.active = true; fsProbe.failFileFsync = true;

    const failure = await backupSqliteStore(source, destination).then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ code: "EIO", message: "fixture file fsync failure" });
    // Nothing was published, so this must not be the "a destination exists" error.
    expect((failure as Error).name).toBe("Error");
    expect(fsProbe.events).toEqual(["file-fsync"]);
    expect(existsSync(destination)).toBe(false);
    // Neither the temporary file nor a WAL/SHM sidecar of the checked snapshot stays behind.
    expect(readdirSync(join(directory, "snapshot"))).toEqual([]);
  });

  it("skips only the directory flush where the platform cannot fsync a directory", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-backup-win32-")); roots.push(directory);
    const source = join(directory, "live.sqlite");
    const destination = join(directory, "snapshot", "hub.sqlite");
    const database = new Database(source);
    try { database.exec("CREATE TABLE data (value TEXT); INSERT INTO data VALUES ('kept');"); } finally { database.close(); }
    // NTFS rejects fsync on a directory handle with EPERM; without the guard every backup there
    // would publish its file and then report a publication failure.
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    fsProbe.active = true;

    await expect(backupSqliteStore(source, destination)).resolves.toEqual({ source, destination });
    expect(fsProbe.events).toEqual(["file-fsync", "link"]);
    const restored = new Database(destination, { readonly: true, fileMustExist: true });
    try { expect(restored.prepare("SELECT value FROM data").pluck().get()).toBe("kept"); } finally { restored.close(); }
  });

  it("publishes a mode-0600 file and no sidecars for a WAL-mode source", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-backup-mode-")); roots.push(directory);
    const source = join(directory, "live.sqlite");
    const destination = join(directory, "snapshot", "hub.sqlite");
    const writer = new Database(source);
    try {
      writer.pragma("journal_mode = WAL");
      writer.exec("CREATE TABLE data (value INTEGER); INSERT INTO data VALUES (1);");
      await backupSqliteStore(source, destination);
    } finally { writer.close(); }
    // The integrity check opens the WAL-mode snapshot read/write; its sidecars must be gone.
    expect(readdirSync(join(directory, "snapshot"))).toEqual(["hub.sqlite"]);
    expectOwnerOnly(destination, "file");
    expectOwnerOnly(join(directory, "snapshot"), "directory");
  });

  describe("missing destination parents", () => {
    function plainSource(directory: string): string {
      const source = join(directory, "live.sqlite");
      const database = new Database(source);
      try { database.exec("CREATE TABLE data (value TEXT); INSERT INTO data VALUES ('kept');"); } finally { database.close(); }
      return source;
    }

    /** The real directory operations, each recorded in the shared step trace relative to `root`. */
    function recordingDirectoryFs(root: string, overrides: Partial<SqliteBackupDirectoryFs> = {}): SqliteBackupDirectoryFs {
      const name = (path: string): string => (path === root ? "." : path.slice(root.length + 1).split("\\").join("/"));
      return {
        createDirectory(path) {
          fsProbe.steps.push(`create ${name(path)}`);
          if (overrides.createDirectory) overrides.createDirectory(path); else mkdirSync(path, { mode: 0o700 });
        },
        fsyncDirectory(path) {
          fsProbe.steps.push(`fsync ${name(path)}`);
          if (overrides.fsyncDirectory) overrides.fsyncDirectory(path); else fsyncDirectory(path);
        }
      };
    }

    it("creates each missing parent in turn and flushes its parent before the next step", async () => {
      const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-backup-parents-")); roots.push(directory);
      const source = plainSource(directory);
      const destination = join(directory, "a", "b", "c", "hub.sqlite");
      fsProbe.traceSteps = true;

      await expect(backupSqliteStore(source, destination, recordingDirectoryFs(directory))).resolves.toEqual({ source, destination });

      // Outermost first, every new name flushed in its parent before anything is created inside
      // it, and all of it before the temporary file is reserved.
      expect(fsProbe.steps).toEqual([
        "create a", "fsync .", "create a/b", "fsync a", "create a/b/c", "fsync a/b",
        "temporary-reserve", "link-attempt"
      ]);
      for (const created of ["a", join("a", "b"), join("a", "b", "c")]) expectOwnerOnly(join(directory, created), "directory");
      expectOwnerOnly(destination, "file");
    });

    it("creates and flushes nothing when the destination directory already exists", async () => {
      const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-backup-parents-present-")); roots.push(directory);
      const source = plainSource(directory);
      mkdirSync(join(directory, "snapshot"), { mode: 0o755 });
      chmodSync(join(directory, "snapshot"), 0o755);
      const destination = join(directory, "snapshot", "hub.sqlite");
      fsProbe.traceSteps = true; fsProbe.active = true;

      await backupSqliteStore(source, destination, recordingDirectoryFs(directory));

      expect(fsProbe.steps).toEqual(["temporary-reserve", "link-attempt"]);
      expect(fsProbe.parentFlushes).toBe(0);
      // An existing directory keeps the mode its owner gave it.
      if (process.platform !== "win32") expect(statSync(join(directory, "snapshot")).mode & 0o777).toBe(0o755);
    });

    it("really flushes one parent per created directory when nothing is injected", async () => {
      const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-backup-parents-real-")); roots.push(directory);
      const source = plainSource(directory);
      const destination = join(directory, "outer", "inner", "hub.sqlite");
      fsProbe.active = true;

      await backupSqliteStore(source, destination);

      // NTFS cannot fsync a directory handle, so the flushes are skipped there like the final one.
      expect(fsProbe.parentFlushes).toBe(process.platform === "win32" ? 0 : 2);
      const directoryFlush = process.platform === "win32" ? [] : ["directory-fstat", "directory-fsync"];
      expect(fsProbe.events).toEqual(["file-fsync", "link", ...directoryFlush]);
      expectOwnerOnly(join(directory, "outer"), "directory");
      expectOwnerOnly(join(directory, "outer", "inner"), "directory");
    });

    it("stops at a parent flush that fails: nothing deeper is created, reserved or published", async () => {
      const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-backup-parents-flush-")); roots.push(directory);
      const source = plainSource(directory);
      const destination = join(directory, "a", "b", "c", "hub.sqlite");
      fsProbe.traceSteps = true;
      const failing = recordingDirectoryFs(directory, {
        fsyncDirectory(path) {
          if (path === join(directory, "a")) throw Object.assign(new Error("fixture parent fsync failure"), { code: "EIO" });
          fsyncDirectory(path);
        }
      });

      const failure = await backupSqliteStore(source, destination, failing).then(() => undefined, (error: unknown) => error);

      expect(failure).toMatchObject({ code: "EIO", message: "fixture parent fsync failure" });
      // Nothing was published, so this must not be the "a destination exists" error.
      expect((failure as Error).name).toBe("Error");
      expect(fsProbe.steps).toEqual(["create a", "fsync .", "create a/b", "fsync a"]);
      expect(readdirSync(join(directory, "a"))).toEqual(["b"]);
      expect(readdirSync(join(directory, "a", "b"))).toEqual([]);
      expect(existsSync(destination)).toBe(false);
    });

    it("stops at a directory that cannot be created without flushing for it", async () => {
      const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-backup-parents-create-")); roots.push(directory);
      const source = plainSource(directory);
      const destination = join(directory, "a", "b", "hub.sqlite");
      fsProbe.traceSteps = true;
      const failing = recordingDirectoryFs(directory, {
        createDirectory(path) {
          if (path === join(directory, "a", "b")) throw Object.assign(new Error("fixture mkdir failure"), { code: "EACCES" });
          mkdirSync(path, { mode: 0o700 });
        }
      });

      await expect(backupSqliteStore(source, destination, failing)).rejects.toMatchObject({ code: "EACCES", message: "fixture mkdir failure" });

      expect(fsProbe.steps).toEqual(["create a", "fsync .", "create a/b"]);
      expect(readdirSync(join(directory, "a"))).toEqual([]);
    });

    it("uses a directory another writer created in the meantime and still flushes its parent", async () => {
      const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-backup-parents-race-")); roots.push(directory);
      const source = plainSource(directory);
      const destination = join(directory, "a", "hub.sqlite");
      fsProbe.traceSteps = true;
      const raced = recordingDirectoryFs(directory, {
        createDirectory(path) {
          mkdirSync(path, { mode: 0o700 });
          throw Object.assign(new Error("fixture: created by a peer first"), { code: "EEXIST" });
        }
      });

      await expect(backupSqliteStore(source, destination, raced)).resolves.toEqual({ source, destination });

      expect(fsProbe.steps).toEqual(["create a", "fsync .", "temporary-reserve", "link-attempt"]);
      expect(readdirSync(join(directory, "a"))).toEqual(["hub.sqlite"]);
    });

    it("refuses a missing parent whose name was taken by a file in the meantime", async () => {
      const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-backup-parents-file-")); roots.push(directory);
      const source = plainSource(directory);
      const destination = join(directory, "a", "hub.sqlite");
      fsProbe.traceSteps = true;
      const raced = recordingDirectoryFs(directory, {
        createDirectory(path) {
          writeFileSync(path, "not a directory");
          throw Object.assign(new Error("fixture: a file took the name"), { code: "EEXIST" });
        }
      });

      await expect(backupSqliteStore(source, destination, raced)).rejects.toMatchObject({ code: "EEXIST", message: "fixture: a file took the name" });

      expect(fsProbe.steps).toEqual(["create a"]);
      expect(readFileSync(join(directory, "a"), "utf8")).toBe("not a directory");
    });

    it("still refuses a destination directory name that is held by a file", async () => {
      const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-backup-parents-held-")); roots.push(directory);
      const source = plainSource(directory);
      writeFileSync(join(directory, "snapshot"), "a file, not a directory");
      fsProbe.traceSteps = true;

      const failure = await backupSqliteStore(source, join(directory, "snapshot", "hub.sqlite"), recordingDirectoryFs(directory))
        .then(() => undefined, (error: unknown) => error);

      expect(["EEXIST", "ENOTDIR"]).toContain((failure as NodeJS.ErrnoException).code);
      expect(fsProbe.steps).toEqual([]);
      expect(readFileSync(join(directory, "snapshot"), "utf8")).toBe("a file, not a directory");
    });
  });
});
