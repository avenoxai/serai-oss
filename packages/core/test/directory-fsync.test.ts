import fs, {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createReceipt } from "../src/receipt.js";
import {
  directoryFsyncSupported,
  fileFsyncOpenFlag,
  fsyncDirectory
} from "../src/store/file-lock.js";
import { createEmptyDataset } from "../src/store/in-memory.js";
import { JsonlHubStore } from "../src/store/jsonl.js";
import {
  directoryFsyncSupported as mirrorDirectoryFsyncSupported,
  writeDurableAtomicMirrorFile
} from "../src/store/mirror-closeout-evidence.js";
import { migrateJsonlToSqliteWithDefaultTarget } from "../src/store/sqlite-migration.js";
import { importSupabaseToSqlite, verifySupabaseSqliteImport, type ReadOnlyHubImportSource } from "../src/store/supabase-sqlite-import.js";
import { SUPABASE_IMPORT_DOMAINS } from "../src/supabase/import-domains.js";

// Real filesystem throughout; fault injection replaces only the directory fsync result.
// The setup file loads core modules, so reload this file's graph under the passthrough seam.
vi.hoisted(() => vi.resetModules());
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    openSync: vi.fn(actual.openSync),
    closeSync: vi.fn(actual.closeSync),
    fsyncSync: vi.fn(actual.fsyncSync)
  };
});

const POSIX = process.platform !== "win32";
const REAL_PLATFORM = Object.getOwnPropertyDescriptor(process, "platform")!;
const NOW = "2026-10-04T06:00:00.000Z";

let dir: string;

function stubPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { ...REAL_PLATFORM, value: platform });
}

/** Make every DIRECTORY fsync fail with `code`; regular-file fsyncs stay real. */
function failDirectoryFsync(code: string): void {
  vi.mocked(fsyncSync).mockImplementation((fd) => {
    if (fstatSync(fd).isDirectory()) {
      throw Object.assign(new Error(`${code}: operation not permitted, fsync`), { code });
    }
    fs.fsyncSync(fd);
  });
}

function directoryFsyncAttempts(): number {
  return vi.mocked(fsyncSync).mock.results.filter((result) => result.type === "throw").length;
}

function openedDescriptors(): number[] {
  return vi.mocked(openSync).mock.results
    .filter((result) => result.type === "return")
    .map((result) => result.value as number);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "serai-directory-fsync-"));
  for (const operation of [openSync, closeSync, fsyncSync]) vi.mocked(operation).mockClear();
});

afterEach(() => {
  Object.defineProperty(process, "platform", REAL_PLATFORM);
  vi.mocked(fsyncSync).mockReset().mockImplementation(fs.fsyncSync);
  rmSync(dir, { recursive: true, force: true });
});

describe("directoryFsyncSupported", () => {
  it("is one function: the mirror module re-exports the shared leaf helper", () => {
    expect(mirrorDirectoryFsyncSupported).toBe(directoryFsyncSupported);
  });
});

describe("fileFsyncOpenFlag", () => {
  it.each([
    ["win32", "r+"],
    ["linux", "r"],
    ["darwin", "r"],
    ["freebsd", "r"]
  ] as const)("on %s opens with %s", (platform, expected) => {
    expect(fileFsyncOpenFlag(platform)).toBe(expected);
  });

  it("defaults to the running platform", () => {
    expect(fileFsyncOpenFlag()).toBe(process.platform === "win32" ? "r+" : "r");
  });
});

describe("fsyncDirectory", () => {
  it("on win32 neither opens nor fsyncs the directory", () => {
    failDirectoryFsync("EPERM");
    expect(() => fsyncDirectory(dir, "win32")).not.toThrow();
    // A missing path proves the skip happens before any open.
    expect(() => fsyncDirectory(join(dir, "missing"), "win32")).not.toThrow();
    expect(vi.mocked(openSync)).not.toHaveBeenCalled();
    expect(vi.mocked(fsyncSync)).not.toHaveBeenCalled();
  });

  it.skipIf(!POSIX)("on POSIX fsyncs a real directory descriptor and closes it", () => {
    fsyncDirectory(dir, "linux");
    const opened = openedDescriptors();
    expect(opened).toHaveLength(1);
    expect(vi.mocked(fsyncSync).mock.calls).toEqual([[opened[0]]]);
    expect(vi.mocked(closeSync).mock.calls).toEqual([[opened[0]]]);
  });

  it.skipIf(!POSIX).each(["linux", "darwin", "freebsd"] as const)(
    "on %s a directory fsync EPERM is NOT swallowed and the descriptor is closed",
    (platform) => {
      failDirectoryFsync("EPERM");
      expect(() => fsyncDirectory(dir, platform)).toThrow(/EPERM: operation not permitted, fsync/);
      expect(vi.mocked(closeSync).mock.calls.map(([fd]) => fd)).toEqual(openedDescriptors());
    }
  );

  it.skipIf(!POSIX).each(["EINVAL", "ENOTSUP", "EISDIR", "EIO", "EBADF"])(
    "on POSIX tolerates no errno: %s propagates",
    (code) => {
      failDirectoryFsync(code);
      expect(() => fsyncDirectory(dir, "linux")).toThrow(new RegExp(`^${code}: `));
    }
  );

  it.skipIf(!POSIX)("on POSIX an open() failure surfaces: openSync is outside any tolerance", () => {
    expect(() => fsyncDirectory(join(dir, "missing"), "linux")).toThrow(/ENOENT/);
    expect(vi.mocked(fsyncSync)).not.toHaveBeenCalled();
    expect(vi.mocked(closeSync)).not.toHaveBeenCalled();
  });
});

describe("writeDurableAtomicMirrorFile directory durability", () => {
  it.skipIf(!POSIX)("on POSIX surfaces a directory fsync EPERM instead of publishing silently", () => {
    failDirectoryFsync("EPERM");
    expect(() => writeDurableAtomicMirrorFile(dir, "snapshot.json", "{}", { force: true }))
      .toThrow(/EPERM: operation not permitted, fsync/);
    expect(directoryFsyncAttempts()).toBe(1);
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("on win32 publishes without attempting the directory fsync", () => {
    stubPlatform("win32");
    failDirectoryFsync("EPERM");
    writeDurableAtomicMirrorFile(dir, "snapshot.json", JSON.stringify({ ok: true }), { force: true });
    expect(directoryFsyncAttempts()).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "snapshot.json"), "utf8"))).toEqual({ ok: true });
    expect(readdirSync(dir)).toEqual(["snapshot.json"]);
  });
});

describe("JSONL to SQLite migration directory durability", () => {
  function seedSource(): { jsonlPath: string; sqlitePath: string; seed: ReturnType<typeof createEmptyDataset> } {
    const jsonlPath = join(dir, "hub.jsonl");
    const seed = createEmptyDataset();
    new JsonlHubStore(seed, jsonlPath).appendReceipt(createReceipt({
      id: "00000000-0000-4000-8000-000000000f00",
      workspaceId: "ws-directory-fsync",
      projectId: "project-directory-fsync",
      actorId: "actor-directory-fsync",
      sessionId: "directory-fsync-session",
      toolName: "hub.migration_probe",
      riskLevel: "write",
      status: "executed",
      input: { migration: true }
    }));
    return { jsonlPath, sqlitePath: join(dir, "hub.sqlite"), seed };
  }

  it.skipIf(!POSIX)("on POSIX a directory fsync EPERM aborts the migration before promotion", async () => {
    const source = seedSource();
    failDirectoryFsync("EPERM");
    await expect(migrateJsonlToSqliteWithDefaultTarget({
      ...source,
      migrationId: "posix-eperm",
      now: () => NOW
    })).rejects.toThrow(/EPERM: operation not permitted, fsync/);
    expect(directoryFsyncAttempts()).toBe(1);
    expect(existsSync(source.sqlitePath)).toBe(false);
  });

  // Runs on the POSIX gate with the platform stubbed: proves the win32 branch skips every
  // directory fsync and still promotes. The "r+" file flag is exercised for real here too.
  it("on win32 promotes without attempting any directory fsync", async () => {
    const source = seedSource();
    stubPlatform("win32");
    failDirectoryFsync("EPERM");
    const result = await migrateJsonlToSqliteWithDefaultTarget({
      ...source,
      migrationId: "win32-skip",
      now: () => NOW
    });
    expect(directoryFsyncAttempts()).toBe(0);
    expect(result.dryRun).toBe(false);
    expect(result.counts.receipts).toBe(1);
    expect(existsSync(source.sqlitePath)).toBe(true);
  });
});

describe("Supabase to SQLite import durability", () => {
  // A frozen export fixture, consumed by the actual importer and SQLite engine.
  function emptyExport(): ReadOnlyHubImportSource {
    const names = [...new Set([...Object.values(SUPABASE_IMPORT_DOMAINS).map((domain) => domain.table),
      "checkpoint_items", "embedding_documents", "bench_traces", "bench_experiment_events"].filter((name): name is string => typeof name === "string"))].sort();
    return {
      inventory: async () => names.map((name) => ({ name, order: ["id"] })),
      page: async () => ({ rows: [], count: 0 })
    };
  }

  it("on win32 flushes the imported regular file with a writable handle and skips directory handles", async () => {
    stubPlatform("win32");
    const regularFlags: unknown[] = [];
    vi.mocked(fsyncSync).mockImplementation((fd) => {
      if (fstatSync(fd).isDirectory()) throw Object.assign(new Error("directory flush forbidden"), { code: "EPERM" });
      let opened = -1;
      vi.mocked(openSync).mock.results.forEach((result, index) => {
        if (result.type === "return" && result.value === fd) opened = index;
      });
      const flag = vi.mocked(openSync).mock.calls[opened]?.[1];
      regularFlags.push(flag);
      if (flag === "r") throw Object.assign(new Error("Windows regular-file flush requires write access"), { code: "EPERM" });
      fs.fsyncSync(fd);
    });
    const destination = join(dir, "import.sqlite");
    await expect(importSupabaseToSqlite(emptyExport(), destination)).resolves.toMatchObject({ status: "imported" });
    expect(regularFlags.length).toBeGreaterThan(0);
    expect(regularFlags.every((flag) => flag === "r+")).toBe(true);
    expect(directoryFsyncAttempts()).toBe(0);
    expect(verifySupabaseSqliteImport(destination).status).toBe("verified");
    for (const fd of openedDescriptors()) expect(vi.mocked(closeSync).mock.calls.some(([closed]) => closed === fd)).toBe(true);
  });

  it.skipIf(!POSIX)("on POSIX refuses a directory flush failure before publishing an import", async () => {
    failDirectoryFsync("EIO");
    const destination = join(dir, "directory-failed.sqlite");
    await expect(importSupabaseToSqlite(emptyExport(), destination)).rejects.toThrow(/EIO/);
    expect(directoryFsyncAttempts()).toBe(1);
    expect(existsSync(destination)).toBe(false);
  });

  it.each(["win32", "linux"] as const)("on %s refuses a regular-file flush failure before publication", async (platform) => {
    stubPlatform(platform);
    let regularFlushes = 0;
    vi.mocked(fsyncSync).mockImplementation((fd) => {
      if (!fstatSync(fd).isDirectory()) {
        regularFlushes += 1;
        throw Object.assign(new Error("regular-file flush failed"), { code: "EIO" });
      }
      fs.fsyncSync(fd);
    });
    const destination = join(dir, `file-failed-${platform}.sqlite`);
    await expect(importSupabaseToSqlite(emptyExport(), destination)).rejects.toThrow(/regular-file flush failed/);
    expect(regularFlushes).toBe(1);
    expect(existsSync(destination)).toBe(false);
  });
});
