import { afterEach, describe, expect, it } from "vitest";
import {
  L2_ALLOW_UNSANDBOXED_ENV,
  assertHubOffIsolationEnforceable,
  commandExists,
  resolveHubOffSandbox,
  selectHubOffSandboxBackend
} from "../../src/l2/arms.js";

/**
 * R11 — the hub-off ablation must FAIL CLOSED: when a cell carries answer-bearing
 * fs deny paths but the platform has no enforced sandbox backend, the run path
 * must error before model spend instead of silently spawning the agent unsandboxed
 * (the prior darwin-only `buildSandboxWrap` returned null on Linux/CI, degrading
 * hub-off to env-stripping only and letting a benchmark-aware agent read the repo
 * answers). These tests pin the guard logic deterministically — no OS sandbox is
 * spawned, the platform is injected.
 */
describe("selectHubOffSandboxBackend", () => {
  it("picks sandbox-exec on darwin regardless of bwrap", () => {
    expect(selectHubOffSandboxBackend("darwin", false)).toBe("macos-sandbox-exec");
    expect(selectHubOffSandboxBackend("darwin", true)).toBe("macos-sandbox-exec");
  });

  it("picks bwrap on linux only when bwrap is available", () => {
    expect(selectHubOffSandboxBackend("linux", true)).toBe("linux-bwrap");
    expect(selectHubOffSandboxBackend("linux", false)).toBe("none");
  });

  it("has no enforced backend on other platforms", () => {
    expect(selectHubOffSandboxBackend("win32", true)).toBe("none");
  });
});

describe("resolveHubOffSandbox", () => {
  it("is a no-op when there are no deny paths (hub arms / unit fakes)", () => {
    for (const denyReadPaths of [undefined, []]) {
      const res = resolveHubOffSandbox({ denyReadPaths, platform: "linux", bwrapAvailable: false });
      expect(res).toEqual({
        backend: "none",
        enforced: false,
        wrap: null,
        fatal: null,
        allowedUnsandboxed: false
      });
    }
  });

  it("returns an ENFORCED sandbox-exec wrap on darwin with deny paths", () => {
    const res = resolveHubOffSandbox({
      denyReadPaths: ["/repo", "/home/op/.serai"],
      allowReadPaths: [],
      platform: "darwin"
    });
    expect(res.backend).toBe("macos-sandbox-exec");
    expect(res.enforced).toBe(true);
    expect(res.fatal).toBeNull();
    expect(res.allowedUnsandboxed).toBe(false);
    expect(res.wrap?.bin).toBe("sandbox-exec");
    expect(res.wrap?.prefixArgs[1]).toContain('(deny file-read* (subpath "/repo"))');
  });

  it("FAILS CLOSED on linux without bwrap: fatal set, not enforced, no wrap", () => {
    const res = resolveHubOffSandbox({
      denyReadPaths: ["/repo"],
      platform: "linux",
      bwrapAvailable: false
    });
    expect(res.enforced).toBe(false);
    expect(res.wrap).toBeNull();
    expect(res.allowedUnsandboxed).toBe(false);
    expect(res.fatal).toMatch(/requires enforced fs isolation/);
    expect(res.fatal).toContain('"linux"');
  });

  it("FAILS CLOSED on linux even WITH bwrap until the bwrap wrapper argv is implemented", () => {
    // selectHubOffSandboxBackend reports linux-bwrap, but no wrapper is built yet
    // (R11b), so the resolver must still fail closed rather than spawn unsandboxed.
    const res = resolveHubOffSandbox({
      denyReadPaths: ["/repo"],
      platform: "linux",
      bwrapAvailable: true
    });
    expect(res.enforced).toBe(false);
    expect(res.wrap).toBeNull();
    expect(res.fatal).toMatch(/requires enforced fs isolation/);
  });

  it("honors the explicit unsandboxed escape (dry run) without a fatal, flagged non-scoreable", () => {
    const res = resolveHubOffSandbox({
      denyReadPaths: ["/repo"],
      platform: "linux",
      bwrapAvailable: false,
      allowUnsandboxed: true
    });
    expect(res.fatal).toBeNull();
    expect(res.enforced).toBe(false);
    expect(res.allowedUnsandboxed).toBe(true);
    expect(res.wrap).toBeNull();
  });

  it("reads the escape hatch from env when allowUnsandboxed is not passed", () => {
    const prev = process.env[L2_ALLOW_UNSANDBOXED_ENV];
    try {
      process.env[L2_ALLOW_UNSANDBOXED_ENV] = "1";
      const res = resolveHubOffSandbox({ denyReadPaths: ["/repo"], platform: "linux", bwrapAvailable: false });
      expect(res.allowedUnsandboxed).toBe(true);
      expect(res.fatal).toBeNull();
    } finally {
      if (prev === undefined) delete process.env[L2_ALLOW_UNSANDBOXED_ENV];
      else process.env[L2_ALLOW_UNSANDBOXED_ENV] = prev;
    }
  });
});

describe("assertHubOffIsolationEnforceable", () => {
  afterEach(() => {
    delete process.env[L2_ALLOW_UNSANDBOXED_ENV];
  });

  it("THROWS on linux without an enforced backend (before model spend)", () => {
    expect(() =>
      assertHubOffIsolationEnforceable({ denyReadPaths: ["/repo"], platform: "linux", bwrapAvailable: false })
    ).toThrowError(/requires enforced fs isolation/);
  });

  it("does NOT throw and returns the enforced wrap on darwin", () => {
    const res = assertHubOffIsolationEnforceable({ denyReadPaths: ["/repo"], platform: "darwin" });
    expect(res.enforced).toBe(true);
    expect(res.wrap?.bin).toBe("sandbox-exec");
  });

  it("does NOT throw when there are no deny paths (hub arms / fakes)", () => {
    expect(() => assertHubOffIsolationEnforceable({ denyReadPaths: undefined, platform: "linux" })).not.toThrow();
  });

  it("does NOT throw when the explicit unsandboxed escape is opted in", () => {
    const res = assertHubOffIsolationEnforceable({
      denyReadPaths: ["/repo"],
      platform: "linux",
      bwrapAvailable: false,
      allowUnsandboxed: true
    });
    expect(res.allowedUnsandboxed).toBe(true);
  });
});

describe("commandExists", () => {
  it("is false when the probe reports the command is missing", () => {
    expect(commandExists("bwrap", () => false)).toBe(false);
  });

  it("is true when the probe finds the command", () => {
    expect(commandExists("bwrap", () => true)).toBe(true);
  });

  it("never throws — a throwing probe resolves to false", () => {
    expect(
      commandExists("bwrap", () => {
        throw new Error("probe blew up");
      })
    ).toBe(false);
  });
});
