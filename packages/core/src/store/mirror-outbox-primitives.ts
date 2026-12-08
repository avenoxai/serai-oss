import { closeSync, openSync, readSync, statSync } from "node:fs";
import { isSupabasePreDispatchError } from "./transient-retry.js";

// Error and JSONL helpers shared by the mirror's outboxes: store/mirror.ts (the main outbox and
// its drain), store/mirror-closeout-evidence.ts and store/mirror-failure-search-outbox.ts. A leaf
// that imports no mirror module, so neither split-out family needs a runtime edge back into
// store/mirror.ts (A-STORE-4). The bodies moved verbatim; store/mirror.ts re-exports
// PermanentOutboxError, so every importer keeps one class.

export class PermanentOutboxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentOutboxError";
  }
}

export function outboxFileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

export function outboxNeedsLeadingNewline(path: string): boolean {
  const size = outboxFileSize(path);
  if (size <= 0) return false;
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.allocUnsafe(1);
    readSync(fd, buffer, 0, 1, size - 1);
    return buffer[0] !== 10;
  } finally {
    closeSync(fd);
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function outboxErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return isSupabasePreDispatchError(error) ? `[serai:pre-dispatch] ${message}` : message;
}

export function isPermanentOutboxError(error: unknown): boolean {
  return error instanceof PermanentOutboxError
    || (error instanceof Error && error.name === "PermanentOutboxError")
    || (isRecord(error) && error.permanent === true);
}
