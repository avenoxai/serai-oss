// Verbatim pre-syncbloat-0923 secret span scanner (packages/core/src/secret-patterns.ts at
// eec53915b): every scan rebuilt each detection RegExp and iterated it with matchAll.
//
// The equivalence oracle for the precompiled scanner (test/retrieval-candidate-text-reuse.test.ts).
// Redaction is a security boundary, so the new scanner must return exactly these spans. Do not
// "fix" this file: its value is that it is exactly the old code. The named registry itself is
// shared (it did not change); everything below it is copied, with one pattern entry mirrored from
// the live registry (marked below).
import {
  SECRET_SPAN_DETECTOR_VERSION,
  SECRET_SPAN_OFFSET_UNIT,
  secretRedactionPatterns,
  type SecretSpan
} from "../../src/secret-patterns.js";

const EXTRA_SECRET_SPAN_PATTERNS: ReadonlyArray<{ type: string; pattern: RegExp }> = [
  { type: "private-key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g },
  { type: "vault-reference", pattern: /vault:\/\/[^\s"'<>()[\]{}]+/gi },
  { type: "uri-credentials", pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:[^\s@/]+@[^\s"'<>()[\]{}]+/gi },
  // Not part of the old scanner: the scheme-less userinfo rule added to the live registry later.
  // This file is the oracle for the SCAN ALGORITHM (rebuild-and-matchAll versus precompiled), so
  // it must run that algorithm over the same pattern set the live scanner uses. Keep this entry
  // byte-identical to the one in src/secret-patterns.ts; nothing else here changes.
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

function rawSpans(value: string): Array<Omit<SecretSpan, "version" | "offsetUnit">> {
  const spans: Array<Omit<SecretSpan, "version" | "offsetUnit">> = [];
  for (const { type, pattern } of [...secretRedactionPatterns, ...EXTRA_SECRET_SPAN_PATTERNS]) {
    const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
    const global = new RegExp(pattern.source, flags);
    for (const match of value.matchAll(global)) {
      if (match.index === undefined || match[0].length === 0) continue;
      spans.push({ type, start: match.index, end: match.index + match[0].length });
    }
  }

  for (const match of value.matchAll(new RegExp(CREDENTIAL_ASSIGNMENT.source, CREDENTIAL_ASSIGNMENT.flags))) {
    if (match.index === undefined || match[0].length === 0 || looksLikeBenignTestIdentifier(match[1] ?? "")) continue;
    spans.push({ type: "high-entropy", start: match.index, end: match.index + match[0].length });
  }

  const mnemonicLabels = new RegExp(LABELED_MNEMONIC.source, LABELED_MNEMONIC.flags);
  for (const label of value.matchAll(mnemonicLabels)) {
    if (label.index === undefined) continue;
    let cursor = label.index + label[0].length;
    const quote = value[cursor] === '"' || value[cursor] === "'" ? value[cursor] : undefined;
    if (quote) cursor += 1;
    const wordEnds: number[] = [];
    while (cursor < value.length) {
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
export function legacyDetectSecretSpans(value: string): SecretSpan[] {
  const priority = (type: string) => type === "high-entropy" ? 0
    : ["vault-reference", "api-key", "oauth-token", "bearer-token", "uri-credentials", "uri-secret-query"].includes(type) ? 1 : 2;
  const sorted = rawSpans(value).sort((left, right) =>
    left.start - right.start
      || priority(right.type) - priority(left.type)
      || right.end - right.start - (left.end - left.start)
      || left.type.localeCompare(right.type)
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

export function legacyRedactDetectedSecretSpans(
  value: string,
  options: { includeVaultReferences?: boolean } = {}
): { text: string; redacted: boolean; types: string[]; spans: SecretSpan[] } {
  const spans = legacyDetectSecretSpans(value).filter((span) =>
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

/** Old `redactSecretsForEmbedding` (encryption.ts), on the old scanner. */
export function legacyRedactSecretsForEmbedding(value: string): { text: string; redacted: boolean; types: string[] } {
  const result = legacyRedactDetectedSecretSpans(value);
  return { text: result.text, redacted: result.redacted, types: result.types };
}
