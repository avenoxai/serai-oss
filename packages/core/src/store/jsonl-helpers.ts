import { appendFileSync, closeSync, existsSync, openSync, readFileSync, readSync, fstatSync, truncateSync } from "node:fs";

const jsonlLockSleep = new Int32Array(new SharedArrayBuffer(4));

export function sleepSync(ms: number): void {
  Atomics.wait(jsonlLockSleep, 0, 0, ms);
}

export function hasNodeErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;
}

/**
 * Parse newline-delimited JSON, handing each record to `onRecord` with the byte offset (within
 * `content`) where its line starts. Returns the bytes consumed: a torn final line with no
 * newline is left unconsumed so the caller can truncate it.
 */
export function readJsonlContent<T>(content: string, onRecord: (record: T, lineOffset: number) => void): number {
  const endsWithNewline = content.endsWith("\n");
  const lines = content.split("\n");
  let consumedBytes = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const lineBytes = Buffer.byteLength(line, "utf8");
    const hasFollowingNewline = index < lines.length - 1;
    if (!line.trim()) {
      consumedBytes += lineBytes + (hasFollowingNewline ? 1 : 0);
      continue;
    }
    let record: T;
    try {
      record = JSON.parse(line) as T;
    } catch (error) {
      if (index === lines.length - 1 && !endsWithNewline) return consumedBytes;
      throw error;
    }
    onRecord(record, consumedBytes);
    consumedBytes += lineBytes + (hasFollowingNewline ? 1 : 0);
  }
  return Buffer.byteLength(content, "utf8");
}

export function readBenchJsonlRecords<T extends { id: string }>(filePath: string): T[] {
  if (!existsSync(filePath)) return [];
  const seen = new Set<string>();
  const records: T[] = [];
  readJsonlContent<T>(readFileSync(filePath, "utf8"), (record) => {
    if (seen.has(record.id)) return;
    seen.add(record.id);
    records.push(record);
  });
  return records;
}

export function readLatestJsonlRecords<T extends { id: string }>(filePath: string): T[] {
  if (!existsSync(filePath)) return [];
  const records = new Map<string, T>();
  readJsonlContent<T>(readFileSync(filePath, "utf8"), (record) => {
    records.set(record.id, record);
  });
  return Array.from(records.values());
}

/** Repair only a crash tail, under the caller's write lock. Preserve complete records. */
export function repairJsonlTail(filePath: string): void {
  if (!existsSync(filePath)) return;
  const fd = openSync(filePath, "r");
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return;
    const last = Buffer.alloc(1);
    if (readSync(fd, last, 0, 1, size - 1) !== 1) throw new Error("Unable to inspect JSONL tail.");
    if (last[0] === 10) return;
    const content = readFileSync(filePath, "utf8");
    const consumed = readJsonlContent<unknown>(content, () => undefined);
    if (consumed < Buffer.byteLength(content, "utf8")) truncateSync(filePath, consumed);
    else appendFileSync(filePath, "\n");
  } finally { closeSync(fd); }
}
