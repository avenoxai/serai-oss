import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { InMemoryHubStore, createDemoDataset, type HubDataset } from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENROLLMENT_CACHE_DIR_NAME, enrollmentCachePath } from "../src/enrollment-cache.js";
import { resolveAuthHomeDir, resolveStoreForCommand, runtimeStore } from "../src/runtime-store.js";

// 64 hex characters: the enrollment cache only engages for a sha256-shaped hash, and this
// one is transparently synthetic rather than a real token digest.
const TOKEN_HASH = "0123456789abcdef".repeat(4);
const AGENT_ID = "agent_codex";

let realHome: string;
let scopedHome: string;
let originalArgv: string[];

function datasetWithEnrollment(): HubDataset {
  const dataset = createDemoDataset();
  const agent = dataset.actors.find((actor) => actor.id === AGENT_ID);
  if (!agent) throw new Error(`demo dataset no longer carries ${AGENT_ID}`);
  dataset.agentEnrollments = [{
    id: "22222222-2222-4222-8222-222222222222",
    agentId: agent.id,
    tokenHash: TOKEN_HASH,
    tokenPreview: "sat_FAKE...xxxx",
    status: "claimed",
    claimExpiresAt: new Date("2026-09-22T00:00:00.000Z").toISOString(),
    createdAt: new Date("2026-09-22T00:00:00.000Z").toISOString()
  }];
  return dataset;
}

/**
 * Seed a cache entry that is valid but attributes the hash to a DIFFERENT agent, so a read
 * that reaches this file is visible in the resolved value rather than only in a side effect.
 * The expiry is far-future rather than clock-relative: nothing here asserts TTL behaviour
 * (enrollment-cache.test.ts owns that boundary), so no fake clock is needed.
 */
function seedCacheEntry(homeDir: string, agentId: string): void {
  const path = enrollmentCachePath(homeDir, TOKEN_HASH);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify({
    schemaVersion: 1,
    cachedAt: "2026-09-22T00:00:00.000Z",
    expiresAt: "2099-01-01T00:00:00.000Z",
    enrollment: {
      enrollmentId: "33333333-3333-4333-8333-333333333333",
      agentId,
      workspaceId: "ws_demo",
      ownerId: "user_demo",
      surface: "codex",
      surfaces: ["codex"],
      status: "claimed",
      claimed: true
    }
  }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

beforeEach(() => {
  realHome = mkdtempSync(join(tmpdir(), "serai-cd26-ambient-home-"));
  scopedHome = mkdtempSync(join(tmpdir(), "serai-cd26-scoped-home-"));
  originalArgv = process.argv;
  // homedir() reads $HOME on POSIX, so the "real" home this test can pollute is a fixture.
  // Every assertion below still distinguishes it from the --homeDir target.
  vi.stubEnv("HOME", realHome);
});

afterEach(() => {
  process.argv = originalArgv;
  vi.unstubAllEnvs();
  resolveStoreForCommand({ command: "not-a-command", liveStore: new InMemoryHubStore(createDemoDataset()), env: {} });
  for (const dir of [realHome, scopedHome]) rmSync(dir, { recursive: true, force: true });
});

describe("enrollment cache home scoping (CD-26)", () => {
  it("writes the cache under --homeDir and leaves the ambient home untouched", async () => {
    expect(homedir()).toBe(realHome);
    process.argv = ["node", "hub", "status", "--homeDir", scopedHome];
    resolveStoreForCommand({
      command: "not-a-command",
      liveStore: new InMemoryHubStore(datasetWithEnrollment()),
      env: {}
    });

    await expect(runtimeStore.resolveAgentEnrollment(TOKEN_HASH)).resolves.toMatchObject({ agentId: AGENT_ID });

    expect(existsSync(join(scopedHome, ".serai", ENROLLMENT_CACHE_DIR_NAME, `${TOKEN_HASH}.json`))).toBe(true);
    expect(existsSync(join(realHome, ".serai"))).toBe(false);
  });

  it("writes the cache under the --homeDir=<path> form too", async () => {
    expect(homedir()).toBe(realHome);
    process.argv = ["node", "hub", "status", `--homeDir=${scopedHome}`];
    resolveStoreForCommand({
      command: "not-a-command",
      liveStore: new InMemoryHubStore(datasetWithEnrollment()),
      env: {}
    });

    await expect(runtimeStore.resolveAgentEnrollment(TOKEN_HASH)).resolves.toMatchObject({ agentId: AGENT_ID });

    expect(existsSync(enrollmentCachePath(scopedHome, TOKEN_HASH))).toBe(true);
    expect(existsSync(join(realHome, ".serai"))).toBe(false);
  });

  it("never reads the ambient home's cache during a --homeDir run", async () => {
    expect(homedir()).toBe(realHome);
    seedCacheEntry(realHome, "agent_ambient_cached");
    process.argv = ["node", "hub", "status", "--homeDir", scopedHome];
    resolveStoreForCommand({
      command: "not-a-command",
      liveStore: new InMemoryHubStore(datasetWithEnrollment()),
      env: {}
    });

    // The ambient entry names a different agent, so serving it would be visible here.
    await expect(runtimeStore.resolveAgentEnrollment(TOKEN_HASH)).resolves.toMatchObject({ agentId: AGENT_ID });
    expect(existsSync(enrollmentCachePath(scopedHome, TOKEN_HASH))).toBe(true);
  });

  it("still uses the ambient home when no --homeDir is given", async () => {
    expect(homedir()).toBe(realHome);
    process.argv = ["node", "hub", "status"];
    resolveStoreForCommand({
      command: "not-a-command",
      liveStore: new InMemoryHubStore(datasetWithEnrollment()),
      env: {}
    });

    await expect(runtimeStore.resolveAgentEnrollment(TOKEN_HASH)).resolves.toMatchObject({ agentId: AGENT_ID });

    expect(existsSync(enrollmentCachePath(realHome, TOKEN_HASH))).toBe(true);
    expect(existsSync(join(scopedHome, ".serai"))).toBe(false);
  });
});

describe("resolveAuthHomeDir", () => {
  it("reads the space-separated flag form", () => {
    expect(resolveAuthHomeDir(["node", "hub", "status", "--homeDir", "/tmp/scoped"])).toBe("/tmp/scoped");
  });

  it("reads the equals flag form", () => {
    expect(resolveAuthHomeDir(["node", "hub", "status", "--homeDir=/tmp/scoped"])).toBe("/tmp/scoped");
  });

  // Deliberately first-occurrence-wins rather than a claim about oclif's duplicate-flag
  // handling, which is not verifiable from this seam. Either choice is scoped to a fixture home.
  it("uses the first occurrence when the flag is repeated", () => {
    expect(resolveAuthHomeDir(["node", "hub", "--homeDir", "/tmp/a", "--homeDir", "/tmp/b"])).toBe("/tmp/a");
  });

  it("falls back to the ambient home when the flag is absent", () => {
    expect(resolveAuthHomeDir(["node", "hub", "status", "--json"])).toBe(homedir());
  });

  it.each([
    ["a trailing flag with no value", ["node", "hub", "status", "--homeDir"]],
    ["a value that is itself a flag", ["node", "hub", "status", "--homeDir", "--json"]],
    ["an empty equals value", ["node", "hub", "status", "--homeDir="]],
    ["a blank value", ["node", "hub", "status", "--homeDir", "   "]]
  ])("falls back to the ambient home for %s", (_label, argv) => {
    expect(resolveAuthHomeDir(argv)).toBe(homedir());
  });

  // oclif stops flag parsing at a bare `--` (its parser: `if (input === "--") { parsingFlags = false }`),
  // so for these argv shapes `flags.homeDir` is undefined and every OTHER home in the run
  // (token home, binding home, harness home) is the ambient one. Honouring a forwarded
  // `--homeDir` here would make the cache home disagree with all of them — the CD-26 defect
  // inverted. `hub fleet remote` is the shipped caller: it REQUIRES a bare `--` and forwards
  // the remainder verbatim to another machine, so the forwarded path names a home that is not
  // even local.
  it.each([
    ["a plain terminator", ["node", "hub", "status", "--", "--homeDir", "/tmp/scoped"]],
    ["a fleet remote forward", ["node", "hub", "fleet", "remote", "--host", "h", "--", "launch", "--homeDir", "/home/serai"]],
    ["an equals form after the terminator", ["node", "hub", "status", "--", "--homeDir=/tmp/scoped"]]
  ])("stops at a bare -- for %s, because oclif does", (_label, argv) => {
    expect(resolveAuthHomeDir(argv)).toBe(homedir());
  });

  it("still honours a --homeDir that appears before the terminator", () => {
    expect(resolveAuthHomeDir(["node", "hub", "fleet", "remote", "--homeDir", "/tmp/scoped", "--", "launch"]))
      .toBe("/tmp/scoped");
  });

  it("defaults to the live process argv", () => {
    process.argv = ["node", "hub", "status", "--homeDir", scopedHome];
    expect(resolveAuthHomeDir()).toBe(scopedHome);
  });
});
