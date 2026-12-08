// syncbloat-0923 micro-benchmark for the sync daemon's CPU/allocation hotspots. Not collected by
// vitest (no `.test.ts` suffix); run it by hand from packages/core:
//
//   pnpm exec tsx test/perf/sync-daemon-hotspots.bench.ts projection [sizes] [legacyPrefix]
//   pnpm exec tsx test/perf/sync-daemon-hotspots.bench.ts stable-json
//   pnpm exec tsx test/perf/sync-daemon-hotspots.bench.ts candidates [identities]
//   pnpm exec tsx test/perf/sync-daemon-hotspots.bench.ts lookup-bytes
//   node --import tsx test/perf/sync-daemon-hotspots.bench.ts secret-scans
//
// Allocation is measured the way reports/sync-daemon-bloat-0923/LIVE.md measured the live daemon:
// V8's sampling heap profiler with objects collected by minor and major GC included, so the number
// is allocation volume (churn), not retained size. "before" runs the verbatim legacy code from
// test/helpers; "after" runs the current src.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Session } from "node:inspector/promises";

import { stableJson } from "../../src/ids.js";
import { RetrievalEmbeddingTextMemo } from "../../src/retrieval/embedding-keys.js";
import type { SearchableRecord } from "../../src/retrieval/records.js";
import { detectSecretSpans } from "../../src/secret-patterns.js";
import type { SupabaseStoreContext } from "../../src/supabase/context.js";
import { vectorValue } from "../../src/supabase/retrieval-embeddings.js";
import { buildRetrievalEmbeddingCandidates } from "../../src/supabase/retrieval-runtime.js";
import {
  replaceAcceptedSkillForgeProjectionMembership,
  SKILL_FORGE_PROJECTION_CODEC,
  SKILL_FORGE_PROJECTION_ORDER_SCHEME
} from "../../src/skill-forge/observation-projection.js";
import type { SkillForgeObservation } from "../../src/types.js";
import { legacyBuildRetrievalEmbeddingCandidates } from "../helpers/legacy-retrieval-candidates.js";
import { legacyDetectSecretSpans } from "../helpers/legacy-secret-spans.js";
import { legacyReplaceAcceptedSkillForgeProjectionMembership } from "../helpers/legacy-skill-forge-projection.js";
import { legacyStableJson } from "../helpers/legacy-stable-json.js";

interface Measurement {
  ms: number;
  allocatedBytes: number;
}

interface ProfileNode {
  selfSize: number;
  children?: ProfileNode[];
}

function sampledBytes(node: ProfileNode): number {
  return node.selfSize + (node.children ?? []).reduce((sum, child) => sum + sampledBytes(child), 0);
}

async function measure(run: () => void | Promise<void>): Promise<Measurement> {
  const session = new Session();
  session.connect();
  await session.post("HeapProfiler.enable");
  await session.post("HeapProfiler.startSampling", {
    samplingInterval: 32 * 1024,
    includeObjectsCollectedByMajorGC: true,
    includeObjectsCollectedByMinorGC: true
  });
  const started = performance.now();
  await run();
  const ms = performance.now() - started;
  const { profile } = await session.post("HeapProfiler.stopSampling");
  await session.post("HeapProfiler.disable");
  session.disconnect();
  return { ms, allocatedBytes: sampledBytes(profile.head as ProfileNode) };
}

const mb = (bytes: number) => `${(bytes / 1048576).toFixed(1)} MB`;
const sec = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms.toFixed(1)} ms`);

function projectionRow(index: number, revision: string): SkillForgeObservation {
  const row: SkillForgeObservation = {
    id: `3f7c${String(index).padStart(8, "0")}-0000-4000-8000-000000000000`,
    sourceObservationId: `src-${index}`,
    workspaceId: "8b0e5b1e-6a1d-4c55-9d4e-1f2a3b4c5d6e",
    projectId: "0d9c8b7a-6f5e-4d3c-8b2a-1f0e9d8c7b6a",
    scope: "project",
    actorId: "agent_codex",
    sessionId: `session-${index % 97}`,
    sessionRefKind: "opaque",
    surface: "codex",
    eventName: "Stop",
    workflowFingerprint: createHash("sha256").update(`workflow-${index}`).digest("hex"),
    correctionHash: index % 3 ? undefined : createHash("sha256").update(`correction-${index}`).digest("hex"),
    summary: `accepted projection ${index}`,
    signalKinds: ["tool-sequence"],
    sourceReceiptIds: [`receipt-${index}`],
    createdAt: "2026-09-23T12:00:00.000Z",
    metadata: { occurrenceCount: 1 + (index % 5) }
  };
  const canonical = JSON.stringify({ id: row.id, revision, summary: row.summary, metadata: row.metadata });
  return {
    ...row,
    acceptedProjection: {
      codec: SKILL_FORGE_PROJECTION_CODEC,
      scheme: SKILL_FORGE_PROJECTION_ORDER_SCHEME,
      revision,
      digest: createHash("sha256").update(canonical).digest("hex"),
      canonical
    }
  };
}

// A realistic refresh: the authoritative window re-delivers every accepted identity, one in ten at
// a newer revision.
function projectionFixture(size: number): { accepted: SkillForgeObservation[]; window: SkillForgeObservation[] } {
  const accepted = Array.from({ length: size }, (_, index) => projectionRow(index, "4"));
  const window = accepted.map((row, index) => (index % 10 === 0 ? projectionRow(index, "5") : row));
  return { accepted, window };
}

async function benchProjection(sizes: number[], legacyPrefix: number): Promise<void> {
  console.log("# replaceAcceptedSkillForgeProjectionMembership");
  console.log("| N accepted = N incoming | before time | before alloc | after time | after alloc |");
  console.log("|---|---|---|---|---|");
  for (const size of sizes) {
    const { accepted, window } = projectionFixture(size);
    const after = await measure(() => {
      const result = replaceAcceptedSkillForgeProjectionMembership([...accepted], window);
      if (result.status !== "applied") throw new Error(`after: ${result.status}`);
    });
    // The legacy path is O(N^2); past `legacyPrefix` incoming rows only a prefix runs and the full
    // cost is extrapolated linearly (a LOWER bound: the omitted rows also scan a longer `next`).
    const prefix = Math.min(size, legacyPrefix);
    const before = await measure(() => {
      const result = legacyReplaceAcceptedSkillForgeProjectionMembership([...accepted], window.slice(0, prefix));
      if (result.status !== "applied") throw new Error(`before: ${result.status}`);
    });
    const scale = size / prefix;
    const note = scale > 1 ? ` (>= ${prefix} rows measured x${scale.toFixed(0)})` : "";
    console.log(`| ${size} | ${sec(before.ms * scale)}${note} | ${mb(before.allocatedBytes * scale)} | ${sec(after.ms)} | ${mb(after.allocatedBytes)} |`);
  }
}

async function benchStableJson(): Promise<void> {
  const logicalKey = {
    workspaceId: "8b0e5b1e-6a1d-4c55-9d4e-1f2a3b4c5d6e", projectId: "0d9c8b7a-6f5e-4d3c-8b2a-1f0e9d8c7b6a",
    scope: "project", actorId: "agent_codex", sessionId: "session-1", sessionRefKind: "opaque",
    unknownCanonicalId: null, surface: "codex", eventName: "Stop", workflowFingerprint: "a".repeat(64), correctionHash: null
  };
  const nested = {
    receipt: { id: "rcpt", tool: "github.push_branch", args: { branch: "main", paths: ["a", "b", "c"], opts: { force: false, depth: { n: 1, m: { k: "v" } } } } },
    metadata: { hook: { event: "PostToolUse", tool: { name: "Bash", input: { command: "ls", env: { A: "1", B: { C: [1, 2, { D: "x" }] } } } } } }
  };
  console.log("# stableJson");
  console.log("| input | calls | before time | before alloc | after time | after alloc | bytes identical |");
  console.log("|---|---|---|---|---|---|---|");
  for (const [label, value, calls] of [["logical key (11 flat fields)", logicalKey, 200_000], ["nested receipt (depth 7)", nested, 20_000]] as const) {
    const before = await measure(() => { for (let index = 0; index < calls; index += 1) legacyStableJson(value); });
    const after = await measure(() => { for (let index = 0; index < calls; index += 1) stableJson(value); });
    console.log(`| ${label} | ${calls} | ${sec(before.ms)} | ${mb(before.allocatedBytes)} | ${sec(after.ms)} | ${mb(after.allocatedBytes)} | ${legacyStableJson(value) === stableJson(value)} |`);
  }
}


// A synthetic enumeration shaped like one live binding (reports/sync-daemon-bloat-0923 data
// volumes): windowed receipts and hook events with JSON metadata, scratchpad notes, memories,
// oversized skills and code snapshots that take the cap search, and a sprinkling of fake secrets.
function candidateBenchRecords(): SearchableRecord[] {
  const tools = ["Bash", "Read", "Edit", "Write", "Grep", "Glob", "hub.invoke_tool", "github.push_branch", "WebFetch", "Task", "TodoWrite", "mcp.search"];
  const hex = (seed: string) => createHash("sha256").update(seed).digest("hex");
  const records: SearchableRecord[] = [];
  const base = (id: string, sourceKind: SearchableRecord["sourceKind"]): SearchableRecord => ({
    id, workspaceId: "ws_demo", projectId: "proj_serai", scope: "project", sourceKind, sourceId: id,
    title: "", content: "", scopePath: "", semanticPath: "", createdAt: "2026-09-23T00:00:00.000Z"
  });
  for (let index = 0; index < 2000; index += 1) {
    const tool = tools[index % tools.length]!;
    const metadata = JSON.stringify({ args: { command: `run step ${index % 40}`, cwd: "/repo", flags: ["--json", "--quiet"] }, output: "ok ".repeat(200), durationMs: index % 900, ...(index % 20 === 0 ? { note: "leaked sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" } : {}) });
    records.push({ ...base(`retr_receipt_${index}`, "receipts"), resourceKind: "receipt", title: `${tool} executed`, scopePath: `receipts/${tool}`, semanticPath: `${tool}#${index}`,
      content: [tool, "executed", `ran ${tool}`, hex(`in${index}`), hex(`out${index}`), hex(`r${index}`), metadata].join("\n") });
    records.push({ ...base(`retr_chat_${index}`, "chats"), ownerActorId: "agent_codex", title: `PostToolUse ${tool}`, scopePath: "hooks/codex", semanticPath: `PostToolUse/${tool}`,
      content: [`tool finished ${index % 7}`, tool, JSON.stringify({ exitCode: 0, bytes: index, excerpt: "line ".repeat(120) })].join("\n") });
  }
  for (let index = 0; index < 3000; index += 1) {
    records.push({ ...base(`retr_chat_scratchpad_${index}`, "chats"), ownerActorId: "agent_codex", title: `Scratchpad finding: note ${index}`, scopePath: "scratchpad/codex/finding", semanticPath: `general/note ${index}`,
      content: `finding open general ${"observed behaviour and a proposed follow-up ".repeat(12)}${index}` });
  }
  for (let index = 0; index < 700; index += 1) {
    records.push({ ...base(`retr_memory_${index}`, "memories"), resourceKind: "memory", title: `ops: subject ${index}`, scopePath: "ops", semanticPath: `subject ${index}`,
      content: `Deploy through the tunnel lane and verify readiness ${index}.` });
  }
  for (let index = 0; index < 150; index += 1) {
    records.push({ ...base(`retr_skill_${index}`, "skills"), resourceKind: "skill", title: `skill-${index}`, scopePath: `skills/skill-${index}`, semanticPath: "when the task needs it",
      content: `# Skill ${index}\n${"Step: do the thing carefully, then verify the receipt and record the outcome.\n".repeat(160)}` });
  }
  for (let index = 0; index < 200; index += 1) {
    records.push({ ...base(`retr_repo_${index}`, "repo_code"), title: `module-${index}.ts`, scopePath: `document/${index}`, semanticPath: `module-${index}/v3`,
      content: `refactor\n${JSON.stringify({ source: "export function f(x: number) { return x * 2; }\n".repeat(420) })}` });
  }
  return records;
}

async function benchCandidates(identities: number): Promise<void> {
  const context = {
    retrievalEmbeddingProvider: { name: "gemini", defaultModel: "gemini-embedding-001" },
    resolveAlias: (value: string) => value,
    resolveScope: async () => ({ workspaceId: "ws_demo", projectId: "proj_serai", ownerId: "owner_demo" })
  } as unknown as SupabaseStoreContext;
  const input = { workspaceId: "ws_demo", projectId: "proj_serai" };
  // Each identity enumerates fresh record objects, as buildSearchableRecords does per identity.
  const passes = Array.from({ length: identities }, () => candidateBenchRecords());
  console.log(`# buildRetrievalEmbeddingCandidates: ${passes[0]!.length} records x ${identities} host identities`);
  console.log("| arm | time | sampled alloc |");
  console.log("|---|---|---|");
  const before = await measure(async () => {
    for (const records of passes) await legacyBuildRetrievalEmbeddingCandidates(context, records, input);
  });
  const perPass = await measure(async () => {
    for (const records of passes) await buildRetrievalEmbeddingCandidates(context, records, input);
  });
  const memo = new RetrievalEmbeddingTextMemo();
  const shared = await measure(async () => {
    for (const records of passes) await buildRetrievalEmbeddingCandidates(context, records, input, memo);
  });
  console.log(`| before (legacy builder + legacy scanner) | ${sec(before.ms)} | ${mb(before.allocatedBytes)} |`);
  console.log(`| after, memo per identity | ${sec(perPass.ms)} | ${mb(perPass.allocatedBytes)} |`);
  console.log(`| after, one memo per pass (daemon) | ${sec(shared.ms)} | ${mb(shared.allocatedBytes)} |`);
  console.log(`memo computed: ${JSON.stringify(memo.computed)}`);

  const texts = passes[0]!.slice(0, 4000).map((record) => record.content);
  const scanBefore = await measure(() => { for (const text of texts) legacyDetectSecretSpans(text); });
  const scanAfter = await measure(() => { for (const text of texts) detectSecretSpans(text); });
  console.log(`\n# detectSecretSpans over ${texts.length} record contents`);
  console.log(`| before | ${sec(scanBefore.ms)} | ${mb(scanBefore.allocatedBytes)} |`);
  console.log(`| after | ${sec(scanAfter.ms)} | ${mb(scanAfter.allocatedBytes)} |`);
}


// H3: bytes a maintenance lookup transfers per existing row (PostgREST JSON), with the vector
// column (before) and without it (after), for a row shaped like buildRetrievalEmbeddingCandidates'.
function benchLookupBytes(): void {
  const random = (() => { let state = 7; return () => ((state = (state * 48271) % 2147483647) / 2147483647) - 0.5; })();
  const row = {
    id: "0f8fad5b-d9cb-469f-a165-70867728950e",
    source_id: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
    source_metadata: {
      sequence: 4182, riskLevel: "read", receiptCoverage: { complete: false, windowed: 2000 }, receiptEvidenceApproximate: true,
      retrievalRecordId: "retr_receipt_0f8fad5b", originalSourceId: "0f8fad5b-d9cb-469f-a165-70867728950e",
      aclResourceKind: "receipt", aclResourceId: "0f8fad5b-d9cb-469f-a165-70867728950e", redactedForEmbedding: false,
      embeddingInputHash: "a".repeat(64), embeddingInputVersion: "gemini-embedding-input.v2", embeddingProvider: "gemini",
      embeddingModel: "gemini-embedding-001", embeddingDimensions: 1536, embeddingGenerationId: "embedding-generation:0123456789abcdef01234567",
      embeddingGeneration: 1, embeddingSourceHash: "a".repeat(64), embeddingTask: "retrieval_document", embeddingTitle: "Bash executed"
    },
    embedding_model: "gemini-embedding-001",
    embedding_dimensions: 1536
  };
  const vector = vectorValue(Array.from({ length: 1536 }, random), 1536);
  const withVector = Buffer.byteLength(JSON.stringify({ ...row, embedding: vector }));
  const without = Buffer.byteLength(JSON.stringify(row));
  console.log("# maintenance lookup bytes per existing row (PostgREST JSON)");
  console.log(`| before (with embedding) | ${withVector} B |`);
  console.log(`| after (presence filter) | ${without} B |`);
  console.log(`| per 10,000 candidates x 4 identities | ${mb(withVector * 40_000)} -> ${mb(without * 40_000)} |`);
}

// Compare this command across revisions, without imposing machine-dependent CI deadlines.
// Plain prose isolates vendor boundary cost + the no-@ URI pass; email prose still exercises
// the URI scan. Positive cases ensure the measured paths retain encoded and long credentials.
function benchSecretScans(): void {
  const prose = "ordinary context and retrieval text with no credentials ".repeat(1_000);
  const token = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
  const uri = `svc:FAKE_TEST_PASS_${"p".repeat(2_000)}@files.example.com:5432/share`;
  const cases = [
    ["plain prose", prose, []],
    ["email prose", `${prose} alice@example.com`, []],
    ["encoded token", `${prose}%22${token}%22`, ["openai-key"]],
    ["long userinfo", `${prose}${uri}`, ["uri-credentials"]]
  ] as const;
  for (const [label, text, types] of cases) {
    assert.deepEqual(detectSecretSpans(text).map(span => span.type), types);
    for (let warm = 0; warm < 20; warm += 1) detectSecretSpans(text);
    const trials = Array.from({ length: 5 }, () => {
      const start = performance.now();
      for (let scan = 0; scan < 300; scan += 1) detectSecretSpans(text);
      return performance.now() - start;
    }).sort((left, right) => left - right);
    console.log(JSON.stringify({ label, codeUnits: text.length, scans: 300, medianMs: trials[2] }));
  }
}

const [section = "projection", sizesArg, prefixArg] = process.argv.slice(2);
if (section === "projection") {
  const sizes = (sizesArg ?? "1000,5000,20000").split(",").map(Number);
  await benchProjection(sizes, Number(prefixArg ?? 5000));
} else if (section === "stable-json") {
  await benchStableJson();
} else if (section === "candidates") {
  await benchCandidates(Number(sizesArg ?? 3));
} else if (section === "secret-scans") {
  benchSecretScans();
} else if (section === "lookup-bytes") {
  benchLookupBytes();
} else {
  throw new Error(`unknown section ${section}`);
}
