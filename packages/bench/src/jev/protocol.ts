import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { check, hash, integer, iso, object, scoped, text } from "./contract.js";
import type { Label, Scenario, Split } from "./contract.js";

export function readScenario(value: unknown, workspaceId: string): Scenario {
  const s = object(value, "scenario") as unknown as Scenario;
  scoped(workspaceId); check(s.workspaceId === workspaceId, "scenario: workspace mismatch");
  for (const key of ["id", "groupId", "seam", "en", "tr"] as const) text(s[key], `scenario.${key}`);
  check(/^[\w-]+$/.test(s.id), "scenario: unsafe id");
  check(["F1", "F2", "F3", "F4", "F5", "F6", "F7"].includes(s.family), "scenario: invalid family");
  check(["development", "calibration", "validation", "heldout"].includes(s.split), "scenario: invalid split");
  check(["public", "internal", "restricted"].includes(s.sensitivity), "scenario: invalid sensitivity");
  const provenance = object(s.provenance, "provenance");
  check(["authored", "bench", "serai"].includes(String(provenance.kind)), "provenance: invalid kind");
  iso(text(provenance.createdAt, "provenance.createdAt"));
  check(Array.isArray(provenance.sourceRefs) && provenance.sourceRefs.length > 0, "sourceRefs: nonempty array required");
  provenance.sourceRefs.forEach(x => text(x, "sourceRef"));
  check(Array.isArray(s.tags), "tags: array required"); s.tags.forEach(x => text(x, "tag"));
  text(s.question?.en, "question.en"); text(s.question?.tr, "question.tr");
  check(Array.isArray(s.candidates), "candidates: array required"); integer(s.candidates.length, "candidate count", 1, 254);
  const ids: string[] = [];
  for (const candidate of s.candidates) {
    text(candidate.id, "candidate.id"); check(/^[\w-]+$/.test(candidate.id) && candidate.id !== "__none", "candidate: unsafe or reserved id");
    text(candidate.en, "candidate.en"); text(candidate.tr, "candidate.tr"); readLabel(candidate.label); ids.push(candidate.id);
  }
  if (s.candidates.length === 1) check([null, 0, 3].includes(s.candidates[0]!.label.value), "binary scenario: label must be 0, 3 or NULL");
  check(new Set(ids).size === ids.length, "candidates: duplicate id");
  check(Array.isArray(s.incumbent?.order) && s.incumbent.order.length === ids.length &&
    new Set(s.incumbent.order).size === ids.length && s.incumbent.order.every(id => ids.includes(id)), "incumbent.order: exact permutation required");
  check([true, false, "unknown"].includes(s.incumbent.positive), "incumbent.positive: boolean or unknown required");
  check(["fixture", "replayed", "shadow"].includes(s.incumbent.source), "incumbent: source attribution required");
  return { ...s, provenance: { ...s.provenance, createdAt: iso(s.provenance.createdAt) } };
}
export function readLabel(value: unknown): Label {
  const label = object(value, "label") as unknown as Label;
  text(label.why, "label.why");
  check(["human", "agent", "heuristic", "outcome", "missing"].includes(label.origin), "label.origin: unknown provenance");
  if (label.value !== null) integer(label.value, "label.value", 0, 3);
  if (label.adjudication) {
    const a = label.adjudication;
    check(Array.isArray(a.annotators) && a.annotators.length === 2, "adjudication: two independent annotators required");
    [...a.annotators, a.adjudicator].forEach(x => text(x, "adjudicator"));
    check(new Set([...a.annotators, a.adjudicator]).size === 3, "adjudication: adjudicator must be independent");
    check(a.labelHash === hash({ value: label.value, why: label.why, origin: label.origin }), "adjudication: label changed after review");
    check(/^[a-f0-9]{64}$/.test(a.evidenceHash), "adjudication: evidenceHash required"); text(a.rationale, "adjudication.rationale");
  }
  return label;
}
/** NULL and 'ignored' never silently become negative gold. */
export function exposureLabel(outcome: unknown): Label {
  if (outcome === null || outcome === undefined || outcome === "unknown")
    return { value: null, origin: "missing", why: "No observed valence; citation use is not correctness." };
  check(["helped", "ignored", "misled"].includes(String(outcome)), "exposure.outcome: unsupported value");
  return { value: outcome === "helped" ? 3 : outcome === "misled" ? 0 : null, origin: "outcome",
    why: "Outcome is confounded and requires independent adjudication; ignored is not irrelevant." };
}
export function redact(input: string): string {
  return input
    .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, "[REDACTED_KEY]")
    .replace(/(?:vault|secret|credential):\/\/[^\s"'<>]+/gi, "[REDACTED_CREDENTIAL_REF]")
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9+/=._-]+/gi, "[REDACTED_AUTH]")
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|AKIA)[A-Za-z0-9_-]+/g, "[REDACTED_TOKEN]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED_JWT]")
    .replace(/\b(?:api[_-]?key|password|secret|token|authorization|cookie)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "[REDACTED_CREDENTIAL]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[REDACTED_EMAIL]")
    .replace(/https?:\/\/[^\s"'<>]+/gi, url => { try { const u = new URL(url); return `${u.protocol}//${u.hostname}/[PATH_REDACTED]`; } catch { return "[REDACTED_URL]"; } });
}
export function minimise(s: Scenario, allowRealData: boolean): Scenario {
  check(s.sensitivity !== "restricted", "egress: restricted content is never sent");
  check((s.provenance.kind !== "serai" && s.sensitivity === "public") || allowRealData,
    "egress: real/internal Serai content requires --allow-real-data");
  // Explicit allowlist: no metadata, credential refs, raw tool inputs/output, or ledger bodies.
  const clean = (value: string) => redact(value).slice(0, 4000);
  return { ...s, en: clean(s.en), tr: clean(s.tr), question: { en: clean(s.question.en), tr: clean(s.question.tr) },
    candidates: s.candidates.map(c => ({ ...c, en: clean(c.en), tr: clean(c.tr) })) };
}
/** Same leakage group, translations, repeated draws and templates stay in one split. */
export function assignSplit(workspaceId: string, groupId: string, seed: number): Split {
  scoped(workspaceId); integer(seed, "seed", 0, 0xffffffff);
  const bucket = Number.parseInt(hash({ workspaceId, groupId, seed }).slice(0, 8), 16) / 0x100000000;
  return bucket < 0.5 ? "development" : bucket < 0.7 ? "calibration" : bucket < 0.85 ? "validation" : "heldout";
}
export function assertDisjoint(sets: readonly (readonly { groupId: string }[])[]): void {
  const owners = new Map<string, number>();
  sets.forEach((rows, index) => rows.forEach(row => {
    check(!owners.has(row.groupId) || owners.get(row.groupId) === index, "split leakage: group reused across partitions");
    owners.set(row.groupId, index);
  }));
}
export interface SealedSet { workspaceId: string; commitment: string; iv: string; tag: string; ciphertext: string }
/** Operator-only: key is returned to the caller, never written or included in the sealed artifact. */
export function seal(workspaceId: string, scenarios: Scenario[], key: Uint8Array): SealedSet {
  scoped(workspaceId); check(key.length === 32, "seal: 32-byte operator key required");
  scenarios.forEach(s => { readScenario(s, workspaceId); check(s.split === "heldout", "seal: heldout only"); });
  const normalized = scenarios.map(s => readScenario(s, workspaceId));
  const plaintext = JSON.stringify(normalized), iv = randomBytes(12), commitment = hash(normalized);
  const cipher = createCipheriv("aes-256-gcm", key, iv); cipher.setAAD(Buffer.from(`${workspaceId}:${commitment}`));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { workspaceId, commitment, iv: iv.toString("hex"), tag: cipher.getAuthTag().toString("hex"), ciphertext: ciphertext.toString("base64") };
}
export function unseal(sealed: SealedSet, workspaceId: string, key: Uint8Array): Scenario[] {
  check(sealed.workspaceId === workspaceId, "sealed: workspace mismatch"); check(key.length === 32, "sealed: 32-byte key required");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "hex"));
  decipher.setAAD(Buffer.from(`${workspaceId}:${sealed.commitment}`)); decipher.setAuthTag(Buffer.from(sealed.tag, "hex"));
  const raw: unknown = JSON.parse(Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext, "base64")), decipher.final()]).toString());
  check(Array.isArray(raw) && hash(raw) === sealed.commitment, "sealed: commitment mismatch");
  return raw.map(s => { const row = readScenario(s, workspaceId); check(row.split === "heldout", "sealed: wrong split"); return row; });
}
