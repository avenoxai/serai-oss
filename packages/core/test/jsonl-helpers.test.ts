import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  hasNodeErrorCode,
  readBenchJsonlRecords,
  readJsonlContent,
  readLatestJsonlRecords,
  repairJsonlTail
} from "../src/store/jsonl-helpers.js";
import type { BenchTraceRecord } from "../src/bench-trace/index.js";
import { createDemoDataset } from "../src/fixtures.js";
import { JsonlHubStore } from "../src/store.js";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "serai-jsonl-helpers-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("readJsonlContent", () => {
  it("reads valid records, skips blank lines, and reports consumed bytes", () => {
    const records: Array<{ id: string }> = [];
    const content = "{\"id\":\"a\"}\n\n {\"id\":\"b\"}\n";

    const consumed = readJsonlContent(content, (record: { id: string }) => records.push(record));

    expect(records).toEqual([{ id: "a" }, { id: "b" }]);
    expect(consumed).toBe(Buffer.byteLength(content, "utf8"));
  });

  it("never treats a replay callback failure as a torn final JSON record", () => {
    const failure = new Error("durable event could not be applied");
    expect(() => readJsonlContent('{"id":"valid"}', () => { throw failure; })).toThrow(failure);
  });

  it("stops before a torn trailing JSON record but throws for earlier malformed records", () => {
    const records: Array<{ id: string }> = [];
    const complete = "{\"id\":\"a\"}\n";
    const consumed = readJsonlContent(`${complete}{\"id\":`, (record: { id: string }) => records.push(record));

    expect(records).toEqual([{ id: "a" }]);
    expect(consumed).toBe(Buffer.byteLength(complete, "utf8"));
    expect(() => readJsonlContent("{\"id\":\n{\"id\":\"b\"}\n", () => undefined)).toThrow(SyntaxError);
  });
});

describe("readBenchJsonlRecords and readLatestJsonlRecords", () => {
  it("returns an empty list for missing files", () => {
    expect(readBenchJsonlRecords(join(root, "missing.jsonl"))).toEqual([]);
    expect(readLatestJsonlRecords(join(root, "missing.jsonl"))).toEqual([]);
  });

  it("dedupes bench records by first id and keeps latest records by last id", () => {
    const filePath = join(root, "records.jsonl");
    writeFileSync(
      filePath,
      [
        JSON.stringify({ id: "a", value: 1 }),
        JSON.stringify({ id: "b", value: 2 }),
        JSON.stringify({ id: "a", value: 3 }),
        ""
      ].join("\n")
    );

    expect(readBenchJsonlRecords<{ id: string; value: number }>(filePath)).toEqual([
      { id: "a", value: 1 },
      { id: "b", value: 2 }
    ]);
    expect(readLatestJsonlRecords<{ id: string; value: number }>(filePath)).toEqual([
      { id: "a", value: 3 },
      { id: "b", value: 2 }
    ]);
  });
});

describe("hasNodeErrorCode", () => {
  it("matches object-shaped Node errors without accepting primitives or other codes", () => {
    expect(hasNodeErrorCode(Object.assign(new Error("busy"), { code: "EEXIST" }), "EEXIST")).toBe(true);
    expect(hasNodeErrorCode({ code: "ENOENT" }, "EEXIST")).toBe(false);
    expect(hasNodeErrorCode("EEXIST", "EEXIST")).toBe(false);
    expect(hasNodeErrorCode(null, "EEXIST")).toBe(false);
  });
});


describe("repairJsonlTail", () => {
  it("preserves a complete UTF-8 record and inserts its missing separator", () => {
    const path = join(root, "records.jsonl");
    const content = '{"id":"önce"}\n{"id":"son 🧪"}';
    writeFileSync(path, content);
    repairJsonlTail(path);
    expect(readFileSync(path, "utf8")).toBe(`${content}\n`);
    repairJsonlTail(path);
    expect(readFileSync(path, "utf8")).toBe(`${content}\n`);
  });

  it("removes only a syntactically torn tail at the UTF-8 byte boundary", () => {
    const path = join(root, "records.jsonl");
    const prefix = '{"id":"önce 🧪"}\n';
    writeFileSync(path, `${prefix}{"id":"yarım`);
    repairJsonlTail(path);
    expect(readFileSync(path, "utf8")).toBe(prefix);
  });

  it("refuses interior corruption without modifying the file", () => {
    const path = join(root, "records.jsonl");
    const content = '{"id":\n{"id":"last"}';
    writeFileSync(path, content);
    expect(() => repairJsonlTail(path)).toThrow(SyntaxError);
    expect(readFileSync(path, "utf8")).toBe(content);
  });
});

// POSIX mode bits are the contract. NTFS has none (Node projects 0o666 for every path there), so
// the mode assertions run on POSIX only. Expectations are umask-independent: a umask can only
// clear bits, and no group or other bit is ever requested.
describe.skipIf(process.platform === "win32")("JsonlHubStore owner-only creation", () => {
  const groupOrOther = (path: string): number => statSync(path).mode & 0o077;

  function trace(id: string): BenchTraceRecord {
    return {
      id,
      at: "2026-10-04T00:00:00.000Z",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "actor_demo",
      surface: "codex",
      sessionRef: "owner-only",
      decisionKind: "hints.skills",
      inputsRef: {},
      payload: { kind: "hints.skills", limit: 1, candidates: [] },
      timingMs: 1,
      tuningVersion: "default",
      codeVersion: "test"
    };
  }

  function appendOneMemory(store: JsonlHubStore, id: string): void {
    const template = createDemoDataset().memories[0];
    if (!template) throw new Error("the demo dataset has no memory to copy");
    store.appendMemory({ ...template, id });
  }

  it("creates missing store directories and a new journal with no group or other access", () => {
    const outer = join(root, "state");
    const directory = join(outer, "hub");
    const filePath = join(directory, "store.jsonl");

    const store = new JsonlHubStore(createDemoDataset(), filePath);
    appendOneMemory(store, "mem_owner_only_journal");

    expect(statSync(filePath).isFile()).toBe(true);
    expect(groupOrOther(filePath)).toBe(0);
    expect(statSync(filePath).mode & 0o600).toBe(0o600);
    // Every directory the store had to create, not only the innermost one.
    for (const created of [outer, directory]) {
      expect(groupOrOther(created)).toBe(0);
      expect(statSync(created).mode & 0o700).toBe(0o700);
    }
  });

  it("creates a bench sidecar with no group or other access", async () => {
    const directory = join(root, "sidecar");
    const filePath = join(directory, "store.jsonl");
    const store = new JsonlHubStore(createDemoDataset(), filePath);

    await store.appendBenchTraces([trace("trace_owner_only")]);

    const sidecars = readdirSync(directory).filter((name) => name.endsWith(".jsonl"));
    expect(sidecars.length).toBeGreaterThan(0);
    for (const name of sidecars) expect(groupOrOther(join(directory, name))).toBe(0);
    expect(groupOrOther(directory)).toBe(0);
  });

  it("never changes the mode of a directory or journal that already exists", () => {
    const directory = join(root, "shared");
    mkdirSync(directory);
    chmodSync(directory, 0o755);
    const filePath = join(directory, "store.jsonl");
    writeFileSync(filePath, "");
    chmodSync(filePath, 0o644);

    const store = new JsonlHubStore(createDemoDataset(), filePath);
    appendOneMemory(store, "mem_existing_modes");

    expect(statSync(directory).mode & 0o777).toBe(0o755);
    expect(statSync(filePath).mode & 0o777).toBe(0o644);
    expect(readFileSync(filePath, "utf8")).toContain("mem_existing_modes");
  });
});
