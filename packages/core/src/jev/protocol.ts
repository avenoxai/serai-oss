/** Closed, non-generative scoring protocol. See docs/architecture/adr-jev-typed-scorer-v1.md. */
export const JEV_MODEL_ID = "jev-1.13.0" as const;
export const JEV_TIMEOUT_MS = 2_000;
export const JEV_MAX_QUESTIONS = 32;
export const JEV_MAX_REQUEST_BYTES = 16_384;
export const JEV_MAX_RESPONSE_BYTES = 65_536;
export const JEV_MAX_CONCURRENT = 4;
export const JEV_CREDENTIAL_REF = "{{vault:JEV_API_KEY}}" as const;

/** Strings are the deliberately smaller v1 subset of the vendor's JSON rubric API. */
export type JevQuestion =
  | { readonly type: "noul"; readonly instructions: string; readonly criteria?: { readonly true: string; readonly false: string } }
  | { readonly type: "choice"; readonly instructions: string; readonly criteria: Readonly<Record<string, string | null>> }
  | { readonly type: "score"; readonly instructions: string; readonly criteria: readonly string[] };
export type JevQuestions = Readonly<Record<string, JevQuestion>>;

/** Normalize declared choices to indices; no vendor-authored string enters an answer record. */
export type NumericAnswer =
  | { readonly type: "noul"; readonly noul: number; readonly confidence?: never }
  | { readonly type: "choice"; readonly choiceIndex: number; readonly probabilities: readonly number[]; readonly confidence: number }
  | { readonly type: "score"; readonly score: number; readonly probabilities: readonly number[]; readonly confidence: number };
export type NumericAnswers = Readonly<Record<string, NumericAnswer>>;
export interface JevResult {
  readonly model: typeof JEV_MODEL_ID;
  readonly answers: NumericAnswers;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number };
}
export type JevFailureReason =
  | "invalid-request" | "malformed-answer" | "model-mismatch" | "timeout"
  | "credentials-unavailable" | "transport-error" | "http-error" | "rate-limited"
  | "overloaded" | "capacity" | "consent-unavailable" | "no-shareable-state"
  | "audit-unavailable" | "interrupted"
  /** The workspace used today's draw budget; nothing was claimed, sent or written. */
  | "daily-budget-exhausted"
  /** The ledger in hand cannot prove today's budget unspent, so the arm fails closed. */
  | "daily-budget-unverifiable";
export class JevFailure extends Error {
  constructor(readonly reason: JevFailureReason, readonly retryAfterMs?: number) {
    // Never include a response body, header, key, state, or upstream Error.message.
    super(`Jev arm unavailable: ${reason}`);
    this.name = "JevFailure";
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
export function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, i) => key === expected[i]);
}
export function probability(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}
function fail(): never { throw new JevFailure("malformed-answer"); }
function distribution(value: unknown, keys: readonly string[]): number[] {
  if (!isRecord(value) || !exactKeys(value, keys)) return fail();
  const numbers = keys.map((key) => value[key]);
  if (!numbers.every(probability)) return fail();
  const result = numbers as number[];
  // A validation tolerance, not a model decision threshold; never renormalize a bad answer.
  if (Math.abs(result.reduce((a, b) => a + b, 0) - 1) > 1e-6) return fail();
  return result;
}

export function validateJevResponse(value: unknown, questions: JevQuestions): JevResult {
  if (!isRecord(value) || !exactKeys(value, ["model", "answers", "usage"])) return fail();
  if (value.model !== JEV_MODEL_ID) throw new JevFailure("model-mismatch");
  if (!isRecord(value.answers) || !exactKeys(value.answers, Object.keys(questions))) return fail();
  if (!isRecord(value.usage) || !exactKeys(value.usage, ["input_tokens", "output_tokens"])) return fail();
  const usage = value.usage;
  if (![usage.input_tokens, usage.output_tokens].every((n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0)) return fail();
  const answers: Record<string, NumericAnswer> = {};
  for (const [id, question] of Object.entries(questions)) {
    const answer = value.answers[id];
    if (!isRecord(answer) || answer.type !== question.type) return fail();
    if (question.type === "noul") {
      // Explicitly reject confidence, including confidence:null or confidence:undefined.
      if (!exactKeys(answer, ["type", "noul"]) || !probability(answer.noul)) return fail();
      answers[id] = { type: "noul", noul: answer.noul };
    } else if (question.type === "choice") {
      if (!exactKeys(answer, ["type", "choice", "probabilities", "confidence"]) || !probability(answer.confidence)) return fail();
      const options = Object.keys(question.criteria);
      const probabilities = distribution(answer.probabilities, options);
      const choiceIndex = options.indexOf(answer.choice as string);
      if (choiceIndex < 0 || probabilities[choiceIndex]! + 1e-6 < Math.max(...probabilities)) return fail();
      answers[id] = { type: "choice", choiceIndex, probabilities, confidence: answer.confidence };
    } else {
      if (!exactKeys(answer, ["type", "score", "legend", "probabilities", "confidence"]) || !probability(answer.confidence)) return fail();
      const keys = question.criteria.map((_, i) => String(i));
      const probabilities = distribution(answer.probabilities, keys);
      if (!isRecord(answer.legend) || !exactKeys(answer.legend, keys) || keys.some((key, i) => answer.legend && (answer.legend as Record<string, unknown>)[key] !== question.criteria[i])) return fail();
      const mean = probabilities.reduce((sum, p, i) => sum + p * i, 0);
      if (typeof answer.score !== "number" || !Number.isFinite(answer.score) || answer.score < 0 || answer.score > keys.length - 1 || Math.abs(answer.score - mean) > 1e-5) return fail();
      answers[id] = { type: "score", score: answer.score, probabilities, confidence: answer.confidence };
    }
  }
  return { model: JEV_MODEL_ID, answers, usage: { inputTokens: usage.input_tokens as number, outputTokens: usage.output_tokens as number } };
}

/** Replay validates the numeric projection without retaining the original potentially-private rubrics. */
export function validateNumericAnswers(value: unknown): NumericAnswers {
  if (!isRecord(value) || Object.keys(value).length === 0 || Object.keys(value).length > JEV_MAX_QUESTIONS) return fail();
  for (const [id, answer] of Object.entries(value)) {
    if (!/^q\d{1,2}$/.test(id) || !isRecord(answer)) return fail();
    if (answer.type === "noul") {
      if (!exactKeys(answer, ["type", "noul"]) || !probability(answer.noul)) return fail();
      continue;
    }
    if (answer.type !== "choice" && answer.type !== "score") return fail();
    const numberKey = answer.type === "choice" ? "choiceIndex" : "score";
    if (!exactKeys(answer, ["type", numberKey, "probabilities", "confidence"]) || !probability(answer.confidence)) return fail();
    const p = answer.probabilities;
    if (!Array.isArray(p) || !p.every(probability) || p.length < (answer.type === "score" ? 2 : 1) || p.length > (answer.type === "score" ? 10 : 255) || Math.abs(p.reduce((a: number, b: number) => a + b, 0) - 1) > 1e-6) return fail();
    const n = answer[numberKey];
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > p.length - 1) return fail();
    if (answer.type === "choice" && (!Number.isInteger(n) || p[n]! + 1e-6 < Math.max(...p))) return fail();
    if (answer.type === "score" && Math.abs(n - p.reduce((sum: number, v: number, i: number) => sum + i * v, 0)) > 1e-5) return fail();
  }
  return value as unknown as NumericAnswers;
}
