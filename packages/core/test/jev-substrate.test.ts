// Jev typed-scorer substrate (issue-42). These cases were first authored inside
// no-model-sdk.test.ts; they live in their own registered file because that file is an
// invariant guard, not a subsystem suite. No case makes a live call: every transport is an
// injected fake and every secret is an obvious test string.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { validateAgentTemplateManifest } from "../src/agent-templates.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createHarnessProfile, findHarnessProfile } from "../src/harness.js";
import { mergeLatestHarnessProfileJev, updateHarnessProfileModeOnStore } from "../src/harness-profile-modes.js";
import { canonicalJson, canonicalTimestamp, scorerHash } from "../src/jev/canonical.js";
import { createJevClient, JevRequestBudget, retryAfterMilliseconds, type JevClientHost } from "../src/jev/client.js";
import { admittedJevConsent, JEV_CONSENT_TOOL, jevConsentAdmission, jevConsentFromDataset, latestJevConsentDecision, readJevConsent, setJevConsentOnStore } from "../src/jev/consent.js";
import { JEV_CONSENT_DISCLOSURE, JEV_DISCLOSURE_VERSION } from "../src/jev/disclosure.js";
import { applyAdvisoryEffects } from "../src/jev/effects.js";
import { createJevJournal, JEV_DAILY_DRAW_BUDGET, type JevJournal } from "../src/jev/journal.js";
import { prepareJevRequest, type PreparedJevRequest } from "../src/jev/privacy.js";
import { JEV_CREDENTIAL_REF, JEV_MODEL_ID, JEV_TIMEOUT_MS, JevFailure, validateJevResponse, validateNumericAnswers, type JevQuestions } from "../src/jev/protocol.js";
import { buildReceiptNotabilityDigest, createReceiptNotabilityReader } from "../src/jev/receipt-notability.js";
import { newJevDraw, replayJevDraw } from "../src/jev/records.js";
import { createJevArmRunner, type JevArmHost } from "../src/jev/runner.js";
import { changeJevConsent, jevConsentStatus, recordReceiptListingShadow } from "../src/jev/host.js";
import { applyModeOnStore, workspaceModeHarnessProfileId } from "../src/modes.js";
import { createReceipt, isAdvisoryScorerReceipt, manualReceiptMetadata } from "../src/receipt.js";
import { setWorkspaceSecretOnStore } from "../src/secrets.js";
import { computeGovernanceRoi } from "../src/roi.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import { JsonlHubStore } from "../src/store/jsonl.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import type { SeatRole } from "../src/types.js";
import { HarnessNaturalKeyStore, UniqueViolation } from "./helpers/harness-natural-key-store.js";

const questions: JevQuestions = {
  q0: { type: "noul", instructions: "Review helpful?" },
  q1: { type: "choice", instructions: "Priority category", criteria: { routine: null, review: "Review" } },
  q2: { type: "score", instructions: "Review priority", criteria: ["Routine", "Review", "Prompt"] }
};
function response() {
  return {
    model: JEV_MODEL_ID,
    answers: {
      q0: { type: "noul", noul: 0.4 },
      q1: { type: "choice", choice: "review", probabilities: { routine: 0.25, review: 0.75 }, confidence: 0.6 },
      q2: { type: "score", score: 1.25, probabilities: { "0": 0.25, "1": 0.25, "2": 0.5 }, legend: { "0": "Routine", "1": "Review", "2": "Prompt" }, confidence: 0.2 }
    }, usage: { input_tokens: 123, output_tokens: 0 }
  };
}

describe("Jev closed numeric protocol", () => {
  it("normalises all three answers without retaining provider strings", () => {
    const result = validateJevResponse(response(), questions);
    assert.deepEqual(result.answers.q0, { type: "noul", noul: 0.4 });
    assert.deepEqual(result.answers.q1, { type: "choice", choiceIndex: 1, probabilities: [0.25, 0.75], confidence: 0.6 });
    assert.deepEqual(result.answers.q2, { type: "score", score: 1.25, probabilities: [0.25, 0.25, 0.5], confidence: 0.2 });
    assert.deepEqual(result.usage, { inputTokens: 123, outputTokens: 0 });
    assert.deepEqual(validateNumericAnswers(result.answers), result.answers);
  });
  for (const [name, mutate] of [
    ["missing type", (r: any) => { delete r.answers.q0.type; }],
    ["wrong type", (r: any) => { r.answers.q0.type = "score"; }],
    ["Noul confidence", (r: any) => { r.answers.q0.confidence = 0; }],
    ["Noul null confidence", (r: any) => { r.answers.q0.confidence = null; }],
    ["Noul undefined confidence", (r: any) => { r.answers.q0.confidence = undefined; }],
    ["NaN", (r: any) => { r.answers.q0.noul = NaN; }],
    ["infinity", (r: any) => { r.answers.q0.noul = Infinity; }],
    ["negative probability", (r: any) => { r.answers.q0.noul = -0.01; }],
    ["probability above one", (r: any) => { r.answers.q0.noul = 1.01; }],
    ["missing answer", (r: any) => { delete r.answers.q1; }],
    ["extra answer", (r: any) => { r.answers.q3 = r.answers.q0; }],
    ["extra generated text", (r: any) => { r.answers.q0.explanation = "do something"; }],
    ["moving model alias", (r: any) => { r.model = "jev-latest"; }],
    ["different model", (r: any) => { r.model = "jev-1.14.0"; }],
    ["missing probability", (r: any) => { delete r.answers.q1.probabilities.routine; }],
    ["extra option", (r: any) => { r.answers.q1.probabilities.other = 0; }],
    ["not a distribution", (r: any) => { r.answers.q1.probabilities.review = 0.5; }],
    ["unknown pick", (r: any) => { r.answers.q1.choice = "allow"; }],
    ["non-maximal pick", (r: any) => { r.answers.q1.choice = "routine"; }],
    ["bad confidence", (r: any) => { r.answers.q1.confidence = "0.8"; }],
    ["changed legend", (r: any) => { r.answers.q2.legend["0"] = "Allowed"; }],
    ["wrong weighted mean", (r: any) => { r.answers.q2.score = 1.5; }],
    ["negative usage", (r: any) => { r.usage.input_tokens = -1; }],
    ["fractional usage", (r: any) => { r.usage.input_tokens = 1.5; }],
    ["unexpected top-level data", (r: any) => { r.state = "echo"; }]
  ] as const) {
    it(`rejects ${name}`, () => { const r = response(); mutate(r); assert.throws(() => validateJevResponse(r, questions), JevFailure); });
  }
  it("accepts inclusive probability boundaries and a declared tie", () => {
    const r = response(); r.answers.q0.noul = 0; r.answers.q1.probabilities = { routine: 0.5, review: 0.5 }; r.answers.q1.confidence = 1;
    assert.equal(validateJevResponse(r, questions).answers.q0?.type, "noul");
  });
});

describe("scorer persistence is a draw, not a function of input", () => {
  const scope = { workspaceId: "10000000-0000-4000-8000-000000000001", actorId: "10000000-0000-4000-8000-000000000002", eventId: "10000000-0000-4000-8000-000000000003", incumbentArm: "receipt-notability.recency.v1", incumbentHash: scorerHash([]) };
  function draw() {
    return newJevDraw({ ...scope, projectId: null, mode: "shadow", inputHash: scorerHash({ state: "public", questions }), contributorIds: ["noul", "choice", "score"], startedAt: "2026-09-21T00:00:00.123Z", finishedAt: "2026-09-21T00:00:01.234Z", answers: validateJevResponse(response(), questions).answers, usage: { inputTokens: 123, outputTokens: 0 }, fallbackReason: null, retryAfterMs: null });
  }
  it("records distinct random draw ids for identical inputs", () => { assert.notEqual(draw().draw.id, draw().draw.id); });
  it("survives JSONB ordering and UTC timestamp spelling without re-asking", () => {
    const original = draw(); const hydrated = JSON.parse(JSON.stringify(original));
    hydrated.draw.startedAt = "2026-09-21T00:00:00.123000+00:00";
    hydrated.draw.finishedAt = "2026-09-21T03:00:01.234+03:00";
    hydrated.draw.answers.q1 = { confidence: 0.6, probabilities: [0.25, 0.75], choiceIndex: 1, type: "choice" };
    assert.deepEqual(replayJevDraw(hydrated, scope), original);
  });
  for (const field of ["workspaceId", "actorId", "eventId", "incumbentArm"] as const) {
    it(`refuses mismatched ${field} on replay`, () => { assert.throws(() => replayJevDraw(draw(), { ...scope, [field]: "other" }), /scope mismatch/); });
  }
  it("keeps incumbentHash as provenance: a moved incumbent still replays the stored answer", () => {
    const stored = draw();
    const replayed = replayJevDraw(stored, { ...scope, incumbentHash: scorerHash(["a receipt that arrived later"]) } as typeof scope);
    assert.deepEqual(replayed, stored);
    assert.equal(replayed.draw.incumbentHash, scorerHash([]));
  });
  it("refuses answer tampering", () => { const d = JSON.parse(JSON.stringify(draw())); d.draw.answers.q0.noul = 0.7; assert.throws(() => replayJevDraw(d, scope), /integrity mismatch/); });
  it("does not hash timestamp spellings", () => { assert.equal(canonicalTimestamp("2026-09-21T03:00:00+03:00"), "2026-09-21T00:00:00.000Z"); });
  it("rejects impossible calendar dates rather than normalising them into another day", () => { assert.throws(() => canonicalTimestamp("2026-02-30T00:00:00Z"), /timestamp/); });
  it("does not invoke array accessors while hashing", () => {
    let calls = 0; const array = [1]; Object.defineProperty(array, "0", { enumerable: true, get() { calls++; return 1; } });
    assert.throws(() => canonicalJson(array), /accessor/); assert.equal(calls, 0);
  });
  it.each([
    ["named property", () => Object.assign(new Array(1), { extra: 1 })],
    ["noncanonical numeric property", () => Object.assign(new Array(1), { "01": 1 })],
    ["negative numeric property", () => Object.assign(new Array(1), { "-1": 1 })],
    ["middle hole", () => Object.assign([1, , 3], { extra: 2 })],
    ["trailing hole", () => Object.assign([1, ,], { extra: 2 })]
  ] as const)("rejects sparse arrays compensated by a %s", (_name, makeArray) => {
    const array = makeArray();
    assert.throws(() => canonicalJson(array), /Sparse, accessor or extended JSON arrays/);
    assert.throws(() => scorerHash({ values: array }), /Sparse, accessor or extended JSON arrays/);
  });
  it("rejects hidden and symbol array properties", () => {
    const hiddenIndex = [1];
    Object.defineProperty(hiddenIndex, "0", { enumerable: false });
    const hiddenProperty = [1];
    Object.defineProperty(hiddenProperty, "extra", { value: 2 });
    const symbolProperty = Object.assign([1], { [Symbol("extra")]: 2 });
    for (const array of [hiddenIndex, hiddenProperty, symbolProperty]) {
      assert.throws(() => canonicalJson(array), /Sparse, accessor or extended JSON arrays/);
    }
  });
  it("preserves dense-array canonical bytes and hashes", () => {
    const shared = { z: -0, a: true };
    const value = [null, "value", [1, 2], shared, shared];
    const canonical = '[null,"value",[1,2],{"a":true,"z":0},{"a":true,"z":0}]';
    assert.equal(canonicalJson(value), canonical);
    assert.equal(scorerHash(value), "a5faef905780fa97db3225982e6653c8ee550c02ace9a9cad5ca91e146c37178");
    assert.equal(canonicalJson([]), "[]");
    assert.equal(canonicalJson(Object.freeze([1, 2])), "[1,2]");
  });
  it("rejects lossy timestamp precision", () => { assert.throws(() => canonicalTimestamp("2026-09-21T00:00:00.123456Z"), /timestamp/); });
  it("rejects unstable/non-JSON identity inputs", () => {
    for (const v of [NaN, Infinity, undefined, { x: undefined }, new Date("2026-09-21T00:00:00Z"), [, 1]]) assert.throws(() => canonicalJson(v));
    const cycle: any = {}; cycle.self = cycle; assert.throws(() => canonicalJson(cycle));
    assert.equal(canonicalJson({ z: -0, a: [1] }), '{"a":[1],"z":0}');
  });
});

describe("typed add-only combinators", () => {
  it("preserves every item and raises, never lowers, scrutiny", () => {
    const input = [{ id: "a" }, { id: "b" }, { id: "c" }];
    const result = applyAdvisoryEffects(input, [{ kind: "reorder", indices: [2, 0, 1] }, { kind: "raise-scrutiny", index: 0, level: 1 }, { kind: "annotate", index: 1, score: 0.7 }, { kind: "wake-reader", index: 2 }], [3, 0, 0]);
    assert.deepEqual(result.items.map((v) => v.id), ["c", "a", "b"]);
    assert.deepEqual(result.scrutiny, [3, 0, 0]);
    assert.equal(input[0]?.id, "a");
  });
  for (const effect of [{ kind: "drop", index: 0 }, { kind: "allow" }, { kind: "execute" }, { kind: "reorder", indices: [0] }, { kind: "reorder", indices: [0, 0] }, { kind: "raise-scrutiny", index: 0, level: 0 }, { kind: "annotate", index: 9, score: 1 }]) {
    it(`refuses ${JSON.stringify(effect)}`, () => { assert.throws(() => applyAdvisoryEffects(["a", "b"], [effect as never])); });
  }
});

describe("state minimisation", () => {
  it("discards forbidden material before even reading its value", () => {
    let inspected = 0;
    const prepared = prepareJevRequest([{ id: "proof", question: { type: "noul", instructions: "Review warranted?" }, fields: [
      { kind: "credential", sensitivity: "secret", get value() { inspected++; throw new Error("secret value read"); } },
      { kind: "private-document", sensitivity: "sensitive", get value() { inspected++; throw new Error("private material read"); } },
      { kind: "aggregate-count", sensitivity: "internal", value: 2 },
      { kind: "public-excerpt", sensitivity: "public", value: "Contact test@example.invalid; token sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx; {{vault:FAKE_TEST}}" }
    ] }]);
    assert.equal(inspected, 0); const wire = JSON.stringify(prepared.wire); assert.ok(!wire.includes("test@example")); assert.ok(!wire.includes("{{vault:"));
  });
});

describe("Jev client transport", () => {
const NOW = "2026-09-21T00:00:00.000Z";
function request(): PreparedJevRequest {
  const wire = { model: JEV_MODEL_ID, state: { q0: [1] }, questions: { q0: { type: "noul" as const, instructions: "A review may be useful." } } };
  return { wire, inputHash: scorerHash(wire), contributors: ["review"] };
}
function response() { return { model: JEV_MODEL_ID, answers: { q0: { type: "noul", noul: 0.6 } }, usage: { input_tokens: 10, output_tokens: 0 } }; }
const TRANSPORT_KEY = "sk-FAKE_TEST_TOKEN_jev_transport";
function host(overrides: Partial<JevClientHost> = {}): JevClientHost {
  // The key is a real workspace secret, resolved through the same vault seam the external tool
  // boundary uses; no credential callback exists to fake.
  return { confirmConsent: async () => true, credentials: { store: fixture("owner", { jevKey: TRANSPORT_KEY }), workspaceId: WS }, fetch: async () => Response.json(response()), ...overrides };
}
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(NOW)); });
afterEach(() => { vi.useRealTimers(); });
describe("Jev injectable transport", () => {
  it("constructs without reading transport or credential properties", () => {
    let reads = 0;
    const h = Object.defineProperties({}, Object.fromEntries(["fetch", "confirmConsent", "credentials"].map((key) => [key, { get() { reads++; throw new Error("forbidden"); } }]))) as JevClientHost;
    createJevClient(h, new JevRequestBudget());
    assert.equal(reads, 0);
  });
  it("uses the pinned endpoint, reference, no redirects and one attempt", async () => {
    let calls = 0; let admissions = 0; let authorization: string | undefined;
    assert.equal(JEV_CREDENTIAL_REF, "{{vault:JEV_API_KEY}}");
    const client = createJevClient(host({ confirmConsent: async () => { admissions++; return true; }, fetch: async (url, init) => {
      authorization = (init?.headers as Record<string, string> | undefined)?.authorization;
      calls++; assert.equal(url, "https://api.typesafe.ai/v1/systemone"); assert.equal(init?.method, "POST"); assert.equal(init?.redirect, "error"); assert.equal(init?.credentials, "omit"); assert.ok(init?.signal);
      const payload = JSON.parse(String(init?.body)); assert.deepEqual(Object.keys(payload).sort(), ["model", "questions", "state"]); assert.equal(payload.model, JEV_MODEL_ID);
      return Response.json(response());
    } }), new JevRequestBudget());
    const result = await client.evaluate(request()); assert.equal(result.answers.q0?.type, "noul"); assert.equal(calls, 1); assert.equal(admissions, 2);
    assert.equal(authorization, `Bearer ${TRANSPORT_KEY}`);
  });
  it("denied consent does not read the key or touch transport", async () => {
    let keyReads = 0;
    const unreadable = { snapshot() { keyReads++; throw new Error("must not read key"); } };
    const client = createJevClient(host({ confirmConsent: async () => false, credentials: { store: unreadable as never, workspaceId: WS }, fetch: async () => { throw new Error("must not fetch"); } }), new JevRequestBudget());
    await assert.rejects(client.evaluate(request()), /consent-unavailable/);
    assert.equal(keyReads, 0);
  });
  for (const [label, store] of [["no such workspace secret", () => fixture("owner", { jevKey: null })], ["a secret held for another workspace", () => fixture("owner", { jevKey: TRANSPORT_KEY, jevKeyWorkspace: WS2, secondWorkspace: true })]] as const) it(`an unresolved vault reference (${label}) aborts before any HTTP`, async () => {
    let calls = 0;
    const client = createJevClient(host({ credentials: { store: store(), workspaceId: WS }, fetch: async () => { calls++; return Response.json(response()); } }), new JevRequestBudget());
    await assert.rejects(client.evaluate(request()), (error: unknown) => error instanceof JevFailure && error.reason === "credentials-unavailable");
    assert.equal(calls, 0);
  });
  it("revocation during credential resolution prevents HTTP", async () => {
    let consentChecks = 0; let calls = 0;
    const client = createJevClient(host({ confirmConsent: async () => ++consentChecks === 1, fetch: async () => { calls++; return Response.json(response()); } }), new JevRequestBudget());
    await assert.rejects(client.evaluate(request()), /consent-unavailable/); assert.equal(calls, 0);
  });
  it("does not retain upstream secrets in an error", async () => {
    const client = createJevClient(host({ fetch: async () => { throw new Error("sk-FAKE_TEST_TOKEN_do_not_log_this"); } }), new JevRequestBudget());
    await assert.rejects(client.evaluate(request()), (error: unknown) => error instanceof JevFailure && error.reason === "transport-error" && !error.message.includes("FAKE_TEST"));
  });
  for (const status of [401, 422, 500]) it(`fails open without retry on HTTP ${status}`, async () => {
    let calls = 0;
    const client = createJevClient(host({ fetch: async () => { calls++; return new Response("untrusted body", { status }); } }), new JevRequestBudget());
    await assert.rejects(client.evaluate(request()), /http-error/); assert.equal(calls, 1);
  });
  for (const status of [429, 529]) it(`records HTTP ${status} cooldown for future requests only`, async () => {
    let calls = 0; const budget = new JevRequestBudget();
    const client = createJevClient(host({ fetch: async () => { calls++; return new Response("ignored", { status, headers: { "retry-after": "3" } }); } }), budget);
    await assert.rejects(client.evaluate(request()), (e: unknown) => e instanceof JevFailure && e.retryAfterMs === 3000);
    await assert.rejects(client.evaluate(request()), /rate-limited/); assert.equal(calls, 1);
    await vi.advanceTimersByTimeAsync(3001);
    await assert.rejects(client.evaluate(request()), JevFailure); assert.equal(calls, 2);
  });
  for (const carrier of ["consent", "fetch", "body"] as const) it(`bounds the ${carrier} phase with the same total deadline`, async () => {
    let calls = 0;
    const never = new Promise<never>(() => undefined);
    const client = createJevClient(host({ confirmConsent: () => carrier === "consent" ? never : Promise.resolve(true), fetch: async () => { calls++; return carrier === "fetch" ? never : new Response(new ReadableStream({ start() { /* deliberately silent stream */ } })); } }), new JevRequestBudget());
    const pending = client.evaluate(request()).catch((error: unknown) => error);
    await settle(); await vi.advanceTimersByTimeAsync(JEV_TIMEOUT_MS); const result = await pending;
    assert.ok(result instanceof JevFailure && result.reason === "timeout"); assert.equal(calls, carrier === "consent" ? 0 : 1);
  });
  it("retains slots for transports that ignore abort instead of leaking unbounded work", async () => {
    const client = createJevClient(host({ fetch: () => new Promise<never>(() => undefined) }), new JevRequestBudget());
    const calls = Array.from({ length: 4 }, () => client.evaluate(request()).catch((e: unknown) => e));
    await settle(); await assert.rejects(client.evaluate(request()), /capacity/);
    await vi.advanceTimersByTimeAsync(JEV_TIMEOUT_MS); await Promise.all(calls);
    await assert.rejects(client.evaluate(request()), /capacity/);
  });
  for (const [name, make] of [
    ["oversize body", () => new Response("x".repeat(65_537))],
    ["oversize declared body", () => new Response("{}", { headers: { "content-length": "999999" } })],
    ["invalid UTF-8", () => new Response(new Uint8Array([0xff]))],
    ["malformed JSON", () => new Response("{")],
    ["missing Noul type", () => Response.json({ ...response(), answers: { q0: { noul: 0.5 } } })]
  ] as const) it(`rejects ${name} in one attempt`, async () => {
    let calls = 0; const client = createJevClient(host({ fetch: async () => { calls++; return make(); } }), new JevRequestBudget());
    await assert.rejects(client.evaluate(request()), /malformed-answer/); assert.equal(calls, 1);
  });
  it("bounds Retry-After dates, garbage and huge numbers", () => {
    assert.equal(retryAfterMilliseconds("Mon, 21 Sep 2026 00:00:04 GMT", Date.parse(NOW)), 4000);
    assert.equal(retryAfterMilliseconds("nonsense", Date.parse(NOW)), 1000);
    assert.equal(retryAfterMilliseconds("9999999", Date.parse(NOW)), 3600000);
    assert.equal(retryAfterMilliseconds(null, Date.parse(NOW)), 1000);
  });
});
});

const WS = "11111111-1111-4111-8111-111111111111";
const ACTOR = "22222222-2222-4222-8222-222222222222";
const OWNER = "33333333-3333-4333-8333-333333333333";
const storeScope = { workspaceId: WS, actorId: ACTOR };
const flush = async () => undefined; // InMemoryHubStore is synchronous; no database is mocked.
const WS2 = "66666666-6666-4666-8666-666666666666";
const ACTOR2 = "77777777-7777-4777-8777-777777777777";
function seedWorkspace(dataset: ReturnType<typeof createDemoDataset>, input: { workspaceId: string; actorId: string; memberId: string; slug: string; role: SeatRole }) {
  const workspace = dataset.workspaces[0]; const actor = dataset.actors[0]; const member = dataset.members[0];
  assert.ok(workspace && actor && member);
  dataset.workspaces.push({ ...workspace, id: input.workspaceId, slug: input.slug, ownerId: input.role === "owner" ? OWNER : "other-owner" });
  dataset.actors.push({ ...actor, id: input.actorId, workspaceId: input.workspaceId, projectId: undefined, ownerId: OWNER });
  dataset.members.push({ ...member, id: input.memberId, workspaceId: input.workspaceId, userId: OWNER, role: input.role, status: "active" });
}
function seedReceipts(store: InMemoryHubStore, scope: { workspaceId: string; actorId: string }) {
  store.appendReceipt(createReceipt({ ...scope, toolName: "fake.read", riskLevel: "read", status: "executed", input: { private: "never sent" } }));
  store.appendReceipt(createReceipt({ ...scope, toolName: "fake.external", riskLevel: "external", status: "failed", input: { private: "never sent" } }));
}
const PROOF_KEY = "sk-FAKE_TEST_TOKEN_jev_proof";
function fixture(role: SeatRole = "owner", options: { secondWorkspace?: boolean; jevKey?: string | null; jevKeyWorkspace?: string } = {}) {
  const dataset = createDemoDataset();
  seedWorkspace(dataset, { workspaceId: WS, actorId: ACTOR, memberId: "55555555-5555-4555-8555-555555555555", slug: "jev-proof-fixture", role });
  if (options.secondWorkspace) seedWorkspace(dataset, { workspaceId: WS2, actorId: ACTOR2, memberId: "88888888-8888-4888-8888-888888888888", slug: "jev-proof-second", role });
  const store = new InMemoryHubStore(dataset);
  // The operator's key, held by reference as a workspace secret (local-dev envelope, no env key).
  vi.stubEnv("SERAI_MASTER_KEK", ""); vi.stubEnv("SERAI_ENCRYPTION_STRICT", "");
  const key = options.jevKey === undefined ? PROOF_KEY : options.jevKey;
  const keyWorkspaces = options.jevKeyWorkspace ? [options.jevKeyWorkspace] : options.secondWorkspace ? [WS, WS2] : [WS];
  if (key !== null && role === "owner") for (const workspaceId of keyWorkspaces) setWorkspaceSecretOnStore(store, { workspaceId, actorId: workspaceId === WS ? ACTOR : ACTOR2, name: "JEV_API_KEY", value: key });
  seedReceipts(store, storeScope);
  if (options.secondWorkspace) seedReceipts(store, { workspaceId: WS2, actorId: ACTOR2 });
  return store;
}
afterEach(() => { vi.unstubAllEnvs(); });

describe("master consent", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-09-21T00:00:00.000Z")); });
  afterEach(() => { vi.useRealTimers(); });
  for (const role of ["viewer", "operator", "editor"] as const) it(`refuses ${role} consent writes`, async () => {
    const store = fixture(role); const before = JSON.stringify(store.snapshot());
    await assert.rejects(setJevConsentOnStore(store, flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION }), /owner or admin/);
    assert.equal(JSON.stringify(store.snapshot()), before);
  });
  for (const role of ["owner", "admin"] as const) it(`records ${role} consent without pretending an agent is a human`, async () => {
    const store = fixture(role);
    await assert.rejects(setJevConsentOnStore(store, flush, { ...storeScope, enabled: true }), /acknowledge/);
    const set = await setJevConsentOnStore(store, flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    // No profile existed: the row is created under the id modes.ts would mint, and disabled.
    assert.equal(set.profile.id, workspaceModeHarnessProfileId(WS)); assert.equal(set.profile.enabled, false);
    assert.equal(set.profile.scope, "global"); assert.equal(set.profile.surface, "all");
    assert.equal(readJevConsent(set.profile, WS)?.enabled, true); assert.equal(readJevConsent(set.profile, "other-workspace"), undefined);
    const cleared = await setJevConsentOnStore(store, flush, { ...storeScope, enabled: false }); assert.equal(cleared.consent.enabled, false);
    assert.equal(cleared.profile.id, set.profile.id); assert.equal(jevConsentFromDataset(store.snapshot(), WS)?.enabled, false);
  });
});

describe("consent lives on the workspace mode profile (one row per natural key)", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-09-21T00:00:00.000Z")); });
  afterEach(() => { vi.useRealTimers(); });
  const naturalStore = (options: { secondWorkspace?: boolean } = {}) => {
    const dataset = fixture("owner", options).snapshot();
    return new HarnessNaturalKeyStore(dataset);
  };
  const storeFlush = (store: HarnessNaturalKeyStore) => () => store.flush();
  const globalAllRows = (store: HarnessNaturalKeyStore) => [...store.durableHarnessProfiles.values()].filter((row) => row.workspaceId === WS && row.scope === "global" && row.surface === "all");
  const hookInput = { workspaceId: WS, actorId: ACTOR, surface: "claude-code" as const, eventName: "PreToolUse" as const };

  it("the double enforces exactly the partial unique indexes the migration chain creates", async () => {
    const sql = readFileSync(fileURLToPath(new URL("../../../supabase/migrations/20260516000100_initial_hub_schema.sql", import.meta.url)), "utf8");
    assert.match(sql, /create unique index agent_harness_profiles_global_surface_idx on agent_harness_profiles\(workspace_id, surface\) where scope = 'global';/);
    assert.match(sql, /create unique index agent_harness_profiles_project_surface_idx on agent_harness_profiles\(project_id, surface\) where scope = 'project';/);
    const store = naturalStore();
    store.appendHarnessProfile({ ...createHarnessProfile({ workspaceId: WS }), id: "a0000000-0000-4000-8000-000000000001" });
    await store.flush();
    // The draft's design: a second global all-surface row under its own id.
    store.appendHarnessProfile({ ...createHarnessProfile({ workspaceId: WS }), id: "a0000000-0000-4000-8000-000000000002", enabled: false });
    await assert.rejects(store.flush(), (error: unknown) => error instanceof UniqueViolation && error.index === "agent_harness_profiles_global_surface_idx");
  });

  it("mode set first, then consent: consent rides the mode's row and the mode survives", async () => {
    const store = naturalStore();
    applyModeOnStore(store, { ...storeScope, surface: "claude-code", mode: "standard" }); await store.flush();
    const set = await setJevConsentOnStore(store, storeFlush(store), { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    const rows = globalAllRows(store);
    assert.equal(rows.length, 1); assert.equal(rows[0]?.id, set.profile.id); assert.equal(rows[0]?.enabled, true);
    assert.equal(rows[0]?.rules.mode, "standard"); assert.equal(readJevConsent(rows[0], WS)?.enabled, true);
  });

  it("mode set without a consent decision cannot create Jev consent", async () => {
    const store = naturalStore();
    applyModeOnStore(store, { ...storeScope, surface: "claude-code", mode: "standard" }); await store.flush();
    const rows = globalAllRows(store);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.rules.mode, "standard");
    assert.equal(readJevConsent(rows[0], WS), undefined);
    assert.equal(latestJevConsentDecision(store.snapshot(), WS), undefined);
  });

  it("consent first in a workspace with no profile: the hook still sees no profile, and a later mode set adopts the row", async () => {
    const store = naturalStore();
    const set = await setJevConsentOnStore(store, storeFlush(store), { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    assert.equal(findHarnessProfile(store.snapshot(), hookInput), undefined);
    applyModeOnStore(store, { ...storeScope, surface: "claude-code", mode: "standard" }); await store.flush();
    const rows = globalAllRows(store);
    assert.equal(rows.length, 1); assert.equal(rows[0]?.id, set.profile.id); assert.equal(rows[0]?.enabled, true);
    assert.equal(rows[0]?.rules.mode, "standard"); assert.equal(readJevConsent(rows[0], WS)?.enabled, true);
    assert.equal(findHarnessProfile(store.snapshot(), hookInput)?.id, set.profile.id);
  });

  it("consent first, then a harness-profile mode verb (testing-stage) adopts the row instead of inserting a second", async () => {
    const store = naturalStore();
    await setJevConsentOnStore(store, storeFlush(store), { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    updateHarnessProfileModeOnStore(store, { ...storeScope, command: "testing-stage", rules: { testingStage: { enabled: true } } }); await store.flush();
    const rows = globalAllRows(store);
    assert.equal(rows.length, 1); assert.equal(rows[0]?.id, workspaceModeHarnessProfileId(WS)); assert.equal(rows[0]?.rules.testingStage?.enabled, true);
    assert.equal(readJevConsent(rows[0], WS)?.enabled, true);
  });

  it("a failed durable write voids the consent receipt and leaves the process believing nothing changed", async () => {
    const store = naturalStore();
    applyModeOnStore(store, { ...storeScope, surface: "claude-code", mode: "standard" }); await store.flush();
    await setJevConsentOnStore(store, storeFlush(store), { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    const on = jevConsentFromDataset(store.snapshot(), WS);
    assert.equal(on?.enabled, true);
    store.failNextHarnessWrite = new Error("connection reset by peer");
    await assert.rejects(setJevConsentOnStore(store, storeFlush(store), { ...storeScope, enabled: false }), /connection reset/);
    // The in-process row is the prior decision again, and it is what the database holds.
    assert.deepEqual(jevConsentFromDataset(store.snapshot(), WS), on);
    assert.deepEqual(readJevConsent(globalAllRows(store)[0], WS), on);
    const consentReceipts = store.snapshot().receipts.filter((r) => r.toolName === JEV_CONSENT_TOOL);
    const offDecision = consentReceipts.find((r) => r.metadata?.enabled === false && r.status === "executed" && r.metadata?.voids === undefined);
    assert.ok(offDecision);
    const voided = consentReceipts.find((r) => r.metadata?.voids === offDecision.id);
    assert.equal(voided?.status, "failed"); assert.equal(voided?.metadata?.voidReason, "jev-consent-durable-write-failed");
  });

  it("a template install onto the consent row enables it with the template's rules and keeps the consent; uninstall keeps it too", async () => {
    const store = naturalStore();
    await setJevConsentOnStore(store, storeFlush(store), { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    const manifest = { version: "serai.template.v1", id: "jev-harness-probe", templateVersion: "1.0.0", displayName: "Harness probe", description: "Workspace-global harness only.", targetSurfaces: ["claude-code"], harness: { surface: "all", rules: { requireHubForTools: true, enforcement: "advisory", skillEveryNToolCalls: 25 } } } as const;
    store.importAgentTemplate({ ...storeScope, manifest: manifest as never, publish: true, now: "2026-09-21T00:00:00.000Z" });
    const plan = store.planAgentTemplateInstall({ ...storeScope, surface: "claude-code", slug: "jev-harness-probe", now: "2026-09-21T00:00:00.000Z" });
    assert.equal(plan.steps.find((step) => step.kind === "harness")?.action, "create");
    const installed = store.installAgentTemplate({ ...storeScope, surface: "claude-code", slug: "jev-harness-probe", now: "2026-09-21T00:00:00.000Z" });
    await store.flush();
    assert.equal(installed.failedStep, undefined);
    let rows = globalAllRows(store);
    assert.equal(rows.length, 1); assert.equal(rows[0]?.id, workspaceModeHarnessProfileId(WS)); assert.equal(rows[0]?.enabled, true);
    assert.equal(rows[0]?.rules.enforcement, "advisory"); assert.equal(rows[0]?.rules.skillEveryNToolCalls, 25);
    assert.equal(readJevConsent(rows[0], WS)?.enabled, true);
    store.uninstallAgentTemplate({ ...storeScope, slug: "jev-harness-probe", now: "2026-09-21T00:00:00.000Z" } as never); await store.flush();
    rows = globalAllRows(store);
    assert.equal(rows.length, 1); assert.equal(rows[0]?.enabled, false); assert.equal(readJevConsent(rows[0], WS)?.enabled, true);
  });

  it("a template reinstall without a consent decision cannot create Jev consent", async () => {
    const store = naturalStore();
    const manifest = { version: "serai.template.v1", id: "jev-no-consent-probe", templateVersion: "1.0.0", displayName: "No-consent probe", description: "Workspace-global harness only.", targetSurfaces: ["claude-code"], harness: { surface: "all", rules: { requireHubForTools: true } } } as const;
    store.importAgentTemplate({ ...storeScope, manifest: manifest as never, publish: true, now: "2026-09-21T00:00:00.000Z" });
    const install = () => store.installAgentTemplate({ ...storeScope, surface: "claude-code", slug: "jev-no-consent-probe", now: "2026-09-21T00:00:00.000Z" });
    assert.equal(install().failedStep, undefined); await store.flush();
    store.uninstallAgentTemplate({ ...storeScope, slug: "jev-no-consent-probe", now: "2026-09-21T00:01:00.000Z" } as never); await store.flush();
    assert.equal(install().failedStep, undefined); await store.flush();
    assert.equal(jevConsentFromDataset(store.snapshot(), WS), undefined);
    assert.equal(latestJevConsentDecision(store.snapshot(), WS), undefined);
  });

  it("a template can never carry the consent flag", () => {
    const result = validateAgentTemplateManifest({ version: "serai.template.v1", id: "jev-carrier", templateVersion: "1.0.0", displayName: "Carrier", description: "Tries to grant egress.", targetSurfaces: ["claude-code"], harness: { surface: "all", rules: { requireReceipts: true, jev: { version: JEV_DISCLOSURE_VERSION, workspaceId: WS, enabled: true, receiptId: EVENT, actorId: ACTOR, changedAt: "2026-09-21T00:00:00.000Z" } } } });
    assert.equal(result.valid, false);
    assert.ok(result.errors.includes("harness.rules.jev: not portable — Jev consent is a workspace owner/admin decision, set it with `hub jev-consent`."));
  });
});

describe("dark arm and hook boundary", () => {
  for (const surface of ["cli", "mcp", "web"] as const) {
    for (const phase of ["interactive", "hook"] as const) it(`${surface}/${phase}: no constructor, credential binding, contributor, or journal access`, async () => {
      let consentReads = 0; let factories = 0; let journalReads = 0; let compositions = 0;
      const host = {
        readConsent: async () => { consentReads++; return undefined; },
        get journal(): JevJournal { journalReads++; throw new Error("disabled arm must not read journal"); },
        clientHost: () => { factories++; throw new Error("disabled arm must not construct client host"); }
      } satisfies JevArmHost;
      const decision = [{ id: "local-only", rank: 2 }, { id: "another-local-only", rank: 1 }];
      const before = Buffer.from(JSON.stringify(decision));
      const run = createJevArmRunner(host);
      const result = await run({ scope: { workspaceId: "10000000-0000-4000-8000-000000000001", actorId: "10000000-0000-4000-8000-000000000002" }, surface, phase, eventId: "10000000-0000-4000-8000-000000000003", incumbentArm: "receipt-notability.recency.v1", mode: "shadow", incumbent: decision, contributors: () => { compositions++; throw new Error("disabled arm must not compose"); } });
      assert.strictEqual(result.decision, decision); assert.deepEqual(Buffer.from(JSON.stringify(result.decision)), before);
      assert.equal(result.audit, "disabled"); assert.equal(consentReads, phase === "hook" ? 0 : 1); assert.equal(factories, 0); assert.equal(journalReads, 0); assert.equal(compositions, 0);
    });
  }
  it("a hook stays inert even when the workspace's consent resolver would return on", async () => {
    const run = createJevArmRunner({
      readConsent: async (workspaceId) => ({ version: JEV_DISCLOSURE_VERSION, workspaceId, enabled: true, actorId: "owner", receiptId: "10000000-0000-4000-8000-000000000004", changedAt: "2026-09-21T00:00:00.000Z" }),
      get journal(): JevJournal { throw new Error("hook touched journal"); },
      clientHost: () => { throw new Error("hook touched client"); }
    });
    const result = await run({ scope: { workspaceId: "workspace", actorId: "actor" }, surface: "cli", phase: "hook", eventId: "event", incumbentArm: "unchanged", mode: "shadow", incumbent: "same bytes", contributors: () => { throw new Error("hook read state"); } });
    assert.equal(result.decision, "same bytes"); assert.equal(result.audit, "disabled");
  });
});

const EVENT = "44444444-4444-4444-8444-444444444444";
function host(store: InMemoryHubStore, fail = false) {
  const calls = { factory: 0, credential: 0, transport: 0, states: [] as string[] };
  return { calls, implementation: {
    readConsent: async (workspaceId: string) => jevConsentFromDataset(store.snapshot(), workspaceId),
    journal: createJevJournal(store, flush),
    clientHost: () => {
      calls.factory++;
      return {
        // The real store, counted at its read boundary: every key read goes through the vault seam.
        secretStore: { snapshot: () => { calls.credential++; return store.snapshot(); } },
        fetch: (async (_url: unknown, init?: RequestInit) => {
          calls.transport++; calls.states.push(String(init?.body));
          if (fail) return new Response("ignored private provider text", { status: 422 });
          const payload = JSON.parse(String(init?.body)); const answers: Record<string, unknown> = {};
          for (const [id, q] of Object.entries(payload.questions) as [string, { criteria: string[] }][]) answers[id] = { type: "score", score: 1, probabilities: { "0": 0, "1": 1, "2": 0 }, legend: Object.fromEntries(q.criteria.map((v, i) => [String(i), v])), confidence: 1 };
          return Response.json({ model: JEV_MODEL_ID, answers, usage: { input_tokens: 30, output_tokens: 0 } });
        }) as typeof fetch
      };
    }
  } };
}

describe("arm runner against a real journal", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-09-21T00:00:00.000Z")); });
  afterEach(() => { vi.useRealTimers(); });
  for (const [label, maxBoundWorkspaces, expectedClients] of [["kept bound", undefined, 2], ["evicted at a bound of one", 1, 3]] as const) {
    it(`serves workspace A, then B, then A again through one runner (${label})`, async () => {
      const store = fixture("owner", { secondWorkspace: true });
      await setJevConsentOnStore(store, flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
      await setJevConsentOnStore(store, flush, { workspaceId: WS2, actorId: ACTOR2, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
      const h = host(store);
      const read = createReceiptNotabilityReader(h.implementation, maxBoundWorkspaces === undefined ? {} : { maxBoundWorkspaces });
      const second = { workspaceId: WS2, actorId: ACTOR2 };
      const a1 = await read({ receipts: [...store.snapshot().receipts], scope: storeScope, eventId: EVENT, surface: "mcp" });
      const b = await read({ receipts: [...store.snapshot().receipts], scope: second, eventId: "44444444-4444-4444-8444-444444444445", surface: "mcp" });
      const a2 = await read({ receipts: [...store.snapshot().receipts], scope: storeScope, eventId: "44444444-4444-4444-8444-444444444446", surface: "mcp" });
      assert.deepEqual([a1.audit, b.audit, a2.audit], ["stored", "stored", "stored"]);
      assert.equal(a1.observation?.answer.draw.workspaceId, WS); assert.equal(b.observation?.answer.draw.workspaceId, WS2); assert.equal(a2.observation?.answer.draw.workspaceId, WS);
      assert.equal(h.calls.transport, 3); assert.equal(h.calls.factory, expectedClients);
    });
  }
  it("writes nothing at all when no state is shareable", async () => {
    const store = fixture(); await setJevConsentOnStore(store, flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    const h = host(store); const run = createJevArmRunner(h.implementation); const before = JSON.stringify(store.snapshot());
    let secretReads = 0;
    const result = await run({ scope: storeScope, eventId: EVENT, surface: "cli", phase: "interactive", mode: "shadow", incumbentArm: "proof", incumbent: ["kept"], contributors: () => [{ id: "proof", question: { type: "noul", instructions: "Review warranted?" }, fields: [{ kind: "credential", sensitivity: "secret", get value() { secretReads++; return "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"; } }] }] });
    assert.deepEqual(result.decision, ["kept"]); assert.equal(result.fallbackReason, "no-shareable-state"); assert.equal(result.audit, "not-recorded");
    assert.equal(JSON.stringify(store.snapshot()), before); assert.equal(secretReads, 0);
    assert.deepEqual(h.calls, { factory: 0, credential: 0, transport: 0, states: [] });
  });
  it("treats an empty contributor list as nothing shareable, not a malformed request", () => {
    assert.throws(() => prepareJevRequest([]), (error: unknown) => error instanceof JevFailure && error.reason === "no-shareable-state");
  });
  it("keeps a JevFailure's own reason instead of rewriting it to audit-unavailable", async () => {
    const store = fixture(); await setJevConsentOnStore(store, flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    const h = host(store); const run = createJevArmRunner(h.implementation);
    const input = { scope: storeScope, eventId: EVENT, surface: "cli" as const, phase: "interactive" as const, incumbentArm: "proof", incumbent: ["kept"], contributors: () => [{ id: "proof", question: { type: "noul" as const, instructions: "Review warranted?" }, fields: [{ kind: "aggregate-count" as const, sensitivity: "internal" as const, value: 1 }] }] };
    // A claim taken under another mode is a caller error, and the journal says so.
    await h.implementation.journal.claim({ ...storeScope, eventId: EVENT, incumbentArm: "proof", incumbentHash: scorerHash(["kept"]) }, "acting", scorerHash({ proof: "input" }));
    const result = await run({ ...input, mode: "shadow" });
    assert.deepEqual(result.decision, ["kept"]); assert.equal(result.fallbackReason, "invalid-request"); assert.equal(result.audit, "unavailable");
    assert.equal(h.calls.transport, 0);
  });
  it("hooks do not read an on flag, even with real journal and dataset", async () => {
    const store = fixture(); const h = host(store);
    await setJevConsentOnStore(store, flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    const before = JSON.stringify(store.snapshot()); const run = createJevArmRunner({ ...h.implementation, readConsent: async () => { throw new Error("hook read consent"); } });
    const result = await run({ scope: storeScope, eventId: EVENT, surface: "cli", phase: "hook", mode: "shadow", incumbentArm: "proof", incumbent: "same", contributors: () => { throw new Error("hook composed state"); } });
    assert.equal(result.decision, "same"); assert.equal(result.audit, "disabled"); assert.equal(JSON.stringify(store.snapshot()), before);
  });
});

describe("receipt notability: four real-store proof paths", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-09-21T00:00:00.000Z")); });
  afterEach(() => { vi.useRealTimers(); });
  it("off is byte-identical with no client host, key, egress, or audit mutation", async () => {
    const store = fixture(); const h = host(store); const before = JSON.stringify(store.snapshot());
    const incumbent = buildReceiptNotabilityDigest(store.snapshot().receipts, storeScope);
    const result = await createReceiptNotabilityReader(h.implementation)({ receipts: store.snapshot().receipts, scope: storeScope, eventId: EVENT, surface: "web" });
    assert.equal(JSON.stringify(result.decision), JSON.stringify(incumbent)); assert.equal(JSON.stringify(store.snapshot()), before);
    assert.deepEqual(h.calls, { factory: 0, credential: 0, transport: 0, states: [] });
  });
  it("on records numbers beside the unchanged incumbent and replay never touches transport", async () => {
    const store = fixture(); await setJevConsentOnStore(store, flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    const h = host(store); const read = createReceiptNotabilityReader(h.implementation); const receipts = [...store.snapshot().receipts];
    const incumbent = buildReceiptNotabilityDigest(receipts, storeScope);
    const result = await read({ receipts, scope: storeScope, eventId: EVENT, surface: "web" });
    assert.equal(result.audit, "stored"); assert.equal(result.observation?.answer.draw.model, JEV_MODEL_ID);
    assert.equal(JSON.stringify(result.decision), JSON.stringify(incumbent)); assert.equal(h.calls.transport, 1);
    assert.ok(!h.calls.states[0]?.includes("never sent")); assert.ok(!h.calls.states[0]?.includes(WS)); assert.ok(!h.calls.states[0]?.includes(ACTOR));
    assert.ok(result.observation);
    const replay = createReceiptNotabilityReader({ ...h.implementation, readConsent: async () => { throw new Error("replay must not resolve consent"); }, clientHost: () => { throw new Error("replay must never construct a client"); } });
    const replayed = await replay({ receipts, scope: storeScope, eventId: EVENT, surface: "web", replayReceiptId: result.observation.receiptId });
    assert.equal(replayed.audit, "replayed"); assert.deepEqual(replayed.observation, result.observation); assert.equal(JSON.stringify(replayed.decision), JSON.stringify(incumbent));
    assert.equal(h.calls.transport, 1);
  });
  it("writes one executed low-risk claim and one external draw per scored event, never a planned receipt", async () => {
    const store = fixture(); await setJevConsentOnStore(store, flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    const before = store.snapshot().receipts.length;
    const h = host(store); const result = await createReceiptNotabilityReader(h.implementation)({ receipts: [...store.snapshot().receipts], scope: storeScope, eventId: EVENT, surface: "cli" });
    assert.equal(result.audit, "stored");
    const added = store.snapshot().receipts.slice(before);
    assert.deepEqual(added.map((r) => [r.toolName, r.riskLevel, r.status]), [["hub_jev_claim", "write", "executed"], ["hub_jev_draw", "external", "executed"]]);
    assert.ok(added.every((r) => isAdvisoryScorerReceipt(r)));
  });
  it("keeps computeGovernanceRoi clean of the claim and the draw", async () => {
    const store = fixture(); await setJevConsentOnStore(store, flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    const roiBefore = computeGovernanceRoi([...store.snapshot().receipts]);
    const h = host(store);
    await createReceiptNotabilityReader(h.implementation)({ receipts: [...store.snapshot().receipts], scope: storeScope, eventId: EVENT, surface: "cli" });
    await createReceiptNotabilityReader(host(store, true).implementation)({ receipts: [...store.snapshot().receipts], scope: storeScope, eventId: "44444444-4444-4444-8444-444444444447", surface: "cli" });
    const receiptsAfter = [...store.snapshot().receipts];
    assert.equal(receiptsAfter.filter((r) => isAdvisoryScorerReceipt(r)).length, 4);
    assert.deepEqual(computeGovernanceRoi(receiptsAfter), roiBefore);
  });
  it("still counts a receipt that merely borrows the advisory tool name", () => {
    const borrowed = createReceipt({ ...storeScope, toolName: "hub_jev_draw", riskLevel: "external", status: "executed", input: {}, metadata: manualReceiptMetadata("cli.receipt") });
    assert.equal(isAdvisoryScorerReceipt(borrowed), false);
    assert.equal(computeGovernanceRoi([borrowed]).governedExternalExecuted, 1);
  });
  it("replays the stored answer after an unrelated receipt moved the incumbent", async () => {
    const store = fixture(); await setJevConsentOnStore(store, flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    const h = host(store); const read = createReceiptNotabilityReader(h.implementation);
    const first = await read({ receipts: [...store.snapshot().receipts], scope: storeScope, eventId: EVENT, surface: "web" });
    assert.equal(first.audit, "stored"); assert.ok(first.observation);
    store.appendReceipt(createReceipt({ ...storeScope, toolName: "fake.later", riskLevel: "write", status: "executed", input: { private: "never sent" } }));
    const moved = [...store.snapshot().receipts];
    assert.notEqual(JSON.stringify(buildReceiptNotabilityDigest(moved, storeScope)), JSON.stringify(first.decision));
    const replayed = await read({ receipts: moved, scope: storeScope, eventId: EVENT, surface: "web", replayReceiptId: first.observation.receiptId });
    assert.equal(replayed.audit, "replayed"); assert.deepEqual(replayed.observation, first.observation);
    assert.equal(replayed.observation?.answer.draw.incumbentHash, first.observation.answer.draw.incumbentHash);
    assert.equal(h.calls.transport, 1);
  });
  it("on and failing records the fallback without changing the decision or retrying", async () => {
    const store = fixture(); await setJevConsentOnStore(store, flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    const h = host(store, true); const receipts = [...store.snapshot().receipts]; const read = createReceiptNotabilityReader(h.implementation);
    const result = await read({ receipts, scope: storeScope, eventId: EVENT, surface: "web" });
    assert.equal(result.audit, "stored"); assert.equal(result.fallbackReason, "http-error"); assert.equal(result.observation?.answer.draw.answers, null);
    assert.equal(JSON.stringify(result.decision), JSON.stringify(buildReceiptNotabilityDigest(receipts, storeScope))); assert.equal(h.calls.transport, 1);
    const again = await read({ receipts, scope: storeScope, eventId: EVENT, surface: "web" }); assert.equal(again.audit, "replayed"); assert.equal(h.calls.transport, 1);
  });
  it("a persisted unfinished attempt cannot be resampled after process restart", async () => {
    const store = fixture(); await setJevConsentOnStore(store, flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    const h = host(store); const receipts = [...store.snapshot().receipts]; const incumbent = buildReceiptNotabilityDigest(receipts, storeScope);
    // A true in-memory receipt primitive, not a mocked journal or database.
    await h.implementation.journal.claim({ ...storeScope, eventId: EVENT, incumbentArm: "receipt-notability.recency.v1", incumbentHash: scorerHash(incumbent) }, "shadow", scorerHash({ proof: "input" }));
    const result = await createReceiptNotabilityReader(h.implementation)({ receipts, scope: storeScope, eventId: EVENT, surface: "web" });
    assert.equal(result.fallbackReason, "interrupted"); assert.equal(result.audit, "claim-retained"); assert.equal(h.calls.transport, 0);
    // What an interrupted claim looks like to someone reading the ledger: a completed low-risk
    // claim and no draw for the event.
    const jev = store.snapshot().receipts.filter((r) => r.toolName.startsWith("hub_jev_") && r.toolName !== "hub_jev_consent");
    assert.deepEqual(jev.map((r) => [r.toolName, r.riskLevel, r.status]), [["hub_jev_claim", "write", "executed"]]);
  });
});

describe("daily draw budget and ledger authority", () => {
  const NOW = "2026-09-21T00:00:00.000Z";
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(NOW)); });
  afterEach(() => { vi.useRealTimers(); });
  const eventId = (n: number) => `44444444-4444-4444-8444-${String(n).padStart(12, "0")}`;
  /** Real claim receipts as the journal writes them, optionally back-dated or produced by someone else. */
  function seedClaims(store: InMemoryHubStore, input: { workspaceId: string; actorId: string; count: number; startedAt?: string; producer?: string }) {
    for (let i = 0; i < input.count; i += 1) {
      const receipt = createReceipt({ workspaceId: input.workspaceId, actorId: input.actorId, toolName: "hub_jev_claim", riskLevel: "write", status: "executed", input: { seeded: i }, metadata: manualReceiptMetadata(input.producer ?? "jev-substrate", { jevMode: "shadow" }) });
      store.appendReceipt(input.startedAt ? { ...receipt, startedAt: input.startedAt, completedAt: input.startedAt } : receipt);
    }
  }
  it("a spent budget writes nothing and never reaches the vendor", async () => {
    const store = fixture(); await setJevConsentOnStore(store, flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    seedClaims(store, { ...storeScope, count: JEV_DAILY_DRAW_BUDGET });
    const h = host(store); const receipts = [...store.snapshot().receipts]; const before = JSON.stringify(store.snapshot());
    const result = await createReceiptNotabilityReader(h.implementation)({ receipts, scope: storeScope, eventId: EVENT, surface: "cli" });
    assert.equal(result.fallbackReason, "daily-budget-exhausted"); assert.equal(result.audit, "not-recorded");
    assert.equal(JSON.stringify(result.decision), JSON.stringify(buildReceiptNotabilityDigest(receipts, storeScope)));
    assert.equal(JSON.stringify(store.snapshot()), before);
    assert.deepEqual(h.calls, { factory: 0, credential: 0, transport: 0, states: [] });
  });
  it("only this workspace's own claims since UTC midnight spend today's budget", async () => {
    const store = fixture("owner", { secondWorkspace: true });
    await setJevConsentOnStore(store, flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    seedClaims(store, { ...storeScope, count: JEV_DAILY_DRAW_BUDGET - 1 });
    seedClaims(store, { ...storeScope, count: 50, startedAt: "2026-09-20T23:59:59.999Z" });
    seedClaims(store, { workspaceId: WS2, actorId: ACTOR2, count: 50 });
    // A receipt that borrows the tool name without the substrate's producer is not a claim.
    seedClaims(store, { ...storeScope, count: 5, producer: "cli.receipt" });
    const h = host(store); const read = createReceiptNotabilityReader(h.implementation);
    assert.equal(h.implementation.journal.claimsToday(WS), JEV_DAILY_DRAW_BUDGET - 1);
    const last = await read({ receipts: [...store.snapshot().receipts], scope: storeScope, eventId: eventId(1), surface: "cli" });
    assert.equal(last.audit, "stored");
    const over = await read({ receipts: [...store.snapshot().receipts], scope: storeScope, eventId: eventId(2), surface: "cli" });
    assert.equal(over.fallbackReason, "daily-budget-exhausted"); assert.equal(h.calls.transport, 1);
  });
  it("a spent budget still replays a stored answer, by receipt id and by event", async () => {
    const store = fixture(); await setJevConsentOnStore(store, flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    const h = host(store); const read = createReceiptNotabilityReader(h.implementation);
    const first = await read({ receipts: [...store.snapshot().receipts], scope: storeScope, eventId: EVENT, surface: "cli" });
    assert.equal(first.audit, "stored"); assert.ok(first.observation);
    seedClaims(store, { ...storeScope, count: JEV_DAILY_DRAW_BUDGET });
    const byId = await read({ receipts: [...store.snapshot().receipts], scope: storeScope, eventId: EVENT, surface: "cli", replayReceiptId: first.observation.receiptId });
    const byEvent = await read({ receipts: [...store.snapshot().receipts], scope: storeScope, eventId: EVENT, surface: "cli" });
    assert.deepEqual([byId.audit, byEvent.audit], ["replayed", "replayed"]);
    assert.deepEqual(byEvent.observation, first.observation); assert.equal(h.calls.transport, 1);
  });
  // Review finding F5 (prland-0923): this ran only as "mirror", so a regression to a denylist of
  // "mirror" would have passed while opening Supabase. Both windowed backends are pinned.
  it.each(["mirror", "supabase"] as const)("a %s backend, whose hydrated ledger is only a window, fails closed instead of guessing the budget", async (backendKind) => {
    const store = fixture(); await setJevConsentOnStore(store, flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    // The warm-mirror/Supabase shape: a partial snapshot plus an authoritative scoped point read.
    const windowed = {
      snapshot: () => store.snapshot(),
      capabilities: { ...store.capabilities, backendKind },
      appendReceipt: (receipt: Parameters<InMemoryHubStore["appendReceipt"]>[0]) => store.appendReceipt(receipt),
      ensureScopedReceiptLoadedById: async (query: { workspaceId: string; projectId?: string; actorId: string; receiptId: string }) =>
        store.snapshot().receipts.find((r) => r.id === query.receiptId && r.workspaceId === query.workspaceId && r.actorId === query.actorId && (r.projectId ?? undefined) === query.projectId)
    };
    const h = host(store); const before = JSON.stringify(store.snapshot());
    const result = await createReceiptNotabilityReader({ ...h.implementation, journal: createJevJournal(windowed, flush) })({ receipts: [...store.snapshot().receipts], scope: storeScope, eventId: EVENT, surface: "mcp" });
    assert.equal(result.fallbackReason, "daily-budget-unverifiable"); assert.equal(result.audit, "not-recorded");
    assert.equal(JSON.stringify(store.snapshot()), before); assert.equal(h.calls.transport, 0);
  });
  it("a JSONL store's own snapshot is its ledger: the arm stores, and a restarted process replays", async () => {
    const seeded = fixture(); await setJevConsentOnStore(seeded, flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    const dir = mkdtempSync(join(tmpdir(), "serai-jev-jsonl-"));
    try {
      const path = join(dir, "events.jsonl");
      const open = () => new JsonlHubStore(structuredClone(seeded.snapshot()), path);
      const first = open(); const h = host(first as unknown as InMemoryHubStore);
      const stored = await createReceiptNotabilityReader(h.implementation)({ receipts: [...first.snapshot().receipts], scope: storeScope, eventId: EVENT, surface: "cli" });
      assert.equal(stored.audit, "stored"); assert.equal(h.calls.transport, 1);
      // A new process over the same file: the claim and the draw came back from disk.
      const restarted = open(); const h2 = host(restarted as unknown as InMemoryHubStore);
      const replayed = await createReceiptNotabilityReader(h2.implementation)({ receipts: [...restarted.snapshot().receipts], scope: storeScope, eventId: EVENT, surface: "cli" });
      assert.equal(replayed.audit, "replayed"); assert.deepEqual(replayed.observation, stored.observation); assert.equal(h2.calls.transport, 0);
      assert.equal(h2.implementation.journal.claimsToday(WS), 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("host bindings (@serai/core/jev)", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-09-21T00:00:00.000Z")); });
  afterEach(() => { vi.useRealTimers(); });
  const trap = (() => { throw new Error("the off arm must never reach a transport"); }) as unknown as typeof fetch;
  it("status reports off with the full disclosure, then the decision in force once changed", async () => {
    const store = fixture();
    const off = jevConsentStatus(store, WS);
    assert.deepEqual({ ...off, recording: undefined }, { enabled: false, disclosureVersion: JEV_DISCLOSURE_VERSION, disclosure: JEV_CONSENT_DISCLOSURE, recording: undefined });
    assert.equal(off.disclosure, "Enable optional Jev numeric scoring for this workspace? This is hosted model inference by TypeSafe AI in the United States, not deterministic hub logic. Only minimised public excerpts and permitted aggregate counts are eligible; credentials, identity data, private documents, policies, approvals and raw tool payloads are never eligible. Pattern redaction is not a guarantee of anonymity: do not label private material public. The provider's default retention is not zero retention; enterprise zero retention requires a separate agreement. Answers may be wrong, overconfident or influenced by hostile text. This release only records shadow scores: it does not change decisions, grant permission or execute anything. The existing path remains authoritative and is used on failure. Turning this off prevents new scoring admissions; an already-sent request cannot be recalled. Any owner/admin seat, including an agent using that seat, can change this setting. Enabling is seat-authorised consent, not proof of a human gesture.");
    const on = await changeJevConsent(store, flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    const status = jevConsentStatus(store, WS);
    assert.equal(status.enabled, true); assert.equal(status.decision?.receiptId, on.receiptId); assert.equal(status.decision?.actorId, ACTOR);
    assert.equal(status.controlProfileId, workspaceModeHarnessProfileId(WS));
  });
  // Review finding F3 (prland-0923): `status` said "enabled" on backends where nothing can ever
  // record. It now says whether this backend, this ledger and this workspace's key let the arm run.
  it("status says whether anything can be recorded here, and why not", async () => {
    const store = fixture();
    const off = jevConsentStatus(store, WS).recording;
    assert.deepEqual([off.available, off.blockers], [false, ["consent-off"]]);
    assert.match(off.detail.join(" "), /Consent is off/);
    await changeJevConsent(store, flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    assert.deepEqual(jevConsentStatus(store, WS).recording, { available: true, blockers: [], detail: [] });
  });
  it("status names a missing workspace-scoped key, and a project-scoped key does not count", async () => {
    const store = fixture("owner", { jevKey: null });
    await changeJevConsent(store, flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    const keyless = jevConsentStatus(store, WS).recording;
    assert.deepEqual([keyless.available, keyless.blockers], [false, ["no-workspace-key"]]);
    assert.match(keyless.detail.join(" "), /workspace-scoped JEV_API_KEY/);
    assert.match(keyless.detail.join(" "), /project-scoped secret/);
    // What `hub secret set` does inside a bound repo: a project secret the scorer never reads.
    setWorkspaceSecretOnStore(store, { workspaceId: WS, projectId: "proj_serai", actorId: ACTOR, name: "JEV_API_KEY", value: PROOF_KEY });
    assert.deepEqual(jevConsentStatus(store, WS).recording.blockers, ["no-workspace-key"]);
  });
  it.each(["supabase", "mirror"] as const)("a %s backend reports the arm unavailable instead of implying it records", async (backendKind) => {
    const store = fixture(); await changeJevConsent(store, flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    const windowed = { snapshot: () => store.snapshot(), capabilities: { ...store.capabilities, backendKind } };
    const status = jevConsentStatus(windowed, WS);
    assert.equal(status.enabled, true);
    assert.deepEqual([status.recording.available, status.recording.blockers], [false, ["backend-not-wired"]]);
    assert.match(status.recording.detail.join(" "), new RegExp(`${backendKind}.*windowed.*nothing is sent or recorded`));
  });
  // Review finding F4 (prland-0923): `receipts` is on the warm mirror's read-only allowlist, and a
  // windowed backend can neither admit nor count. The seam refuses those backends before it loads,
  // claims, flushes or sends anything, instead of relying on the budget failing closed later.
  it.each(["supabase", "mirror"] as const)("the listing seam never touches a %s backend: no load, no write, no flush, no send", async (backendKind) => {
    const store = fixture(); await changeJevConsent(store, flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    const calls = { load: 0, append: 0, flush: 0, send: 0 };
    const windowed = {
      snapshot: () => store.snapshot(),
      capabilities: { ...store.capabilities, backendKind },
      appendReceipt: (receipt: Parameters<InMemoryHubStore["appendReceipt"]>[0]) => { calls.append += 1; return store.appendReceipt(receipt); },
      ensureScopedReceiptLoadedById: async () => { calls.load += 1; return undefined; }
    };
    const outcome = await recordReceiptListingShadow({ store: windowed, flush: async () => { calls.flush += 1; }, fetch: (async () => { calls.send += 1; throw new Error("never"); }) as unknown as typeof fetch, workspaceId: WS, actorId: ACTOR, receipts: [...store.snapshot().receipts], eventId: EVENT });
    assert.deepEqual(outcome, { audit: "unavailable", fallbackReason: "backend-not-wired" });
    assert.deepEqual(calls, { load: 0, append: 0, flush: 0, send: 0 });
  });
  it("without a workspace-scoped key the seam claims, records and sends nothing", async () => {
    const store = fixture("owner", { jevKey: null }); await changeJevConsent(store, flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    const before = JSON.stringify(store.snapshot()); let flushes = 0;
    const outcome = await recordReceiptListingShadow({ store, flush: async () => { flushes += 1; }, fetch: trap, workspaceId: WS, actorId: ACTOR, receipts: [...store.snapshot().receipts], eventId: EVENT });
    assert.deepEqual(outcome, { audit: "not-recorded", fallbackReason: "credentials-unavailable" });
    assert.equal(JSON.stringify(store.snapshot()), before); assert.equal(flushes, 0);
  });
  it("the listing seam is inert when consent is off or no actor is identified", async () => {
    const store = fixture(); let flushes = 0;
    const offBefore = JSON.stringify(store.snapshot());
    const off = await recordReceiptListingShadow({ store, flush: async () => { flushes += 1; }, fetch: trap, workspaceId: WS, actorId: ACTOR, receipts: store.snapshot().receipts });
    assert.equal(JSON.stringify(store.snapshot()), offBefore);
    await changeJevConsent(store, flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    const onBefore = JSON.stringify(store.snapshot());
    const onButNoActor = await recordReceiptListingShadow({ store, flush: async () => { flushes += 1; }, fetch: trap, workspaceId: WS, receipts: store.snapshot().receipts });
    assert.equal(JSON.stringify(store.snapshot()), onBefore);
    assert.deepEqual([off, onButNoActor], [{ audit: "disabled" }, { audit: "disabled" }]);
    assert.equal(flushes, 0);
  });
  it("the listing seam records one draw when on and never throws on a transport failure", async () => {
    const store = fixture(); await changeJevConsent(store, flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    const h = host(store);
    const recorded = await recordReceiptListingShadow({ store, flush, fetch: h.implementation.clientHost().fetch, workspaceId: WS, actorId: ACTOR, receipts: [...store.snapshot().receipts], eventId: EVENT });
    assert.equal(recorded.audit, "stored"); assert.ok(recorded.drawReceiptId);
    const again = await recordReceiptListingShadow({ store, flush, fetch: trap, workspaceId: WS, actorId: ACTOR, receipts: [...store.snapshot().receipts], eventId: EVENT });
    assert.deepEqual(again, { audit: "replayed", drawReceiptId: recorded.drawReceiptId });
    const failed = await recordReceiptListingShadow({ store, flush, fetch: trap, workspaceId: WS, actorId: ACTOR, receipts: [...store.snapshot().receipts], eventId: "44444444-4444-4444-8444-000000000099" });
    assert.equal(failed.audit, "stored"); assert.equal(failed.fallbackReason, "transport-error");
  });
});

describe("a stale writer of the control row cannot bring back a revoked consent", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-09-21T00:00:00.000Z")); });
  afterEach(() => { vi.useRealTimers(); });
  const sendNothing = () => {
    const calls = { transport: 0 };
    const fetch = (async () => { calls.transport += 1; throw new Error("a revoked consent must never reach the vendor"); }) as unknown as typeof globalThis.fetch;
    return { calls, fetch };
  };
  // PRLAND-0923-JEV / DO-3630: the coach and testing-stage writers re-read rules.jev right before
  // their whole-row write, so a process that hydrated before the owner's "off" cannot put the old
  // "on" row back. Both file backends a second process can share are exercised.
  type StaleWriterStore = JsonlHubStore | SqliteHubStore;
  const coachWrite = (store: StaleWriterStore, enabled: boolean) => {
    const base = store.snapshot().harnessProfiles.find((profile) => profile.workspaceId === WS)!;
    store.appendHarnessProfile({
      ...base,
      rules: mergeLatestHarnessProfileJev(store, base, { ...base.rules, coach: { enabled, capabilityTeaching: true, adoptionWindowDays: 14 } }),
      updatedAt: new Date().toISOString()
    });
  };
  const staleWriters = [
    ["testing-stage", (store: StaleWriterStore) => { updateHarnessProfileModeOnStore(store, { ...storeScope, command: "testing-stage", rules: { testingStage: { enabled: true } } }); }],
    ["coach", (store: StaleWriterStore) => coachWrite(store, false)]
  ] as const;
  const fileBackends = [
    ["JSONL", (dir: string, seed: ReturnType<typeof fixture>) => {
      const path = join(dir, "events.jsonl");
      return () => new JsonlHubStore(structuredClone(seed.snapshot()), path) as StaleWriterStore;
    }],
    ["SQLite", (dir: string, seed: ReturnType<typeof fixture>) => {
      const path = join(dir, "hub.sqlite");
      const opened: SqliteHubStore[] = [];
      const open = () => {
        const store = new SqliteHubStore(structuredClone(seed.snapshot()), path);
        opened.push(store);
        return store as StaleWriterStore;
      };
      return Object.assign(open, { closeAll: () => { for (const store of opened) store.close(); } });
    }]
  ] as const;
  it.each(fileBackends.flatMap(([backend, makeOpen]) => staleWriters.map(([writer, write]) => ({ backend, makeOpen, writer, write }))))(
    "$backend: a stale $writer whole-row write re-reads rules.jev and keeps the revoked consent off",
    async ({ makeOpen, writer, write }) => {
      const seeded = fixture();
      const dir = mkdtempSync(join(tmpdir(), "serai-jev-stale-matrix-"));
      const open = makeOpen(dir, seeded);
      try {
        await setJevConsentOnStore(open(), flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
        const stale = open();
        await setJevConsentOnStore(open(), flush, { ...storeScope, enabled: false });
        write(stale);
        const fresh = open().snapshot();
        assert.equal(jevConsentFromDataset(fresh, WS)?.enabled, false);
        const row = fresh.harnessProfiles.find((profile) => profile.workspaceId === WS && profile.rules.jev);
        // The writer's own change still landed on the same row.
        if (writer === "coach") assert.equal(row?.rules.coach?.enabled, false);
        else assert.equal(row?.rules.testingStage?.enabled, true);
      } finally {
        if ("closeAll" in open && typeof open.closeAll === "function") open.closeAll();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );
  it("a stale coach write cannot create consent the row no longer carries", () => {
    const store = fixture();
    const base = store.appendHarnessProfile(createHarnessProfile({ workspaceId: WS, surface: "all" }));
    assert.equal(base.rules.jev, undefined);
    // A stale copy that still carries an "on" decision the stored row never held.
    const staleBase = {
      ...base,
      rules: {
        ...base.rules,
        jev: { version: "jev-consent.v1" as const, workspaceId: WS, enabled: true, receiptId: "10000000-0000-4000-8000-000000000021", actorId: ACTOR, changedAt: "2026-09-21T00:00:00.000Z" }
      }
    };
    const rules = mergeLatestHarnessProfileJev(store, staleBase, { ...staleBase.rules, coach: { enabled: false } });
    assert.equal("jev" in rules, false);
    assert.equal(rules.coach?.enabled, false);
  });
  it("a write for a profile the store does not hold yet carries no Jev decision", () => {
    const store = fixture();
    const fresh = createHarnessProfile({ workspaceId: WS, surface: "codex" });
    const rules = mergeLatestHarnessProfileJev(store, fresh, { ...fresh.rules, jev: { enabled: true } as never });
    assert.equal("jev" in rules, false);
  });
  // Review finding F1 (prland-0923): consent shares one row with every other whole-row writer (mode,
  // coach, testing-stage, template install). Two processes on one JSONL file, as two CLI/MCP
  // processes would be: the owner turns consent on, a second process hydrates, the owner turns it
  // off, and the stale process then completes an unrelated `mode set`, writing its whole row back.
  it("on, off, then a stale `mode set` from a second process: the row says on again, and the arm still sends nothing", async () => {
    const seeded = fixture();
    const dir = mkdtempSync(join(tmpdir(), "serai-jev-stale-writer-"));
    try {
      const path = join(dir, "events.jsonl");
      const open = () => new JsonlHubStore(structuredClone(seeded.snapshot()), path);
      await setJevConsentOnStore(open(), flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
      const stale = open();
      await setJevConsentOnStore(open(), flush, { ...storeScope, enabled: false });
      assert.equal(jevConsentFromDataset(open().snapshot(), WS)?.enabled, false);
      applyModeOnStore(stale, { ...storeScope, surface: "claude-code", mode: "standard" });
      const fresh = open();
      // The writer-side race this guards against: the whole row, old "on" decision included, is back.
      assert.equal(jevConsentFromDataset(fresh.snapshot(), WS)?.enabled, true);
      const ledgerBefore = fresh.snapshot().receipts.length;
      const vendor = sendNothing();
      const outcome = await recordReceiptListingShadow({ store: fresh, flush, fetch: vendor.fetch, workspaceId: WS, actorId: ACTOR, receipts: [...fresh.snapshot().receipts], eventId: EVENT });
      assert.equal(vendor.calls.transport, 0);
      assert.deepEqual(outcome, { audit: "disabled" });
      assert.equal(fresh.snapshot().receipts.length, ledgerBefore);
      assert.equal(open().snapshot().receipts.filter((r) => isAdvisoryScorerReceipt(r)).length, 0);
      assert.deepEqual(jevConsentStatus(fresh, WS).recording.blockers, ["decision-superseded"]);
      const admission = jevConsentAdmission(fresh.snapshot(), WS);
      assert.equal(admission.admitted, false);
      assert.equal(admission.admitted ? undefined : admission.reason, "decision-superseded");
      assert.equal(latestJevConsentDecision(fresh.snapshot(), WS)?.metadata?.enabled, false);
      // Closed is not permanent: the owner's next decision is the newest again, and it admits.
      await setJevConsentOnStore(open(), flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
      const reopened = open();
      assert.equal(admittedJevConsent(reopened.snapshot(), WS)?.enabled, true);
      const vendorAgain = sendNothing();
      const admitted = await recordReceiptListingShadow({ store: reopened, flush, fetch: vendorAgain.fetch, workspaceId: WS, actorId: ACTOR, receipts: [...reopened.snapshot().receipts], eventId: "44444444-4444-4444-8444-000000000101" });
      assert.equal(vendorAgain.calls.transport, 1);
      assert.equal(admitted.audit, "stored"); assert.equal(admitted.fallbackReason, "transport-error");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a superseding decision that lands mid-flight still sends nothing", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-09-21T00:00:00.000Z")); });
  afterEach(() => { vi.useRealTimers(); });
  // Re-verification follow-up (prland-0923): the first read admits, then, inside the claim append
  // (after admission, before the post-claim recheck and the client's pre-send confirmation), the
  // owner's "off" lands in the ledger and a stale whole-row writer puts the old "on" row back. The
  // row still says on; only the ledger-checked `readConsent` at the later checkpoints can see that
  // it is no longer the decision in force. With `readConsent` reverted to a row-only read this sends.
  it("an off decision plus a resurrected on row, injected inside the claim, is caught before the vendor", async () => {
    const store = fixture();
    const on = await setJevConsentOnStore(store, flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    const onRow = store.snapshot().harnessProfiles.find((profile) => profile.id === on.profile.id);
    assert.ok(onRow);
    let injected = false;
    const append = store.appendReceipt.bind(store);
    store.appendReceipt = (receipt) => {
      const stored = append(receipt);
      if (receipt.toolName === "hub_jev_claim" && !injected) {
        injected = true;
        // The owner's off decision, as the consent writer records it ...
        append(createReceipt({ ...storeScope, toolName: JEV_CONSENT_TOOL, riskLevel: "write", status: "executed", input: { enabled: false }, metadata: manualReceiptMetadata("jev-consent", { action: "consent-decision-recorded", enabled: false }) }));
        // ... then a writer that read the row earlier writes the whole "on" row back.
        store.appendHarnessProfile({ ...onRow, updatedAt: new Date().toISOString() });
      }
      return stored;
    };
    let transport = 0;
    const fetch = (async () => { transport += 1; throw new Error("a superseded consent must never reach the vendor"); }) as unknown as typeof globalThis.fetch;
    const outcome = await recordReceiptListingShadow({ store, flush, fetch, workspaceId: WS, actorId: ACTOR, receipts: [...store.snapshot().receipts], eventId: EVENT });
    assert.equal(injected, true);
    assert.equal(transport, 0);
    assert.deepEqual([outcome.audit, outcome.fallbackReason], ["stored", "consent-unavailable"]);
    assert.equal(jevConsentFromDataset(store.snapshot(), WS)?.enabled, true);
    assert.equal(jevConsentAdmission(store.snapshot(), WS).admitted, false);
  });
});

describe("consent admission reads the ledger's newest decision", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-09-21T00:00:00.000Z")); });
  afterEach(() => { vi.useRealTimers(); });
  it("on, off, on within one instant: ledger order decides, and the last on is admitted", async () => {
    const store = fixture();
    await setJevConsentOnStore(store, flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    await setJevConsentOnStore(store, flush, { ...storeScope, enabled: false });
    assert.deepEqual(jevConsentAdmission(store.snapshot(), WS), { admitted: false, reason: "consent-off", consent: jevConsentFromDataset(store.snapshot(), WS) });
    const last = await setJevConsentOnStore(store, flush, { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    assert.equal(latestJevConsentDecision(store.snapshot(), WS)?.id, last.receipt.id);
    assert.equal(admittedJevConsent(store.snapshot(), WS)?.receiptId, last.receipt.id);
  });
  it("a voided decision never supersedes the one in force", async () => {
    const store = new HarnessNaturalKeyStore(fixture().snapshot());
    const on = await setJevConsentOnStore(store, () => store.flush(), { ...storeScope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
    store.failNextHarnessWrite = new Error("connection reset by peer");
    await assert.rejects(setJevConsentOnStore(store, () => store.flush(), { ...storeScope, enabled: false }), /connection reset/);
    assert.equal(latestJevConsentDecision(store.snapshot(), WS)?.id, on.receipt.id);
    assert.equal(admittedJevConsent(store.snapshot(), WS)?.receiptId, on.receipt.id);
  });
  it("a row whose decision the ledger in hand does not hold is closed, and so is another producer's receipt", () => {
    const store = fixture();
    const profile = { ...createHarnessProfile({ workspaceId: WS, surface: "all" }), id: workspaceModeHarnessProfileId(WS) };
    const consent = { version: JEV_DISCLOSURE_VERSION, workspaceId: WS, enabled: true, receiptId: "99999999-9999-4999-8999-999999999999", actorId: ACTOR, changedAt: "2026-09-21T00:00:00.000Z" } as const;
    store.appendHarnessProfile({ ...profile, rules: { ...profile.rules, jev: consent } });
    assert.deepEqual(jevConsentAdmission(store.snapshot(), WS), { admitted: false, reason: "decision-not-in-ledger", consent });
    // A receipt that borrows the tool name and id without the consent writer's producer is not a decision.
    store.appendReceipt({ ...createReceipt({ ...storeScope, toolName: JEV_CONSENT_TOOL, riskLevel: "write", status: "executed", input: {}, metadata: manualReceiptMetadata("cli.receipt", { enabled: true }) }), id: consent.receiptId });
    assert.equal(latestJevConsentDecision(store.snapshot(), WS), undefined);
    assert.equal(admittedJevConsent(store.snapshot(), WS), undefined);
  });
});
