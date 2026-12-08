import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  countOutboxDeadLetters,
  forEachJsonlLine,
  readOutboxDeadLetters,
  readOutboxDlqStats
} from "../src/store/mirror.js";

// syncbloat-0923: every drain counted the dead-letter queue twice (dlqBefore/dlqAfter) by
// readFileSync + split + JSON.parse of the whole ~46 MB live pair, holding the file string and every
// parsed letter at once (~100-150 MB per parse). The DLQ is now streamed line by line in fixed chunks
// and the per-drain count is memoized on the files' identity.

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "serai-dlq-stream-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// Environment for a heap-capped child: its own temp directory under every name `os.tmpdir()` reads,
// plus only the variables a platform needs to start a process at all. Everything else the caller's
// shell exports stays out, so the child's baseline heap is the same from any shell.
function memoryCappedChildEnv(tmp: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { TMPDIR: tmp, TMP: tmp, TEMP: tmp };
  for (const name of ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "windir"]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

function letter(seq: number, errorKind = "permanent", note = "x"): string {
  return JSON.stringify({
    schemaVersion: 1,
    failedAt: "2026-09-21T00:00:00.000Z",
    seq,
    operationId: `op-${seq}`,
    key: `k-${seq}`,
    method: "appendReceipt",
    errorKind,
    error: "invalid input syntax for type uuid",
    record: { seq, method: "appendReceipt", args: [{ id: `r-${seq}`, note }] }
  });
}

function collectLines(path: string, chunkBytes?: number): string[] {
  const lines: string[] = [];
  forEachJsonlLine(path, (line) => lines.push(line), chunkBytes);
  return lines;
}

describe("forEachJsonlLine", () => {
  const awkward = [
    letter(1),
    "",
    letter(2, "capacity", "Türkçe çğıöşü, 日本語, and an emoji 🧪 straddling chunk edges"),
    "{ not json",
    `${letter(3)}\r`,
    JSON.stringify({ seq: "4", method: "appendReceipt" }),
    "",
    letter(5, "permanent", "ends without a trailing newline ✓")
  ].join("\n");

  it.each([1, 2, 3, 7, 64, 65_536])("matches readFileSync + split for chunk size %i, multi-byte text included", (chunkBytes) => {
    const path = join(dir, "outbox.dlq.jsonl");
    writeFileSync(path, awkward);
    const expected = readFileSync(path, "utf8").split("\n").filter(Boolean);

    expect(collectLines(path, chunkBytes)).toEqual(expected);
  });

  it("visits nothing for a missing or empty file and still emits a final unterminated line", () => {
    expect(collectLines(join(dir, "absent.jsonl"))).toEqual([]);
    const path = join(dir, "outbox.dlq.jsonl");
    writeFileSync(path, "");
    expect(collectLines(path)).toEqual([]);
    writeFileSync(path, "\n\n{\"a\":1}");
    expect(collectLines(path, 4)).toEqual(['{"a":1}']);
  });

  it("propagates a read failure other than a missing file", () => {
    expect(() => forEachJsonlLine(dir, () => undefined)).toThrow(/EISDIR/);
  });
});

describe("streamed dead-letter readers", () => {
  function writeLetters(name: string, seqs: number[]): void {
    writeFileSync(join(dir, name), `${seqs.map((seq) => letter(seq, seq % 2 ? "permanent" : "capacity")).join("\n")}\n{ torn\n\n`);
  }

  it("counts and summarizes both generations exactly like the record reader, skipping malformed lines", () => {
    writeLetters("outbox.dlq.jsonl.1", [1, 2, 3]);
    writeLetters("outbox.dlq.jsonl", [4, 5]);

    const records = readOutboxDeadLetters(dir);
    expect(records.map((record) => record.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(countOutboxDeadLetters(dir)).toBe(records.length);
    expect(readOutboxDlqStats(dir)).toMatchObject({
      count: 5,
      generations: 2,
      byErrorKind: { permanent: 3, capacity: 2 }
    });
  });

  it("re-counts after an append or a rotation instead of serving a stale memo", () => {
    writeLetters("outbox.dlq.jsonl", [1, 2]);
    expect(countOutboxDeadLetters(dir)).toBe(2);
    expect(countOutboxDeadLetters(dir)).toBe(2);

    appendFileSync(join(dir, "outbox.dlq.jsonl"), `${letter(3)}\n`);
    expect(countOutboxDeadLetters(dir)).toBe(3);

    renameSync(join(dir, "outbox.dlq.jsonl"), join(dir, "outbox.dlq.jsonl.1"));
    writeFileSync(join(dir, "outbox.dlq.jsonl"), `${letter(4)}\n`);
    expect(countOutboxDeadLetters(dir)).toBe(4);

    rmSync(join(dir, "outbox.dlq.jsonl.1"));
    expect(countOutboxDeadLetters(dir)).toBe(1);
  });

  it("returns zero for a directory with no dead letters", () => {
    expect(countOutboxDeadLetters(dir)).toBe(0);
    expect(readOutboxDlqStats(dir)).toMatchObject({ count: 0, generations: 0, byErrorKind: {} });
  });

  // The regression itself: a DLQ larger than the heap budget. The whole-file read held the ~34 MB
  // string plus every parsed letter at once and dies under a 64 MB old-space cap; the stream holds one
  // chunk and one letter, so the same process finishes. Measured headroom: the child idles at ~29 MB.
  //
  // That headroom belongs to the child's environment, not to the code under test: tsx keeps its
  // transform cache in `<os.tmpdir()>/tsx-<uid>` and holds that directory's listing in memory from
  // startup, so a caller whose temp directory carries a long-lived cache (an agent or IDE session,
  // measured: ~145k entries, +53 MB before the first import) puts the child over the cap before the
  // DLQ is opened. The child therefore gets an explicit environment: a private empty temp directory,
  // and nothing else inherited beyond what the platform needs to start a process.
  it("counts a DLQ pair larger than the heap budget in a 64 MB old-space child", () => {
    const note = "payload-".repeat(640);
    const writeGeneration = (name: string, firstSeq: number, count: number): void => {
      const path = join(dir, name);
      writeFileSync(path, "");
      for (let offset = 0; offset < count; offset += 500) {
        const batch: string[] = [];
        for (let seq = firstSeq + offset; seq < firstSeq + Math.min(count, offset + 500); seq += 1) {
          batch.push(letter(seq, seq % 3 ? "permanent" : "capacity", note));
        }
        appendFileSync(path, `${batch.join("\n")}\n`);
      }
    };
    writeGeneration("outbox.dlq.jsonl.1", 1, 6_000);
    writeGeneration("outbox.dlq.jsonl", 6_001, 2_200);
    const mirrorUrl = new URL("../src/store/mirror.ts", import.meta.url).href;
    const script = [
      `const mirror = await import(${JSON.stringify(mirrorUrl)});`,
      `const dir = ${JSON.stringify(dir)};`,
      "const stats = mirror.readOutboxDlqStats(dir);",
      "const counted = typeof mirror.countOutboxDeadLetters === 'function' ? mirror.countOutboxDeadLetters(dir) : stats.count;",
      "const os = await import('node:os');",
      "console.log(JSON.stringify({ count: stats.count, counted, bytes: stats.bytes, tmp: os.tmpdir(), envNames: Object.keys(process.env) }));"
    ].join("\n");

    const childTmp = join(dir, "child-tmp");
    mkdirSync(childTmp);
    const ambientOnly = "SERAI_TEST_AMBIENT_ONLY_MARKER";
    const previousMarker = process.env[ambientOnly];
    process.env[ambientOnly] = "1";
    let result: SpawnSyncReturns<string>;
    try {
      result = spawnSync(
        process.execPath,
        ["--max-old-space-size=64", "--import", "tsx", "--input-type=module", "--eval", script],
        { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8", env: memoryCappedChildEnv(childTmp) }
      );
    } finally {
      if (previousMarker === undefined) delete process.env[ambientOnly];
      else process.env[ambientOnly] = previousMarker;
    }

    expect(result.status, `signal=${result.signal ?? "none"} ${result.stderr.slice(-2_000)}`).toBe(0);
    const observed = JSON.parse(result.stdout.trim()) as {
      count: number;
      counted: number;
      bytes: number;
      tmp: string;
      envNames: string[];
    };
    expect(observed.bytes).toBeGreaterThan(40 * 1024 * 1024);
    expect(observed).toMatchObject({ count: 8_200, counted: 8_200 });
    // The verdict above must not be the caller's shell talking: the child resolved its temp directory
    // (and so tsx's cache) to the private one, and inherited neither the marker nor NODE_OPTIONS.
    expect(observed.tmp).toBe(childTmp);
    expect(observed.envNames).not.toContain(ambientOnly);
    expect(observed.envNames).not.toContain("NODE_OPTIONS");
  }, 60_000);
});

describe("memoryCappedChildEnv", () => {
  it("names only the temp directory and the platform's process-start variables", () => {
    const env = memoryCappedChildEnv("/private/child-tmp");
    const allowed = new Set(["TMPDIR", "TMP", "TEMP", "PATH", "Path", "SystemRoot", "SYSTEMROOT", "windir"]);
    expect(Object.keys(env).filter((name) => !allowed.has(name))).toEqual([]);
    expect(env).toMatchObject({ TMPDIR: "/private/child-tmp", TMP: "/private/child-tmp", TEMP: "/private/child-tmp" });
  });

  it.each(["NODE_OPTIONS", "HOME", "TSX_TSCONFIG_PATH", "NODE_PATH"])("does not forward %s from the caller", (name) => {
    const previous = process.env[name];
    process.env[name] = "caller-value";
    try {
      expect(Object.keys(memoryCappedChildEnv("/private/child-tmp"))).not.toContain(name);
    } finally {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    }
  });
});
