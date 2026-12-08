import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({ bytesRead: 0, sidecar: "", failAppendContaining: "" }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync(path: Parameters<typeof actual.readFileSync>[0], options?: Parameters<typeof actual.readFileSync>[1]) {
      const result = actual.readFileSync(path, options as never);
      if (String(path) === io.sidecar) {
        io.bytesRead += typeof result === "string" ? Buffer.byteLength(result) : result.byteLength;
      }
      return result;
    },
    appendFileSync(path: Parameters<typeof actual.appendFileSync>[0], data: Parameters<typeof actual.appendFileSync>[1], options?: Parameters<typeof actual.appendFileSync>[2]) {
      if (io.failAppendContaining && String(data).includes(io.failAppendContaining)) {
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
      }
      return actual.appendFileSync(path, data, options);
    }
  };
});

import type { BenchTraceRecord } from "../src/bench-trace/index.js";
import { createDemoDataset } from "../src/fixtures.js";
import { JsonlHubStore } from "../src/store.js";

function trace(id: string): BenchTraceRecord {
  return {
    id,
    at: "2026-10-04T00:00:00.000Z",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "actor_demo",
    surface: "codex",
    sessionRef: "append-io",
    decisionKind: "hints.skills",
    inputsRef: {},
    payload: { kind: "hints.skills", limit: 1, candidates: [] },
    timingMs: 1,
    tuningVersion: "default",
    codeVersion: "test"
  };
}

describe("JSONL bench append id index", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
    tempDirs.length = 0;
    io.bytesRead = 0;
    io.sidecar = "";
    io.failAppendContaining = "";
    vi.restoreAllMocks();
  });

  function storePath(): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "serai-jsonl-bench-io-")));
    tempDirs.push(dir);
    return join(dir, "hub.jsonl");
  }

  it("does not reread 10k historical rows for a second one-row append", async () => {
    const path = storePath();
    io.sidecar = `${path}.bench-traces.jsonl`;
    const seedWriter = new JsonlHubStore(createDemoDataset(), path);
    await seedWriter.appendBenchTraces(Array.from({ length: 10_000 }, (_, index) => trace(`seed-${index}`)));

    const writer = new JsonlHubStore(createDemoDataset(), path);
    io.bytesRead = 0;
    await writer.appendBenchTraces([trace("next-1")]);
    expect(io.bytesRead).toBeGreaterThan(0);

    io.bytesRead = 0;
    await writer.appendBenchTraces([trace("next-2")]);
    expect(io.bytesRead).toBe(0);
  });

  it("rebuilds after another writer changes the file and preserves idempotency", async () => {
    const path = storePath();
    const first = new JsonlHubStore(createDemoDataset(), path);
    const peer = new JsonlHubStore(createDemoDataset(), path);
    await first.appendBenchTraces([trace("first")]);
    await peer.appendBenchTraces([trace("peer")]);
    await first.appendBenchTraces([trace("peer"), trace("last")]);

    const ids = (await first.listBenchTraces({ workspaceId: "ws_demo" })).map((record) => record.id);
    expect(ids.sort()).toEqual(["first", "last", "peer"]);
  });

  // Maintainer follow-up: listBenchTraces dedupes on read, so the cases below look at the bytes.
  function sidecarIds(path: string, kind = "bench-traces"): string[] {
    return readFileSync(`${path}.${kind}.jsonl`, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as { id: string }).id);
  }

  it("never writes a second line for an id a peer store appended after the index was built", async () => {
    const path = storePath();
    const first = new JsonlHubStore(createDemoDataset(), path);
    const peer = new JsonlHubStore(createDemoDataset(), path);
    await first.appendBenchTraces([trace("first")]);
    await peer.appendBenchTraces([trace("peer")]);
    await first.appendBenchTraces([trace("peer"), trace("last")]);
    await peer.appendBenchTraces([trace("first"), trace("last"), trace("tail")]);
    await first.appendBenchTraces([trace("tail"), trace("first")]);

    expect(sidecarIds(path)).toEqual(["first", "peer", "last", "tail"]);
  });

  it("appends an id again after another process rewrote the file without it", async () => {
    const path = storePath();
    const sidecar = `${path}.bench-traces.jsonl`;
    const store = new JsonlHubStore(createDemoDataset(), path);
    await store.appendBenchTraces([trace("keep"), trace("drop")]);

    // Shorter file, same inode: the size moved.
    writeFileSync(sidecar, `${JSON.stringify(trace("keep"))}\n`);
    await store.appendBenchTraces([trace("keep"), trace("drop")]);
    expect(sidecarIds(path)).toEqual(["keep", "drop"]);

    // Same inode and the same byte length, different ids: only the timestamps moved.
    const before = statSync(sidecar);
    writeFileSync(sidecar, `${JSON.stringify(trace("keep"))}\n${JSON.stringify(trace("swap"))}\n`);
    utimesSync(sidecar, before.atime, new Date(before.mtimeMs + 5_000));
    expect(statSync(sidecar).size).toBe(before.size);
    await store.appendBenchTraces([trace("swap"), trace("drop")]);
    expect(sidecarIds(path)).toEqual(["keep", "swap", "drop"]);

    // Removed entirely: the next append starts a new file instead of trusting the old ids.
    rmSync(sidecar);
    await store.appendBenchTraces([trace("keep")]);
    expect(sidecarIds(path)).toEqual(["keep"]);
  });

  it("keeps one index per sidecar file, never across stores or record kinds", async () => {
    const left = new JsonlHubStore(createDemoDataset(), storePath());
    const rightPath = storePath();
    const right = new JsonlHubStore(createDemoDataset(), rightPath);
    await left.appendBenchTraces([trace("shared")]);
    await left.appendBenchTraces([trace("shared-2")]);
    await right.appendBenchTraces([trace("shared")]);
    await right.appendBenchExperimentEvents([{ ...trace("shared"), id: "shared" } as never]);
    await right.appendBenchTraces([trace("shared")]);

    expect(sidecarIds(rightPath)).toEqual(["shared"]);
    expect(sidecarIds(rightPath, "bench-experiments")).toEqual(["shared"]);
  });

  it("does not remember an id whose append failed", async () => {
    const path = storePath();
    const store = new JsonlHubStore(createDemoDataset(), path);
    await store.appendBenchTraces([trace("seed")]);

    io.failAppendContaining = '"id":"fails"';
    await expect(store.appendBenchTraces([trace("lands"), trace("fails"), trace("never")])).rejects.toThrow(/ENOSPC/);
    io.failAppendContaining = "";
    expect(sidecarIds(path)).toEqual(["seed", "lands"]);

    await store.appendBenchTraces([trace("lands"), trace("fails"), trace("never")]);
    expect(sidecarIds(path)).toEqual(["seed", "lands", "fails", "never"]);
  });
});
