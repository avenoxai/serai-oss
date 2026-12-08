import { knobNumber } from "./tuning/accessors.js";

// Serai-owned secret token shapes (T1-4 / T3-7 seed).
//
// The hub mints four credential formats of its own:
//   * durable agent tokens       — `sat_` + 256 bits base64url (agent-enrollment.ts)
//   * owner API keys             — `serai_pat_` + 256 bits base64url (owner-api-keys.ts)
//   * service account keys       — `serai_sk_` + 256 bits base64url
//   * one-time claim codes       — `SERAI-XXXX-XXXX-XXXX` (agent-enrollment.ts)
//
// Every secret-value registry in the codebase (diagnostics redaction, the MCP
// descriptor strict gate, connector import normalization, and the embedding/durable
// storage redactor) must recognize them — we scrub everyone else's tokens; we must
// not leak our own into receipts, run metadata, diagnostics, or embeddings.
//
// Patterns are stored as SOURCE STRINGS because consumers need different flags:
// `.test()` callers must avoid the stateful `g` flag, while replace-based redactors
// want `g`. Build per-consumer instances via seraiSecretPatterns(flags).

const SERAI_TOKEN_MIN_LENGTH = knobNumber("secret.seraiTokenMinLength");
const SERAI_CLAIM_CODE_GROUP_COUNT = knobNumber("secret.claimCodeGroupCount");
const SERAI_CLAIM_CODE_GROUP_LENGTH = knobNumber("secret.claimCodeGroupLength");

export const SERAI_SECRET_PATTERN_SOURCES: ReadonlyArray<{ type: string; source: string }> = [
  { type: "serai-agent-token", source: String.raw`\bsat_[A-Za-z0-9_-]{${SERAI_TOKEN_MIN_LENGTH},}` },
  { type: "serai-owner-api-key", source: String.raw`\bserai_pat_[A-Za-z0-9_-]{${SERAI_TOKEN_MIN_LENGTH},}` },
  { type: "serai-service-account-key", source: String.raw`\bserai_sk_[A-Za-z0-9_-]{${SERAI_TOKEN_MIN_LENGTH},}` },
  {
    type: "serai-claim-code",
    source: String.raw`\bSERAI(?:-[A-Z0-9]{${SERAI_CLAIM_CODE_GROUP_LENGTH}}){${SERAI_CLAIM_CODE_GROUP_COUNT}}\b`
  }
];

export function seraiSecretPatterns(flags = ""): RegExp[] {
  return SERAI_SECRET_PATTERN_SOURCES.map((entry) => new RegExp(entry.source, flags));
}

export function seraiTypedSecretPatterns(flags = "g"): Array<{ type: string; pattern: RegExp }> {
  return SERAI_SECRET_PATTERN_SOURCES.map((entry) => ({ type: entry.type, pattern: new RegExp(entry.source, flags) }));
}

// The NAMED secret-shape registry. Every entry carries a `type`, so a redactor can emit a
// classified marker (`[REDACTED:openai-key]`) instead of an anonymous one — which credential
// class leaked is the difference between "rotate this key" and "audit everything".
//
// `labelDelimited: true` marks patterns whose match[0] is a `LABEL[:=]value` assignment (the
// value itself never contains ':' or '='), so secret extraction may strip the leading label to
// vault only the value. Patterns WITHOUT it are raw self-contained secrets (PEM blocks, JWTs,
// connection-strings) whose own body contains ':'/'=' — stripping at the first delimiter would
// slice mid-secret and leak the head, so those are extracted whole.
// Percent-encoded punctuation is a delimiter too. Encoded ASCII letters/digits
// remain part of an identifier, preserving the ordinary-word false-positive guard.
const ENCODED_VENDOR_DELIMITER = String.raw`%(?:[0-2][0-9a-fA-F]|3[a-fA-F]|40|5[b-fB-F]|60|7[b-fB-F]|[89a-fA-F][0-9a-fA-F])`;

function vendorSecretPattern(prefix: string, body: string): RegExp {
  // Consume the literal prefix first so V8 can skip directly to candidate tokens.
  // Leading alternative lookbehinds force boundary checks at every code unit, even
  // in ordinary prose. Check the same boundary from just after the fixed prefix.
  return new RegExp(`${prefix}(?:(?<![A-Za-z0-9]${prefix})|(?<=${ENCODED_VENDOR_DELIMITER}${prefix}))${body}`, "g");
}

export const secretRedactionPatterns: Array<{ type: string; pattern: RegExp; labelDelimited?: boolean }> = [
  // G054 (triage-0821): left-anchored so the prefix cannot match mid-word inside an
  // ordinary hyphenated path/identifier. `(?<![A-Za-z0-9])` keeps `PREFIX_` + the shape
  // matching, which a plain `\b` would drop.
  { type: "openai-key", pattern: vendorSecretPattern("sk-", "[a-zA-Z0-9_-]{16,}") },
  // Confidential provider credentials have self-describing underscore prefixes;
  // they need no "api_key=" label to be unsafe in memory or embedding input.
  // Stripe test secrets still grant authority. Publishable keys (pk_ and
  // sb_publishable_) are intentionally NOT classified as confidential tokens.
  { type: "stripe-secret-key", pattern: vendorSecretPattern("sk_", "(?:live|test)_[A-Za-z0-9]{16,}") },
  { type: "stripe-restricted-key", pattern: vendorSecretPattern("rk_", "(?:live|test)_[A-Za-z0-9]{16,}") },
  { type: "stripe-webhook-secret", pattern: vendorSecretPattern("whsec_", "[A-Za-z0-9]{24,}") },
  // Supabase's long, distinctive prefix permits a broad body: real keys may carry separators.
  { type: "supabase-secret-key", pattern: vendorSecretPattern("sb_secret_", "[A-Za-z0-9_-]{16,}") },
  { type: "huggingface-token", pattern: vendorSecretPattern("hf_", "[A-Za-z0-9]{30,}") },
  { type: "npm-token", pattern: vendorSecretPattern("npm_", "[A-Za-z0-9]{36,}") },
  { type: "oauth-token", pattern: /oauth[_-]?token\s*[:=]\s*["']?[a-zA-Z0-9+/=_.-]{16,}/gi, labelDelimited: true },
  { type: "api-key", pattern: /api[_-]?key\s*[:=]\s*["']?[a-zA-Z0-9+/=_.-]{16,}/gi, labelDelimited: true },
  { type: "bearer-token", pattern: /bearer\s+[a-zA-Z0-9+/=_.-]{16,}/gi },
  { type: "private-key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  // GitHub personal access tokens (classic ghp_/gho_/ghu_/ghs_/ghr_ and fine-grained github_pat_).
  { type: "github-pat", pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g },
  // AWS access key ids (long-term AKIA + temporary ASIA). Real examples are 20 chars
  // total, but copied docs and fake fixtures often append a suffix; redact the whole
  // AKIA/ASIA-prefixed uppercase token instead of leaking the tail.
  { type: "aws-access-key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16,32}\b/g },
  // Slack bot/user/app/refresh tokens.
  { type: "slack-token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  // JSON Web Encryption compact serialization (five base64url segments). Keep this
  // before the three-segment JWT pattern so the JWT regex cannot redact only the JWE
  // prefix and leave IV/ciphertext/tag material behind.
  // Segment counts are open-ended ({4,} / {2,}) and greedy on purpose: a trailing
  // boundary lookahead turns "<token>." or "<token>.json" into a leak, and a fixed
  // count leaks 4- and 6-segment tokens. Greedy consumption can swallow a following
  // word after a dot — over-redaction is the safe direction here. Segments may be
  // empty so an unsecured (alg:none) "header.payload." token stays covered.
  { type: "jwe", pattern: /\beyJ[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*){4,}/g },
  // JSON Web Tokens (three or more base64url segments) — can carry credentials/claims.
  { type: "jwt", pattern: /\beyJ[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*){2,}/g },
  // Database/broker connection URLs that embed a password (user:pass@host) — redact the whole URL.
  { type: "connection-string", pattern: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?):\/\/[^\s:@/]+:[^\s@/]+@\S+/g },
  // Ethereum/EVM raw private keys are commonly written as 0x + 32 bytes.
  { type: "hex-private-key", pattern: /\b0x[0-9a-fA-F]{64}\b/g },
  // ...and are just as commonly exported WITHOUT the 0x prefix (ethers/web3 privateKey.slice(2),
  // keystore exports). A bare 64-hex value is ambiguous alone (SHA-256 digests share the shape), so
  // only redact it when it directly follows a key/wallet/seed label on the same line — a labeled bare
  // key, not a loose content hash. Unlabeled bare 64-hex is intentionally left intact.
  { type: "hex-private-key", pattern: /\b(?:private[\s_-]?key|priv[\s_-]?key|secret[\s_-]?key|wallet|seed|key)\s*[:=]\s*["']?(?:0x)?[0-9a-fA-F]{64}\b/gi, labelDelimited: true },
  // Supabase service/personal access tokens (sbp_...) and Google API keys (AIza...). These
  // mirror the connector-import redactor's SECRET_VALUE_PATTERNS (import-normalize.ts) so the
  // durable-storage gate (memory/document ingest + embedding) and the import gate stay in
  // lockstep — previously these provider tokens were caught on import but slipped through this
  // gate verbatim into durable storage and the embedding provider.
  { type: "supabase-token", pattern: /\bsbp_[A-Za-z0-9]{16,}/g },
  { type: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{16,}/g },
  // T1-4: Serai-owned token formats are centralized in secret-patterns.ts. We scrub
  // every other provider's credentials before durable storage and embedding; ours
  // must not be the exception.
  ...seraiTypedSecretPatterns("g")
];

export const SECRET_SPAN_DETECTOR_VERSION = "serai.secret-spans.v1" as const;
export const SECRET_SPAN_OFFSET_UNIT = "utf16-code-unit" as const;

export interface SecretSpan {
  version: typeof SECRET_SPAN_DETECTOR_VERSION;
  offsetUnit: typeof SECRET_SPAN_OFFSET_UNIT;
  type: string;
  start: number;
  end: number;
}

export type SecretDetectionStatus = "clear" | "detected" | "verified" | "verification-unavailable";

export interface SecretDetectionResult {
  version: typeof SECRET_SPAN_DETECTOR_VERSION;
  status: SecretDetectionStatus;
  unsafe: boolean;
  spans: SecretSpan[];
}

const EXTRA_SECRET_SPAN_PATTERNS: ReadonlyArray<{ type: string; pattern: RegExp }> = [
  { type: "private-key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g },
  { type: "vault-reference", pattern: /vault:\/\/[^\s"'<>()[\]{}]+/gi },
  // Scheme-qualified userinfo is scanned linearly by uriCredentialSpans below.
  // The same userinfo written without a scheme (`user:pass@db.internal:5432/app`,
  // `//user:pass@files.example.com/share`). With no scheme to anchor on, the shape is only taken
  // when it reads as an authority: the user starts a token, the host is `localhost`, an IPv4
  // address, a bracketed IPv6 address or a dotted name, and a port or a path follows it. That keeps
  // `scp user@host:path`, `git@github.com:org/repo`, e-mail addresses and `label:user@example.com`
  // unredacted. A port may end a sentence (`…@db.internal:5432.`); it may not run on into a longer
  // token (`:5432-x`, `:1.2`). Bounded quantifiers keep the scan linear.
  {
    type: "uri-credentials",
    pattern: /(?<![^\s"'<>()[\]{}=,;|/])[^\s:@/"'<>()[\]{}=,;|]{1,64}:[^\s@/]{1,256}@(?:\[[0-9a-f:.]{2,45}\]|localhost|(?:\d{1,3}\.){3}\d{1,3}|(?:[a-z0-9-]{1,63}\.){1,8}[a-z]{2,24})(?::\d{1,5}(?![\w-]|\.[\w-])|(?=\/))[^\s"'<>()[\]{}]*/gi
  },
  { type: "uri-secret-query", pattern: /[?&#](?:sig|signature|token|access[_-]?token|api[_-]?key|secret|password|credential)=([^&#\s"'<>()[\]{}]+)/gi }
];

const CREDENTIAL_ASSIGNMENT = /\b(?:api[_ -]?key|access[_ -]?key|authorization|bearer|client[_ -]?secret|cookie|credential|dek|kek|master[_ -]?key|mnemonic|oauth[_ -]?token|password|passwd|passphrase|private[_ -]?key|pwd|recovery[_ -]?phrase|refresh[_ -]?token|secret|secret[_ -]?key|seed|seed[_ -]?phrase|session[_ -]?token|signing[_ -]?key|signing[_ -]?secret|token|webhook[_ -]?secret|wrapping[_ -]?key)\s*[:=]\s*["']?([^\s,;&#{}\[\]<>"']{1,512})["']?/gi;
const LABELED_MNEMONIC = /\b(?:mnemonic|seed(?:\s+phrase)?|recovery(?:\s+phrase)?)\s*[:=]\s*/gi;
const BIP39_WORD = /[a-z]{3,8}/iy;
const BIP39_COUNTS = [24, 21, 18, 15, 12] as const;

function looksLikeBenignTestIdentifier(token: string): boolean {
  if (!/^[a-z0-9-]+$/.test(token)) return false;
  const lower = token.toLowerCase();
  if (lower.includes("test-fleet") || lower.includes("smoke")) return true;
  const parts = lower.split("-").filter(Boolean);
  if (parts.length < 3) return false;
  return parts.filter((part) => /^[a-z]{3,14}$/.test(part)).length >= 2
    && parts.some((part) => /^[0-9]{2,}$/.test(part));
}

// Private global-flag copy of each detection pattern, compiled once per pattern object instead of on
// every scan. Rebuilding ~30 RegExps (plus their flags strings and matchAll's internal clone and
// iterator) per call was a large share of the sync daemon's redaction churn (syncbloat-0923).
// Keyed by the pattern object, so an entry added to or replaced in the registry is still honoured.
const privateGlobalPatterns = new WeakMap<RegExp, RegExp>();

function privateGlobalPattern(pattern: RegExp): RegExp {
  let global = privateGlobalPatterns.get(pattern);
  if (!global) {
    global = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
    privateGlobalPatterns.set(pattern, global);
  }
  return global;
}

/**
 * The matches `value.matchAll(pattern)` yields, in order, minus empty ones, without matchAll's
 * per-call RegExp clone and iterator. Empty matches advance exactly as matchAll advances. The
 * pattern is private to this module and reset on entry and exit, so no scan sees another's state.
 */
function nonEmptyMatches(value: string, pattern: RegExp): RegExpExecArray[] {
  const matches: RegExpExecArray[] = [];
  pattern.lastIndex = 0;
  try {
    for (let match = pattern.exec(value); match; match = pattern.exec(value)) {
      if (match[0].length > 0) {
        matches.push(match);
        continue;
      }
      const index = pattern.lastIndex;
      const unicode = pattern.flags.includes("u") || pattern.flags.includes("v");
      const code = value.charCodeAt(index);
      pattern.lastIndex = unicode && code >= 0xd800 && code <= 0xdbff && index + 1 < value.length &&
        (value.charCodeAt(index + 1) & 0xfc00) === 0xdc00 ? index + 2 : index + 1;
    }
  } finally {
    pattern.lastIndex = 0;
  }
  return matches;
}

const URI_END = /[\s"'<>()[\]{}]/;
const URI_SCHEME_CHAR = /[a-z0-9+.-]/i;
const URI_SCHEME_FIRST = /[a-z]/i;
const ASCII_WORD = /\w/;
const URI_USER_END = /[\s:@/]/;
const URI_PASSWORD_END = /[\s@/]/;
const SCHEMELESS_USER_END = /[\s:@/"'<>()[\]{}=,;|]/;
const SCHEMELESS_START = /[\s"'<>()[\]{}=,;|/]/;
// This bounded host grammar is unchanged from the scheme-less registry rule. The
// userinfo scan has no credential-length ceiling and never retries inside a password.
const SCHEMELESS_HOST = /^(?:\[[0-9a-f:.]{2,45}\]|localhost|(?:\d{1,3}\.){3}\d{1,3}|(?:[a-z0-9-]{1,63}\.){1,8}[a-z]{2,24})(?::\d{1,5}(?![\w-]|\.[\w-])|(?=\/))/i;

function uriEnd(value: string, start: number): number {
  let end = start;
  while (end < value.length && !URI_END.test(value[end]!)) end += 1;
  return end;
}

/** Linear scans retain complete long credentials rather than truncating regex coverage. */
function uriCredentialSpans(value: string): Array<Omit<SecretSpan, "version" | "offsetUnit">> {
  const spans: Array<Omit<SecretSpan, "version" | "offsetUnit">> = [];
  // Both userinfo forms require an @. Avoid a per-character URI pass over the
  // much more common credential-free record bodies; indexOf uses V8's native scan.
  if (!value.includes("@")) return spans;
  let searchFrom = 0;
  for (let separator = value.indexOf("://", searchFrom); separator >= 0; separator = value.indexOf("://", searchFrom)) {
    searchFrom = separator + 3;
    let runStart = separator;
    while (runStart > 0 && URI_SCHEME_CHAR.test(value[runStart - 1]!)) runStart -= 1;
    let start = runStart;
    while (start < separator && !(URI_SCHEME_FIRST.test(value[start]!) && (start === 0 || !ASCII_WORD.test(value[start - 1]!)))) start += 1;
    if (start === separator) continue;
    let colon = searchFrom;
    while (colon < value.length && !URI_USER_END.test(value[colon]!)) colon += 1;
    if (colon === searchFrom || value[colon] !== ":") continue;
    let at = colon + 1;
    while (at < value.length && !URI_PASSWORD_END.test(value[at]!)) at += 1;
    if (at === colon + 1 || value[at] !== "@") continue;
    const end = uriEnd(value, at + 1);
    if (end > at + 1) {
      spans.push({ type: "uri-credentials", start, end });
      searchFrom = end;
    }
  }

  // The bounded legacy rule remains the fast/common path. Add only credentials
  // beyond its username/password limits, with the same boundaries and host test.
  for (let start = 0; start < value.length; start += 1) {
    if ((start > 0 && !SCHEMELESS_START.test(value[start - 1]!)) || SCHEMELESS_USER_END.test(value[start]!)) continue;
    let colon = start;
    while (colon < value.length && !SCHEMELESS_USER_END.test(value[colon]!)) colon += 1;
    if (value[colon] !== ":") { start = colon; continue; }
    let at = colon + 1;
    while (at < value.length && !URI_PASSWORD_END.test(value[at]!)) at += 1;
    if (at > colon + 1 && value[at] === "@"
      && (colon - start > 64 || at - colon - 1 > 256)
      && SCHEMELESS_HOST.test(value.slice(at + 1, at + 1 + 1_024))) {
      const end = uriEnd(value, at + 1);
      spans.push({ type: "uri-credentials", start, end });
      start = end - 1;
    } else {
      start = at;
    }
  }
  return spans;
}

function rawSpans(value: string): Array<Omit<SecretSpan, "version" | "offsetUnit">> {
  const spans: Array<Omit<SecretSpan, "version" | "offsetUnit">> = uriCredentialSpans(value);
  for (const registry of [secretRedactionPatterns, EXTRA_SECRET_SPAN_PATTERNS]) {
    for (const { type, pattern } of registry) {
      for (const match of nonEmptyMatches(value, privateGlobalPattern(pattern))) {
        spans.push({ type, start: match.index, end: match.index + match[0].length });
      }
    }
  }

  for (const match of nonEmptyMatches(value, privateGlobalPattern(CREDENTIAL_ASSIGNMENT))) {
    if (looksLikeBenignTestIdentifier(match[1] ?? "")) continue;
    spans.push({ type: "high-entropy", start: match.index, end: match.index + match[0].length });
  }

  // LABELED_MNEMONIC is `gi`; matchAll never skipped an empty match here (none is possible: the
  // label is mandatory), so the non-empty filter is exact.
  for (const label of nonEmptyMatches(value, privateGlobalPattern(LABELED_MNEMONIC))) {
    let cursor = label.index + label[0].length;
    const quote = value[cursor] === '"' || value[cursor] === "'" ? value[cursor] : undefined;
    if (quote) cursor += 1;
    const wordEnds: number[] = [];
    while (cursor < value.length && wordEnds.length < BIP39_COUNTS[0]) {
      while (/[-\s,;.\d()\[\]{}<>|\/\*]/.test(value[cursor] ?? "")) cursor += 1;
      BIP39_WORD.lastIndex = cursor;
      const word = BIP39_WORD.exec(value);
      if (!word || word.index !== cursor) break;
      cursor = BIP39_WORD.lastIndex;
      wordEnds.push(cursor);
      if (quote && value[cursor] === quote) break;
    }
    const count = BIP39_COUNTS.find((candidate) => wordEnds.length >= candidate);
    if (!count) continue;
    let end = wordEnds[count - 1]!;
    if (quote && value[end] === quote) end += 1;
    spans.push({ type: "bip39-mnemonic", start: label.index, end });
  }
  return spans;
}

/**
 * Return deterministic, non-overlapping secret spans. Offsets are JavaScript UTF-16 code units,
 * so `value.slice(start, end)` is exact even when prose before a token contains Unicode.
 * Overlaps keep the earliest, longest covering span; partial overlaps are widened fail-closed.
 */
export function detectSecretSpans(value: string): SecretSpan[] {
  const priority = (type: string) => type === "high-entropy" ? 0
    : ["vault-reference", "api-key", "oauth-token", "bearer-token", "uri-credentials", "uri-secret-query"].includes(type) ? 1 : 2;
  const sorted = rawSpans(value).sort((left, right) =>
    left.start - right.start
      || priority(right.type) - priority(left.type)
      || right.end - right.start - (left.end - left.start)
      || (left.type < right.type ? -1 : left.type > right.type ? 1 : 0)
  );
  const resolved: Array<Omit<SecretSpan, "version" | "offsetUnit">> = [];
  for (const span of sorted) {
    const previous = resolved.at(-1);
    if (!previous || span.start >= previous.end) {
      resolved.push({ ...span });
      continue;
    }
    if (span.end > previous.end) previous.end = span.end;
    // Keep the concrete credential family when its token is inside a broader
    // labelled assignment, while redacting the union of both spans.
    if (priority(span.type) > priority(previous.type)) previous.type = span.type;
  }
  return resolved.map((span) => ({
    version: SECRET_SPAN_DETECTOR_VERSION,
    offsetUnit: SECRET_SPAN_OFFSET_UNIT,
    ...span
  }));
}

export function assessSecretText(
  value: string,
  verification: "not-requested" | "verified" | "unavailable" = "not-requested"
): SecretDetectionResult {
  const spans = detectSecretSpans(value);
  if (spans.length === 0) {
    return { version: SECRET_SPAN_DETECTOR_VERSION, status: "clear", unsafe: false, spans };
  }
  return {
    version: SECRET_SPAN_DETECTOR_VERSION,
    status: verification === "verified" ? "verified" : verification === "unavailable" ? "verification-unavailable" : "detected",
    unsafe: true,
    spans
  };
}

export function redactDetectedSecretSpans(
  value: string,
  options: { includeVaultReferences?: boolean } = {}
): { text: string; redacted: boolean; types: string[]; spans: SecretSpan[] } {
  const spans = detectSecretSpans(value).filter((span) =>
    options.includeVaultReferences === true || span.type !== "vault-reference"
  );
  if (spans.length === 0) return { text: value, redacted: false, types: [], spans: [] };
  let text = "";
  let cursor = 0;
  for (const span of spans) {
    text += value.slice(cursor, span.start);
    text += `[REDACTED:${span.type}]`;
    cursor = span.end;
  }
  text += value.slice(cursor);
  return { text, redacted: true, types: [...new Set(spans.map((span) => span.type))], spans };
}
