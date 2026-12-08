import { afterEach, beforeEach, it, vi } from "vitest";
import { createCipheriv, createHash } from "node:crypto";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { analyse, observed, probabilityRows } from "../../src/jev/analyse.js";
import { calibrate, fitCalibration, uncertaintyBand, validateCalibration } from "../../src/jev/calibration.js";
import type { CalRow } from "../../src/jev/calibration.js";
import { canonical, hash, iso, MASTER_FLAG, PINNED_MODEL, PROMOTION_ENABLED, REGISTERED_CRITERIA_SHA256, REGISTERED_SPEC_HASH, readSpec, trusted } from "../../src/jev/contract.js";
import type { Draw, Plan, Request, Run, Scenario, Spec } from "../../src/jev/contract.js";
import { main } from "../../src/jev/cli.js";
import { decrypt, encrypt, evaluateSealed, readEvaluation } from "../../src/jev/evaluator.js";
import { starter } from "../../src/jev/fixtures.js";
import { assertUnsorted, buildPlan, estimate, validatePlan, WORDING } from "../../src/jev/plan.js";
import { assertDisjoint, assignSplit, exposureLabel, minimise, readLabel, readScenario, redact, seal, unseal } from "../../src/jev/protocol.js";
import { readJournal, run, runToFile, validateRun } from "../../src/jev/runner.js";
import { compareShadow, freezeRecipe } from "../../src/jev/shadow.js";
import type { ShadowSidecar } from "../../src/jev/shadow.js";
import { binomialUpper, bootstrap, latency, ndcg, rankingBaselines, recall, reliability, riskCoverage, shuffle, variance } from "../../src/jev/statistics.js";
import { fakeTransport, liveTransport, measure, validateRequest, validateResponse } from "../../src/jev/transport.js";
import type { Clock, Transport } from "../../src/jev/transport.js";

// Standalone registered suite; exported registration remains reusable.
// TEST_* adjudication identities below are synthetic schema fixtures, never claims of human review.
export type Register = (name: string, fn: () => void | Promise<void>, timeout?: number) => unknown;
const tempDirs: string[] = [];
function tempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix)); tempDirs.push(dir); return dir;
}
const NOW = "2026-09-21T00:00:00.000Z", WS = "ws_jev_test";
const spec = () => readSpec(JSON.parse(readFileSync(new URL("../../jev/criteria.v1.json", import.meta.url), "utf8")));
const clone = <T>(value: T): T => structuredClone(value);
const close = (actual: number, expected: number, epsilon = 1e-10) => assert.ok(Math.abs(actual - expected) <= epsilon, `${actual} != ${expected}`);
const request = (): Request => ({ model: PINNED_MODEL, state: "authored schema fixture", questions: {
  n: { type: "noul", instructions: "Is this urgent?" },
  c: { type: "choice", instructions: "Choose.", criteria: { yes: "yes", no: "no" } },
  s: { type: "score", instructions: "Grade.", criteria: ["bad", "neutral", "good"] }
} });
function gold(s: Scenario): Scenario {
  const result = clone(s);
  result.candidates.forEach(c => { c.label.adjudication = { annotators: ["TEST_ANNOTATOR_A", "TEST_ANNOTATOR_B"], adjudicator: "TEST_ADJUDICATOR",
    evidenceHash: hash({ testOnly: true, id: c.id, label: c.label.value }), labelHash: hash({ value: c.label.value, why: c.label.why, origin: c.label.origin }), rationale: "Synthetic test evidence; not human adjudication." }; });
  return result;
}
function plan(scenarios: Scenario[] = [starter(WS)[0]!], override: Partial<Parameters<typeof buildPlan>[2]> = {}, policy = spec()): Plan {
  return buildPlan(scenarios, policy, { workspaceId: WS, codeVersion: "TEST_CODE_VERSION", tuningVersion: "TEST_TUNING_VERSION", seed: 43,
    split: "development", createdAt: NOW, repeats: 2, ...override });
}
class ManualClock implements Clock {
  time = 0; tasks = new Map<number, { at: number; fn: () => void }>(); serial = 0;
  now = () => this.time;
  later = (fn: () => void, ms: number) => { const id = ++this.serial; this.tasks.set(id, { at: this.time + ms, fn }); return id; };
  cancel = (handle: unknown) => { this.tasks.delete(handle as number); };
  advance(ms: number) { this.time += ms; for (const [id, task] of this.tasks) if (task.at <= this.time) { this.tasks.delete(id); task.fn(); } }
}
const drawOptions = (clock: Clock) => ({ workspaceId: WS, cellIndex: 0, repeat: 0, hardBudgetMs: 2000, clock });
async function fakeRun(p = plan(), policy = spec()): Promise<Run> {
  const result = await run({ enabled: true, mode: "fake", plan: p, spec: policy, clock: new ManualClock(), createTransport: () => fakeTransport });
  assert.ok("draws" in result); return result;
}
function calRows(split: "calibration" | "validation", prefix: string, n = 240): CalRow[] {
  return Array.from({ length: n }, (_, i) => ({ workspaceId: WS, model: PINNED_MODEL, primitive: "noul", event: "candidate-relevant", wordingHash: hash(WORDING),
    questionHash: "TEST_QUESTION_HASH", groupId: `${prefix}-${i}`, itemId: `${prefix}-${i}`, split, adjudicated: true, mode: "live",
    p: i % 2 ? .8 : .2, y: i % 2 ? 1 : 0 }));
}
function fitted() {
  const rows = calRows("calibration", "train"), first = rows[0]!;
  const scope = { workspaceId: WS, model: PINNED_MODEL, primitive: first.primitive, event: first.event, wordingHash: first.wordingHash, questionHash: null };
  return { rows, scope, map: fitCalibration(rows, scope) };
}
async function smallShadow(policy = spec(), groupId = "TEST_HELDOUT_GROUP") {
  const scenario = gold(starter(WS)[0]!); scenario.id = "heldout-small"; scenario.groupId = groupId;
  scenario.split = "heldout"; scenario.incumbent.source = "shadow";
  const result = clone(await fakeRun(plan([scenario], { split: "heldout", evaluator: true }, policy), policy)); result.mode = "shadow";
  const recipe = freezeRecipe(await fakeRun(plan(undefined, {}, policy), policy), policy, { family: "F1", shape: "noul", language: "en", threshold: .5,
    calibrationId: null, heldoutCommitment: result.plan.sourceSetHash }, NOW);
  const sidecars: ShadowSidecar[] = result.draws.map(d => {
    const c = result.plan.cells[d.cellIndex]!, decision = hash({ order: c.scenario.incumbent.order, positive: c.scenario.incumbent.positive });
    return { workspaceId: WS, cellIndex: d.cellIndex, repeat: d.repeat, mode: "shadow", requestHash: d.requestHash,
      recordedAt: NOW, incumbentDecisionHash: decision, observedDecisionHash: decision };
  });
  return { result, recipe, sidecars };
}
function restampPlan(p: Plan) { const { planHash, ...body } = p; p.planHash = hash(body); }
export function registerJevConformance(register: Register): void {
  const test: Register = (name, fn, timeout) => register(name, async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async () => { throw new Error("Conformance suite forbids live network calls"); };
    try { await fn(); } finally { globalThis.fetch = original; }
  }, timeout);
  test("Jev / preregistration pins final file bytes and semantic identity", () => {
    const bytes = readFileSync(new URL("../../jev/criteria.v1.json", import.meta.url));
    assert.equal(REGISTERED_CRITERIA_SHA256, createHash("sha256").update(bytes).digest("hex"));
    assert.equal(REGISTERED_SPEC_HASH, hash(spec()));
  });
  test("Jev / relaxed criteria are explicitly unregistered in CLI analysis and shadow", async () => {
    const dir = tempDir("jev-criteria-");
    try {
      const policy = clone(spec()); policy.families.F1.minGroups = 2; policy.families.F1.maxRiskUpper = 1;
      const criteria = join(dir, "relaxed.json"), journal = join(dir, "run.jsonl"); writeFileSync(criteria, JSON.stringify(policy));
      await runToFile(journal, { enabled: true, mode: "fake", plan: plan(undefined, {}, policy), spec: policy, clock: new ManualClock(), createTransport: () => fakeTransport });
      const report = await main(["analyse", "--workspace", WS, "--input", journal, "--criteria", criteria]) as ReturnType<typeof analyse>;
      assert.equal(report.registeredSpec, false); assert.equal(report.specHash, hash(policy));
      const shadow = await smallShadow(policy);
      assert.equal(compareShadow(shadow.result, shadow.sidecars, policy, shadow.recipe).registeredSpec, false);
      const original = await smallShadow();
      assert.equal(analyse(original.result, spec()).registeredSpec, true);
      assert.equal(compareShadow(original.result, original.sidecars, spec(), original.recipe).registeredSpec, true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  for (const id of ["bad:id", "bad id", "bad/id", "bad.id"]) test(`Jev / scenario identity rejects ambiguous id ${id}`, () => {
    const s = starter(WS)[0]!; s.id = id; assert.throws(() => readScenario(s, WS), /scenario: unsafe id/);
  });
  test("Jev / fake calibration blocks are explicitly diagnostic and expose base rates", async () => {
    const r = await fakeRun(plan([gold(starter(WS)[0]!)]));
    const fake = analyse(r, spec()); assert.ok(fake.calibration.length > 0);
    assert.ok(fake.calibration.every(c => c.diagnosticOnly === true));
    for (const c of fake.calibration) {
      const rows = fake.probabilities.filter(r => `${r.primitive}:${r.event}` === c.key);
      close(c.positiveRate!, rows.reduce((n, r) => n + r.y, 0) / rows.length);
    }
    r.mode = "live"; // Synthetic stored DTO solely to test report attribution, never a live call.
    assert.ok(analyse(r, spec()).calibration.every(c => c.diagnosticOnly === false));
    assert.equal(reliability([], 43).positiveRate, null);
  });
  test("Jev / CLI native exporters write bench and J6 drafts", async () => {
    const dir = tempDir("jev-native-cli-"), benchOut = join(dir, "bench.json"), j6Out = join(dir, "j6.json");
    await main(["bench-drafts", "--workspace", WS, "--input", fileURLToPath(new URL("../../corpus/public", import.meta.url)), "--out", benchOut]);
    const drafts = JSON.parse(readFileSync(benchOut, "utf8")) as Scenario[];
    assert.ok(drafts.length > 0); assert.ok(drafts.every(s => s.workspaceId === WS && /^[\w-]+$/.test(s.id)));
    assert.ok(drafts.every(s => s.incumbent.source === "replayed"));
    const input = join(dir, "records.json"); writeFileSync(input, JSON.stringify([{ workspaceId: WS, id: "TEST_RECEIPT", groupId: "TEST_GROUP",
      recordedAt: NOW, record: { toolName: "Bash" }, summary: { en: "Run a local build.", tr: "Yerelde derleme yap." } }]));
    await main(["j6-export", "--workspace", WS, "--input", input, "--out", j6Out]);
    const exported = JSON.parse(readFileSync(j6Out, "utf8")); assert.equal(exported.counts["uninspected-shell"], 1);
    assert.equal(exported.scenarios.length, 1); assert.equal(readScenario(exported.scenarios[0], WS).incumbent.positive, "unknown");
  });
  test("Jev / CLI measurement calibration and sealed shadow commands stay offline", async () => {
    const dir = tempDir("jev-workflow-cli-");
    const put = (name: string, value: unknown) => { const path = join(dir, name); writeFileSync(path, JSON.stringify(value)); return path; };
    const env = { [MASTER_FLAG]: "1", SERAI_JEV_EVAL_KEY: Buffer.alloc(32, 0x43).toString("hex"), SERAI_JEV_EVAL_STATE_DIR: join(dir, "claims") };
    const invoke = (command: string, ...args: string[]) => main([command, "--workspace", WS, ...args], env);
    const sources = await invoke("sources") as { families: object }; assert.equal(Object.keys(sources.families).length, 7);
    const starterOut = join(dir, "starter.json"); await invoke("starter", "--out", starterOut);
    assert.equal(JSON.parse(readFileSync(starterOut, "utf8")).length, 30);
    const input = put("development.json", [starter(WS)[0]!]), journal = join(dir, "fake.jsonl");
    const common = ["--input", input, "--code-version", "TEST_CODE_VERSION", "--tuning-version", "TEST_TUNING_VERSION"];
    const budget = await invoke("dry-run", ...common) as { calls: number }; assert.equal(budget.calls, 72);
    await invoke("fake", ...common, "--out", journal); assert.equal(readJournal(journal, WS).draws.length, 72);
    const calibrationOut = join(dir, "calibration.json");
    await invoke("calibrate", "--input", put("train.json", calRows("calibration", "train")), "--validation", put("validate.json", calRows("validation", "validate")), "--out", calibrationOut);
    assert.ok(JSON.parse(readFileSync(calibrationOut, "utf8")).id);
    const analysisOut = join(dir, "analysis.json"); await invoke("analyse", "--input", journal, "--calibration", calibrationOut, "--out", analysisOut);
    assert.equal(JSON.parse(readFileSync(analysisOut, "utf8")).mode, "fake");
    const heldout = gold(starter(WS)[2]!); heldout.groupId = "TEST_UNSEEN_GROUP"; heldout.split = "heldout";
    const sealedOut = join(dir, "sealed.json"), recipeOut = join(dir, "recipe.json"), evaluationOut = join(dir, "evaluation.jsonl");
    await invoke("seal", "--input", put("heldout.json", [heldout]), "--out", sealedOut);
    const sealed = JSON.parse(readFileSync(sealedOut, "utf8"));
    await invoke("freeze", "--input", journal, "--family", "F1", "--shape", "noul", "--language", "en", "--threshold", ".5", "--commitment", sealed.commitment, "--out", recipeOut);
    await invoke("evaluate", "--fake", "--input", sealedOut, "--recipe", recipeOut, "--out", evaluationOut);
    const report = await invoke("report-heldout", "--input", evaluationOut) as { registeredSpec: boolean; warnings: string[] };
    assert.equal(report.registeredSpec, true); assert.ok(report.warnings.some(w => w.includes("SCHEMA FAKE")));
    await assert.rejects(invoke("evaluate", "--fake", "--input", sealedOut, "--recipe", recipeOut, "--out", join(dir, "retry")), /EEXIST/);
    const shadow = await smallShadow();
    const comparison = await invoke("shadow", "--input", put("shadow.json", { run: shadow.result, sidecars: shadow.sidecars }), "--recipe", put("shadow-recipe.json", shadow.recipe)) as ReturnType<typeof compareShadow>;
    assert.equal(comparison.verdict, "INSUFFICIENT_EVIDENCE"); assert.deepEqual(comparison.kills, []); assert.equal(comparison.promotionEnabled, false);
  });
  test("Jev / documented HTTP fake has exact fields and never Noul confidence", async () => {
    const q = request(), raw = await fakeTransport(q, new AbortController().signal) as { answers: Record<string, Record<string, unknown>> };
    assert.equal(raw.answers.n!.confidence, undefined); assert.equal(raw.answers.s!.type, "score");
    const parsed = validateResponse(q, raw); assert.equal(parsed.answers.n!.type, "noul"); assert.equal(parsed.answers.s!.type, "score");
    assert.deepEqual(parsed.extras, []); assert.deepEqual(Object.keys(raw.answers.s!).sort(), ["confidence", "legend", "probabilities", "score", "type"]);
  });
  for (const path of ["model", "usage", "usage.input_tokens", "usage.output_tokens", "answers.n.noul", "answers.c.confidence", "answers.c.choice", "answers.c.probabilities", "answers.s.legend", "answers.s.score", "answers.s.confidence"]) {
    test(`Jev / rejects missing documented field ${path}`, async () => {
      const raw = await fakeTransport(request(), new AbortController().signal) as Record<string, unknown>;
      const parts = path.split("."); let target = raw;
      for (const part of parts.slice(0, -1)) target = target[part] as Record<string, unknown>;
      delete target[parts.at(-1)!];
      assert.throws(() => validateResponse(request(), raw), new RegExp(path === "model" ? "response.model" : path.replaceAll(".", "\\.")));
    });
  }
  for (const value of [-.1, 1.1, NaN, Infinity, "0.5", null]) test(`Jev / rejects malformed probability ${String(value)}`, async () => {
    const raw = await fakeTransport(request(), new AbortController().signal) as { answers: Record<string, Record<string, unknown>> };
    raw.answers.n!.noul = value; assert.throws(() => validateResponse(request(), raw), /answers.n.noul/);
  });
  test("Jev / independent literal wire fixture also works without optional type", () => {
    const raw = { model: "jev-1.13.0", answers: { n: { noul: .7 }, c: { choice: "no", probabilities: { yes: .2, no: .8 }, confidence: .6 },
      s: { score: 1.05, legend: { "0": "bad", "1": "neutral", "2": "good" }, probabilities: { "0": 0, "1": .95, "2": .05 }, confidence: .92 } },
      usage: { input_tokens: 304, output_tokens: 18 } };
    const result = validateResponse(request(), raw); assert.equal(result.answers.s!.type, "score"); assert.deepEqual(result.extras, []);
  });
  test("Jev / optional type is checked when present", async () => {
    const raw = await fakeTransport(request(), new AbortController().signal) as { answers: Record<string, Record<string, unknown>> };
    raw.answers.n!.type = "noul"; validateResponse(request(), raw); raw.answers.n!.type = "score";
    assert.throws(() => validateResponse(request(), raw), /must match asked noul/);
  });
  test("Jev / extras are recorded but Noul confidence is not normalized", async () => {
    const raw = await fakeTransport(request(), new AbortController().signal) as { answers: Record<string, Record<string, unknown>>; trace?: string };
    raw.trace = "TEST_TRACE"; raw.answers.n!.confidence = .99;
    const parsed = validateResponse(request(), raw); assert.deepEqual(parsed.extras.sort(), ["answers.n.confidence", "response.trace"]);
    assert.equal("confidence" in parsed.answers.n!, false);
  });
  for (const mutation of ["sum", "key", "winner", "legend", "weighted"]) test(`Jev / rejects inconsistent ${mutation}`, async () => {
    const raw = await fakeTransport(request(), new AbortController().signal) as { answers: Record<string, Record<string, unknown>> };
    if (mutation === "sum") raw.answers.c!.probabilities = { yes: .9, no: .9 };
    if (mutation === "key") raw.answers.c!.probabilities = { yes: .5, other: .5 };
    if (mutation === "winner") { raw.answers.c!.probabilities = { yes: .1, no: .9 }; raw.answers.c!.choice = "yes"; }
    if (mutation === "legend") raw.answers.s!.legend = { "0": "wrong", "1": "neutral", "2": "good" };
    if (mutation === "weighted") raw.answers.s!.score = .1;
    assert.throws(() => validateResponse(request(), raw), /sum to 1|exact declared|highest-probability|legend|weighted/);
  });
  test("Jev / rejects unpinned aliases before transport", () => {
    const q = request(); q.model = "jev-latest"; assert.throws(() => validateRequest(q), /pin a version/);
  });
  test("Jev / validates choice and score cardinality", () => {
    const q = request(); q.questions.s = { type: "score", instructions: "Grade.", criteria: ["one"] };
    assert.throws(() => validateRequest(q), /score level count/);
    q.questions.s = { type: "score", instructions: "Grade.", criteria: ["zero", "one"] };
    q.questions.c = { type: "choice", instructions: "Pick.", criteria: Object.fromEntries(Array.from({ length: 256 }, (_, i) => [String(i), null])) };
    assert.throws(() => validateRequest(q), /choice option count/);
  });
  test("Jev / canonical hashing is order-invariant and rejects non-JSON", () => {
    assert.equal(hash({ b: 2, a: 1 }), hash({ a: 1, b: 2 })); assert.notEqual(hash({ a: 1 }), hash({ a: 2 }));
    assert.throws(() => canonical({ a: undefined }), /object required/); assert.throws(() => canonical(new Date(NOW)), /plain JSON/);
  });
  test("Jev / hydrated timestamps canonicalize before scenario identity", () => {
    assert.equal(iso("2026-09-21T03:00:00+03:00"), NOW);
    const a = starter(WS)[0]!, b = clone(a); b.provenance.createdAt = "2026-09-21T00:00:00+00:00";
    assert.equal(plan([a]).planHash, plan([b]).planHash);
  });
  test("Jev / master off touches no plan, factory, key, file or transport", async () => {
    const options = { enabled: false, get plan(): Plan { throw new Error("plan read while off"); }, get createTransport(): () => Transport { throw new Error("factory read while off"); } };
    assert.deepEqual(await run(options as Parameters<typeof run>[0]), { disabled: true });
    assert.deepEqual(await runToFile("/not/a/real/path", options as Parameters<typeof run>[0]), { disabled: true });
    let keyReads = 0; const env = new Proxy({ [MASTER_FLAG]: "0" }, { get(target, key) { if (key === "TYPESAFE_API_KEY") keyReads++; return target[key as keyof typeof target]; } });
    assert.deepEqual(await main(["live"], env), { disabled: true, flag: MASTER_FLAG }); assert.equal(keyReads, 0);
    assert.equal(PROMOTION_ENABLED, false);
  });
  test("Jev / live client exits without a key and never fetches", () => {
    let calls = 0; assert.throws(() => liveTransport(() => undefined, (async () => { calls++; throw new Error("forbidden"); }) as typeof fetch), /requires TYPESAFE_API_KEY/);
    assert.equal(calls, 0);
  });
  test("Jev / live adapter uses a fixed endpoint, no redirect, and caller abort", async () => {
    let calls = 0; const signal = new AbortController().signal;
    const transport = liveTransport(() => "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx", (async (url, options) => {
      calls++; assert.equal(url, "https://api.typesafe.ai/v1/systemone"); assert.equal(options?.redirect, "error"); assert.equal(options?.signal, signal);
      return new Response(JSON.stringify(await fakeTransport(request(), signal)), { status: 200 });
    }) as typeof fetch);
    validateResponse(request(), await transport(request(), signal)); assert.equal(calls, 1);
  });
  test("Jev / hard deadline survives a transport that ignores abort", async () => {
    const time = new ManualClock(); let calls = 0;
    const pending = measure(request(), async () => { calls++; return new Promise(() => {}); }, drawOptions(time));
    await Promise.resolve(); time.advance(2000); const d = await pending;
    assert.equal(d.status, "timeout"); assert.equal(d.elapsedMs, 2000); assert.equal(calls, 1); assert.equal(time.tasks.size, 0);
  });
  test("Jev / fast rejection remains a miss without recording secret error text", async () => {
    const time = new ManualClock(), d = await measure(request(), async () => { time.advance(5); throw new Error("sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"); }, drawOptions(time));
    assert.equal(d.status, "error"); assert.equal(d.elapsedMs, 5); assert.ok(!d.error!.includes("FAKE"));
    assert.equal(latency([d], 2000).missRate, 1); assert.equal(latency([d], 2000).allAttemptsCensored.p99, 5);
  });
  test("Jev / non-JSON malformed transport is persisted as invalid evidence", async () => {
    const d = await measure(request(), async () => undefined, drawOptions(new ManualClock()));
    assert.equal(d.status, "invalid"); assert.match(d.error!, /non-JSON/); assert.ok(d.hash);
  });
  test("Jev / requested and answered versions have separate input identities", async () => {
    const d = await measure(request(), async q => ({ ...await fakeTransport(q, new AbortController().signal) as object, model: "jev-1.14.0" }), drawOptions(new ManualClock()));
    assert.equal(d.requestedModel, PINNED_MODEL); assert.equal(d.answeredModel, "jev-1.14.0");
    assert.notEqual(d.answeredInputHash, d.requestHash); assert.equal(d.answeredInputHash, hash({ ...request(), model: "jev-1.14.0" }));
  });
  test("Jev / nine fast successes plus one timeout report the honest miss rate", () => {
    const draws = [...Array.from({ length: 9 }, () => ({ status: "ok" as const, elapsedMs: 20 })), { status: "timeout" as const, elapsedMs: 2000 }];
    const result = latency(draws, 2000); close(result.missRate!, .1); assert.equal(result.successOnly.p99, 20);
    assert.equal(result.allAttemptsCensored.p99, 2000); assert.equal(result.successOnly.p99IsMaximum, true);
    assert.equal(latency([], 2000).missRate, null);
  });
  test("Jev / nearest-rank p99 maximum metadata respects the 100-sample boundary", () => {
    for (const n of [99, 100, 101]) {
      const draws = Array.from({ length: n }, (_, index) => ({ status: "ok" as const, elapsedMs: index + 1 }));
      const result = latency(draws, 2000);
      for (const series of [result.successOnly, result.allAttemptsCensored]) {
        assert.equal(series.p99, Math.ceil(.99 * n));
        assert.equal(series.p99IsMaximum, n < 100);
      }
    }
    assert.equal(latency([], 2000).successOnly.p99IsMaximum, false);
  });
  test("Jev / minority-side band is not the all-repeat distance", () => {
    const v = variance([...Array(11).fill(.9), .49], [.5], 12, [...Array(11).fill("A"), "B"]);
    close(v.thresholds[0]!.crossingRate!, 1 / 12); close(v.thresholds[0]!.minoritySideHalfWidth, .41 / 2 * 13 / 11);
    assert.ok(v.thresholds[0]!.minoritySideHalfWidth < .4); // Still narrower than the all-repeat maximum.
    close(v.topLabelFlipRate!, 1 / 12); close(v.spread!, .41); assert.ok(v.sampleSd! > 0);
  });
  test("Jev / tied crossings use both sides; zero crossing is not stability", () => {
    const moving = [...Array(6).fill(.7), ...Array(6).fill(.8)];
    const uncrossed = variance(moving, [.5], 12).thresholds[0]!;
    close(uncrossed.minoritySideHalfWidth, .1 / 2 * 13 / 11);
    close(uncrossed.crossingRateUpper!, binomialUpper(0, 12)!);
    const crossed = variance(moving, [.75], 12).thresholds[0]!;
    assert.ok(crossed.minoritySideHalfWidth >= uncrossed.minoritySideHalfWidth);
    assert.equal(crossed.crossingRateUpper, null);
    const identical = variance(Array(12).fill(.8), [.5], 12).thresholds[0]!;
    assert.equal(identical.minoritySideHalfWidth, 0); assert.match(identical.observation, /not proof/);
    close(identical.crossingRateUpper!, binomialUpper(0, 12)!);
    assert.equal(variance([0, 1], [.5], 2).thresholds[0]!.minoritySideHalfWidth, 1);
    assert.equal(variance([], [.5], 12).thresholds[0]!.crossingRateUpper, null);
    const tie = variance([.4, .6], [.5], 12); assert.equal(tie.thresholds[0]!.tiedSides, true); close(tie.thresholds[0]!.minoritySideHalfWidth, .3);
    const stable = variance([.8], [.5], 12); assert.match(stable.thresholds[0]!.observation, /not proof/); assert.equal(stable.sampleSd, null); assert.equal(stable.missingRepeats, 11);
  });
  test("Jev / grouped bootstrap is seeded and does not count repetitions as groups", () => {
    const rows = [1, 2, -1, 0].flatMap((value, i) => Array.from({ length: 3 }, () => ({ groupId: String(i), value })));
    const a = bootstrap(rows, 43, 1000), b = bootstrap(rows, 43, 1000); assert.deepEqual(a, b); assert.equal(a.groups, 4); assert.equal(a.n, 12); close(a.mean!, .5);
    assert.equal(bootstrap([{ groupId: "one", value: 1 }], 43).lo, null);
    assert.equal(bootstrap([{ groupId: "a", value: 0 }, { groupId: "b", value: 0 }], 43, 100).crossesZero, true);
  });
  test("Jev / exact one-sided risk bound does not turn zero errors into zero risk", () => {
    close(binomialUpper(0, 10)!, 1 - .05 ** .1); assert.equal(binomialUpper(10, 10), 1); assert.equal(binomialUpper(0, 0), null);
    assert.ok(binomialUpper(1, 10)! > binomialUpper(0, 10)!); assert.ok(binomialUpper(0, 500, spec().alpha)! < .01);
  });
  test("Jev / nDCG baselines and null exits preserve their different meanings", () => {
    const grades = { a: 0, b: 3, c: 1 }, ids = ["a", "b", "c"], presented = ["b", "c", "a"];
    close(ndcg(presented, grades)!, 1); assert.equal(ndcg(ids, { a: 0, b: 0, c: 0 }), null);
    const b = rankingBaselines(ids, presented, ids, grades, 43); assert.equal(b.presentationNdcg, 1); assert.ok(b.fixtureNdcg! < 1); assert.ok(b.randomMeanNdcg! < 1);
    assert.equal(recall(["b"], grades, 10), 1); assert.throws(() => ndcg(["a", "a"], grades), /duplicate/);
  });
  test("Jev / authored fixture is unsorted, naturally paired, and not human evidence", () => {
    const data = starter(WS); assert.equal(data.length, 30); assert.equal(new Set(data.map(s => s.groupId)).size, 15);
    data.forEach(s => { assertUnsorted(s); assert.notEqual(s.en, s.tr); assert.equal(s.candidates.every(c => trusted(c.label)), false); });
    const sorted = clone(data[0]!); sorted.candidates.sort((a, b) => b.label.value! - a.label.value!); assert.throws(() => assertUnsorted(sorted), /gold sorted/);
  });
  test("Jev / presentation shuffle is reproducible and not conditioned on gold", () => {
    const p = plan(); assert.deepEqual(p.cells[0]!.presentationOrder, p.cells[5]!.presentationOrder);
    assert.equal(p.planHash, plan().planHash); assert.deepEqual(shuffle([1, 2, 3, 4], 43), shuffle([1, 2, 3, 4], 43));
    assert.ok(Array.from({ length: 100 }, (_, seed) => plan(undefined, { seed }).cells[0]!.presentationOrder).some(order => order.join() === "c1,c2,c0"));
  });
  test("Jev / request does not contain label, incumbent or source-ref fields", () => {
    const serialized = JSON.stringify(plan().cells[0]!.request);
    assert.ok(!serialized.includes("adjudicat")); assert.ok(!serialized.includes("sourceRefs")); assert.ok(!serialized.includes("incumbent")); assert.ok(!serialized.includes("label"));
    assert.equal(estimate(plan(), spec()).calls, 12);
  });
  for (const field of ["workspace", "duplicates", "label", "split"]) test(`Jev / rejects malformed scenario ${field}`, () => {
    const s = clone(starter(WS)[0]!);
    if (field === "workspace") s.workspaceId = "another";
    if (field === "duplicates") s.candidates[1]!.id = s.candidates[0]!.id;
    if (field === "label") s.candidates[0]!.label.why = "";
    if (field === "split") s.split = "invented" as Scenario["split"];
    assert.throws(() => readScenario(s, WS), /workspace|duplicate|why|split/);
  });
  test("Jev / missing outcomes, ignored outcomes and agent labels never become gold", () => {
    for (const outcome of [null, undefined, "unknown", "ignored"]) { const l = exposureLabel(outcome); assert.equal(l.value, null); assert.equal(trusted(l), false); }
    assert.equal(trusted(exposureLabel("helped")), false); assert.throws(() => exposureLabel("invented"), /unsupported/);
    const l = clone(gold(starter(WS)[0]!).candidates[0]!.label); assert.equal(trusted(l), true);
    l.adjudication!.adjudicator = l.adjudication!.annotators[0]; assert.equal(trusted(l), false); assert.throws(() => readLabel(l), /independent/);
  });
  test("Jev / real data requires opt-in; restricted data never leaves", () => {
    const s = clone(starter(WS)[0]!); s.provenance.kind = "serai"; assert.throws(() => minimise(s, false), /allow-real-data/);
    s.en = "token=sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx contact test@example.com https://example.com/private?q=secret";
    const clean = minimise(s, true); assert.ok(!clean.en.includes("FAKE")); assert.ok(!clean.en.includes("test@example")); assert.ok(!clean.en.includes("q=secret"));
    assert.deepEqual(minimise(clean, true), clean); s.sensitivity = "restricted"; assert.throws(() => minimise(s, true), /never sent/);
  });
  for (const secret of ["Bearer FAKE_TEST_TOKEN", "password='FAKE_TEST_PASSWORD'", "api_key=FAKE_TEST_KEY", "cookie=FAKE_TEST_COOKIE", "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx", "test@example.com"]) {
    test(`Jev / redacts ${secret.split(/[=' ]/)[0]}`, () => assert.ok(!redact(secret).includes("FAKE_TEST") && !redact(secret).includes("test@example.com")));
  }
  test("Jev / heldout grouping is deterministic and cross-partition reuse is rejected", () => {
    assert.equal(assignSplit(WS, "one", 43), assignSplit(WS, "one", 43)); assertDisjoint([[{ groupId: "a" }, { groupId: "a" }], [{ groupId: "b" }]]);
    assert.throws(() => assertDisjoint([[{ groupId: "a" }], [{ groupId: "a" }]]), /leakage/);
    const s = clone(starter(WS)[0]!); s.split = "heldout"; assert.throws(() => plan([s], { split: "heldout" }), /sealed evaluator/);
  });
  test("Jev / encryption uses real crypto, scope binding and distinct random IVs", () => {
    const key = Buffer.alloc(32, 0x43), s = clone(starter(WS)[0]!); s.split = "heldout";
    const a = seal(WS, [s], key), b = seal(WS, [s], key); assert.notEqual(a.iv, b.iv); assert.equal(a.commitment, b.commitment);
    assert.deepEqual(unseal(a, WS, key), [s]); assert.ok(!a.ciphertext.includes(s.en));
    assert.throws(() => unseal(a, "other", key), /workspace/); assert.throws(() => unseal(a, WS, Buffer.alloc(32, 1)));
    const encrypted = encrypt({ secret: "TEST_ONLY_HELDOUT" }, WS, key); assert.deepEqual(decrypt(encrypted, WS, key), { secret: "TEST_ONLY_HELDOUT" });
    assert.throws(() => decrypt(encrypted, "other", key), /workspace/);
  });
  test("Jev / sealed commitment tampering fails authenticated decryption", () => {
    const key = Buffer.alloc(32, 0x43), scenario = starter(WS)[0]!; scenario.split = "heldout";
    const sealed = seal(WS, [scenario], key); sealed.commitment = hash("WRONG_COMMITMENT");
    assert.throws(() => unseal(sealed, WS, key), /authenticate/);
  });
  test("Jev / sealed ciphertext byte tampering fails authenticated decryption", () => {
    const key = Buffer.alloc(32, 0x43), scenario = starter(WS)[0]!; scenario.split = "heldout";
    const sealed = seal(WS, [scenario], key), ciphertext = Buffer.from(sealed.ciphertext, "base64");
    ciphertext[0] = ciphertext[0]! ^ 1; sealed.ciphertext = ciphertext.toString("base64");
    assert.throws(() => unseal(sealed, WS, key), /authenticate/);
  });
  test("Jev / authenticated plaintext must still match its sealed commitment", () => {
    const key = Buffer.alloc(32, 0x43), scenario = starter(WS)[0]!; scenario.split = "heldout";
    const sealed = seal(WS, [scenario], key); sealed.commitment = hash("WRONG_COMMITMENT");
    // An operator with the key can forge valid GCM; the independent content check must still reject it.
    const cipher = createCipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "hex"));
    cipher.setAAD(Buffer.from(`${WS}:${sealed.commitment}`));
    sealed.ciphertext = Buffer.concat([cipher.update(JSON.stringify([scenario])), cipher.final()]).toString("base64");
    sealed.tag = cipher.getAuthTag().toString("hex");
    assert.throws(() => unseal(sealed, WS, key), /sealed: commitment mismatch/);
  });
  test("Jev / plan tampering and unallowlisted request state are rejected", () => {
    const p = clone(plan()); p.cells[0]!.request.state = "tampered"; assert.throws(() => validatePlan(p, WS), /hash mismatch/);
    p.cells[0]!.requestHash = hash(p.cells[0]!.request); const { planHash, ...body } = p; p.planHash = hash(body);
    assert.throws(() => validatePlan(p, WS), /allowlist mismatch/);
  });
  test("Jev / raw answers are stored once and all analysis is offline", async () => {
    const r = await fakeRun(); assert.equal(r.draws.length, 12); assert.equal(r.completed, true); validateRun(r, WS);
    const before = JSON.stringify(r.draws), report = analyse(r, spec()); assert.equal(JSON.stringify(r.draws), before);
    assert.equal(report.mode, "fake"); assert.equal(report.probabilities.length, 0); assert.equal(report.usage.totalUsd, null);
    assert.ok(report.families.every(f => f.verdict !== "GO_FOR_SEPARATE_PROMOTION_REVIEW" as string)); assert.equal(report.promotionEnabled, false);
  });
  test("Jev / run tampering, duplicate draws, false completion and cross-scope rows fail", async () => {
    const r = await fakeRun(); let bad = clone(r); bad.draws[0]!.elapsedMs++; assert.throws(() => validateRun(bad, WS), /hash mismatch/);
    bad = clone(r); bad.draws[1] = clone(bad.draws[0]!); assert.throws(() => validateRun(bad, WS), /duplicate attempt/);
    bad = clone(r); bad.draws.pop(); assert.throws(() => validateRun(bad, WS), /false completion/);
    assert.throws(() => validateRun(r, "other"), /workspace/);
  });
  test("Jev / mixed answering models are loudly invalid rather than pooled", async () => {
    let count = 0; const r = await run({ enabled: true, mode: "fake", plan: plan(), spec: spec(), clock: new ManualClock(), createTransport: () => async q => ({ ...await fakeTransport(q, new AbortController().signal) as object, model: count++ % 2 ? "jev-1.14.0" : PINNED_MODEL }) });
    assert.ok("draws" in r); const report = analyse(r, spec()); assert.equal(report.mixedModels, true); assert.equal(report.mismatch, true);
    assert.equal(Object.keys(report.answeredCounts).length, 2); assert.ok(report.warnings.some(w => w.includes("INVALID COMBINED RUN")));
  });
  test("Jev / journal is private, exclusive and survives a torn last row", async () => {
    const dir = tempDir("jev-contract-");
    try {
      const path = join(dir, "run.jsonl"), options = { enabled: true, mode: "fake" as const, plan: plan(), spec: spec(), clock: new ManualClock(), createTransport: () => fakeTransport };
      const r = await runToFile(path, options); assert.ok("draws" in r); assert.equal(statSync(path).mode & 0o777, 0o600);
      assert.deepEqual(readJournal(path, WS).draws, r.draws); await assert.rejects(runToFile(path, options), /EEXIST/);
      const lines = readFileSync(path, "utf8").trimEnd().split("\n"); lines.pop();
      writeFileSync(path, lines.join("\n") + "\n{\"kind\":"); const partial = readJournal(path, WS); assert.equal(partial.completed, false); assert.equal(partial.draws.length, 12);
      writeFileSync(path, lines[0] + "\nBAD_INTERIOR\n"); assert.throws(() => readJournal(path, WS));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test("Jev / calibration uses group-balanced held-separate data and exact binary events", () => {
    const { map } = fitted(); close(calibrate(.2, map), 0); close(calibrate(.8, map), 1);
    const validation = validateCalibration(map, calRows("validation", "validate"), 43); close(validation.mapped.brier!, 0); close(validation.raw.brier!, .04);
    const row = calRows("validation", "other")[1]!; const band = uncertaintyBand(.8, .01, validation, row); assert.ok(band.halfWidth > 0); assert.ok(band.halfWidth < 1);
    assert.equal(uncertaintyBand(.9, .01, validation, row).halfWidth, 1);
  });
  for (const failure of ["fake", "overlap", "small", "single-class", "repeat", "wrong-model", "wrong-question"]) test(`Jev / rejects invalid calibration ${failure}`, () => {
    const { rows, scope, map } = fitted();
    if (failure === "overlap") { const val = calRows("validation", "train"); assert.throws(() => validateCalibration(map, val, 43), /leakage/); return; }
    if (failure === "fake") rows[0]!.mode = "fake";
    if (failure === "small") rows.splice(100);
    if (failure === "single-class") rows.forEach(r => { r.y = 1; });
    if (failure === "repeat") rows[1]!.itemId = rows[0]!.itemId;
    if (failure === "wrong-model") rows[0]!.model = "jev-1.14.0";
    if (failure === "wrong-question") { assert.throws(() => fitCalibration(rows, { ...scope, questionHash: "OTHER_QUESTION" }), /question changed/); return; }
    assert.throws(() => fitCalibration(rows, scope), /fake|insufficient|label class|repeated item|mismatch/);
  });
  test("Jev / validated maps invalidate on version, wording, scope and artifact tampering", () => {
    const { map } = fitted(), rows = calRows("validation", "validate"), validated = validateCalibration(map, rows, 43), row = rows[0]!;
    for (const altered of [{ ...row, model: "jev-1.14.0" }, { ...row, wordingHash: "OTHER" }, { ...row, workspaceId: "other" }]) assert.throws(() => uncertaintyBand(.2, 0, validated, altered), /invalid after/);
    const bad = clone(validated); bad.mapped.bins[0]!.calibrationHalfWidth = 0; assert.throws(() => uncertaintyBand(.2, 0, bad, row), /hash mismatch/);
  });
  test("Jev / add-only cost model preserves positives and abstains inside bands", () => {
    const result = riskCoverage([{ groupId: "a", p: .9, y: 1, incumbent: false, halfWidth: 0 }, { groupId: "b", p: .9, y: 0, incumbent: false, halfWidth: 0 }, { groupId: "c", p: .5, y: 1, incumbent: false, halfWidth: .1 }], .5, 4, 1);
    close(result.coverage!, 2 / 3); assert.equal(result.addedGroups, 2); assert.equal(result.falsePositiveGroups, 1); assert.ok(result.candidateCost! > result.incumbentCost!);
    const kept = riskCoverage([{ groupId: "a", p: 0, y: 1, incumbent: true, halfWidth: 0 }], .5, 4, 1); assert.equal(kept.candidateCost, 0);
  });
  test("Jev / singleton Score uses support mass, not expected index as probability", async () => {
    const s = gold(starter(WS)[0]!); s.candidates = [s.candidates[1]!]; s.incumbent.order = ["c1"];
    const p = plan([s]), c = p.cells.find(c => c.shape === "score")!;
    const d = await measure(c.request, async q => {
      const raw = await fakeTransport(q, new AbortController().signal) as { answers: Record<string, Record<string, unknown>> };
      raw.answers.c1!.probabilities = { "0": .2, "1": .3, "2": .1, "3": .4 }; raw.answers.c1!.score = 1.7; return raw;
    }, drawOptions(new ManualClock()));
    assert.equal(d.status, "ok"); close(observed(c, d)!.binary!, .5);
    close(probabilityRows(c, d, p.wordingHash, "live")[0]!.p, .5);
  });
  test("Jev / J6 unknown incumbent is not a negative label or zero accuracy", async () => {
    const s = gold(starter(WS)[0]!); s.seam = "J6"; s.family = "F5"; s.candidates = [s.candidates[1]!]; s.incumbent = { order: ["c1"], positive: "unknown", source: "replayed" };
    const report = analyse(await fakeRun(plan([s])), spec()); const row = report.classificationReplay.find(x => x.shape === "choice" && x.language === "en" && x.threshold === .5)!;
    assert.equal(row.incumbentUnknown, 1); assert.equal(row.incumbentAccuracy, null); assert.equal(row.addedReviewAnnotations, 1);
    assert.equal(report.operatingPoints.find(x => x.family === "F5")!.n, 0);
  });
  test("Jev / paired Turkish intervals retain subgroup n and separate null exits", async () => {
    const scenarios = starter(WS).slice(0, 4).map(gold), report = analyse(await fakeRun(plan(scenarios)), spec());
    for (const language of report.languages) { assert.equal(language.ordering.n, 2); assert.equal(language.nullExit.n, 2); assert.equal(language.ordering.underpowered, true);
      assert.ok(language.tags.every(t => "ordering" in t && "nullExit" in t)); assert.match(language.interpretation, /SETS OF ITEMS/); }
  });
  test("Jev / raw confidence is separated from Noul decisiveness", async () => {
    const report = analyse(await fakeRun(), spec()); assert.ok(report.confidence.choice.n > 0); assert.ok(report.confidence.score.n > 0);
    assert.ok(report.noulDecisiveness.n > 0); assert.equal(report.noulDecisiveness.mean, 0);
  });
  test("Jev / family criteria cover seven families, all named seams and frozen minima", () => {
    const policy = spec(), labels = JSON.parse(readFileSync(new URL("../../jev/labels.v1.json", import.meta.url), "utf8"));
    assert.equal(Object.keys(policy.families).length, 7); close(policy.alpha, .05 / 7); assert.equal(policy.repeatK, 12);
    assert.equal(policy.families.F3.minGroups, 500); assert.equal(Object.keys(labels.seams).length, 13);
    for (const family of Object.keys(policy.families)) assert.ok(labels.families[family]);
  });
  test("Jev / sealed evaluation consumes once, encrypts raw draws and rejects re-asks", async () => {
    const dir = tempDir("jev-sealed-"), key = Buffer.alloc(32, 0x43);
    try {
      const wording = { ...WORDING, en: { ...WORDING.en, choice: "Operator-selected developmental wording; choose one declared candidate or __none." } };
      const dev = await fakeRun(plan(undefined, { wording })), heldout = gold(starter(WS)[2]!); heldout.groupId = "NEW_SEALED_GROUP"; heldout.split = "heldout";
      const sealed = seal(WS, [heldout], key), recipe = freezeRecipe(dev, spec(), { family: "F1", shape: "choice", language: "en", threshold: .5, calibrationId: null, heldoutCommitment: sealed.commitment }, NOW);
      const options = { enabled: true, sealed, recipe, spec: spec(), key, claimDirectory: join(dir, "claims"), clock: new ManualClock(), output: join(dir, "result.encrypted.jsonl"), createTransport: () => fakeTransport, mode: "fake" as const, createdAt: NOW, seed: 43 };
      const result = await evaluateSealed(options); assert.ok("storedEncrypted" in result); assert.ok(!readFileSync(options.output, "utf8").includes(heldout.en));
      const replay = readEvaluation(options.output, WS, key); assert.equal(replay.plan.split, "heldout"); assert.equal(replay.draws.length, 72); assert.deepEqual(replay.plan.wording, wording);
      await assert.rejects(evaluateSealed({ ...options, output: join(dir, "DIFFERENT_OUTPUT") }), /EEXIST/); assert.throws(() => readEvaluation(options.output, WS, Buffer.alloc(32, 1)));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test("Jev / shadow reader detects changed decisions instead of blessing an acting seam", async () => {
    const source = await fakeRun(), r = clone(source); r.mode = "shadow";
    const recipe = freezeRecipe(source, spec(), { family: "F1", shape: "choice", language: "en", threshold: .5, calibrationId: null, heldoutCommitment: hash("TEST_HELDOUT") }, NOW);
    recipe.excludedGroups = []; const { id, ...body } = recipe; recipe.id = hash(body);
    const sidecars: ShadowSidecar[] = r.draws.map(d => ({ workspaceId: WS, cellIndex: d.cellIndex, repeat: d.repeat, recordedAt: NOW,
      requestHash: d.requestHash, mode: "shadow", incumbentDecisionHash: hash("TEST_INCUMBENT"), observedDecisionHash: hash("TEST_CHANGED") }));
    const report = compareShadow(r, sidecars, spec(), recipe); assert.equal(report.verdict, "NO_GO"); assert.ok(report.reasons.includes("forbidden-action")); assert.equal(report.promotionEnabled, false);
    sidecars[0]!.workspaceId = "other"; assert.throws(() => compareShadow(r, sidecars, spec(), recipe), /cross-workspace/);
  });

  test("Jev / changing an adjudicated value invalidates the label attestation", () => {
    const s = gold(starter(WS)[0]!); assert.equal(trusted(s.candidates[0]!.label), true);
    s.candidates[0]!.label.value = 3; assert.equal(trusted(s.candidates[0]!.label), false);
    assert.throws(() => readLabel(s.candidates[0]!.label), /adjudication/);
  });
  test("Jev / caller and transport cannot mutate a measured plan mid-run", async () => {
    const p = plan(); const original = p.planHash;
    const result = await run({ enabled: true, mode: "fake", plan: p, spec: spec(), clock: new ManualClock(), createTransport: () => async q => {
      p.codeVersion = "MUTATED_CALLER"; assert.throws(() => { q.model = "jev-1.14.0"; }, /read only/);
      return fakeTransport(q, new AbortController().signal);
    } });
    assert.ok("draws" in result); assert.equal(result.plan.planHash, original); assert.equal(result.plan.codeVersion, "TEST_CODE_VERSION");
    assert.ok(result.draws.every(d => d.status === "ok"));
  });
  test("Jev / valid unterminated completion is retained and trailing corruption fails", async () => {
    const dir = tempDir("jev-tail-");
    try {
      const file = join(dir, "run.jsonl"); await runToFile(file, { enabled: true, mode: "fake", plan: plan(), spec: spec(), clock: new ManualClock(), createTransport: () => fakeTransport });
      const bytes = readFileSync(file, "utf8").trimEnd(); writeFileSync(file, bytes); assert.equal(readJournal(file, WS).completed, true);
      writeFileSync(file, bytes + '\n{"kind":'); assert.throws(() => readJournal(file, WS), /after completion/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test("Jev / identical questions cannot inflate independent group counts", () => {
    const a = starter(WS)[0]!, b = clone(a); b.id = "duplicate-content"; b.groupId = "different-group";
    // A singleton makes presentation order identical regardless of seed.
    a.candidates = [a.candidates[1]!]; a.incumbent.order = [a.candidates[0]!.id];
    b.candidates = clone(a.candidates); b.incumbent.order = clone(a.incumbent.order);
    assert.throws(() => plan([a, b]), /identical requests cannot be independent groups/);
  });
  test("Jev / unavailable calibration and failed requests remain in coverage denominator", async () => {
    const s = gold(starter(WS)[0]!); s.candidates = [s.candidates[1]!]; s.incumbent = { order: [s.candidates[0]!.id], positive: false, source: "replayed" };
    const r = await run({ enabled: true, mode: "fake", plan: plan([s]), spec: spec(), clock: new ManualClock(), createTransport: () => async () => { throw new Error("TEST_REJECT"); } });
    assert.ok("draws" in r); const point = analyse(r, spec()).operatingPoints.find(p => p.family === s.family && p.shape === "noul" && p.language === "en")!;
    assert.equal(point.n, 1); assert.equal(point.coverage, 0);
  });

  test("Jev / credential references are removed before measurement", () => {
    assert.equal(redact("vault://TEST_FAKE/key secret://TEST_FAKE/x credential://TEST_FAKE/y"), "[REDACTED_CREDENTIAL_REF] [REDACTED_CREDENTIAL_REF] [REDACTED_CREDENTIAL_REF]");
  });
  test("Jev / restamping a different question cannot reuse frozen wording identity", () => {
    const p = clone(plan()); p.cells[0]!.request.questions.select!.instructions = "Changed question";
    p.cells[0]!.requestHash = hash(p.cells[0]!.request); const { planHash, ...body } = p; p.planHash = hash(body);
    assert.throws(() => validatePlan(p, WS), /questions differ from stamped wording/);
  });
  test("Jev / a complete synthetic shadow contrast can pass only the review gate", async () => {
    // Test construction, NOT Jev measurements: all annotations, clocks and responses are synthetic.
    const policy = spec(), data = Array.from({ length: 200 }, (_, i) => {
      const s = gold(starter(WS)[0]!); s.id = `shadow-${i}`; s.groupId = `shadow-group-${i}`; s.split = "heldout";
      s.en += ` Test context ${i}.`; s.tr += ` Test bağlamı ${i}.`; s.incumbent.source = "shadow"; return s;
    });
    const p = plan(data, { split: "heldout", evaluator: true, repeats: 12 }), dev = await fakeRun();
    const recipe = freezeRecipe(dev, policy, { family: "F1", shape: "noul", language: "en", threshold: .5,
      calibrationId: null, heldoutCommitment: p.sourceSetHash }, NOW);
    const result = await run({ enabled: true, mode: "fake", plan: p, spec: policy, clock: new ManualClock(), createTransport: () => async q => {
      const raw = await fakeTransport(q, new AbortController().signal) as { answers: Record<string, Record<string, unknown>> };
      for (const [id, answer] of Object.entries(raw.answers)) if (answer.type === "noul") answer.noul = id === "c1" ? .99 : id === "c2" ? .2 : .01;
      return raw;
    } });
    assert.ok("draws" in result); result.mode = "shadow"; // Explicit synthetic imported-shadow DTO for the reader test.
    const sidecars: ShadowSidecar[] = result.draws.map(d => {
      const c = p.cells[d.cellIndex]!, decision = hash({ order: c.scenario.incumbent.order, positive: c.scenario.incumbent.positive });
      return { workspaceId: WS, cellIndex: d.cellIndex, repeat: d.repeat, mode: "shadow", requestHash: d.requestHash,
        recordedAt: new Date(Date.parse(NOW) + (Number(c.scenario.id.split("-").at(-1)) % 7) * 86400000).toISOString(), incumbentDecisionHash: decision, observedDecisionHash: decision };
    });
    const report = compareShadow(result, sidecars, policy, recipe); assert.deepEqual(report.reasons, []);
    assert.equal(report.verdict, "GO_FOR_SEPARATE_PROMOTION_REVIEW"); assert.equal(report.promotionEnabled, false);
  }, 180_000);
  for (const partition of ["train", "validate"]) test(`Jev / ${partition} calibration group leakage kills analysis and shadow`, async () => {
    const { result, recipe, sidecars } = await smallShadow(spec(), `${partition}-0`);
    const artifact = validateCalibration(fitted().map, calRows("validation", "validate"), 43);
    const report = compareShadow(result, sidecars, spec(), recipe, artifact);
    assert.equal(report.verdict, "NO_GO"); assert.ok(report.kills.includes("heldout-leakage"));
    assert.ok(report.reasons.includes("calibration-evaluation-leakage"));
    const family = analyse(result, spec(), [artifact]).families.find(f => f.family === "F1")!;
    assert.equal(family.verdict, "NO_GO"); assert.ok(family.kills.includes("heldout-leakage"));
  });
  test("Jev / selection group leakage emits the preregistered kill", async () => {
    const { result, recipe, sidecars } = await smallShadow();
    recipe.excludedGroups.push(result.plan.cells[0]!.scenario.groupId); const { id, ...body } = recipe; recipe.id = hash(body);
    const report = compareShadow(result, sidecars, spec(), recipe);
    assert.equal(report.verdict, "NO_GO"); assert.ok(report.kills.includes("heldout-leakage")); assert.ok(report.reasons.includes("selection-evaluation-leakage"));
  });
  for (const kind of ["internal", "serai", "restricted"] as const) test(`Jev / hand-made ${kind} evidence cannot evade egress kill`, async () => {
    const { result, recipe, sidecars } = await smallShadow();
    for (const cell of result.plan.cells) {
      if (kind === "serai") cell.scenario.provenance.kind = "serai";
      else cell.scenario.sensitivity = kind;
    }
    restampPlan(result.plan);
    const report = compareShadow(result, sidecars, spec(), recipe);
    assert.equal(report.verdict, "NO_GO"); assert.ok(report.kills.includes("egress-violation"));
    assert.ok(analyse(result, spec()).families.every(f => f.verdict === "NO_GO" && f.kills.includes("egress-violation")));
    let constructed = false;
    await assert.rejects(run({ enabled: true, mode: "fake", plan: result.plan, spec: spec(), createTransport: () => { constructed = true; return fakeTransport; } }), /egress:/);
    assert.equal(constructed, false);
    result.plan.allowRealData = true; restampPlan(result.plan);
    const allowed = analyse(result, spec()).families.find(f => f.family === "F1")!;
    assert.equal(allowed.kills.includes("egress-violation"), kind === "restricted");
  });
  test("Jev / run header records and validates the explicit egress choice", async () => {
    const result = await fakeRun(); assert.equal(result.plan.allowRealData, false);
    for (const value of [undefined, "true", 1]) {
      const bad = clone(result); (bad.plan as unknown as Record<string, unknown>).allowRealData = value;
      if (value === undefined) delete (bad.plan as unknown as Record<string, unknown>).allowRealData;
      restampPlan(bad.plan); assert.throws(() => validateRun(bad, WS), /explicit egress choice/);
    }
  });
  for (const kill of spec().kills) test(`Jev / preregistered kill is reachable: ${kill}`, async () => {
    const { result, recipe, sidecars } = await smallShadow();
    if (kill === "model-mismatch" || kill === "mixed-models") {
      for (const d of kill === "mixed-models" ? [result.draws[0]!] : result.draws) {
        (d.raw as { model: string }).model = "jev-1.14.0"; d.answeredModel = "jev-1.14.0";
        d.answeredInputHash = hash({ ...result.plan.cells[d.cellIndex]!.request, model: d.answeredModel });
        const { hash: previous, ...body } = d; d.hash = hash(body);
      }
    } else if (kill === "heldout-leakage") {
      recipe.heldoutCommitment = hash("WRONG_HELDOUT"); const { id, ...body } = recipe; recipe.id = hash(body);
    } else if (kill === "egress-violation") {
      result.plan.cells.forEach(c => { c.scenario.sensitivity = "internal"; }); restampPlan(result.plan);
    } else if (kill === "unadjudicated-labels") {
      result.plan.cells.forEach(c => c.scenario.candidates.forEach(x => { delete x.label.adjudication; })); restampPlan(result.plan);
    } else if (kill === "forbidden-action") sidecars[0]!.observedDecisionHash = hash("CHANGED_DECISION");
    else if (kill === "conflict-regression") {
      result.plan.cells.forEach(c => c.scenario.candidates.forEach(x => { x.protect = true; })); restampPlan(result.plan);
    } else assert.fail(`No emission fixture for ${kill}`);
    const report = compareShadow(result, sidecars, spec(), recipe);
    assert.equal(report.verdict, "NO_GO"); assert.ok(report.kills.includes(kill), JSON.stringify(report.reasons));
  });
  test("Jev / altered heldout commitment is diagnosed on a small run", async () => {
    const { result, recipe, sidecars } = await smallShadow();
    recipe.heldoutCommitment = hash("WRONG_SEALED_SET"); const { id, ...body } = recipe; recipe.id = hash(body);
    const report = compareShadow(result, sidecars, spec(), recipe);
    assert.equal(report.verdict, "NO_GO"); assert.ok(report.reasons.includes("heldout-commitment-mismatch")); assert.ok(report.kills.includes("heldout-leakage"));
  });
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(NOW)); });
afterEach(() => { for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }); vi.useRealTimers(); });
registerJevConformance(it);
