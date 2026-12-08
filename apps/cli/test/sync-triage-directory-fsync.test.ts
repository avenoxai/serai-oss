import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fsyncDirectory } from "@serai/core";
import { fsyncDirectoryBestEffort, fsyncFile } from "../src/handlers/sync-triage.js";

// The DLQ recovery's directory fsync is the shared core helper plus this module's own
// best-effort tolerance. Real directories and the real helper; the injected `sync` is the
// wrapper's own parameter, used only to observe what it is handed and that a refusal is swallowed.

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "serai-triage-dirsync-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: directory fsync refused`), { code });
}

describe("fsyncDirectoryBestEffort", () => {
  it("hands the path and the platform to the shared helper exactly once", () => {
    const calls: Array<[string, NodeJS.Platform]> = [];
    fsyncDirectoryBestEffort(dir, "linux", (path, platform) => {
      calls.push([path, platform]);
    });
    expect(calls).toEqual([[dir, "linux"]]);
  });

  it("defaults to the running platform", () => {
    const calls: NodeJS.Platform[] = [];
    fsyncDirectoryBestEffort(dir, undefined, (_path, platform) => {
      calls.push(platform);
    });
    expect(calls).toEqual([process.platform]);
  });

  it.each(["EPERM", "EINVAL", "ENOTSUP", "EISDIR", "EACCES", "EIO"])(
    "swallows a %s refusal, as the recovery always has",
    (code) => {
      expect(() => fsyncDirectoryBestEffort(dir, "linux", () => {
        throw errno(code);
      })).not.toThrow();
    }
  );

  it.skipIf(process.platform === "win32")("syncs a real directory through the real helper without throwing", () => {
    expect(() => fsyncDirectoryBestEffort(dir)).not.toThrow();
  });

  it("does not throw for a directory that does not exist, where the strict helper does", () => {
    const missing = join(dir, "absent");
    expect(() => fsyncDirectory(missing, "linux")).toThrow(/ENOENT/);
    expect(() => fsyncDirectoryBestEffort(missing, "linux")).not.toThrow();
  });

  it("on win32 never opens the directory: the shared helper skips before touching the path", () => {
    const missing = join(dir, "absent");
    // The strict helper would throw ENOENT here if it opened the path; on win32 it returns first.
    expect(() => fsyncDirectory(missing, "win32")).not.toThrow();
    expect(() => fsyncDirectoryBestEffort(missing, "win32")).not.toThrow();
  });
});

// The file half of the same platform rule. Windows flushes through FlushFileBuffers, which needs
// write access on the handle, so a read-only descriptor fails there with EPERM and took out every
// durable write of the triage transaction. Real files and the real open/fsync/close: the platform
// is the helper's own parameter, and which handle it asked for is observed through a file whose
// owner write bit is cleared, where a read-only open succeeds and a read-write open is denied.
const posixModes = process.platform !== "win32";
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

describe("fsyncFile", () => {
  function fileWith(mode: number): string {
    const path = join(dir, `payload-${mode.toString(8)}.jsonl`);
    writeFileSync(path, "durable bytes\n");
    chmodSync(path, mode);
    return path;
  }

  it.each(["linux", "darwin", "freebsd"] as const)(
    "on %s flushes through the read-only handle POSIX has always used",
    (platform) => {
      const path = fileWith(0o600);
      expect(() => fsyncFile(path, platform)).not.toThrow();
      expect(readFileSync(path, "utf8")).toBe("durable bytes\n");
    }
  );

  it("on win32 flushes an owner-writable file and leaves its bytes and length alone", () => {
    const path = fileWith(0o600);
    expect(() => fsyncFile(path, "win32")).not.toThrow();
    expect(readFileSync(path, "utf8")).toBe("durable bytes\n");
  });

  it.skipIf(!posixModes || isRoot)(
    "asks for a write handle on win32 and only there (needs POSIX mode bits enforced: not win32, not root)",
    () => {
      const path = fileWith(0o400);
      try {
        // Read-only open: allowed on a 0400 file, and the flush still happens.
        expect(() => fsyncFile(path, "linux")).not.toThrow();
        expect(() => fsyncFile(path)).not.toThrow();
        // Read-write open: denied on a 0400 file, which is what proves the win32 branch asked for it.
        expect(() => fsyncFile(path, "win32")).toThrow(/EACCES/);
        expect(readFileSync(path, "utf8")).toBe("durable bytes\n");
      } finally {
        chmodSync(path, 0o600);
      }
    }
  );

  it.each(["linux", "win32"] as const)("stays strict on %s: a missing file throws instead of being skipped", (platform) => {
    expect(() => fsyncFile(join(dir, "absent.jsonl"), platform)).toThrow(/ENOENT/);
  });

  it("defaults to the running platform", () => {
    const path = fileWith(0o600);
    expect(() => fsyncFile(path)).not.toThrow();
    expect(() => fsyncFile(path, process.platform)).not.toThrow();
  });
});

describe("sync-triage file fsync wiring", () => {
  const source = readFileSync(fileURLToPath(new URL("../src/handlers/sync-triage.ts", import.meta.url)), "utf8");

  it("takes the open flag from @serai/core and never opens a file read-only to flush it", () => {
    expect(source).toMatch(/openSync\(path, fileFsyncOpenFlag\(platform\)\)/);
    expect(source).not.toMatch(/openSync\([^)]*,\s*"r"\)/);
  });

  it("flushes every file through that one helper", () => {
    const flushes = source.match(/\bfsyncSync\(/g) ?? [];
    expect(flushes).toHaveLength(1);
    expect((source.match(/\bfsyncFile\(/g) ?? []).length).toBeGreaterThan(5);
  });

  it("derives no file name from a raw ISO timestamp", () => {
    expect(source).not.toMatch(/toISOString\(\)\}[.\w-]*\.(?:jsonl|gz|tmp|json)/);
  });
});

describe("sync-triage directory fsync wiring", () => {
  const source = readFileSync(fileURLToPath(new URL("../src/handlers/sync-triage.ts", import.meta.url)), "utf8");

  it("takes the directory fsync from @serai/core instead of opening directories itself", () => {
    expect(source).toMatch(/fsyncDirectory as fsyncDirectoryStrict,/);
    expect(source).not.toMatch(/function fsyncDirectory\(/);
  });

  it("routes every directory fsync call site through the best-effort wrapper", () => {
    const calls = source.match(/\bfsync\w*\(dirname\(/g) ?? [];
    expect(calls.length).toBeGreaterThan(0);
    expect(new Set(calls)).toEqual(new Set(["fsyncDirectoryBestEffort(dirname("]));
  });
});
