import { PassThrough, Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveCliContent } from "../src/cli-content.js";

function read(stream: Readable, maxBytes = 32, readDeadlineMs = 100) {
  return resolveCliContent({ contentFile: "-" }, "skill", undefined, "body", { maxBytes, readDeadlineMs, stdin: stream });
}
afterEach(() => vi.useRealTimers());

describe("bounded strict CLI body input", () => {
  it("preserves BOM, CRLF, surrounding whitespace and multibyte characters split across chunks", async () => {
    const body = "\uFEFF  ç🌱\r\n  ";
    const bytes = Buffer.from(body);
    expect(await read(Readable.from(Array.from(bytes, (byte) => Buffer.from([byte]))))).toBe(body);
  });

  it.each([
    [Buffer.from([0xc3, 0x28])],
    [Buffer.from([0xe2]), Buffer.from([0x82])],
    [Buffer.from([0xff])]
  ])("rejects malformed or incomplete UTF-8 byte chunks %j", async (...chunks) => {
    await expect(read(Readable.from(chunks))).rejects.toThrow(/valid UTF-8/);
  });

  it("allows the byte boundary exactly and rejects the next byte before EOF", async () => {
    expect(await read(Readable.from([Buffer.from("1234")]), 4)).toBe("1234");
    const stream = new PassThrough();
    const rejected = expect(read(stream, 4)).rejects.toThrow(/limit of 4 bytes/);
    stream.write(Buffer.from("1234"));
    stream.write(Buffer.from("5"));
    await rejected;
    expect(stream.destroyed).toBe(true);
  });

  it("uses UTF-8 byte length for inline bounds and rejects non-encodable strings", async () => {
    await expect(resolveCliContent({ content: "🌱" }, "skill", undefined, "body", { maxBytes: 3, readDeadlineMs: 100 })).rejects.toThrow(/limit of 3 bytes/);
    await expect(resolveCliContent({ content: "\ud800" }, "skill", undefined, "body", { maxBytes: 32, readDeadlineMs: 100 })).rejects.toThrow(/valid UTF-8/);
  });

  it("expires an unfinished stream even when it keeps producing bytes", async () => {
    vi.useFakeTimers();
    const stream = new PassThrough();
    const rejected = expect(read(stream, 1024, 100)).rejects.toThrow(/did not complete within 100ms/);
    stream.write(Buffer.from("start"));
    await vi.advanceTimersByTimeAsync(60);
    stream.write(Buffer.from("still writing"));
    await vi.advanceTimersByTimeAsync(40);
    await rejected;
    expect(stream.destroyed).toBe(true);
    expect(stream.listenerCount("data")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects a closed unfinished stream and removes the deadline on success", async () => {
    vi.useFakeTimers();
    const stream = new PassThrough();
    const rejected = expect(read(stream)).rejects.toThrow(/closed before completion/);
    stream.destroy();
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
    const success = new PassThrough();
    const result = read(success);
    success.end(Buffer.from("complete"));
    expect(await result).toBe("complete");
    expect(vi.getTimerCount()).toBe(0);
  });
});
