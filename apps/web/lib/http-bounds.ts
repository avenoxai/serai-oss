import { NextResponse } from "next/server";
import { webFailureJson } from "./failure-response";

export type BoundedJsonResult =
  | { body: unknown; error?: undefined }
  | { body?: undefined; error: NextResponse };

async function readBoundedTextBody(
  request: Request,
  maxBytes: number
): Promise<
  | { text: string; tooLarge?: undefined; readError?: undefined }
  | { text?: undefined; tooLarge: true; readError?: undefined }
  | { text?: undefined; tooLarge?: undefined; readError: true }
> {
  if (!request.body) return { text: "" };

  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let bytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return { tooLarge: true };
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return { text: chunks.join("") };
  } catch {
    return { readError: true };
  } finally {
    reader.releaseLock();
  }
}

export async function readBoundedJsonBody(
  request: Request,
  options: { maxBytes: number; emptyBody?: unknown }
): Promise<BoundedJsonResult> {
  if (typeof options.maxBytes !== "number" || !Number.isFinite(options.maxBytes) || options.maxBytes < 0) {
    return { error: webFailureJson("payload_too_large", 413, { code: "INVALID_TOOL_INPUT", message: "The request body exceeds the allowed size." }) };
  }

  const contentLength = request.headers.get("content-length");
  if (contentLength) {
    const parsed = Number.parseInt(contentLength, 10);
    if (Number.isFinite(parsed) && parsed > options.maxBytes) {
      return { error: webFailureJson("payload_too_large", 413, { code: "INVALID_TOOL_INPUT", message: "The request body exceeds the allowed size." }) };
    }
  }

  const bounded = await readBoundedTextBody(request, options.maxBytes);
  if (bounded.tooLarge) {
    return { error: webFailureJson("payload_too_large", 413, { code: "INVALID_TOOL_INPUT", message: "The request body exceeds the allowed size." }) };
  }
  if (bounded.readError) {
    return { error: webFailureJson("invalid_json", 400, { code: "MALFORMED_REQUEST_BODY", message: "The request body is not valid JSON." }) };
  }
  const text = bounded.text;
  if (!text) return { body: options.emptyBody ?? {} };

  try {
    return { body: JSON.parse(text) };
  } catch {
    return { error: webFailureJson("invalid_json", 400, { code: "MALFORMED_REQUEST_BODY", message: "The request body is not valid JSON." }) };
  }
}

// For a route that reads named fields off its body: valid JSON that is not an object (null, an array,
// a string, a number, a boolean) is rejected rather than read as the empty body, so it cannot reach a
// route's defaults. An absent body is already {} and passes.
export function requireJsonObjectBody(parsed: BoundedJsonResult): BoundedJsonResult {
  if (parsed.error || (parsed.body !== null && typeof parsed.body === "object" && !Array.isArray(parsed.body))) return parsed;
  return { error: webFailureJson("invalid_payload", 400, { code: "INVALID_TOOL_INPUT", message: "The request body must be a JSON object." }) };
}

export function boundedIntegerParam(
  value: string | null,
  options: { defaultValue: number; min: number; max: number }
): number {
  const hasFiniteBounds = Number.isFinite(options.min) && Number.isFinite(options.max);
  const lo = hasFiniteBounds ? Math.min(options.min, options.max) : options.min;
  const hi = hasFiniteBounds ? Math.max(options.min, options.max) : options.max;
  const fallback = hasFiniteBounds && Number.isFinite(options.defaultValue)
    ? Math.max(lo, Math.min(hi, Math.trunc(options.defaultValue)))
    : options.defaultValue;
  if (value === null) return fallback;
  const trimmed = value.trim();
  if (!/^-?\d+$/.test(trimmed)) return fallback;
  const parsed = Number(trimmed);
  if (!hasFiniteBounds) return fallback;
  if (!Number.isSafeInteger(parsed)) return parsed < 0 ? lo : hi;
  return Math.max(lo, Math.min(hi, parsed));
}

// The event cursor every timeline and snapshot route shares. Same rule as the stdio tool
// (`z.number().int().nonnegative()`) and the tunnel: the cursor is a nonnegative integer or it is
// absent. Number() would read "" as 0, "0x10" as 16 and "1e3" as 1000, and pass negatives and
// fractions through, so the value is matched as plain decimal digits and must still be exactly
// representable. The refusal is fixed text: it never repeats the value it refused.
export function sinceSequenceParam(raw: string | null): { value: number | undefined } | { error: string } {
  if (raw === null) return { value: undefined };
  const value = /^[0-9]+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value)) return { error: "sinceSequence must be a nonnegative integer." };
  return { value };
}
