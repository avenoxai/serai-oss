import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";

const fault = vi.hoisted(() => ({ source: "", onRead: undefined as (() => void) | undefined }));
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual,
    readSync(fd: number, buffer: Uint8Array, offset: number, length: number, position: number) {
      const count = actual.readSync(fd, buffer, offset, length, position);
      if (fault.source && fault.onRead && actual.fstatSync(fd).ino === actual.statSync(fault.source).ino) {
        const mutate = fault.onRead; fault.onRead = undefined; mutate();
      }
      return count;
    }
  };
});
import { createReceipt } from "../src/receipt.js";
import { createEmptyDataset } from "../src/store/in-memory.js";
import { backupSqliteStore } from "../src/store/sqlite-backup.js";
import { captureSqliteRecoveryIdentity, parseSqliteRecoverySnapshot, rehearseSqliteRestore, type SqliteRecoverySnapshot } from "../src/store/sqlite-recovery.js";
import { SqliteHubStore } from "../src/store/sqlite.js";

const roots: string[] = [];
afterEach(() => {
  fault.source = ""; fault.onRead = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function witness(path: string): SqliteRecoverySnapshot {
  return { bytes: statSync(path).size, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") };
}
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "serai-recovery-sealed-")); roots.push(root);
  const live = join(root, "live.sqlite"), source = join(root, "backup.sqlite"), destination = join(root, "candidate.sqlite"), seed = createEmptyDataset();
  const store = new SqliteHubStore(seed, live);
  store.appendReceipt(createReceipt({ workspaceId: "fixture", actorId: "fixture", toolName: "fixture.read", riskLevel: "read", status: "executed", input: {} }));
  const expectedIdentity = await captureSqliteRecoveryIdentity({ source: live, seed });
  await backupSqliteStore(live, source); store.close();
  return { root, source, destination, seed, expectedIdentity, sourceSnapshot: witness(source) };
}

it("rehearses an independently pinned closed snapshot without any SQLite source open or source sidecars", async () => {
  const { root, source, destination, seed, expectedIdentity, sourceSnapshot } = await fixture();
  const beforeEntries = readdirSync(root).sort(), before = statSync(source);
  expect(beforeEntries.filter((entry) => entry.startsWith("backup.sqlite"))).toEqual(["backup.sqlite"]);
  expect(await captureSqliteRecoveryIdentity({ source, seed, sourceSnapshot })).toEqual(expectedIdentity);
  const result = await rehearseSqliteRestore({ source, destination, seed, expectedIdentity, sourceSnapshot });
  expect(result.verification).toMatchObject({ sourceRead: "verified-sealed-copy", sourceSnapshot,
    engine: "integrity-and-foreign-keys-verified" });
  expect(result.recoveryPoint.receipts).toBe(1);
  expect(readdirSync(root).filter((entry) => entry !== "candidate.sqlite").sort()).toEqual(beforeEntries);
  expect(witness(source)).toEqual(sourceSnapshot); expect(statSync(source).mtimeMs).toBe(before.mtimeMs);
  const restored = new SqliteHubStore(seed, destination, { createIfMissing: false });
  expect(restored.snapshot().receipts).toHaveLength(1); restored.close();
});

it("refuses a wrong byte count or checksum without accepting a freshly observed hash", async () => {
  const { source, destination, seed, expectedIdentity, sourceSnapshot } = await fixture();
  for (const changed of [{ ...sourceSnapshot, bytes: sourceSnapshot.bytes + 1 }, { ...sourceSnapshot, sha256: "f".repeat(64) }]) {
    await expect(rehearseSqliteRestore({ source, destination, seed, expectedIdentity, sourceSnapshot: changed })).rejects.toMatchObject({
      code: "snapshot-mismatch", stage: "snapshot", destinationExists: false
    });
  }
  expect(existsSync(destination)).toBe(false); expect(witness(source)).toEqual(sourceSnapshot);
});

it.each(["-wal", "-shm", "-journal"])("refuses a supposedly closed snapshot with a %s sidecar", async (suffix) => {
  const { source, destination, seed, expectedIdentity, sourceSnapshot } = await fixture();
  writeFileSync(source + suffix, "belongs to source", { mode: 0o600 });
  await expect(rehearseSqliteRestore({ source, destination, seed, expectedIdentity, sourceSnapshot })).rejects.toMatchObject({
    code: "source-not-sealed", stage: "snapshot"
  });
  expect(existsSync(destination)).toBe(false); expect(readFileSync(source + suffix, "utf8")).toBe("belongs to source");
});

it("refuses a source path rebound during descriptor copy even if replacement bytes match the witness", async () => {
  const { source, destination, seed, expectedIdentity, sourceSnapshot } = await fixture();
  const original = readFileSync(source);
  fault.source = source; fault.onRead = () => { renameSync(source, source + ".original"); writeFileSync(source, original, { mode: 0o600 }); };
  await expect(rehearseSqliteRestore({ source, destination, seed, expectedIdentity, sourceSnapshot })).rejects.toMatchObject({ code: "snapshot-mismatch" });
  expect(existsSync(destination)).toBe(false); expect(witness(source)).toEqual(sourceSnapshot);
  expect(readFileSync(source + ".original")).toEqual(original);
});

it("refuses source sidecars appearing during the descriptor copy and leaves them intact", async () => {
  const { source, destination, seed, expectedIdentity, sourceSnapshot } = await fixture();
  fault.source = source; fault.onRead = () => writeFileSync(source + "-wal", "concurrent source WAL", { mode: 0o600 });
  await expect(rehearseSqliteRestore({ source, destination, seed, expectedIdentity, sourceSnapshot })).rejects.toMatchObject({ code: "source-not-sealed" });
  expect(existsSync(destination)).toBe(false); expect(readFileSync(source + "-wal", "utf8")).toBe("concurrent source WAL");
});

it("runs the real writable engine check on the private sealed copy before accepting CHECK-invalid data", async () => {
  const { source, destination, seed, expectedIdentity } = await fixture();
  const damage = new Database(source);
  damage.pragma("ignore_check_constraints=ON");
  damage.exec("DROP TRIGGER store_events_update_guard; UPDATE store_events SET payload_hash='invalid'");
  damage.pragma("ignore_check_constraints=OFF");
  expect(damage.pragma("integrity_check", { simple: true })).not.toBe("ok"); damage.close();
  // Even an operator who pins damaged bytes cannot turn engine corruption into application proof.
  const sourceSnapshot = witness(source);
  await expect(rehearseSqliteRestore({ source, destination, seed, expectedIdentity, sourceSnapshot })).rejects.toMatchObject({ code: "engine-integrity", stage: "verify" });
  expect(existsSync(destination)).toBe(false); expect(witness(source)).toEqual(sourceSnapshot);
});

it("requires a bounded exact snapshot witness", () => {
  for (const value of [{ sha256: "f".repeat(64), bytes: 0 }, { sha256: "short", bytes: 4096 },
    { sha256: "f".repeat(64), bytes: 4096, privateKey: "fixture" }]) {
    expect(() => parseSqliteRecoverySnapshot(value)).toThrow(/invalid-input/);
  }
});
