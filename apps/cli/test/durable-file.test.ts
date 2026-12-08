import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The flush is the behaviour under test and it leaves nothing on disk to assert, so the two calls
// that order it (fsync, rename) are observed through real pass-through spies. Nothing is faked:
// every call still reaches the real filesystem unless a test replaces it for one failure path.
const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");

vi.hoisted(() => vi.resetModules());
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    default: actual,
    closeSync: vi.fn(actual.closeSync),
    fsyncSync: vi.fn(actual.fsyncSync),
    renameSync: vi.fn(actual.renameSync)
  };
});

const { writeFileDurably } = await import("../src/durable-file.js");
const { writeJoinRepoBinding } = await import("../src/handlers/join.js");
const { readConductorProgramRun, writeConductorProgramRun } = await import("../src/fleet-conductor-contract.js");
const bypass = await import("../src/bypass-marker.js");
const { applyConnectConfigs } = await import("../src/connect-config.js");
const { applyConnectMemoryBlocks } = await import("../src/memory-blocks.js");
const { applyOnboardPlan, planOnboard, skillsRootForSurface } = await import("../src/onboard.js");
const { reconcileHarness, stampBaseline } = await import("../src/harness-reconcile.js");
const devHook = await import(pathToFileURL(resolve("bin/dev-hook.mjs")).href) as {
  grantCodebaseBypass(startDir: string, boundary?: string, platform?: NodeJS.Platform): { root: string; registryPath: string };
};

interface FlushRecord {
  order: number;
  kind: "file" | "directory";
  inode: number;
}

interface RenameRecord {
  order: number;
  from: string;
  to: string;
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

let flushes: FlushRecord[];
let renames: RenameRecord[];
let sequence: number;
let root: string;

function observeFilesystem(): void {
  flushes = [];
  renames = [];
  sequence = 0;
  vi.mocked(fs.fsyncSync).mockReset();
  vi.mocked(fs.fsyncSync).mockImplementation((fd: number) => {
    const stat = fstatSync(fd);
    flushes.push({ order: (sequence += 1), kind: stat.isDirectory() ? "directory" : "file", inode: stat.ino });
    actualFs.fsyncSync(fd);
  });
  vi.mocked(fs.closeSync).mockReset();
  vi.mocked(fs.closeSync).mockImplementation((fd: number) => actualFs.closeSync(fd));
  vi.mocked(fs.renameSync).mockReset();
  vi.mocked(fs.renameSync).mockImplementation((from, to) => {
    renames.push({ order: (sequence += 1), from: String(from), to: String(to) });
    actualFs.renameSync(from, to);
  });
}

/**
 * The published file is the very file that was flushed, the flush came before the rename that
 * published it, and the staging name was not the target or a name another writer could share.
 */
function expectFlushedBeforePublish(target: string): RenameRecord {
  const publish = renames.filter((rename) => rename.to === target);
  expect(publish).toHaveLength(1);
  const [rename] = publish;
  expect(dirname(rename!.from)).toBe(dirname(target));
  expect(rename!.from).not.toBe(`${target}.${process.pid}.tmp`);
  const inode = statSync(target).ino;
  const flushed = flushes.filter((flush) => flush.kind === "file" && flush.inode === inode);
  expect(flushed).toHaveLength(1);
  expect(flushed[0]!.order).toBeLessThan(rename!.order);
  expect(existsSync(rename!.from)).toBe(false);
  return rename!;
}

function stagingLeftovers(directory: string): string[] {
  return readdirSync(directory).filter((name) => name.endsWith(".tmp"));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "serai-durable-file-"));
  observeFilesystem();
});

afterEach(() => {
  vi.mocked(fs.fsyncSync).mockReset();
  vi.mocked(fs.fsyncSync).mockImplementation(actualFs.fsyncSync);
  vi.mocked(fs.closeSync).mockReset();
  vi.mocked(fs.closeSync).mockImplementation((fd: number) => actualFs.closeSync(fd));
  vi.mocked(fs.renameSync).mockReset();
  vi.mocked(fs.renameSync).mockImplementation(actualFs.renameSync);
  rmSync(root, { recursive: true, force: true });
});

describe("writeFileDurably", () => {
  it("creates the parent directories and publishes exactly the given text", () => {
    const target = join(root, "nested", "deeper", "state.json");
    writeFileDurably(target, "{\"a\":1}\n");
    expect(readFileSync(target, "utf8")).toBe("{\"a\":1}\n");
    expect(stagingLeftovers(dirname(target))).toEqual([]);
  });

  it.each([
    ["an empty string", ""],
    ["bytes", new Uint8Array([0, 255, 10, 13])]
  ])("publishes %s unchanged", (_label, content) => {
    const target = join(root, "payload.bin");
    writeFileDurably(target, content);
    expect([...readFileSync(target)]).toEqual([...Buffer.from(content)]);
  });

  it("flushes the staged file before the rename and the directory after it", () => {
    const target = join(root, "state.json");
    writeFileDurably(target, "one\n");

    const rename = expectFlushedBeforePublish(target);
    const directoryInode = statSync(root).ino;
    const directoryFlushes = flushes.filter((flush) => flush.kind === "directory");
    expect(directoryFlushes).toEqual([{ order: expect.any(Number), kind: "directory", inode: directoryInode }]);
    expect(directoryFlushes[0]!.order).toBeGreaterThan(rename.order);
    expect(flushes).toHaveLength(2);
  });

  it("replaces an existing file whole and applies the requested mode to the replacement", () => {
    const target = join(root, "state.json");
    writeFileSync(target, "previous content that is much longer than its replacement\n", { mode: 0o644 });
    writeFileDurably(target, "next\n", { mode: 0o600 });
    expect(readFileSync(target, "utf8")).toBe("next\n");
    expect(statSync(target).mode & 0o777).toBe(0o600);
    expectFlushedBeforePublish(target);
  });

  it("never reopens a file already sitting at a process-id staging name, and uses a new name per write", () => {
    const target = join(root, "state.json");
    const pidOnlyStaging = `${target}.${process.pid}.tmp`;
    writeFileSync(pidOnlyStaging, "another writer's staging bytes");

    writeFileDurably(target, "one\n");
    writeFileDurably(target, "two\n");

    expect(readFileSync(pidOnlyStaging, "utf8")).toBe("another writer's staging bytes");
    expect(readFileSync(target, "utf8")).toBe("two\n");
    expect(stagingLeftovers(root)).toEqual([`state.json.${process.pid}.tmp`]);
    const stagingNames = renames.map((rename) => rename.from);
    expect(new Set(stagingNames).size).toBe(2);
    for (const name of stagingNames) {
      expect(name).toMatch(new RegExp(`state\\.json\\.${process.pid}\\.[0-9a-f-]{36}\\.tmp$`));
    }
  });

  it("publishes nothing when the flush fails: the previous file is intact and no staging file is left", () => {
    const target = join(root, "state.json");
    writeFileSync(target, "previous\n");
    vi.mocked(fs.fsyncSync).mockImplementation(() => {
      throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
    });

    expect(() => writeFileDurably(target, "next\n")).toThrow(/EIO: i\/o error, fsync/);

    expect(readFileSync(target, "utf8")).toBe("previous\n");
    expect(renames).toEqual([]);
    expect(stagingLeftovers(root)).toEqual([]);
  });

  it("removes its staging file and reports the failure when the rename is refused", () => {
    // A non-empty directory at the target makes the real rename fail.
    const target = join(root, "occupied");
    mkdirSync(join(target, "child"), { recursive: true });

    expect(() => writeFileDurably(target, "next\n")).toThrow(/EISDIR|ENOTEMPTY|EEXIST|EPERM/);

    expect(statSync(target).isDirectory()).toBe(true);
    expect(stagingLeftovers(root)).toEqual([]);
  });

  it("still publishes when the filesystem refuses to flush a directory", () => {
    const target = join(root, "state.json");
    vi.mocked(fs.fsyncSync).mockImplementation((fd: number) => {
      const stat = fstatSync(fd);
      if (stat.isDirectory()) throw Object.assign(new Error("EINVAL: invalid argument, fsync"), { code: "EINVAL" });
      flushes.push({ order: (sequence += 1), kind: "file", inode: stat.ino });
      actualFs.fsyncSync(fd);
    });

    expect(() => writeFileDurably(target, "one\n")).not.toThrow();

    expect(readFileSync(target, "utf8")).toBe("one\n");
    expectFlushedBeforePublish(target);
  });

  it("skips the directory flush on win32, where a directory handle cannot be flushed", () => {
    const target = join(root, "state.json");
    writeFileDurably(target, "one\n", { platform: "win32" });

    expectFlushedBeforePublish(target);
    expect(flushes.map((flush) => flush.kind)).toEqual(["file"]);
  });
});

describe("writers of authoritative state flush before they publish", () => {
  it("the join repository binding", () => {
    const result = writeJoinRepoBinding({ projectRoot: root, workspaceId: "ws_a", projectId: "proj_a" });

    expect(result.action).toBe("write");
    expectFlushedBeforePublish(join(root, ".serai", "config.json"));
    expect(stagingLeftovers(join(root, ".serai"))).toEqual([]);

    // An unchanged binding is not rewritten at all.
    observeFilesystem();
    expect(writeJoinRepoBinding({ projectRoot: root, workspaceId: "ws_a", projectId: "proj_a" }).action).toBe("skip-unchanged");
    expect(renames).toEqual([]);
    expect(flushes).toEqual([]);
  });
  it("the fleet conductor's program run record", () => {
    const path = join(root, "fleets", "group-1", "conductor.program.json");
    const run = { programPath: join(root, "program.mjs"), baseCommit: "a".repeat(40), repoRoot: root };

    writeConductorProgramRun(path, run);

    expect(readConductorProgramRun(path)).toEqual(run);
    expectFlushedBeforePublish(path);
    expect(stagingLeftovers(dirname(path))).toEqual([]);
  });
  describe.each([
    ["the CLI", () => bypass.grantCodebaseBypass],
    ["the dev launcher's mirror", () => devHook.grantCodebaseBypass]
  ])("the bypass consent registry, written by %s", (_label, grantOf) => {
    let home: string;
    const repoIn = (name: string): string => {
      const repo = join(home, name);
      mkdirSync(join(repo, ".git"), { recursive: true });
      writeFileSync(join(repo, ".git", "config"), `[remote "origin"]\n\turl = https://example.invalid/owner/${name}.git\n`);
      writeFileSync(join(repo, ".serai-bypass"), "requested by repository\n");
      return repo;
    };

    beforeEach(() => {
      home = realpathSync(root);
    });

    it("flushes the registry before the rename and the directory after it", () => {
      const result = grantOf()(repoIn("one"), home);

      const rename = expectFlushedBeforePublish(result.registryPath);
      expect(statSync(result.registryPath).mode & 0o777).toBe(0o600);
      const directoryInode = statSync(join(home, ".serai")).ino;
      const directoryFlush = flushes.filter((flush) => flush.kind === "directory" && flush.inode === directoryInode);
      expect(directoryFlush).toHaveLength(1);
      expect(directoryFlush[0]!.order).toBeGreaterThan(rename.order);
      expect(readdirSync(join(home, ".serai"))).toEqual(["bypass.json"]);
    });

    it("keeps every earlier grant when a later one is added", () => {
      const first = repoIn("one");
      const second = repoIn("two");
      grantOf()(first, home);
      const result = grantOf()(second, home);

      const registry = JSON.parse(readFileSync(result.registryPath, "utf8")) as { grants: Record<string, { root: string }> };
      expect(Object.values(registry.grants).map((grant) => grant.root).sort()).toEqual([first, second]);
      expect(bypass.findBypassMarker(first, {}, home)).toBe(join(first, ".serai-bypass"));
      expect(bypass.findBypassMarker(second, {}, home)).toBe(join(second, ".serai-bypass"));
    });

    it("publishes nothing when the flush fails: the earlier grants stand and no staging file is left", () => {
      const first = repoIn("one");
      const second = repoIn("two");
      const { registryPath } = grantOf()(first, home);
      const before = readFileSync(registryPath, "utf8");
      vi.mocked(fs.fsyncSync).mockImplementation(() => {
        throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
      });
      const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);

      expect(() => grantOf()(second, home)).toThrow(/EIO: i\/o error, fsync/);

      expect(readFileSync(registryPath, "utf8")).toBe(before);
      expect(readdirSync(join(home, ".serai"))).toEqual(["bypass.json"]);
      expect(bypass.findBypassMarker(first, {}, home)).toBe(join(first, ".serai-bypass"));
      expect(bypass.findBypassMarker(second, {}, home)).toBeUndefined();
      stderr.mockRestore();
    });

    it("reports the flush failure, and removes the staging file, when the descriptor cannot be closed either", () => {
      const first = repoIn("one");
      const second = repoIn("two");
      const { registryPath } = grantOf()(first, home);
      const before = readFileSync(registryPath, "utf8");
      let staged: number | undefined;
      vi.mocked(fs.fsyncSync).mockImplementation((fd: number) => {
        staged = fd;
        throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
      });
      let refusedCloses = 0;
      vi.mocked(fs.closeSync).mockImplementation((fd: number) => {
        // Release the descriptor for real so the test leaks nothing, then refuse as the kernel would.
        actualFs.closeSync(fd);
        if (fd !== staged) return;
        // Descriptor numbers are reused: only the staging descriptor's own close is refused.
        staged = undefined;
        refusedCloses += 1;
        throw Object.assign(new Error("EIO: i/o error, close"), { code: "EIO" });
      });
      const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);

      expect(() => grantOf()(second, home)).toThrow(/^EIO: i\/o error, fsync$/);

      expect(refusedCloses).toBe(1);
      expect(readFileSync(registryPath, "utf8")).toBe(before);
      expect(readdirSync(join(home, ".serai"))).toEqual(["bypass.json"]);
      expect(bypass.findBypassMarker(first, {}, home)).toBe(join(first, ".serai-bypass"));
      expect(bypass.findBypassMarker(second, {}, home)).toBeUndefined();
      stderr.mockRestore();
    });

    it("still fails the grant when only the close after a clean flush fails, and removes the staging file", () => {
      const repo = repoIn("one");
      let flushed: number | undefined;
      vi.mocked(fs.fsyncSync).mockImplementation((fd: number) => {
        if (flushed === undefined && fstatSync(fd).isFile()) flushed = fd;
        actualFs.fsyncSync(fd);
      });
      const closesOfTheStagingDescriptor: number[] = [];
      vi.mocked(fs.closeSync).mockImplementation((fd: number) => {
        // No descriptor is opened between the flush and the end of the write, so every close of
        // this number until then is a close of the staging descriptor.
        if (fd === flushed) closesOfTheStagingDescriptor.push(fd);
        actualFs.closeSync(fd);
        if (fd === flushed && closesOfTheStagingDescriptor.length === 1) throw Object.assign(new Error("EIO: i/o error, close"), { code: "EIO" });
      });
      const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);

      expect(() => grantOf()(repo, home)).toThrow(/^EIO: i\/o error, close$/);
      flushed = undefined;

      // A descriptor whose close failed is not closed again: its number may already be another file's.
      expect(closesOfTheStagingDescriptor).toHaveLength(1);
      expect(readdirSync(join(home, ".serai"))).toEqual([]);
      expect(bypass.findBypassMarker(repo, {}, home)).toBeUndefined();
      stderr.mockRestore();
    });

    it("still grants on a filesystem that refuses to flush a directory", () => {
      vi.mocked(fs.fsyncSync).mockImplementation((fd: number) => {
        const stat = fstatSync(fd);
        if (stat.isDirectory()) throw Object.assign(new Error("EINVAL: invalid argument, fsync"), { code: "EINVAL" });
        flushes.push({ order: (sequence += 1), kind: "file", inode: stat.ino });
        actualFs.fsyncSync(fd);
      });
      const repo = repoIn("one");

      const result = grantOf()(repo, home);

      expectFlushedBeforePublish(result.registryPath);
      expect(bypass.findBypassMarker(repo, {}, home)).toBe(join(repo, ".serai-bypass"));
    });

    it.each([
      ["emptied (the name survived, the content did not)", ""],
      ["cut short", '{\n  "version": 1,\n  "grants": {\n    "ab']
    ])("a registry that is %s grants nothing and is not silently replaced", (_label, torn) => {
      const repo = repoIn("one");
      const { registryPath } = grantOf()(repo, home);
      writeFileSync(registryPath, torn, { mode: 0o600 });
      const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);

      expect(bypass.findBypassMarker(repo, {}, home)).toBeUndefined();
      // A fresh grant does not paper over the unreadable file: every earlier grant in it is unknown.
      expect(() => grantOf()(repo, home)).toThrow(/JSON/);
      expect(readFileSync(registryPath, "utf8")).toBe(torn);
      stderr.mockRestore();
    });
  });
  describe("an installed skill file healed by reconcile", () => {
    const NOW = Date.parse("2026-06-05T12:00:00.000Z");
    const ROUTER_ID = "claude-code:skill:serai-agent-bootstrap/SKILL.md";
    const priorInvocation = process.env.SERAI_HUB_INVOCATION;
    let homeDir: string;
    let projectRoot: string;
    let skillPath: string;
    let canonical: string;

    const reconcile = () => reconcileHarness({
      homeDir, repoRoot, projectRoot, surfaces: ["claude-code"], auto: false, nowMs: NOW, rand: "test"
    });

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(NOW);
      process.env.SERAI_HUB_INVOCATION = "hub";
      homeDir = join(root, "home");
      projectRoot = join(root, "project");
      mkdirSync(homeDir);
      mkdirSync(projectRoot);
      applyOnboardPlan(planOnboard({ surface: "claude-code", homeDir, repoRoot, force: true }));
      applyConnectConfigs(homeDir, ["claude-code"]);
      applyConnectMemoryBlocks(homeDir, projectRoot, ["claude-code"], repoRoot);
      stampBaseline({ homeDir, repoRoot, projectRoot, surfaces: ["claude-code"], nowMs: NOW });
      // Reconcile writes through the canonical path, so observe that one.
      skillPath = join(realpathSync(join(skillsRootForSurface(homeDir, "claude-code")!, "serai-agent-bootstrap")), "SKILL.md");
      canonical = readFileSync(skillPath, "utf8");
      rmSync(skillPath);
      observeFilesystem();
    });

    afterEach(() => {
      vi.useRealTimers();
      if (priorInvocation === undefined) delete process.env.SERAI_HUB_INVOCATION;
      else process.env.SERAI_HUB_INVOCATION = priorInvocation;
    });

    it("is flushed before it is renamed over the installed copy", () => {
      const result = reconcile();

      expect(result.healed.find((healed) => healed.id === ROUTER_ID)?.status).toBe("missing");
      expect(readFileSync(skillPath, "utf8")).toBe(canonical);
      expectFlushedBeforePublish(skillPath);
      expect(readdirSync(dirname(skillPath)).filter((name) => name.startsWith("SKILL.md"))).toEqual(["SKILL.md"]);
    });

    it("installs nothing when the flush fails, and reports the surface instead of claiming it healed", () => {
      vi.mocked(fs.fsyncSync).mockImplementation(() => {
        throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
      });

      const result = reconcile();

      expect(existsSync(skillPath)).toBe(false);
      expect(readdirSync(dirname(skillPath)).filter((name) => name.startsWith("SKILL.md"))).toEqual([]);
      expect(result.healed.map((healed) => healed.id)).not.toContain(ROUTER_ID);
      expect(result.outcome).toBe("failed");
      expect(result.surfaceResults).toEqual([
        expect.objectContaining({ surface: "claude-code", status: "failed", error: expect.objectContaining({ surface: "claude-code", step: "skills" }) })
      ]);
    });
  });
});
