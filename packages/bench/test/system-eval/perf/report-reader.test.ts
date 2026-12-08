import { createRequire, syncBuiltinESMExports } from "node:module";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readContainedStableJson } from "../../../src/system-eval/perf/report-reader.js";

function probeFileSymlink(): boolean {
  const root = mkdtempSync(join(tmpdir(), "serai-symlink-probe-"));
  try {
    const target = join(root, "target.txt");
    writeFileSync(target, "ok");
    symlinkSync(target, join(root, "link.txt"));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
// The probe decides only on win32 (unprivileged Windows cannot create file
// symlinks). Everywhere else the leaf-symlink assertion always runs, so a POSIX
// host where symlinks break fails loudly instead of skipping.
const canSymlinkFile = process.platform !== "win32" || probeFileSymlink();
// On Windows the test's own swap (renaming a directory that holds the open report
// descriptor) is refused with EPERM before the reader's identity check can see a
// replacement, so the ancestor/root cases would pass without exercising it. They
// are reported as skipped there instead of green.
const raceTargets = ["ancestor", "leaf", "root"];
const exercisedRaceTargets = process.platform === "win32" ? ["leaf"] : raceTargets;
const unexercisedRaceTargets = raceTargets.filter((target) => !exercisedRaceTargets.includes(target));

describe("contained stable JSON report reader", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function temp(label: string): string {
    const root = mkdtempSync(join(tmpdir(), `serai-report-reader-${label}-`));
    roots.push(root);
    return root;
  }

  function write(root: string, relative: string, value: string): string {
    const path = join(root, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, value);
    return path;
  }

  it("supports contained relative and absolute regular report paths", () => {
    const root = temp("positive");
    const report = write(root, "reports/value.json", "{\n  \"value\": 1\n}\n");
    const relative = readContainedStableJson(root, "reports/value.json");
    const absolute = readContainedStableJson(root, report);
    expect(relative).toMatchObject({ relativePath: "reports/value.json", value: { value: 1 } });
    expect(absolute.sha256).toBe(relative.sha256);
    expect(absolute.bytes).toBe(Buffer.byteLength("{\n  \"value\": 1\n}\n"));
  });

  it("rejects external and internal symlink ancestors, a symlink leaf, and a symlink root", () => {
    const root = temp("symlink-root");
    const outside = temp("symlink-outside");
    const internal = write(root, "actual/internal.json", "{\"internal\":true}");
    write(outside, "external.json", "{\"external\":true}");

    symlinkSync(outside, join(root, "external-link"), process.platform === "win32" ? "junction" : "dir");
    expect(() => readContainedStableJson(root, "external-link/external.json"))
      .toThrow("report ancestor must be a canonical non-symlink directory");

    symlinkSync(dirname(internal), join(root, "internal-link"), process.platform === "win32" ? "junction" : "dir");
    expect(() => readContainedStableJson(root, "internal-link/internal.json"))
      .toThrow("report ancestor must be a canonical non-symlink directory");

    if (canSymlinkFile) {
      symlinkSync(internal, join(root, "leaf.json"));
      expect(() => readContainedStableJson(root, "leaf.json"))
        .toThrow("report must be a regular non-symlink file");
    }

    const rootLink = join(dirname(root), `${basename(root)}-link`);
    roots.push(rootLink);
    symlinkSync(root, rootLink, process.platform === "win32" ? "junction" : "dir");
    expect(() => readContainedStableJson(rootLink, "actual/internal.json"))
      .toThrow("report root must be a directory, not a symlink");
  });

  it.skip.each(unexercisedRaceTargets)("rejects %s replacement after descriptor open (not exercised on Windows: the directory swap itself is refused with EPERM)", () => {});

  it.each(exercisedRaceTargets)("rejects %s replacement after descriptor open", (target) => {
    const root = temp(`race-${target}`);
    const report = write(root, "reports/value.json", "{\"value\":1}");
    const saved = join(dirname(root), `${basename(root)}-saved-${target}`);
    roots.push(saved);
    const outside = temp(`race-outside-${target}`);
    write(outside, "value.json", "{\"value\":2}");

    const require = createRequire(import.meta.url);
    const mutableFs = require("node:fs") as Record<string, (...args: unknown[]) => unknown>;
    const originalOpen = mutableFs.openSync as (...args: unknown[]) => unknown;
    const originalReadFile = mutableFs.readFileSync as (...args: unknown[]) => unknown;
    const originalRead = mutableFs.readSync as (...args: unknown[]) => unknown;
    const originalReadv = mutableFs.readvSync as (...args: unknown[]) => unknown;
    const canonicalReport = realpathSync(report);
    let targetDescriptor: number | undefined;
    let swapped = false;
    const swapOnOwnedRead = (descriptor: unknown) => {
      if (swapped || descriptor !== targetDescriptor) return;
      swapped = true;
      if (target === "ancestor") {
        renameSync(join(root, "reports"), saved);
        symlinkSync(outside, join(root, "reports"), process.platform === "win32" ? "junction" : "dir");
      } else if (target === "leaf") {
        renameSync(report, saved);
        writeFileSync(report, "{\"value\":2}");
      } else {
        renameSync(root, saved);
        mkdirSync(root);
      }
    };
    mutableFs.openSync = ((path: unknown, ...args: unknown[]) => {
      const descriptor = originalOpen(path, ...args);
      if (path === canonicalReport && typeof descriptor === "number") targetDescriptor = descriptor;
      return descriptor;
    });
    mutableFs.readFileSync = ((descriptor: unknown, ...args: unknown[]) => {
      swapOnOwnedRead(descriptor);
      return originalReadFile(descriptor, ...args);
    });
    mutableFs.readSync = ((descriptor: unknown, ...args: unknown[]) => {
      swapOnOwnedRead(descriptor);
      return originalRead(descriptor, ...args);
    });
    mutableFs.readvSync = ((descriptor: unknown, ...args: unknown[]) => {
      swapOnOwnedRead(descriptor);
      return originalReadv(descriptor, ...args);
    });
    syncBuiltinESMExports();
    try {
      expect(() => readContainedStableJson(root, "reports/value.json")).toThrow(/identity changed|ENOENT/);
      expect(swapped).toBe(true);
    } finally {
      mutableFs.openSync = originalOpen;
      mutableFs.readFileSync = originalReadFile;
      mutableFs.readSync = originalRead;
      mutableFs.readvSync = originalReadv;
      syncBuiltinESMExports();
      if (target === "ancestor" && existsSync(saved)) {
        rmSync(join(root, "reports"), { force: true });
        renameSync(saved, join(root, "reports"));
      } else if (target === "leaf" && existsSync(saved)) {
        rmSync(report, { force: true });
        renameSync(saved, report);
      } else if (target === "root" && existsSync(saved)) {
        rmSync(root, { recursive: true, force: true });
        renameSync(saved, root);
      }
    }
  });
});
