import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  directoryFsyncSupported,
  writeDurableAtomicMirrorFile
} from "../src/store/mirror-closeout-evidence.js";

// Regression: NTFS rejects fsync on a directory handle with EPERM, so on Windows the warm-mirror
// snapshot (written through writeDurableAtomicMirrorFile) could never be published and every
// PreToolUse hook ran against an empty store ("Unknown workspace").
describe("directoryFsyncSupported", () => {
  it.each([
    ["win32", false],
    ["linux", true],
    ["darwin", true],
    ["freebsd", true]
  ] as const)("on %s returns %s", (platform, expected) => {
    expect(directoryFsyncSupported(platform)).toBe(expected);
  });

  it("defaults to the running platform", () => {
    expect(directoryFsyncSupported()).toBe(process.platform !== "win32");
  });
});

describe("writeDurableAtomicMirrorFile", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "serai-mirror-fsync-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("publishes the file atomically on every platform without throwing from the directory fsync", () => {
    writeDurableAtomicMirrorFile(dir, "snapshot.json", JSON.stringify({ ok: true }), { force: true });
    expect(JSON.parse(readFileSync(join(dir, "snapshot.json"), "utf8"))).toEqual({ ok: true });
  });

  it("leaves no temporary file behind after a successful publish", () => {
    writeDurableAtomicMirrorFile(dir, "snapshot.json", "{}", { force: true });
    expect(readdirSync(dir)).toEqual(["snapshot.json"]);
  });

  it("replaces an existing file with the new content", () => {
    writeDurableAtomicMirrorFile(dir, "snapshot.json", JSON.stringify({ v: 1 }), { force: true });
    writeDurableAtomicMirrorFile(dir, "snapshot.json", JSON.stringify({ v: 2 }), { force: true });
    expect(JSON.parse(readFileSync(join(dir, "snapshot.json"), "utf8"))).toEqual({ v: 2 });
  });
});
