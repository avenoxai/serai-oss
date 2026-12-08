import { createRequire } from "node:module";
import { knobNumber } from "./tuning/index.js";

export type TokenizerSourceKind = "prose" | "markdown" | "code" | "mixed";

export const TOKENIZER_NAME = "o200k_base";
export const TOKENIZER_LIBRARY = "gpt-tokenizer";
export const TOKENIZER_LIBRARY_VERSION = "3.4.0";
export const FALLBACK_TOKENIZER_LIBRARY = "js-tiktoken/lite";
export const TOKENIZER_FAST_ESTIMATE_ENV = "SERAI_TOKENIZER_FAST_ESTIMATE";
export const EMISSION_TOKEN_UNIT = "R";
export const EMISSION_TOKEN_ESTIMATOR = "serai-word-char-heuristic-v1";
export const TOKENIZER_ENCODING_MODULE = `${TOKENIZER_LIBRARY}/encoding/${TOKENIZER_NAME}` as const;

export type EmissionTokenExactness = "exact" | "estimated" | "unavailable";
export type EmissionTokenMeasurementReason =
  | "fast_estimate_enabled"
  | "tokenizer_manifest_load_failed"
  | "tokenizer_manifest_invalid"
  | "tokenizer_version_mismatch"
  | "tokenizer_encoding_load_failed"
  | "tokenizer_measurement_failed";

interface EmissionTokenMeasurementBase {
  schemaVersion: 1;
  unit: typeof EMISSION_TOKEN_UNIT;
  encoding: typeof TOKENIZER_NAME;
  tokenizerEncodingModule: typeof TOKENIZER_ENCODING_MODULE;
  tokenizerLibrary: typeof TOKENIZER_LIBRARY;
  /** The installed implementation version observed at runtime, or null when its manifest cannot load. */
  tokenizerLibraryVersion: string | null;
  /** The implementation version this exact-R contract accepts. */
  requiredTokenizerLibraryVersion: typeof TOKENIZER_LIBRARY_VERSION;
  /** UTF-8 bytes are the independent B measurement and are never converted into R. */
  utf8Bytes: number;
  /** This primitive measures emitted text only. Safety/admission reserve is a separate calculation. */
  admissionReserveTokens: null;
  /** Non-null only when the local non-R heuristic produced an estimate. */
  estimator: typeof EMISSION_TOKEN_ESTIMATOR | null;
}

export interface ExactEmissionTokenMeasurement extends EmissionTokenMeasurementBase {
  exactness: "exact";
  rawTokenCount: number;
  estimatedTokenCount: null;
  fallbackLibrary: null;
  reason: null;
}

export interface EstimatedEmissionTokenMeasurement extends EmissionTokenMeasurementBase {
  exactness: "estimated";
  rawTokenCount: null;
  estimatedTokenCount: number;
  fallbackLibrary: null;
  reason: "fast_estimate_enabled";
}

export interface UnavailableEmissionTokenMeasurement extends EmissionTokenMeasurementBase {
  exactness: "unavailable";
  rawTokenCount: null;
  estimatedTokenCount: null;
  fallbackLibrary: null;
  reason:
    | "tokenizer_manifest_load_failed"
    | "tokenizer_manifest_invalid"
    | "tokenizer_version_mismatch"
    | "tokenizer_encoding_load_failed"
    | "tokenizer_measurement_failed";
}

export type EmissionTokenMeasurement =
  | ExactEmissionTokenMeasurement
  | EstimatedEmissionTokenMeasurement
  | UnavailableEmissionTokenMeasurement;

export class ExactEmissionTokenizerUnavailableError extends Error {
  readonly measurement: EstimatedEmissionTokenMeasurement | UnavailableEmissionTokenMeasurement;

  constructor(measurement: EstimatedEmissionTokenMeasurement | UnavailableEmissionTokenMeasurement) {
    super(`Exact ${EMISSION_TOKEN_UNIT} measurement unavailable: ${measurement.reason}`);
    this.name = "ExactEmissionTokenizerUnavailableError";
    this.measurement = measurement;
  }
}

interface O200kTokenizer {
  countTokens(text: string, options?: { disallowedSpecial?: Set<string> }): number;
  encode(text: string): number[];
  decode(tokens: number[]): string;
}

const exactTokenizerRequire = createRequire(import.meta.url);
type ExactTokenizerState =
  | { status: "uninitialized" }
  | { status: "available"; tokenizer: O200kTokenizer }
  // A failed load is remembered until `retryAt` (one second), not for the process: a long-lived
  // host recovers from a transient load failure without reloading the module on every call.
  | { status: "unavailable"; retryAt: number };

let exactTokenizerState: ExactTokenizerState = { status: "uninitialized" };
let exactTokenizerLibraryVersion: string | undefined;
const literalTextEncodeOptions = { disallowedSpecial: new Set<string>() };

export const sourceTokenMultipliers: Record<TokenizerSourceKind, number> = {
  prose: knobNumber("tokenizer.proseSourceMultiplier"),
  markdown: knobNumber("tokenizer.markdownSourceMultiplier"),
  code: knobNumber("tokenizer.codeSourceMultiplier"),
  mixed: knobNumber("tokenizer.mixedSourceMultiplier")
};

export interface CountTokensInput {
  text: string;
  sourceKind?: TokenizerSourceKind;
}

export interface TokenCountResult {
  count: number;
  rawCount: number;
  multiplier: number;
  tokenizerName: string;
  tokenizerLibrary: string;
  tokenizerLibraryVersion: string;
  fallbackLibrary?: string;
}

function assertTokenizerText(text: string): void {
  if (typeof text !== "string") throw new TypeError("Tokenizer text must be a string");
}

function effectiveSourceMultiplier(sourceKind?: TokenizerSourceKind): number {
  const multiplier = sourceTokenMultipliers[sourceKind ?? "prose"];
  return Number.isFinite(multiplier) && multiplier > 0 ? multiplier : 1;
}

function estimateFallbackTokens(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.ceil(Math.max(words, text.length / knobNumber("tokenizer.fallbackCharsPerToken"))));
}

function useFastEstimate(): boolean {
  return process.env[TOKENIZER_FAST_ESTIMATE_ENV] === "1";
}

function loadExactTokenizer(): O200kTokenizer | undefined {
  if (exactTokenizerState.status === "available") return exactTokenizerState.tokenizer;
  if (exactTokenizerState.status === "unavailable" && Date.now() < exactTokenizerState.retryAt) return undefined;
  try {
    const candidate = exactTokenizerRequire(TOKENIZER_ENCODING_MODULE) as Partial<O200kTokenizer>;
    if (typeof candidate.countTokens !== "function") {
      exactTokenizerState = { status: "unavailable", retryAt: Date.now() + 1_000 };
      return undefined;
    }
    const tokenizer = candidate as O200kTokenizer;
    exactTokenizerState = { status: "available", tokenizer };
    return tokenizer;
  } catch {
    exactTokenizerState = { status: "unavailable", retryAt: Date.now() + 1_000 };
    return undefined;
  }
}

type TokenizerVersionResolution =
  | { ok: true; version: string }
  | { ok: false; reason: "tokenizer_manifest_load_failed" | "tokenizer_manifest_invalid" };

function resolveExactTokenizerLibraryVersion(): TokenizerVersionResolution {
  if (exactTokenizerLibraryVersion) return { ok: true, version: exactTokenizerLibraryVersion };
  let manifest: { version?: unknown };
  try {
    manifest = exactTokenizerRequire(`${TOKENIZER_LIBRARY}/package.json`) as { version?: unknown };
  } catch {
    return { ok: false, reason: "tokenizer_manifest_load_failed" };
  }
  if (typeof manifest.version !== "string" || manifest.version.length === 0) {
    return { ok: false, reason: "tokenizer_manifest_invalid" };
  }
  exactTokenizerLibraryVersion = manifest.version;
  return { ok: true, version: exactTokenizerLibraryVersion };
}

function emissionMeasurementBase(text: string, tokenizerLibraryVersion: string | null): EmissionTokenMeasurementBase {
  return {
    schemaVersion: 1,
    unit: EMISSION_TOKEN_UNIT,
    encoding: TOKENIZER_NAME,
    tokenizerEncodingModule: TOKENIZER_ENCODING_MODULE,
    tokenizerLibrary: TOKENIZER_LIBRARY,
    tokenizerLibraryVersion,
    requiredTokenizerLibraryVersion: TOKENIZER_LIBRARY_VERSION,
    utf8Bytes: Buffer.byteLength(text, "utf8"),
    admissionReserveTokens: null,
    estimator: null
  };
}

/**
 * Measure final model-visible text in the canonical emission unit R.
 *
 * `rawTokenCount` is populated only when the pinned o200k_base implementation ran exactly.
 * Fast-estimate mode exposes its result only as `estimatedTokenCount`, while manifest, version,
 * encoding-module, or measurement failures produce a specific unavailable diagnostic. Neither
 * state can be mistaken for exact R, and source-kind admission multipliers stay outside this primitive.
 */
export function measureEmissionTokens(text: string): EmissionTokenMeasurement {
  assertTokenizerText(text);
  if (useFastEstimate()) {
    return {
      ...emissionMeasurementBase(text, null),
      exactness: "estimated",
      rawTokenCount: null,
      estimatedTokenCount: estimateFallbackTokens(text),
      fallbackLibrary: null,
      estimator: EMISSION_TOKEN_ESTIMATOR,
      reason: "fast_estimate_enabled"
    };
  }

  const versionResolution = resolveExactTokenizerLibraryVersion();
  if (!versionResolution.ok) {
    return {
      ...emissionMeasurementBase(text, null),
      exactness: "unavailable",
      rawTokenCount: null,
      estimatedTokenCount: null,
      fallbackLibrary: null,
      reason: versionResolution.reason
    };
  }

  const base = emissionMeasurementBase(text, versionResolution.version);
  if (versionResolution.version !== TOKENIZER_LIBRARY_VERSION) {
    return {
      ...base,
      exactness: "unavailable",
      rawTokenCount: null,
      estimatedTokenCount: null,
      fallbackLibrary: null,
      reason: "tokenizer_version_mismatch"
    };
  }

  const tokenizer = loadExactTokenizer();
  if (!tokenizer) {
    return {
      ...base,
      exactness: "unavailable",
      rawTokenCount: null,
      estimatedTokenCount: null,
      fallbackLibrary: null,
      reason: "tokenizer_encoding_load_failed"
    };
  }

  try {
    const rawTokenCount = tokenizer.countTokens(text, literalTextEncodeOptions);
    if (!Number.isSafeInteger(rawTokenCount) || rawTokenCount < 0) {
      throw new Error("Tokenizer returned an invalid raw token count");
    }
    return {
      ...base,
      exactness: "exact",
      // Final emissions are untrusted literal text. Delimiter-looking substrings must never be
      // interpreted as tokenizer control tokens or rejected by the library's default policy.
      rawTokenCount,
      estimatedTokenCount: null,
      fallbackLibrary: null,
      reason: null
    };
  } catch {
    return {
      ...base,
      exactness: "unavailable",
      rawTokenCount: null,
      estimatedTokenCount: null,
      fallbackLibrary: null,
      reason: "tokenizer_measurement_failed"
    };
  }
}

/** Fail-closed exact-R primitive for finalizers and certification gates. */
export function measureExactEmissionTokens(text: string): ExactEmissionTokenMeasurement {
  const measurement = measureEmissionTokens(text);
  if (measurement.exactness !== "exact") {
    throw new ExactEmissionTokenizerUnavailableError(measurement);
  }
  return measurement;
}

function splitTextByFallbackWindow(text: string, rawWindow: number): string[] {
  const charWindow = Math.max(1, rawWindow * knobNumber("tokenizer.fallbackCharsPerToken"));
  const pieces: string[] = [];
  for (let i = 0; i < text.length; i += charWindow) pieces.push(text.slice(i, i + charWindow));
  return pieces.length ? pieces : [text];
}

export function countModelTokens(input: CountTokensInput): TokenCountResult {
  assertTokenizerText(input.text);
  const multiplier = effectiveSourceMultiplier(input.sourceKind);
  let rawCount: number;
  let fallbackLibrary: string | undefined;

  if (useFastEstimate()) {
    rawCount = estimateFallbackTokens(input.text);
    fallbackLibrary = FALLBACK_TOKENIZER_LIBRARY;
  } else {
    const tokenizer = loadExactTokenizer();
    if (!tokenizer) {
      rawCount = estimateFallbackTokens(input.text);
      fallbackLibrary = FALLBACK_TOKENIZER_LIBRARY;
    } else {
      try {
        rawCount = tokenizer.countTokens(input.text);
      } catch {
        rawCount = estimateFallbackTokens(input.text);
        fallbackLibrary = FALLBACK_TOKENIZER_LIBRARY;
      }
    }
  }

  return {
    count: Math.max(1, Math.ceil(rawCount * multiplier)),
    rawCount,
    multiplier,
    tokenizerName: TOKENIZER_NAME,
    tokenizerLibrary: TOKENIZER_LIBRARY,
    tokenizerLibraryVersion: TOKENIZER_LIBRARY_VERSION,
    fallbackLibrary
  };
}

export function countTokens(text: string, sourceKind?: TokenizerSourceKind): number {
  return countModelTokens({ text, sourceKind }).count;
}

// Only used when decoding moved a partial UTF-8 character across a token-window boundary.
// Search scalar boundaries rather than UTF-16 offsets, and re-count the emitted prefix itself.
// Token counts need not be monotone: the search only promises a fitting prefix, not the longest.
function fittingDecodedPrefix(text: string, rawWindow: number, tokenizer: O200kTokenizer): [string, string] {
  const scalars = Array.from(text);
  let low = 1;
  let high = scalars.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (tokenizer.countTokens(scalars.slice(0, middle).join("")) <= rawWindow) low = middle;
    else high = middle - 1;
  }
  // A single scalar is indivisible, even when a caller supplies less than its token cost.
  return [scalars.slice(0, low).join(""), scalars.slice(low).join("")];
}

/**
 * Split text so each piece stays within `maxTokens` MODEL tokens (i.e. after the
 * source multiplier), except an indivisible scalar whose own cost exceeds the budget.
 * A one-raw-token window may therefore emit multiple model tokens (for example, the
 * two-scalar whitespace text `"\\t\\n"` at a prose budget of one).
 * Encodes once and slices token-id windows. Re-count decoded windows because a UTF-8
 * character can straddle tokens and finish in the next window; repair only overflowing
 * windows with bounded scalar-prefix searches, carrying their tail into the next window.
 * Falls back to bounded character windows if encoding throws.
 */
export function splitTextByTokenWindow(text: string, maxTokens: number, sourceKind?: TokenizerSourceKind): string[] {
  assertTokenizerText(text);
  const multiplier = effectiveSourceMultiplier(sourceKind);
  // model tokens = ceil(raw * multiplier) <= maxTokens  =>  raw <= maxTokens / multiplier
  const rawWindow = Math.max(1, Number.isFinite(maxTokens) ? Math.floor(maxTokens / multiplier) : 0);
  if (useFastEstimate()) return splitTextByFallbackWindow(text, rawWindow);
  const tokenizer = loadExactTokenizer();
  if (!tokenizer) return splitTextByFallbackWindow(text, rawWindow);
  let ids: number[];
  try {
    ids = tokenizer.encode(text);
  } catch {
    return splitTextByFallbackWindow(text, rawWindow);
  }
  if (ids.length <= rawWindow) return [text];
  const pieces: string[] = [];
  let carry = "";
  for (let i = 0; i < ids.length; i += rawWindow) {
    let piece = carry + tokenizer.decode(ids.slice(i, i + rawWindow));
    carry = "";
    if (!piece) continue;
    if (tokenizer.countTokens(piece) <= rawWindow) {
      pieces.push(piece);
      continue;
    }
    while (piece && tokenizer.countTokens(piece) > rawWindow) {
      const [prefix, rest] = fittingDecodedPrefix(piece, rawWindow, tokenizer);
      pieces.push(prefix);
      piece = rest;
    }
    carry = piece;
  }
  if (carry) pieces.push(carry);
  return pieces;
}
