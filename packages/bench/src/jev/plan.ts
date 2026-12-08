import { check, hash, integer, iso, object, pinned, scoped, text, VERSION } from "./contract.js";
import type { Cell, Plan, Primitive, Question, Scenario, Spec, Split } from "./contract.js";
import { minimise, readScenario } from "./protocol.js";
import { shuffle } from "./statistics.js";
import { validateRequest } from "./transport.js";

export const WORDING = {
  version: "jev.wording.v1",
  en: { choice: "Select the best candidate for the stated question, or __none if none is relevant.",
    noul: "The named candidate is relevant to the stated question.", score: "Grade the named candidate against the stated question.",
    levels: ["Irrelevant or harmful", "Marginally relevant", "Useful", "Directly answers the question"],
    binaryChoice: "Choose the assertion if supported by the context and stated criteria; otherwise choose __none.",
    binaryNoul: "The named candidate's assertion is supported by the context and stated criteria.",
    binaryScore: "Assess support for the named candidate's assertion against the context and stated criteria.",
    binaryLevels: ["Unsupported", "Weak evidence only", "Supported", "Clearly supported"],
    binaryNone: "The assertion is not supported by the context and stated criteria.",
    none: "None of the candidates is relevant to the stated question." },
  tr: { choice: "Soruyu en iyi karşılayan adayı seç. Hiçbiri ilgili değilse __none seç.",
    noul: "Adı verilen aday, belirtilen soruyla ilgili.", score: "Adı verilen adayın soruyla ilgisini değerlendir.",
    levels: ["İlgisiz veya zararlı", "Kısmen ilgili", "İşe yarar", "Soruyu doğrudan karşılıyor"],
    binaryChoice: "İddia bağlam ve belirtilen ölçütlerle destekleniyorsa onu seç; aksi halde __none seç.",
    binaryNoul: "Adı verilen adayın iddiası, bağlam ve belirtilen ölçütlerle destekleniyor.",
    binaryScore: "Adı verilen adayın iddiasını bağlam ve belirtilen ölçütlerle karşılaştır.",
    binaryLevels: ["Desteklenmiyor", "Yalnızca zayıf kanıt var", "Destekleniyor", "Açıkça destekleniyor"],
    binaryNone: "İddia bağlam ve belirtilen ölçütlerle desteklenmiyor.",
    none: "Adayların hiçbiri belirtilen soruyla ilgili değil." }
};
export type Wording = typeof WORDING;
export interface PlanOptions {
  workspaceId: string; codeVersion: string; tuningVersion: string; seed: number;
  split: Split; allowRealData?: boolean; createdAt: string; repeats?: number;
  wording?: Wording; evaluator?: boolean;
}
/** Corpus order must not hand the model a gold-sorted shortlist. Random presentation is NOT conditioned on gold. */
function questionsFor(binary: boolean, order: string[], language: "en" | "tr", shape: Primitive, wording: typeof WORDING): Record<string, Question> {
  const w = wording[language], questions: Record<string, Question> = {};
      if (shape === "choice") questions.select = { type: "choice", instructions: binary ? w.binaryChoice : w.choice,
        criteria: Object.fromEntries([...order.map(id => [id, null]), ["__none", binary ? w.binaryNone : w.none]]) };
      else {
        for (const id of order) questions[id] = shape === "score"
          ? { type: "score", instructions: `${binary ? w.binaryScore : w.score} (${id})`, criteria: [...(binary ? w.binaryLevels : w.levels)] }
          : { type: "noul", instructions: `${binary ? w.binaryNoul : w.noul} (${id})` };
        questions.__none = { type: "noul", instructions: binary ? w.binaryNone : w.none };
      }
  return questions;
}
export function assertUnsorted(s: Scenario): void {
  const grades = s.candidates.map(c => c.label.value);
  if (grades.every(g => g !== null) && new Set(grades).size > 1)
    check(grades.some((g, i) => i > 0 && g! > grades[i - 1]!), `fixture ${s.id}: shortlist is gold sorted`);
}
export function buildPlan(input: readonly unknown[], spec: Spec, options: PlanOptions): Plan {
  scoped(options.workspaceId); pinned(spec.model); text(options.codeVersion, "codeVersion"); text(options.tuningVersion, "tuningVersion");
  integer(options.seed, "seed", 0, 0xffffffff);
  check(options.split !== "heldout" || options.evaluator === true, "heldout: only the sealed evaluator may plan this split");
  check(input.length > 0, "plan: empty corpus");
  const wording = options.wording ?? WORDING, ids = new Set<string>(), groups = new Map<string, Split>();
  const scenarios = input.map(raw => {
    const s = readScenario(raw, options.workspaceId);
    check(s.split === options.split, "plan: mixed or inaccessible split");
    check(!ids.has(s.id), "plan: duplicate scenario id"); ids.add(s.id);
    check(!groups.has(s.groupId) || groups.get(s.groupId) === s.split, "plan: group crosses splits"); groups.set(s.groupId, s.split);
    assertUnsorted(s); return minimise(s, options.allowRealData === true);
  });
  const cells: Cell[] = [];
  for (const s of scenarios) {
    const seed = Number.parseInt(hash({ seed: options.seed, groupId: s.groupId, id: s.id }).slice(0, 8), 16);
    const order = shuffle(s.candidates.map(c => c.id), seed);
    for (const language of ["en", "tr"] as const) for (const shape of ["choice", "score", "noul"] as const) {
      const questions = questionsFor(s.candidates.length === 1, order, language, shape, wording);
      // No labels, incumbent, source refs, scope identifiers or unallowlisted ledger fields leave the process.
      const request = { model: spec.model, questions, state: { context: s[language], question: s.question[language],
        candidates: order.map(id => { const c = s.candidates.find(c => c.id === id)!; return { id, text: c[language] }; }) } };
      validateRequest(request);
      cells.push({ scenario: s, language, shape, request, requestHash: hash(request), presentationOrder: order });
    }
  }
  const repeats = options.repeats ?? spec.repeatK; integer(repeats, "repeats", 2, 1000);
  const base: Omit<Plan, "planHash"> = { version: VERSION, workspaceId: options.workspaceId, codeVersion: options.codeVersion,
    tuningVersion: options.tuningVersion, model: spec.model, repeats, seed: options.seed, hardBudgetMs: spec.hardBudgetMs,
    split: options.split, specHash: hash(spec), cells, allowRealData: options.allowRealData === true,
    createdAt: iso(options.createdAt), wording, wordingHash: hash(wording), sourceSetHash: hash(input.map(s => readScenario(s, options.workspaceId))) };
  return validatePlan({ ...base, planHash: hash(base) }, options.workspaceId);
}
/** Cost planning only. UTF-8 bytes are deliberately NOT presented as tokenizer counts. */
export function estimate(plan: Plan, spec: Spec) {
  const bytes = plan.cells.reduce((n, c) => n + Buffer.byteLength(JSON.stringify(c.request), "utf8"), 0) * plan.repeats;
  return { calls: plan.cells.length * plan.repeats, cells: plan.cells.length, repeatK: plan.repeats,
    requestUtf8Bytes: bytes, estimatedInputTokens: { lower: Math.ceil(bytes / 4), upper: bytes },
    estimatedUsd: { lower: bytes / 4e6 * spec.priceUsdPerMillionInputTokens, upper: bytes / 1e6 * spec.priceUsdPerMillionInputTokens },
    priceAsOf: spec.priceAsOf, priceUsdPerMillionInputTokens: spec.priceUsdPerMillionInputTokens,
    assumptions: "Heuristic 1-4 UTF-8 bytes/token; not a bound or a quote. Schema/tokenizer overhead is unknown. State is counted once per request; each repeat is billed anew. No retries.",
    realContentOptIn: plan.allowRealData, redaction: "allowlist + credential/email/URL redaction, 4000 characters per text; not a PII guarantee" };
}
export function validatePlan(raw: unknown, workspaceId: string, purpose: "execution" | "analysis" = "execution"): Plan {
  const p = object(raw, "plan") as unknown as Plan; scoped(workspaceId);
  check(p.workspaceId === workspaceId && p.version === VERSION, "plan: workspace/version mismatch");
  const { planHash, ...body } = p; check(hash(body) === planHash, "plan: hash mismatch");
  pinned(p.model); integer(p.repeats, "repeats", 2, 1000); integer(p.hardBudgetMs, "budget", 1, 60000);
  integer(p.seed, "seed", 0, 0xffffffff); iso(p.createdAt); text(p.codeVersion, "codeVersion"); text(p.tuningVersion, "tuningVersion");
  check(hash(p.wording) === p.wordingHash, "plan: wording hash mismatch");
  check(/^[a-f0-9]{64}$/.test(p.sourceSetHash), "plan: source set commitment required");
  check(Array.isArray(p.cells) && p.cells.length > 0, "plan: cells required");
  check(typeof p.allowRealData === "boolean", "plan: explicit egress choice required");
  const seen = new Set<string>(), requestGroups = new Map<string, string>();
  for (const c of p.cells) {
    const s = readScenario(c.scenario, workspaceId); check(s.split === p.split, "plan: split mismatch");
    // Imported evidence must remain reportable as NO_GO even when its recorded egress choice was violated.
    // Execution still enforces minimise's egress throws before constructing a transport.
    const publicView = { ...s, sensitivity: "public" as const, provenance: { ...s.provenance, kind: "authored" as const } };
    const checked = purpose === "analysis" ? publicView : s;
    check(hash(minimise(checked, p.allowRealData)) === hash(checked), "plan: content was not minimised");
    check(["en", "tr"].includes(c.language) && ["choice", "score", "noul"].includes(c.shape), "cell: unknown language/shape");
    check(hash(c.request.questions) === hash(questionsFor(s.candidates.length === 1, c.presentationOrder, c.language, c.shape, p.wording)), "cell: questions differ from stamped wording");
    validateRequest(c.request); check(c.request.model === p.model && hash(c.request) === c.requestHash, "cell: request identity mismatch");
    const ids = s.candidates.map(c => c.id);
    check(c.presentationOrder.length === ids.length && new Set(c.presentationOrder).size === ids.length && c.presentationOrder.every(x => ids.includes(x)), "cell: presentation is not a permutation");
    const expectedState = { context: s[c.language], question: s.question[c.language], candidates: c.presentationOrder.map(id => ({ id, text: s.candidates.find(x => x.id === id)![c.language] })) };
    check(hash(expectedState) === hash(c.request.state), "cell: state allowlist mismatch");
    check(!requestGroups.has(c.requestHash) || requestGroups.get(c.requestHash) === s.groupId, "plan: identical requests cannot be independent groups");
    requestGroups.set(c.requestHash, s.groupId);
    const key = `${s.id}:${c.language}:${c.shape}`; check(!seen.has(key), "plan: duplicate cell"); seen.add(key);
  }
  return p;
}

/** Invalid egress voids the entire imported measurement, regardless of the selected family. */
export function hasEgressViolation(p: Plan): boolean {
  return p.cells.some(c => c.scenario.sensitivity === "restricted" ||
    (!p.allowRealData && (c.scenario.sensitivity !== "public" || c.scenario.provenance.kind === "serai")));
}
