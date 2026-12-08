import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import type { Readable } from "node:stream";

async function readContentStdin(): Promise<string> {
  process.stdin.setEncoding("utf8");
  let content = "";
  for await (const chunk of process.stdin) content += chunk;
  return content;
}

export interface BoundedCliContentOptions {
  maxBytes: number;
  readDeadlineMs: number;
  /** Host/test stream seam; CLI callers use process.stdin. */
  stdin?: Readable;
}

// Conservative transport ceiling: at most four UTF-8 bytes per character of the
// core validator's 100,000-character envelope limit. Core body/package budgets
// remain authoritative and can reject smaller inputs after transport decoding.
export const AUTHORED_SKILL_CONTENT_OPTIONS = Object.freeze({
  maxBytes: 400_000,
  readDeadlineMs: 10_000
});

function contentTooLarge(command: string, maxBytes: number): Error {
  return new Error(`${command} body exceeds the input limit of ${maxBytes} bytes.`);
}

function readBoundedUtf8(stream: Readable, command: string, options: BoundedCliContentOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    // ignoreBOM preserves a valid UTF-8 BOM as authored content instead of stripping it.
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let bytes = 0;
    let content = "";
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
      stream.off("close", onClose);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      stream.destroy();
      reject(error);
    };
    const onError = (error: Error) => fail(error);
    const onClose = () => fail(new Error(`${command} input closed before completion.`));
    const onData = (chunk: Buffer) => {
      // Decoding must start from bytes, never a prior permissive string decoder.
      if (!Buffer.isBuffer(chunk)) {
        fail(new Error(`${command} input must provide raw valid UTF-8 bytes.`));
        return;
      }
      bytes += chunk.length;
      if (bytes > options.maxBytes) {
        fail(contentTooLarge(command, options.maxBytes));
        return;
      }
      try {
        content += decoder.decode(chunk, { stream: true });
      } catch {
        fail(new Error(`${command} body must be valid UTF-8.`));
      }
    };
    const onEnd = () => {
      if (settled) return;
      try {
        content += decoder.decode();
      } catch {
        fail(new Error(`${command} body must be valid UTF-8.`));
        return;
      }
      settled = true;
      cleanup();
      resolve(content);
    };
    const timer = setTimeout(() => fail(new Error(`${command} input did not complete within ${options.readDeadlineMs}ms.`)), options.readDeadlineMs);
    stream.on("data", onData);
    stream.once("end", onEnd);
    stream.once("error", onError);
    stream.once("close", onClose);
  });
}

async function readStrictContent(flags: Record<string, unknown>, command: string, options: BoundedCliContentOptions): Promise<string> {
  if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1 ||
      !Number.isSafeInteger(options.readDeadlineMs) || options.readDeadlineMs < 1) {
    throw new Error("Bounded CLI content requires positive integer byte and deadline limits.");
  }
  if (flags.content !== undefined && flags.content !== null) {
    const content = String(flags.content);
    if (Buffer.byteLength(content, "utf8") > options.maxBytes) throw contentTooLarge(command, options.maxBytes);
    // Strings supplied by a host adapter must also survive UTF-8 encoding verbatim.
    if (new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.from(content)) !== content) {
      throw new Error(`${command} body must be valid UTF-8.`);
    }
    return content;
  }
  if (flags.contentFile === "-") return readBoundedUtf8(options.stdin ?? process.stdin, command, options);
  const filePath = String(flags.contentFile);
  const info = await stat(filePath);
  if (!info.isFile()) throw new Error(`${command} --contentFile must name a regular file.`);
  if (info.size > options.maxBytes) throw contentTooLarge(command, options.maxBytes);
  // Check every chunk as well: the file may grow between stat and reading.
  return readBoundedUtf8(createReadStream(filePath, { highWaterMark: Math.min(64 * 1024, options.maxBytes + 1) }), command, options);
}

/** Read one shell-safe UTF-8 body without normalizing its whitespace or line endings. */
export async function resolveCliContent(
  flags: Record<string, unknown>,
  command: string,
  stdinReader: () => Promise<string> = readContentStdin,
  bodyLabel = "body",
  bounded?: BoundedCliContentOptions
): Promise<string> {
  const hasContent = flags.content !== undefined && flags.content !== null;
  const hasContentFile = typeof flags.contentFile === "string" && flags.contentFile.length > 0;
  if (hasContent === hasContentFile) {
    throw new Error(`${command} requires exactly one of --content or --contentFile.`);
  }
  const content = bounded
    ? await readStrictContent(flags, command, bounded)
    : hasContent
    ? String(flags.content)
    : flags.contentFile === "-"
      ? await stdinReader()
      : await readFile(String(flags.contentFile), "utf8");
  if (!content.trim()) throw new Error(`${command} ${bodyLabel} must be non-empty.`);
  return content;
}
