import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { InMemoryHubStore, createDemoDataset, delegationPointReadOutrunsSnapshot, persistMirrorSnapshot } from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolveStoreForCommand, runtimeStore } from "../src/runtime-store.js";

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" };
const NOW = new Date("2026-09-05T00:00:00.000Z");
const tempDirs: string[] = [];

/**
 * A store that CLAIMS a durable backend kind while answering every read from its own dataset.
 * `mirrorSystemOfRecordStore` keys on exactly that declaration, so this is the smallest fixture
 * that reaches the marker branch without a real Supabase or JSONL file backend.
 */
function backendShapedStore(backendKind: string): InMemoryHubStore {
  const store = new InMemoryHubStore(createDemoDataset());
  Object.defineProperty(store, "capabilities", {
    configurable: true,
    value: { ...store.capabilities, backendKind }
  });
  return store;
}

function pointReadAuthorityMarker(store: unknown): unknown {
  return (store as { delegationPointReadsAuthoritative?: unknown }).delegationPointReadsAuthoritative;
}

function tempMirrorDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "serai-cli-point-read-authority-"));
  tempDirs.push(dir);
  persistMirrorSnapshot(dir, createDemoDataset(), SCOPE);
  return dir;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  // Leave the module-level selection on a neutral store for the next test file.
  resolveStoreForCommand({ command: "not-a-command", liveStore: new InMemoryHubStore(createDemoDataset()) });
});

describe("delegationPointReadsAuthoritative on the CLI runtime proxy", () => {
  it.each([
    ["jsonl", "task:ask"],
    ["jsonl", "task:watch"],
    ["supabase", "task:ask"]
  ])("is false for a self-served %s runtime on `%s`", (backendKind, command) => {
    const live = backendShapedStore(backendKind);

    resolveStoreForCommand({ command, liveStore: live });

    // The selected store IS the system of record here: its point read scans the same dataset
    // `snapshot()` returns, so nothing about it outruns the snapshot.
    expect(pointReadAuthorityMarker(runtimeStore)).toBe(false);
  });

  it("keeps a self-served JSONL runtime on the poll-refresh path", () => {
    const live = backendShapedStore("jsonl");

    resolveStoreForCommand({ command: "task:ask", liveStore: live });

    // The regression this pins: a true marker here made `task ask --wait` skip
    // refreshRuntimeStoreForPoll, and on JSONL that refresh (syncFromDisk) is the ONLY channel
    // through which a peer process's answer ever reaches this process's dataset.
    expect(delegationPointReadOutrunsSnapshot(runtimeStore as never)).toBe(false);
  });

  it("still reports a self-served Supabase runtime through its backend kind", () => {
    const live = backendShapedStore("supabase");

    resolveStoreForCommand({ command: "task:ask", liveStore: live });

    expect(pointReadAuthorityMarker(runtimeStore)).toBe(false);
    // backendKind alone already carries the "remote point read, cached snapshot" topology, so
    // the Supabase short-circuit survives the marker narrowing.
    expect(delegationPointReadOutrunsSnapshot(runtimeStore as never)).toBe(true);
  });

  it("is true when a mirror serves the read and a durable backend arbitrates its misses", () => {
    const live = backendShapedStore("jsonl");
    const resolution = resolveStoreForCommand({
      command: "task:messages",
      argv: ["task", "messages"],
      ...SCOPE,
      mirrorDir: tempMirrorDir(),
      liveStore: live
    });

    expect(resolution.servedFromMirror).toBe(true);
    // Here snapshot() is the mirror file and the point read routes to the live JSONL store —
    // genuinely two different datasets, which is what the marker was introduced to describe.
    expect(pointReadAuthorityMarker(runtimeStore)).toBe(true);
    expect(delegationPointReadOutrunsSnapshot(runtimeStore as never)).toBe(true);
  });

  it("is false when no recognized system of record can arbitrate a miss", () => {
    const live = new InMemoryHubStore(createDemoDataset());

    resolveStoreForCommand({ command: "task:ask", liveStore: live });

    expect(pointReadAuthorityMarker(runtimeStore)).toBe(false);
  });
});
