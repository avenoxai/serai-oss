import { check, hash, integer, object, pinned, probability, text } from "./contract.js";
import type { Answer, Draw, Question, Request, Response } from "./contract.js";

export type Transport = (request: Request, signal: AbortSignal) => Promise<unknown>;
export interface Clock { now(): number; later(fn: () => void, ms: number): unknown; cancel(handle: unknown): void }
export const clock: Clock = {
  now: () => performance.now(), later: (fn, ms) => setTimeout(fn, ms),
  cancel: handle => clearTimeout(handle as ReturnType<typeof setTimeout>)
};
function distribution(value: unknown, keys: string[], path: string): Record<string, number> {
  const row = object(value, path);
  check(Object.keys(row).length === keys.length && keys.every(k => Object.hasOwn(row, k)), `${path}: exact declared option/level keys required`);
  const result = Object.fromEntries(keys.map(k => [k, probability(row[k], `${path}.${k}`)]));
  check(Math.abs(Object.values(result).reduce((a, b) => a + b, 0) - 1) <= 1e-5, `${path}: probabilities must sum to 1`);
  return result;
}
export function validateRequest(request: Request): void {
  pinned(request.model); const state = request.state;
  check(typeof state === "string" || (typeof state === "object" && state !== null), "state: text, object or array required");
  const questions = object(request.questions, "questions");
  check(Object.keys(questions).length > 0, "questions: at least one question required");
  for (const [key, unknown] of Object.entries(questions)) {
    const q = object(unknown, `questions.${key}`) as unknown as Question;
    text(q.instructions, `questions.${key}.instructions`);
    check(["noul", "choice", "score"].includes(q.type), `questions.${key}.type: unsupported primitive`);
    if (q.type === "choice") {
      const criteria = object(q.criteria, `questions.${key}.criteria`);
      integer(Object.keys(criteria).length, "choice option count", 1, 255);
      Object.values(criteria).forEach(x => { if (x !== null) text(x, "choice description"); });
    } else if (q.type === "score") {
      check(Array.isArray(q.criteria), "score.criteria: ordered array required");
      integer(q.criteria.length, "score level count", 2, 10); q.criteria.forEach(x => text(x, "score level"));
    } else if (q.criteria !== undefined) {
      text(q.criteria.true, "noul.criteria.true"); text(q.criteria.false, "noul.criteria.false");
    }
  }
  hash(request); // Reject non-JSON and nonfinite content before egress.
}
export function validateResponse(request: Request, raw: unknown): Response {
  validateRequest(request);
  const row = object(raw, "response"), source = object(row.answers, "answers"), extras: string[] = [];
  const extra = (obj: Record<string, unknown>, known: string[], prefix: string) => {
    extras.push(...Object.keys(obj).filter(k => !known.includes(k)).map(k => `${prefix}.${k}`));
  };
  extra(row, ["model", "answers", "usage"], "response");
  extra(source, Object.keys(request.questions), "answers");
  const answers: Record<string, Answer> = {};
  for (const [key, question] of Object.entries(request.questions)) {
    const path = `answers.${key}`, a = object(source[key], path);
    check(a.type === undefined || a.type === question.type, `${path}.type: must match asked ${question.type}`);
    if (question.type === "noul") {
      extra(a, ["type", "noul"], path);
      answers[key] = { type: "noul", noul: probability(a.noul, `${path}.noul`) };
    } else {
      const confidence = probability(a.confidence, `${path}.confidence`);
      if (question.type === "choice") {
        extra(a, ["type", "choice", "probabilities", "confidence"], path);
        const probabilities = distribution(a.probabilities, Object.keys(question.criteria), `${path}.probabilities`);
        const choice = text(a.choice, `${path}.choice`);
        check(Object.hasOwn(probabilities, choice), `${path}.choice: undeclared option`);
        check(probabilities[choice]! >= Math.max(...Object.values(probabilities)) - 1e-5, `${path}.choice: not a highest-probability option`);
        answers[key] = { type: "choice", choice, probabilities, confidence };
      } else {
        extra(a, ["type", "score", "probabilities", "legend", "confidence"], path);
        const keys = question.criteria.map((_, i) => String(i));
        const probabilities = distribution(a.probabilities, keys, `${path}.probabilities`);
        const legend = object(a.legend, `${path}.legend`);
        check(Object.keys(legend).length === keys.length && keys.every(k => legend[k] === question.criteria[Number(k)]), `${path}.legend: must describe every requested level`);
        const expected = keys.reduce((sum, k) => sum + Number(k) * probabilities[k]!, 0);
        check(typeof a.score === "number" && Number.isFinite(a.score) && Math.abs(a.score - expected) <= 1e-4,
          `${path}.score: must equal probability-weighted level index`);
        answers[key] = { type: "score", score: a.score, probabilities, legend: legend as Record<string, string>, confidence };
      }
    }
  }
  const usage = object(row.usage, "usage"); extra(usage, ["input_tokens", "output_tokens"], "usage");
  return { model: text(row.model, "response.model"), answers, extras,
    usage: { input_tokens: integer(usage.input_tokens, "usage.input_tokens"), output_tokens: integer(usage.output_tokens, "usage.output_tokens") } };
}
/** No retries: every attempted request remains a separately observable draw. */
export async function measure(request: Request, transport: Transport, options: {
  workspaceId: string; cellIndex: number; repeat: number; hardBudgetMs: number; clock?: Clock;
}): Promise<Draw> {
  validateRequest(request); integer(options.hardBudgetMs, "hardBudgetMs", 1, 60000);
  const time = options.clock ?? clock, start = time.now(), abort = new AbortController();
  let timer: unknown, timedOut = false, raw: unknown = null, status: Draw["status"] = "ok", error: string | null = null;
  let answeredModel: string | null = null;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = time.later(() => { timedOut = true; abort.abort(); reject(new Error("hard timeout")); }, options.hardBudgetMs);
    });
    raw = await Promise.race([Promise.resolve().then(() => transport(request, abort.signal)), deadline]);
    if (raw && typeof raw === "object" && typeof (raw as Record<string, unknown>).model === "string")
      answeredModel = (raw as Record<string, string>).model!;
    try { hash(raw); answeredModel = validateResponse(request, raw).model; check(answeredModel === request.model, "response.model: pinned model mismatch"); }
    catch (failure) { status = "invalid"; error = failure instanceof Error ? failure.message : "response: invalid"; }
  } catch { status = timedOut ? "timeout" : "error"; error = timedOut ? "hard timeout" : "transport failed (body/credentials not logged)"; }
  finally { time.cancel(timer); }
  try { hash(raw); } catch { raw = { invalidTransportValue: typeof raw }; answeredModel = null; status = "invalid"; error = "response: non-JSON transport value"; }
  const elapsedMs = timedOut ? options.hardBudgetMs : Math.max(0, time.now() - start);
  const base = { workspaceId: options.workspaceId, cellIndex: options.cellIndex, repeat: options.repeat,
    requestHash: hash(request), requestedModel: request.model, answeredModel,
    answeredInputHash: answeredModel ? hash({ ...request, model: answeredModel }) : null,
    status, elapsedMs, raw, error };
  return { ...base, hash: hash(base) };
}
/** Call only after the master flag. The caller owns key lookup; never persist it. */
export function liveTransport(readKey: () => string | undefined, fetcher: typeof fetch = fetch): Transport {
  const key = readKey(); check(key?.trim(), "live mode requires TYPESAFE_API_KEY; no request sent");
  return async (request, signal) => {
    const response = await fetcher("https://api.typesafe.ai/v1/systemone", {
      method: "POST", redirect: "error", signal,
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify(request)
    });
    check(response.ok, `HTTP ${response.status}`);
    const body = await response.text(); check(body.length <= 2_000_000, "response too large");
    return JSON.parse(body) as unknown;
  };
}
/** Schema fixture, NOT a simulated measure of model skill. Exactly the documented HTTP fields, including type; never Noul confidence. */
export const fakeTransport: Transport = async request => ({
  model: request.model,
  answers: Object.fromEntries(Object.entries(request.questions).map(([id, q]) => {
    if (q.type === "noul") return [id, { type: "noul", noul: 0.5 }];
    const keys = q.type === "score" ? q.criteria.map((_, i) => String(i)) : Object.keys(q.criteria);
    const probabilities = Object.fromEntries(keys.map(k => [k, 1 / keys.length]));
    return [id, q.type === "choice" ? { type: "choice", choice: keys[0], probabilities, confidence: 0 } : {
      type: "score", score: (keys.length - 1) / 2, probabilities, confidence: 0,
      legend: Object.fromEntries(q.criteria.map((description, i) => [String(i), description]))
    }];
  })),
  usage: { input_tokens: 0, output_tokens: 0 }
});
