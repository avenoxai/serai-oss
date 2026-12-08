import { expectedPublicFailure } from "./helpers/public-failure";
import { describe, expect, it } from "vitest";
import { boundedIntegerParam, readBoundedJsonBody, sinceSequenceParam } from "../lib/http-bounds";

function request(body: string, headers: HeadersInit = {}): Request {
  return new Request("http://localhost/api/test", {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      ...headers
    }
  });
}

function streamRequest(chunks: string[], headers: HeadersInit = {}): Request {
  const encoder = new TextEncoder();
  return new Request("http://localhost/api/test", {
    method: "POST",
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      }
    }),
    duplex: "half",
    headers: {
      "content-type": "application/json",
      ...headers
    }
  } as RequestInit & { duplex: "half" });
}

describe("http bounds helpers", () => {
  it("parses bounded JSON and rejects malformed bodies", async () => {
    await expect(readBoundedJsonBody(request('{"ok":true}'), { maxBytes: 128 })).resolves.toEqual({
      body: { ok: true }
    });

    const malformed = await readBoundedJsonBody(request("{"), { maxBytes: 128 });
    expect(malformed.error?.status).toBe(400);
    await expect(malformed.error?.json()).resolves.toEqual({ error: "invalid_json", failure: expectedPublicFailure("MALFORMED_REQUEST_BODY", "The request body is not valid JSON.") });
  });

  it("rejects payloads larger than the content-length or measured body cap", async () => {
    const headerTooLarge = await readBoundedJsonBody(request("{}", { "content-length": "129" }), { maxBytes: 128 });
    expect(headerTooLarge.error?.status).toBe(413);

    const bodyTooLarge = await readBoundedJsonBody(request(JSON.stringify({ padding: "x".repeat(200) })), { maxBytes: 128 });
    expect(bodyTooLarge.error?.status).toBe(413);
  });

  it("rejects streamed bodies once the byte cap is exceeded without trusting content-length", async () => {
    const missingLength = await readBoundedJsonBody(streamRequest(['{"padding":"', "x".repeat(200), '"}']), { maxBytes: 128 });
    expect(missingLength.error?.status).toBe(413);

    const dishonestLength = await readBoundedJsonBody(streamRequest(['{"padding":"', "x".repeat(200), '"}'], { "content-length": "16" }), { maxBytes: 128 });
    expect(dishonestLength.error?.status).toBe(413);

    const nonFiniteCap = await readBoundedJsonBody(request('{"ok":true}'), { maxBytes: Number.NaN });
    expect(nonFiniteCap.error?.status).toBe(413);
  });

  it("returns a 400 malformed body error when reading the request stream throws", async () => {
    const erroredRequest = new Request("http://localhost/api/test", {
      method: "POST",
      body: new ReadableStream<Uint8Array>({
        pull() {
          throw new Error("socket reset");
        }
      }),
      duplex: "half",
      headers: { "content-type": "application/json" }
    } as RequestInit & { duplex: "half" });

    const result = await readBoundedJsonBody(erroredRequest, { maxBytes: 128 });
    expect(result.error?.status).toBe(400);
    await expect(result.error?.json()).resolves.toEqual({
      error: "invalid_json",
      failure: expectedPublicFailure("MALFORMED_REQUEST_BODY", "The request body is not valid JSON.")
    });
  });

  it("clamps integer query params to a known range and rejects non-decimal or inverted bounds", () => {
    expect(boundedIntegerParam(null, { defaultValue: 20, min: 1, max: 50 })).toBe(20);
    expect(boundedIntegerParam("abc", { defaultValue: 20, min: 1, max: 50 })).toBe(20);
    expect(boundedIntegerParam("0x10", { defaultValue: 20, min: 1, max: 50 })).toBe(20);
    expect(boundedIntegerParam("1e2", { defaultValue: 20, min: 1, max: 50 })).toBe(20);
    expect(boundedIntegerParam("-5", { defaultValue: 20, min: 1, max: 50 })).toBe(1);
    expect(boundedIntegerParam("999", { defaultValue: 20, min: 1, max: 50 })).toBe(50);
    expect(boundedIntegerParam("999999999999999999999", { defaultValue: 20, min: 1, max: 50 })).toBe(50);
    expect(boundedIntegerParam("25", { defaultValue: 20, min: 50, max: 1 })).toBe(25);
  });
});

describe("sinceSequenceParam", () => {
  const refusal = { error: "sinceSequence must be a nonnegative integer." };

  it("reads an absent parameter as no cursor", () => {
    expect(sinceSequenceParam(null)).toEqual({ value: undefined });
  });

  it.each([
    ["0", 0],
    ["42", 42],
    ["007", 7],
    ["9007199254740991", Number.MAX_SAFE_INTEGER]
  ])("reads %j as the number %d", (raw, expected) => {
    expect(sinceSequenceParam(raw)).toEqual({ value: expected });
  });

  it.each([
    [""],
    ["   "],
    ["abc"],
    ["-1"],
    ["-0"],
    ["+1"],
    ["1.5"],
    ["1e3"],
    ["0x10"],
    ["0b11"],
    ["1_000"],
    [" 42"],
    ["42 "],
    ["4 2"],
    ["NaN"],
    ["Infinity"],
    ["٤٢"],
    ["9007199254740992"],
    ["9007199254740993"],
    ["9".repeat(400)]
  ])("refuses %j with fixed text", (raw) => {
    expect(sinceSequenceParam(raw)).toEqual(refusal);
  });
});
