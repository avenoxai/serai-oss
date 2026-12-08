import { detectSecretSpans } from "./secret-patterns.js";

const NORMALIZED_SECRET_KEYS = new Set([
  "accesstoken",
  "apikey",
  "apitoken",
  "appsecret",
  "auth",
  "authorization",
  "authtoken",
  "bearer",
  "bearertoken",
  "clientsecret",
  "cookie",
  "credential",
  "credentialref",
  "credentialrefs",
  "credentials",
  "idtoken",
  "oauth",
  "oauthtoken",
  "password",
  "passwd",
  "passphrase",
  "privatekey",
  "pwd",
  "refreshtoken",
  "servicerolekey",
  "secret",
  "secretkey",
  "sessiontoken",
  "signingkey",
  "signingsecret",
  "token",
  "webhooksecret"
]);
const NORMALIZED_TOKEN_COUNTER_KEYS = new Set([
  "bodytokens",
  "cachedinputtokens",
  "cachedtokens",
  "completiontokens",
  "inputtokens",
  "outputtokens",
  "prompttokens",
  "tokens",
  "tokensin",
  "tokensout",
  "tokencount",
  "totaltokens"
]);
const NORMALIZED_SAFE_TOKEN_METADATA_KEYS = new Set(["tokentype"]);

const MAX_STRING_LENGTH = 800;
const MAX_ARRAY_ITEMS = 80;
// A crash guard, not a payload-size control: every recursive walker below spends call stack per
// nesting level and overflows somewhere past a thousand levels, which `JSON.parse` accepts without
// complaint. Containers at this depth are replaced, so a walk never recurses deeper; the bound sits
// far above any nesting a real tool result or schema carries and far below the overflow.
const MAX_STRUCTURED_DEPTH = 256;
const URI_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>(){}]+/gi;
// What a terminal or a renderer does not show: ANSI escape sequences (CSI, the OSC/DCS/APC/PM/SOS
// control strings with their payload, and the remaining two-byte and charset escapes), C0/C1 control
// characters other than tab and the line breaks, Unicode format characters (zero-width
// space/joiners, word joiner, soft hyphen, BOM, bidi controls) and the other default-ignorable code
// points (variation selectors, combining grapheme joiner, filler characters). A secret interleaved
// with them still reads, and pastes, as the secret. Used ONLY to build a second view for detection
// (`redactAcrossViews`); never to rewrite text that carries no secret. Alternation order matters:
// the sequence forms come before the bare-escape and bare-control forms that would cut them short.
const INVISIBLE_PATTERN = /\x1B\[[0-?]*[ -/]*[@-~]|\x9B[0-?]*[ -/]*[@-~]|\x1B[\]PX^_][^\x07\x1B]*(?:\x07|\x1B\\)|\x1B[ -/]*[0-~]|[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]|\p{Cf}|\p{Default_Ignorable_Code_Point}/gu;
const ESCAPED_JSON_KEY_VALUE_PATTERN = /\\(["'])([A-Za-z][A-Za-z0-9_.-]{0,64})\\\1([\t ]*[:=][\t ]*)\\(["'])([^\\\r\n]*?)\\\4/gi;
const KEY_VALUE_PATTERN = /(?<![A-Za-z0-9_.-])(["']?)([A-Za-z][A-Za-z0-9_.-]{0,64})\1([\t ]*[:=][\t ]*)("[^"\r\n]*"|'[^'\r\n]*'|(?:Basic|Bearer)[\t ]+[A-Za-z0-9+/=_.-]+|[^\s,;&#{}\[\]]+)/gi;
// A marker some upstream redactor already emitted — anonymous `[redacted]` or the classified
// `[REDACTED:<type>]` form. Re-redacting one only destroys information.
const EXISTING_REDACTION_MARKER = /^\[(?:redacted|REDACTED:[^\]]+)\]$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringContainsSecret(value: string): boolean {
  return detectSecretSpans(value).length > 0;
}

function redactUriCredentials(uri: string): string {
  const schemeEnd = uri.indexOf("://") + 3;
  const authorityEndCandidates = [uri.indexOf("/", schemeEnd), uri.indexOf("?", schemeEnd), uri.indexOf("#", schemeEnd)]
    .filter((index) => index >= 0);
  const authorityEnd = authorityEndCandidates.length > 0 ? Math.min(...authorityEndCandidates) : uri.length;
  const authority = uri.slice(schemeEnd, authorityEnd);
  const userInfoEnd = authority.lastIndexOf("@");
  let redacted = userInfoEnd >= 0
    ? `${uri.slice(0, schemeEnd)}[redacted]@${authority.slice(userInfoEnd + 1)}${uri.slice(authorityEnd)}`
    : uri;

  return redacted.replace(
    /([?&#])([^=&#]+)=([^&#]*)/g,
    (match, separator: string, rawKey: string) => {
      let key = rawKey.replace(/\+/g, " ");
      try {
        key = decodeURIComponent(key);
      } catch {
        // Malformed diagnostic URLs are still safe to inspect using the raw key.
      }
      return isUriSecretKey(key) ? `${separator}${rawKey}=[redacted]` : match;
    }
  );
}

// Which credential class leaked decides the response — "rotate this OpenAI key" versus "audit
// every credential this process can see". So when the value under a secret-shaped key matches a
// known named shape, emit that classification; fall back to the anonymous marker only for shapes
// we cannot name. This also makes ordering irrelevant: a caller that already ran the named
// redactor gets its marker preserved rather than flattened back to `[redacted]`.
function namedSecretMarker(value: string): string | undefined {
  const unquoted = /^(["']).*\1$/.test(value) ? value.slice(1, -1) : value;
  const span = detectSecretSpans(unquoted)[0];
  return span ? `[REDACTED:${span.type}]` : undefined;
}

function redactKeyValueSecrets(value: string, includeVaultReferences = true): string {
  const withSafeEscapedJson = value.replace(
    ESCAPED_JSON_KEY_VALUE_PATTERN,
    (match, keyQuote: string, key: string, separator: string, valueQuote: string, rawValue: string) => {
      if (!isSecretKey(key)) return match;
      if (isSchemaTypeDeclaration(rawValue)) return match;
      if (!includeVaultReferences && isSafeVaultReference(rawValue)) return match;
      const marker = namedSecretMarker(rawValue) ?? "[redacted]";
      return `\\${keyQuote}${key}\\${keyQuote}${separator}\\${valueQuote}${marker}\\${valueQuote}`;
    }
  );
  return withSafeEscapedJson.replace(KEY_VALUE_PATTERN, (match, keyQuote: string, key: string, separator: string, rawValue: string) => {
    if (!isSecretKey(key)) return match;
    if (EXISTING_REDACTION_MARKER.test(rawValue)) return match;
    const unquotedValue = rawValue[0] === rawValue.at(-1) && (rawValue[0] === '"' || rawValue[0] === "'")
      ? rawValue.slice(1, -1)
      : rawValue;
    if (isSchemaTypeDeclaration(unquotedValue)) return match;
    if (!includeVaultReferences && isSafeVaultReference(unquotedValue)) return match;
    const marker = namedSecretMarker(rawValue) ?? "[redacted]";
    const valueQuote = rawValue[0] === rawValue.at(-1) && (rawValue[0] === '"' || rawValue[0] === "'")
      ? rawValue[0]
      : undefined;
    const safeValue = keyQuote && valueQuote ? `${valueQuote}${marker}${valueQuote}` : marker;
    return `${keyQuote}${key}${keyQuote}${separator}${safeValue}`;
  });
}

function redactCompactTokens(value: string): string {
  return replaceDetectedSpans(value, (type) => type === "jwt" || type === "jwe", () => "[redacted]");
}

function replaceDetectedSpans(
  value: string,
  include: (type: string) => boolean,
  marker: (type: string) => string
): string {
  const spans = detectSecretSpans(value).filter((span) => include(span.type));
  if (spans.length === 0) return value;
  let output = "";
  let cursor = 0;
  for (const span of spans) {
    output += value.slice(cursor, span.start);
    output += marker(span.type);
    cursor = span.end;
  }
  return output + value.slice(cursor);
}

/**
 * Redact `value` as written AND as it reads once invisible characters are dropped, so neither view
 * leaks: a secret split by an escape sequence or a zero-width character is only a secret in the
 * second view, while a boundary those characters provide (`label<ZWSP>auth=…`, a token followed by
 * one) only exists in the first. Removing them before detection would trade one leak for the other.
 *
 * The text as written is returned whenever the second view adds nothing, so prose that merely
 * contains such characters (emoji joiners, coloured output, bidi text) is left byte-identical.
 * When only the second view finds a secret its redaction is returned; when the two views disagree
 * the whole string collapses, the same fallback every redactor here uses for a shape it cannot
 * replace in place.
 */
function redactAcrossViews(value: string, redact: (text: string) => string): string {
  const direct = redact(value);
  const normalized = value.replace(INVISIBLE_PATTERN, "");
  if (normalized === value) return direct;
  const normalizedRedacted = redact(normalized);
  if (normalizedRedacted === normalized) return direct;
  if (direct === value) return normalizedRedacted;
  return direct.replace(INVISIBLE_PATTERN, "") === normalizedRedacted ? direct : "[redacted]";
}

function redactStringAsWritten(value: string): string {
  const withSafeUris = value.replace(URI_PATTERN, redactUriCredentials);
  const withSafeTokens = redactCompactTokens(withSafeUris);
  const withSafePairs = redactKeyValueSecrets(withSafeTokens);
  return stringContainsSecret(withSafePairs) ? "[redacted]" : withSafePairs;
}

function redactString(value: string, maxLength: number = MAX_STRING_LENGTH): string {
  const safe = redactAcrossViews(value, redactStringAsWritten);
  return safe.length > maxLength
    ? `${safe.slice(0, maxLength)}...[truncated]`
    : safe;
}

/**
 * Redact a governed host command's captured output with the SAME secret guarantees as
 * `redactDiagnosticsValue`, minus the diagnostics length cap.
 *
 * `MAX_STRING_LENGTH` is a diagnostics *payload size* control, not a security control. The
 * security invariant is the `[redacted]` collapse on the line above the slice: it evaluates the
 * WHOLE string and, if any known secret shape survives span/pair/URI/token replacement, discards
 * the entire value. Slicing afterwards protects nothing that the collapse did not already catch.
 *
 * Applying the cap to host-command stdout was silently fatal. A validated result is rejected
 * unless it still parses, so every `db-cost-snapshot-v1` page carrying even one row (~1 KB/row,
 * ~25 KB/page) came back as `<800 chars>...[truncated]` and was stamped `invalid_db_cost_result`
 * — an approved, correctly resolved, `exitCode: 0` read that returned nothing.
 *
 * Size stays bounded by two controls that are still in force: `runChild` truncates the child's
 * output at the descriptor's `outputLimitBytes` before this is ever called, and the durable
 * receipt copy is re-redacted through `redactDiagnosticsValue` AND size-checked against
 * `ticket.outputLimitBytes` in `finalizeClaimedHostCommandExecution`. Only the in-process copy
 * handed back to the caller is preserved whole.
 */
export function redactHostCommandOutputValue(value: unknown, parentKey?: string): unknown {
  if (parentKey && isSecretKey(parentKey)) return "[redacted]";
  if (typeof value === "string") return redactString(value, Number.POSITIVE_INFINITY);
  return redactDiagnosticsValue(value, parentKey);
}

/** Replace each known secret SHAPE in place, keeping the surrounding prose. */
/**
 * Span replacement must cover the WHOLE secret, not the part the detector happens to key on.
 * `SECRET_VALUE_PATTERNS` carries a header-only PEM shape because that is enough to DETECT a
 * private key, but replacing only `-----BEGIN … PRIVATE KEY-----` leaves the base64 body and the
 * END footer in the string — and strips the very header the re-check looks for, so the collapse
 * never fires and the key body ships. Replace using the whole-block shape from the named registry
 * wherever one exists, and keep the header-only entry for detection.
 */
function redactSecretSpans(value: string, includeVaultReferences = true): string {
  const markers: string[] = [];
  const protectedValue = value.replace(/\[(?:redacted|REDACTED:[^\]]+)\]/g, (match) => {
    const index = markers.push(match) - 1;
    return `§G04MARKER${index}§`;
  });
  const redacted = replaceDetectedSpans(
    protectedValue,
    (type) => includeVaultReferences || type !== "vault-reference",
    (type) => type === "vault-reference" || type.startsWith("uri-") ? "[redacted]" : `[REDACTED:${type}]`
  );
  return redacted.replace(/§G04MARKER(\d+)§/g, (_match, index: string) => markers[Number(index)] ?? "[redacted]");
}

/**
 * G193: the surgical string redactor. `redactString` collapses the WHOLE string to a bare
 * `[redacted]` the moment any secret shape matches, so a human-authored line (a delegate's
 * progress note, a war-room title) lost all of its prose because one token inside it looked
 * credential-shaped — while the same note stored through the embedding redactor kept its text.
 * This variant replaces only the matched span and then RE-CHECKS: if a known secret shape
 * survives span replacement, it still collapses the whole string. The security invariant
 * ("no detected secret leaves this function") is identical; only non-secret prose is preserved.
 */
function redactTextSpans(value: string, includeVaultReferences: boolean): string {
  return redactAcrossViews(value, (text) => redactTextSpansAsWritten(text, includeVaultReferences));
}

function redactTextSpansAsWritten(value: string, includeVaultReferences: boolean): string {
  const withSafeUris = value.replace(URI_PATTERN, redactUriCredentials);
  const withSafeTokens = redactCompactTokens(withSafeUris);
  const withSafePairs = redactKeyValueSecrets(withSafeTokens, includeVaultReferences);
  const withSafeSpans = redactSecretSpans(withSafePairs, includeVaultReferences);
  if (detectSecretSpans(withSafeSpans).some((span) => includeVaultReferences || span.type !== "vault-reference")) return "[redacted]";
  return withSafeSpans;
}

export function redactAgentVisibleText(value: string): string {
  return redactTextSpans(value, false);
}

export function redactDiagnosticsText(value: string): string {
  return redactDiagnosticsTextWithCap(value).text;
}

/** The diagnostics payload-size cap, in UTF-16 code units (`string.length`). Not a security control. */
export const DIAGNOSTICS_TEXT_MAX_LENGTH = MAX_STRING_LENGTH;

/**
 * `redactDiagnosticsText` plus whether the size cap cut the value. `text` is byte-identical to
 * what `redactDiagnosticsText` returns; `truncated` is true only when THIS call sliced it, so a
 * caller string that merely ends in `...[truncated]` is not reported as cut.
 */
export function redactDiagnosticsTextWithCap(value: string): { text: string; truncated: boolean } {
  const withSafeSpans = redactTextSpans(value, true);
  return withSafeSpans.length > MAX_STRING_LENGTH
    ? { text: `${withSafeSpans.slice(0, MAX_STRING_LENGTH)}...[truncated]`, truncated: true }
    : { text: withSafeSpans, truncated: false };
}

const QUOTED_ABSOLUTE_PATH_PATTERN = /(["'`])(?:\/(?!\/)|[A-Za-z]:[\\/]|\\\\)[^"'`\r\n]+\1/g;
const UNC_ABSOLUTE_PATH_PATTERN = /(?<![A-Za-z0-9\\])\\\\[^\\/\s"'`<>]+\\[^\\/\s"'`<>]+(?:\\[^\\\s"'`<>]+)*/g;
const WINDOWS_DRIVE_ABSOLUTE_PATH_PATTERN = /(?<![A-Za-z0-9])[A-Za-z]:[\\/](?:[^\s"'`<>\\/]+[\\/])*[^\s"'`<>\\/]*/g;
const FILE_URI_ABSOLUTE_PATH_PATTERN = /\bfile:(?:\/\/[^/\s"'`<>]*)?\/(?!\/)(?:[^\s"'`<>/]+(?:\/[^\s"'`<>/]*)*)?/gi;
const POSIX_ABSOLUTE_PATH_PATTERN = /(?<![A-Za-z0-9./\\])\/(?!\/)(?:[^\s"'`<>/]+(?:\/[^\s"'`<>/]*)*)?/g;

/**
 * Replaces absolute filesystem paths (POSIX, Windows drive, UNC, file: URIs, quoted paths with
 * spaces) with `[redacted-path]`. Moved here unchanged from error-envelope.ts so modules on the
 * slim hook import path can reuse it without linking the error-envelope taxonomy.
 */
export function redactAbsolutePaths(value: string): string {
  return value
    .replace(QUOTED_ABSOLUTE_PATH_PATTERN, (_match, quote: string) => `${quote}[redacted-path]${quote}`)
    .replace(UNC_ABSOLUTE_PATH_PATTERN, "[redacted-path]")
    .replace(WINDOWS_DRIVE_ABSOLUTE_PATH_PATTERN, "[redacted-path]")
    .replace(FILE_URI_ABSOLUTE_PATH_PATTERN, "[redacted-path]")
    .replace(POSIX_ABSOLUTE_PATH_PATTERN, "[redacted-path]");
}

/** Cap for thrown text that is folded into a blocked reason or a receipt (`redactThrownText`). */
export const THROWN_TEXT_MAX_LENGTH = 300;
export const THROWN_TEXT_FALLBACK = "no error detail available";

/**
 * The text of a caught value, made safe to RETURN to a caller and to STORE in a receipt: secret
 * spans replaced by the diagnostics redactor, absolute paths replaced, whitespace collapsed and
 * the result capped. Used where a fail-closed gate appends "what was thrown" to a fixed, typed
 * sentence prefix (policy-engine failure, destructive-checkpoint failure). It only rewrites text:
 * the caller's decision is never derived from it.
 */
export function redactThrownText(error: unknown, maxLength: number = THROWN_TEXT_MAX_LENGTH): string {
  // Runs inside fail-closed catch blocks, so it must not throw itself: a hostile `message` getter
  // or a value that cannot be stringified yields the fixed fallback.
  try {
    let raw: unknown;
    if (typeof error === "string") raw = error;
    else if (typeof error === "object" && error !== null) raw = (error as { message?: unknown }).message;
    else if (error !== undefined && error !== null) raw = String(error);
    if (typeof raw !== "string") return THROWN_TEXT_FALLBACK;
    const safe = redactAbsolutePaths(redactDiagnosticsText(raw)).replace(/\s+/g, " ").trim() || THROWN_TEXT_FALLBACK;
    return safe.length <= maxLength ? safe : `${safe.slice(0, maxLength - 3)}...`;
  } catch {
    return THROWN_TEXT_FALLBACK;
  }
}

function normalizeSecretKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isSecretKey(key: string): boolean {
  const normalized = normalizeSecretKey(key);
  if (NORMALIZED_TOKEN_COUNTER_KEYS.has(normalized)) return false;
  if (NORMALIZED_SAFE_TOKEN_METADATA_KEYS.has(normalized)) return false;
  if (NORMALIZED_SECRET_KEYS.has(normalized)) return true;
  return normalized.endsWith("token") ||
    normalized.endsWith("kek") ||
    normalized.endsWith("dek") ||
    normalized.endsWith("wrappingkey") ||
    normalized.endsWith("masterkey") ||
    normalized.endsWith("servicerolekey") ||
    normalized.endsWith("apikey") ||
    normalized.endsWith("accesskey") ||
    normalized.endsWith("password") ||
    normalized.endsWith("secret") ||
    normalized.endsWith("privatekey") ||
    normalized.endsWith("secretaccesskey");
}

function isUriSecretKey(key: string): boolean {
  const normalized = normalizeSecretKey(key);
  return normalized === "sig" || normalized.endsWith("signature") || isSecretKey(key);
}

function safeEnumerableEntries(value: object): Array<[string, unknown]> | undefined {
  const entries: Array<[string, unknown]> = [];
  try {
    for (const key of Reflect.ownKeys(value)) {
      try {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !descriptor.enumerable) continue;
        if (typeof key !== "string") return undefined;
        if (!("value" in descriptor)) return undefined;
        entries.push([key, descriptor.value]);
      } catch {
        return undefined;
      }
    }
  } catch {
    return undefined;
  }
  return entries;
}

function isSchemaTypeDeclaration(value: unknown): boolean {
  return typeof value === "string" && (
    /^(?:string|number|boolean|object)(?:\|null)?\??$/.test(value)
    || /^Record<[^>]+>\??$/.test(value)
    || /^[A-Z][A-Za-z0-9]*(?:\[\]|\|null|\?)$/.test(value)
  );
}

function isSafeVaultReference(value: unknown): boolean {
  return typeof value === "string" && /^vault:\/\/[A-Za-z0-9._~:/-]+$/.test(value);
}

function redactStructuredValue(
  value: unknown,
  parentKey: string | undefined,
  seen: WeakSet<object>,
  redactText: (text: string) => string,
  maxArrayItems?: number,
  depth = 0,
  redactKey?: (key: string) => string
): unknown {
  if (parentKey && isSecretKey(parentKey) && !isSchemaTypeDeclaration(value) && !isSafeVaultReference(value)) return "[redacted]";
  if (typeof value === "string") return redactText(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null || value === undefined) return value;
  if (typeof value !== "object" || (!Array.isArray(value) && !isPlainObject(value))) return "[unserializable]";
  if (seen.has(value) || depth >= MAX_STRUCTURED_DEPTH) return "[unserializable]";
  seen.add(value);
  const entries = safeEnumerableEntries(value);
  if (!entries) {
    seen.delete(value);
    return "[unserializable]";
  }
  if (Array.isArray(value) && entries.length !== value.length) {
    seen.delete(value);
    return "[unserializable]";
  }
  // Diagnostic map keys can themselves contain credential-bearing URLs or tokens.
  // Keep the original key for value classification, and never silently overwrite
  // entries if two different labels become the same redacted label.
  const safeKeys = !Array.isArray(value) && redactKey ? entries.map(([key]) => redactKey(key)) : undefined;
  if (safeKeys && new Set(safeKeys).size !== safeKeys.length) {
    seen.delete(value);
    return "[unserializable]";
  }
  const originalArrayLength = Array.isArray(value) ? value.length : undefined;
  const redacted = Array.isArray(value)
    ? entries
        .sort(([left], [right]) => Number(left) - Number(right))
        .slice(0, maxArrayItems)
        .map(([, item]) => redactStructuredValue(item, undefined, seen, redactText, maxArrayItems, depth + 1, redactKey))
    : Object.fromEntries(entries.map(([key, item], index) => [
        safeKeys?.[index] ?? key,
        redactStructuredValue(item, key, seen, redactText, maxArrayItems, depth + 1, redactKey)
      ]));
  if (Array.isArray(redacted) && maxArrayItems !== undefined && originalArrayLength !== undefined && originalArrayLength > maxArrayItems) {
    redacted.push({ truncated: true, omitted: originalArrayLength - maxArrayItems });
  }
  seen.delete(value);
  return redacted;
}

export function redactSecretValue(value: unknown, parentKey?: string): unknown {
  return redactStructuredValue(value, parentKey, new WeakSet<object>(), (text) =>
    redactAgentVisibleText(text) === text ? text : "[redacted]"
  );
}

export function redactAgentVisibleValue(value: unknown, parentKey?: string): unknown {
  return redactStructuredValue(value, parentKey, new WeakSet<object>(), redactAgentVisibleText);
}

const JSON_SCHEMA_PROPERTY_MAP_KEYS = new Set([
  "$defs",
  "definitions",
  "dependentSchemas",
  "patternProperties",
  "properties"
]);
const JSON_SCHEMA_CHILD_KEYS = new Set([
  "additionalItems",
  "additionalProperties",
  "contentSchema",
  "contains",
  "else",
  "if",
  "items",
  "not",
  "propertyNames",
  "then",
  "unevaluatedItems",
  "unevaluatedProperties"
]);
const JSON_SCHEMA_CHILD_ARRAY_KEYS = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
const JSON_SCHEMA_INSTANCE_VALUE_KEYS = new Set(["const", "default", "enum", "examples"]);

function copyJsonSchemaPropertyNameArray(value: unknown, seen: WeakSet<object>): unknown {
  if (!Array.isArray(value) || seen.has(value)) return "[unserializable]";
  seen.add(value);
  const entries = safeEnumerableEntries(value);
  if (!entries || entries.length !== value.length || entries.some(([, item]) => typeof item !== "string")) {
    seen.delete(value);
    return "[unserializable]";
  }
  const names = entries
    .sort(([left], [right]) => Number(left) - Number(right))
    .map(([, item]) => item as string);
  seen.delete(value);
  return names;
}

function redactJsonSchemaDependencies(value: unknown, seen: WeakSet<object>, depth: number): unknown {
  if (!isPlainObject(value) || seen.has(value) || depth >= MAX_STRUCTURED_DEPTH) return "[unserializable]";
  seen.add(value);
  const entries = safeEnumerableEntries(value);
  if (!entries) {
    seen.delete(value);
    return "[unserializable]";
  }
  const clean = Object.fromEntries(entries.map(([propertyName, dependency]) => [
    propertyName,
    Array.isArray(dependency)
      ? copyJsonSchemaPropertyNameArray(dependency, seen)
      : redactJsonSchemaNode(dependency, seen, undefined, depth + 1)
  ]));
  seen.delete(value);
  return clean;
}

function redactJsonSchemaMap(
  value: unknown,
  seen: WeakSet<object>,
  propertyNamesAreInstanceKeys: boolean,
  depth: number
): unknown {
  if (!isPlainObject(value) || seen.has(value) || depth >= MAX_STRUCTURED_DEPTH) return "[unserializable]";
  seen.add(value);
  const entries = safeEnumerableEntries(value);
  if (!entries) {
    seen.delete(value);
    return "[unserializable]";
  }
  const clean = Object.fromEntries(entries.map(([key, item]) => [
    key,
    redactJsonSchemaNode(item, seen, propertyNamesAreInstanceKeys ? key : undefined, depth + 1)
  ]));
  seen.delete(value);
  return clean;
}

function redactJsonSchemaArray(value: unknown, seen: WeakSet<object>, instanceKey: string | undefined, depth: number): unknown {
  if (!Array.isArray(value) || seen.has(value) || depth >= MAX_STRUCTURED_DEPTH) return "[unserializable]";
  seen.add(value);
  const entries = safeEnumerableEntries(value);
  if (!entries || entries.length !== value.length) {
    seen.delete(value);
    return "[unserializable]";
  }
  const clean = entries
    .sort(([left], [right]) => Number(left) - Number(right))
    .map(([, item]) => redactJsonSchemaNode(item, seen, instanceKey, depth + 1));
  seen.delete(value);
  return clean;
}

function redactJsonSchemaNode(value: unknown, seen: WeakSet<object>, instanceKey?: string, depth = 0): unknown {
  if (typeof value === "boolean") return value;
  if (!isPlainObject(value) || seen.has(value) || depth >= MAX_STRUCTURED_DEPTH) return "[unserializable]";
  seen.add(value);
  const entries = safeEnumerableEntries(value);
  if (!entries) {
    seen.delete(value);
    return "[unserializable]";
  }
  const clean: Record<string, unknown> = {};
  for (const [key, item] of entries) {
    if (key === "required") {
      clean[key] = copyJsonSchemaPropertyNameArray(item, seen);
    } else if (key === "dependentRequired" || key === "dependencies") {
      clean[key] = redactJsonSchemaDependencies(item, seen, depth + 1);
    } else if (JSON_SCHEMA_PROPERTY_MAP_KEYS.has(key)) {
      clean[key] = redactJsonSchemaMap(item, seen, key === "properties" || key === "patternProperties", depth + 1);
    } else if (JSON_SCHEMA_CHILD_ARRAY_KEYS.has(key)) {
      clean[key] = redactJsonSchemaArray(item, seen, instanceKey, depth + 1);
    } else if (JSON_SCHEMA_CHILD_KEYS.has(key)) {
      clean[key] = Array.isArray(item)
        ? redactJsonSchemaArray(item, seen, instanceKey, depth + 1)
        : redactJsonSchemaNode(item, seen, instanceKey, depth + 1);
    } else if (JSON_SCHEMA_INSTANCE_VALUE_KEYS.has(key)) {
      // enum and examples are arrays in JSON Schema, even for credential fields.
      // Scrub each instance value without replacing the schema keyword's grammar.
      if ((key === "enum" || key === "examples") && Array.isArray(item)) {
        const values = safeEnumerableEntries(item);
        const scrubbed = values && values.length === item.length
          ? values.map(([, entry]) => redactStructuredValue(
            entry, instanceKey && isSecretKey(instanceKey) ? instanceKey : key,
            new WeakSet<object>(), redactAgentVisibleText, undefined, depth + 1
          ))
          : ["[unserializable]"];
        clean[key] = key === "enum"
          ? [...new Map(scrubbed.map((entry) => [JSON.stringify(entry), entry])).values()]
          : scrubbed;
        continue;
      }
      clean[key] = redactStructuredValue(
        item,
        instanceKey && isSecretKey(instanceKey) ? instanceKey : key,
        new WeakSet<object>(),
        redactAgentVisibleText,
        undefined,
        depth + 1
      );
    } else {
      clean[key] = redactStructuredValue(item, key, new WeakSet<object>(), redactAgentVisibleText, undefined, depth + 1);
    }
  }
  seen.delete(value);
  return clean;
}

/**
 * Sanitize a JSON Schema whose ownership was already established by the caller.
 * Property and definition names are schema grammar, while defaults, examples,
 * descriptions and extension values remain ordinary agent-visible data.
 */
export function redactAgentVisibleJsonSchema(value: unknown): unknown {
  return redactJsonSchemaNode(value, new WeakSet<object>());
}

export function redactDiagnosticsValue(value: unknown, parentKey?: string): unknown {
  return redactStructuredValue(
    value, parentKey, new WeakSet<object>(), (text) => redactString(text), MAX_ARRAY_ITEMS,
    0, (key) => redactTextSpans(key, true)
  );
}

export function redactDiagnosticsRecord<T extends Record<string, unknown>>(record: T): T {
  return redactDiagnosticsValue(record) as T;
}
