// Passive shared redaction: importing a run helper must not load war-room or sharing orchestration.
import { DIAGNOSTICS_TEXT_MAX_LENGTH, redactDiagnosticsText, redactDiagnosticsTextWithCap } from "./diagnostics-redaction.js";

// ---------------------------------------------------------------------------
// Safe-envelope construction. The broadcast event must never carry raw input,
// output, secrets, or credentials — only ids, labels, risk, status, summary.
// ---------------------------------------------------------------------------

// Keys are normalized (lowercased, separators stripped) before matching, so this
// single canonical form covers tool_input / toolInput / tool-input, access_token /
// accessToken, api_key / apiKey, and similar casing/separator variants.
const rawPayloadKeys = new Set([
  "input",
  "toolinput",
  "rawinput",
  "output",
  "tooloutput",
  "rawoutput",
  "raw",
  "rawpayload",
  "payload",
  "arguments",
  "args",
  "body",
  "content",
  "secret",
  "secrets",
  "credential",
  "credentials",
  "token",
  "apikey",
  "apitoken",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "sessiontoken",
  "bearer",
  "password",
  "passwd",
  "pwd",
  "passphrase",
  "authorization",
  "auth",
  "header",
  "headers",
  "cookie",
  "cookies",
  "setcookie",
  "privatekey",
  "secretkey",
  "signingkey",
  "clientsecret"
]);
const RAW_SERIALIZED_PAYLOAD_MIN_LENGTH = 120;
const RAW_SERIALIZED_PAYLOAD_KEY_PATTERN = /"(?:authorization|body|cookie|headers?|input|output|password|raw|secret|safeOutput|token)"\s*:/i;

// Canonicalize a key so casing and separators (-, _, spaces) cannot smuggle a
// sensitive field past the denylist: "Access-Token" / "access_token" -> "accesstoken".
function normalizeEnvelopeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function looksLikeRawSerializedPayload(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < RAW_SERIALIZED_PAYLOAD_MIN_LENGTH) return false;
  const isSerializedContainer =
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"));
  return isSerializedContainer || RAW_SERIALIZED_PAYLOAD_KEY_PATTERN.test(trimmed);
}

// G193: SURGICAL, not all-or-nothing. The broadcast envelope used to lose an entire
// human-authored line (a delegate's progress note, a run title) the moment one token inside it
// matched a secret shape — while the same note's durable copy, scrubbed by the embedding
// redactor, kept its full text. redactDiagnosticsText replaces only the matched span and still
// collapses the whole string if any secret shape survives that replacement, so nothing a
// detector recognizes can leave here either way.
export function sanitizeWarRoomText(value: string): string {
  // Defensive floor kept from the previous redactDiagnosticsValue call: a caller that hands this
  // a non-string (an untyped envelope field) gets a marker, never a crash.
  if (typeof value !== "string") return "[redacted]";
  if (looksLikeRawSerializedPayload(value)) return "[redacted:structured-payload]";
  return redactDiagnosticsText(value);
}

/** One string the envelope size cap cut. Names the path and lengths, never the content. */
export interface SafeEnvelopeTruncatedField {
  path: string;
  /** `string.length` (UTF-16 code units) of the value the caller supplied. */
  originalLength: number;
  /** Units of the redacted text kept before the inline `...[truncated]` suffix. */
  keptLength: number;
}

// Recurse through every value shape — plain objects AND arrays at any nesting depth,
// including arrays nested directly inside arrays — so a raw/sensitive key can never
// survive inside a structure the broadcast envelope carries.
function sanitizeEnvelopeValue(value: unknown, path: string, redacted: string[], truncated: SafeEnvelopeTruncatedField[]): unknown {
  if (Array.isArray(value)) return value.map((item, index) => sanitizeEnvelopeValue(item, `${path}[${index}]`, redacted, truncated));
  if (isPlainObject(value)) return stripEnvelopeKeys(value, path, redacted, truncated);
  if (typeof value === "string") {
    // Same output as sanitizeWarRoomText; the cap decision is observed instead of re-derived
    // from the suffix, so caller text that happens to end in `...[truncated]` is not flagged.
    if (looksLikeRawSerializedPayload(value)) return "[redacted:structured-payload]";
    const capped = redactDiagnosticsTextWithCap(value);
    if (capped.truncated && truncated.length < MAX_TRUNCATED_FIELDS) {
      truncated.push({ path, originalLength: value.length, keptLength: DIAGNOSTICS_TEXT_MAX_LENGTH });
    }
    return capped.text;
  }
  return value;
}

function stripEnvelopeKeys(payload: Record<string, unknown>, path: string, redacted: string[], truncated: SafeEnvelopeTruncatedField[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    const keyPath = path ? `${path}.${key}` : key;
    // Reserved sanitizer output: caller-supplied marker content has no trusted provenance
    // and may itself contain the raw value that a neighbouring field asks us to strip.
    if (key === SAFE_ENVELOPE_REDACTED_KEYS_FIELD) continue;
    if (rawPayloadKeys.has(normalizeEnvelopeKey(key))) {
      redacted.push(keyPath);
      continue;
    }
    // Cuts inside a caller-supplied top-level marker are not recorded: that key is dropped when
    // marking is on, and long strings there must not use up the bounded marker's entries.
    const cuts = !path && key === SAFE_ENVELOPE_TRUNCATED_FIELDS_FIELD ? [] : truncated;
    out[key] = sanitizeEnvelopeValue(value, keyPath, redacted, cuts);
  }
  return out;
}

/** Property that carries the stripped key paths when `markRedactions` is on. */
export const SAFE_ENVELOPE_REDACTED_KEYS_FIELD = "redactedKeys";

/**
 * Property that carries the cut string paths when `markTruncations` is on (Orvant
 * collaboration.py:44-53, :379-381: a caller had to pre-measure every string because the cap
 * was only visible as an inline suffix).
 */
export const SAFE_ENVELOPE_TRUNCATED_FIELDS_FIELD = "truncatedFields";
const MAX_TRUNCATED_FIELDS = 100;

export interface BuildSafeEnvelopeOptions {
  /**
   * Record every stripped key path on the returned top-level envelope under
   * `redactedKeys`. Opt-in: most envelopes (metadata, params, schedule rows)
   * are compared verbatim by callers and must keep their exact shape. Turn it
   * on where a caller supplies a payload it believes is stored verbatim — a
   * lane's task-complete `safeResult` — so a dropped `output`/`body` leaves a
   * visible marker instead of a silently shorter object (G226).
   */
  markRedactions?: boolean;
  /**
   * Record every string the size cap cut on the returned top-level envelope under
   * `truncatedFields` ({ path, originalLength, keptLength }; first 100). Opt-in for the same
   * reason as `markRedactions`. When on, a caller-supplied top-level `truncatedFields` is
   * dropped: marker content has no trusted provenance. Redaction itself is unchanged.
   */
  markTruncations?: boolean;
}

// Deep-strip any key that could carry raw or sensitive content. Defensive: the
// curated safe payload should already be safe, but a stray raw/auth key must never
// leak into the broadcast envelope.
export function buildSafeEnvelope(
  payload: Record<string, unknown> | undefined,
  options?: BuildSafeEnvelopeOptions
): Record<string, unknown> {
  if (!payload) return {};
  const redacted: string[] = [];
  const truncated: SafeEnvelopeTruncatedField[] = [];
  const out = stripEnvelopeKeys(payload, "", redacted, truncated);
  if (options?.markRedactions && redacted.length > 0) {
    out[SAFE_ENVELOPE_REDACTED_KEYS_FIELD] = [...new Set(redacted)];
  }
  if (options?.markTruncations) {
    delete out[SAFE_ENVELOPE_TRUNCATED_FIELDS_FIELD];
    if (truncated.length > 0) out[SAFE_ENVELOPE_TRUNCATED_FIELDS_FIELD] = truncated;
  }
  return out;
}

/**
 * Read model for a stored safe envelope: was any string cut by the size cap, and which. Only a
 * well-formed marker is trusted; an envelope written without `markTruncations` reads as
 * `{ truncated: false }`, which means "no marker", not "verified whole".
 */
export function readSafeEnvelopeTruncation(
  envelope: Record<string, unknown> | undefined
): { truncated: boolean; fields: SafeEnvelopeTruncatedField[] } {
  const raw = envelope?.[SAFE_ENVELOPE_TRUNCATED_FIELDS_FIELD];
  const fields = Array.isArray(raw)
    ? raw.filter((entry): entry is SafeEnvelopeTruncatedField =>
      isPlainObject(entry) && typeof entry.path === "string" &&
      Number.isSafeInteger(entry.originalLength) && Number.isSafeInteger(entry.keptLength))
      .map((entry) => ({ path: entry.path, originalLength: entry.originalLength, keptLength: entry.keptLength }))
    : [];
  return { truncated: fields.length > 0, fields };
}
