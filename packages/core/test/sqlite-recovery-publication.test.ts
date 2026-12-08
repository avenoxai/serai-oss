import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const fault = vi.hoisted(() => ({ destination: "", published: false, failDirectoryFsync: false, createSidecarAfterLink: false, createSidecarDuringCopy: false,
  recoveryDirectory: "", mutateDuringCopy: undefined as (() => void) | undefined }));
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual,
    mkdtempSync(prefix: string, options?: Parameters<typeof actual.mkdtempSync>[1]) {
      const directory = actual.mkdtempSync(prefix, options);
      if (String(prefix).endsWith("serai-restore-rehearsal-")) fault.recoveryDirectory = String(directory);
      return directory;
    },
    openSync(path: Parameters<typeof actual.openSync>[0], flags: Parameters<typeof actual.openSync>[1], mode?: Parameters<typeof actual.openSync>[2]) {
      const fd = actual.openSync(path, flags, mode);
      if (fault.createSidecarDuringCopy && flags === "wx" && dirname(String(path)) === dirname(fault.destination)
        && basename(String(path)).startsWith(`.${basename(fault.destination)}.`)) {
        actual.writeFileSync(fault.destination + "-wal", "sidecar appeared during snapshot", { mode: 0o600 });
      }
      if (fault.mutateDuringCopy && flags === "wx" && dirname(String(path)) === dirname(fault.destination)
        && basename(String(path)).startsWith(`.${basename(fault.destination)}.`)) {
        const mutate = fault.mutateDuringCopy; fault.mutateDuringCopy = undefined; mutate();
      }
      return fd;
    },
    linkSync(source: string, destination: string) {
      actual.linkSync(source, destination);
      if (destination === fault.destination) {
        fault.published = true;
        if (fault.createSidecarAfterLink) actual.writeFileSync(destination + "-wal", "concurrent unrelated sidecar", { mode: 0o600 });
      }
    },
    fsyncSync(fd: number) {
      if (fault.published && fault.failDirectoryFsync && actual.fstatSync(fd).isDirectory()) {
        throw Object.assign(new Error("fixture directory durability failure"), { code: "EIO" });
      }
      actual.fsyncSync(fd);
    }
  };
});
import { createEmptyDataset } from "../src/store/in-memory.js";
import { backupSqliteStore } from "../src/store/sqlite-backup.js";
import { captureSqliteRecoveryIdentity, rehearseSqliteRestore } from "../src/store/sqlite-recovery.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import { createReceipt, sha256 } from "../src/receipt.js";

const roots: string[] = [];
afterEach(() => {
  fault.destination = ""; fault.published = false; fault.failDirectoryFsync = false; fault.createSidecarAfterLink = false; fault.createSidecarDuringCopy = false;
  fault.recoveryDirectory = ""; fault.mutateDuringCopy = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "serai-recovery-publication-")); roots.push(root);
  const source = join(root, "source.sqlite"), destination = join(root, "candidate.sqlite"), seed = createEmptyDataset();
  new SqliteHubStore(seed, source).close();
  return { root, source, destination, seed };
}

it.each(["drill", "publish", "publication-copy"] as const)("refuses a candidate write at %s after its application proof", async (phase) => {
  const { source, destination, seed } = fixture();
  const expectedIdentity = await captureSqliteRecoveryIdentity({ source, seed });
  const original = new SqliteHubStore(seed, source, { createIfMissing: false });
  const expectedDatasetHash = sha256(original.snapshot());
  original.close();
  let injected = false;
  fault.destination = destination;
  const mutate = () => {
    const writer = new SqliteHubStore(seed, join(fault.recoveryDirectory, "candidate.sqlite"), { createIfMissing: false });
    try {
      writer.appendReceipt(createReceipt({ workspaceId: "fixture", actorId: "fixture", toolName: "fixture.late-write",
        riskLevel: "read", status: "executed", input: {} }));
      injected = true;
    } finally { writer.close(); }
  };
  await expect(rehearseSqliteRestore({ source, destination, seed, expectedIdentity, expectedDatasetHash,
    onStage: (stage) => {
      if (stage === phase) mutate();
      if (stage === "publish" && phase === "publication-copy") fault.mutateDuringCopy = mutate;
    }
  })).rejects.toMatchObject({ code: "identity-mismatch", stage: "publish", destinationExists: false });
  expect(injected).toBe(true);
  expect(existsSync(destination)).toBe(false);
});

it("runs the final publication guard after the online snapshot but before the link and cleans an interrupted snapshot", async () => {
  const { root, source, destination } = fixture();
  let guarded = false;
  await expect(backupSqliteStore(source, destination, undefined, () => {
    guarded = true;
    writeFileSync(destination + "-wal", "preserved orphan sidecar", { mode: 0o600 });
    throw new Error("fixture final guard refusal");
  })).rejects.toThrow("fixture final guard refusal");
  expect(guarded).toBe(true); expect(existsSync(destination)).toBe(false);
  // A SQLite read may create its lock/WAL sidecars; no snapshot temporary may survive.
  expect(readdirSync(root).filter((entry) => !entry.startsWith("source.sqlite")).sort()).toEqual(["candidate.sqlite-wal"]);
  expect(readFileSync(destination + "-wal", "utf8")).toBe("preserved orphan sidecar");
});

it.skipIf(process.platform === "win32")("reports destinationExists after link succeeds and directory fsync fails, retaining the verified candidate", async () => {
  const { source, destination, seed } = fixture();
  const expectedIdentity = await captureSqliteRecoveryIdentity({ source, seed });
  fault.destination = destination; fault.failDirectoryFsync = true;
  await expect(rehearseSqliteRestore({ source, destination, seed, expectedIdentity })).rejects.toMatchObject({
    code: "publication-durability", stage: "publish", destinationExists: true
  });
  fault.failDirectoryFsync = false;
  expect(existsSync(destination)).toBe(true);
  const check = new SqliteHubStore(seed, destination, { createIfMissing: false });
  expect(check.snapshot().receipts).toHaveLength(0); check.close();
});

it("rechecks destination sidecars after the async snapshot and before final publication", async () => {
  const { source, destination, seed } = fixture();
  const expectedIdentity = await captureSqliteRecoveryIdentity({ source, seed });
  fault.destination = destination; fault.createSidecarDuringCopy = true;
  await expect(rehearseSqliteRestore({ source, destination, seed, expectedIdentity })).rejects.toMatchObject({
    code: "destination-exists", stage: "publish", destinationExists: false
  });
  expect(fault.published).toBe(false); expect(existsSync(destination)).toBe(false);
  expect(readFileSync(destination + "-wal", "utf8")).toBe("sidecar appeared during snapshot");
});

it("reports a sidecar appearing immediately after publication without deleting either file", async () => {
  const { source, destination, seed } = fixture();
  const expectedIdentity = await captureSqliteRecoveryIdentity({ source, seed });
  fault.destination = destination; fault.createSidecarAfterLink = true;
  await expect(rehearseSqliteRestore({ source, destination, seed, expectedIdentity })).rejects.toMatchObject({
    code: "destination-exists", stage: "publish", destinationExists: true
  });
  expect(existsSync(destination)).toBe(true);
  expect(readFileSync(destination + "-wal", "utf8")).toBe("concurrent unrelated sidecar");
});
