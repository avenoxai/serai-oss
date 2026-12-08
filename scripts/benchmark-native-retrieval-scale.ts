/** Offline native retrieval comparison. Each case/implementation gets a fresh process; cold
 * means its first retrieval after source imports, warm means forced uncached reranking, and a
 * result-cache hit is reported separately. No latency threshold is a CI gate.
 *
 * pnpm exec node --import tsx scripts/benchmark-native-retrieval-scale.ts --baseline-root ../serai-baseline
 *   --sizes 256,1024,4096 --samples 7 > /tmp/retrieval-scale.json
 *
 * The baseline must differ only in admission.ts. The harness rejects changed fixture/input,
 * source dependency closure, candidate population, or complete forced-retrieval output bytes.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { cpus } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { RetrievalResult } from "../packages/core/src/retrieval/engine.js";
import {
  RETRIEVAL_SCALE_CONTRACT_ID, RETRIEVAL_SCALE_CURRENT_ID, RETRIEVAL_SCALE_INPUT,
  RETRIEVAL_SCALE_NEIGHBOR_ID, RETRIEVAL_SCALE_NOW, RETRIEVAL_SCALE_OLD_ID,
  RETRIEVAL_SCALE_PROHIBITED_IDS, retrievalScaleFixture,
  type RetrievalScaleDistribution
} from "../packages/core/test/helpers/retrieval-scale-fixture.js";

const scriptPath = fileURLToPath(import.meta.url);
const scriptRoot = resolve(dirname(scriptPath), "..");
const { values } = parseArgs({ options: {
  "baseline-root": { type: "string" }, "repo-root": { type: "string" },
  sizes: { type: "string", default: "256,1024,4096" }, samples: { type: "string", default: "7" },
  worker: { type: "boolean", default: false }, distribution: { type: "string" },
  size: { type: "string" }, tuning: { type: "string" }
} });
const samples = Number(values.samples);
assert(Number.isInteger(samples) && samples >= 3 && samples <= 50, "samples must be an integer from 3 through 50");
const distributions: RetrievalScaleDistribution[] = ["distinct-subjects", "repeated-bodies", "near-variants"];
const hash = (value: unknown) => createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
const ms = (value: number) => Number(value.toFixed(3));

function statistics(input: number[]) {
  const ordered = [...input].sort((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  const median = ordered.length % 2 === 0 ? (ordered[middle - 1]! + ordered[middle]!) / 2 : ordered[middle]!;
  return {
    samplesMs: input.map(ms), medianMs: ms(median),
    p95Ms: ms(ordered[Math.min(ordered.length - 1, Math.ceil(ordered.length * 0.95) - 1)]!)
  };
}

function sourceIdentity(repoRoot: string) {
  const root = join(repoRoot, "packages/core/src");
  const paths: string[] = [];
  const walk = (directory: string) => {
    for (const item of readdirSync(directory, { withFileTypes: true })) {
      if (item.isDirectory()) walk(join(directory, item.name));
      else if (item.isFile() && item.name.endsWith(".ts")) paths.push(join(directory, item.name));
    }
  };
  walk(root);
  const entries = paths.sort().map((path) => [relative(root, path), hash(readFileSync(path, "utf8"))]);
  return {
    sourceFiles: entries.length,
    dependencyClosureWithoutAdmissionHash: hash(entries.filter(([path]) => path !== "retrieval/admission.ts")),
    admissionHash: hash(readFileSync(join(root, "retrieval/admission.ts"), "utf8")),
    lockfileHash: hash(readFileSync(join(repoRoot, "pnpm-lock.yaml"), "utf8")),
    fixtureHash: hash(readFileSync(join(scriptRoot, "packages/core/test/helpers/retrieval-scale-fixture.ts"), "utf8"))
  };
}

function proveQuality(result: RetrievalResult, candidate: boolean) {
  const ids = result.items.map((item) => item.sourceId);
  const anchors = [RETRIEVAL_SCALE_CURRENT_ID, RETRIEVAL_SCALE_CONTRACT_ID];
  for (const id of anchors) assert(ids.slice(0, 2).includes(id), `lost exact-anchor prefix: ${id}`);
  for (const id of RETRIEVAL_SCALE_PROHIBITED_IDS) assert(!ids.includes(id), `admitted forbidden evidence: ${id}`);
  assert(!JSON.stringify(result).includes("CANARY_"), "scope or time canary reached retrieval evidence");
  if (candidate) assert(!ids.includes(RETRIEVAL_SCALE_OLD_ID), "candidate admitted explicitly retired evidence");
  const neighborIncluded = ids.includes(RETRIEVAL_SCALE_NEIGHBOR_ID);
  return {
    verdict: neighborIncluded ? "PASS" : "LIMITED", anchoredPrefix: true, forbiddenSelected: 0,
    desiredEvidenceRecall: (anchors.length + Number(neighborIncluded)) / (anchors.length + 1),
    supportingNeighborIncluded: neighborIncluded,
    ...(neighborIncluded ? {} : {
      limitation: "Unanchored checksum procedure lost under lexical-tie distractor growth; also observed on pinned main. Dedupe speed/output equivalence does not prove ranking quality."
    }),
    selectedIds: ids
  };
}

async function runWorker() {
  const repoRoot = resolve(values["repo-root"] ?? scriptRoot);
  const size = Number(values.size);
  const distribution = values.distribution as RetrievalScaleDistribution;
  assert(Number.isInteger(size) && size > 0 && size <= 100_000, "worker size is invalid");
  assert(distributions.includes(distribution), "unknown distribution");
  assert(values.tuning === "default" || values.tuning === "context-quality-v1", "unknown tuning");
  const importStart = performance.now();
  const [engine, recordsModule, fixtures, tuningModule] = await Promise.all([
    import(pathToFileURL(join(repoRoot, "packages/core/src/retrieval/engine.ts")).href) as Promise<typeof import("../packages/core/src/retrieval/engine.js")>,
    import(pathToFileURL(join(repoRoot, "packages/core/src/retrieval/records.ts")).href) as Promise<typeof import("../packages/core/src/retrieval/records.js")>,
    import(pathToFileURL(join(repoRoot, "packages/core/src/fixtures.ts")).href) as Promise<typeof import("../packages/core/src/fixtures.js")>,
    import(pathToFileURL(join(repoRoot, "packages/core/src/tuning/index.ts")).href) as Promise<typeof import("../packages/core/src/tuning/index.js")>
  ]);
  const sourceImportMs = performance.now() - importStart;
  const profile = JSON.parse(readFileSync(join(repoRoot, "packages/bench/profiles/context-quality-v1.json"), "utf8")) as Record<string, number>;
  const candidate = values.tuning === "context-quality-v1";
  const tuning = candidate
    ? tuningModule.applyTuningOverrides(tuningModule.DEFAULT_TUNING, profile, 1)
    : tuningModule.DEFAULT_TUNING;
  const dataset = retrievalScaleFixture(fixtures.createDemoDataset, size, distribution);
  const input = { ...RETRIEVAL_SCALE_INPUT, tuning };
  const fixtureInputHash = hash({ dataset, input, now: RETRIEVAL_SCALE_NOW.toISOString() });
  engine.clearRetrievalCache();
  const coldStart = performance.now();
  const cold = engine.retrieveForContext(dataset, input, RETRIEVAL_SCALE_NOW);
  const coldRetrievalMs = performance.now() - coldStart;
  const completeResultHash = hash(cold);
  const quality = proveQuality(cold, candidate);
  const warmMs: number[] = [];
  for (let index = 0; index < samples; index += 1) {
    const start = performance.now();
    const result = engine.retrieveForContext(dataset, input, RETRIEVAL_SCALE_NOW);
    warmMs.push(performance.now() - start);
    assert.equal(hash(result), completeResultHash, "uncached output changed within a pinned case");
  }
  const records = recordsModule.buildSearchableRecords(dataset, input, RETRIEVAL_SCALE_NOW);
  assert.equal(records.length, size + 4, "candidate population changed");
  const selectedEvidenceHash = hash({ items: cold.items, citations: cold.citations, nearDedup: cold.receipt.metadata?.nearDedup });
  engine.clearRetrievalCache();
  const missStart = performance.now();
  const miss = engine.retrieveForContext(dataset, { ...input, forceRefresh: false }, RETRIEVAL_SCALE_NOW);
  const warmCacheMissMs = performance.now() - missStart;
  assert.equal(miss.receipt.cacheStatus, "miss");
  const cacheHitMs: number[] = [];
  for (let index = 0; index < samples; index += 1) {
    const start = performance.now();
    const hit = engine.retrieveForContext(dataset, { ...input, forceRefresh: false }, RETRIEVAL_SCALE_NOW);
    cacheHitMs.push(performance.now() - start);
    assert.equal(hit.receipt.cacheStatus, "hit");
    assert.equal(hash({ items: hit.items, citations: hit.citations, nearDedup: hit.receipt.metadata?.nearDedup }), selectedEvidenceHash);
  }
  const nearDedup = cold.receipt.metadata?.nearDedup as { suppressedIds: string[] };
  return {
    key: `${distribution}:${size}:${values.tuning}`, distribution, distractors: size, tuning: values.tuning,
    sourceIdentity: sourceIdentity(repoRoot), fixtureInputHash, completeResultHash,
    candidateCount: records.length, candidateHash: hash(records),
    selectedCount: cold.items.length, suppressedCount: nearDedup.suppressedIds.length, quality,
    sourceImportMs: ms(sourceImportMs), coldRetrievalMs: ms(coldRetrievalMs),
    warmUncached: statistics(warmMs), warmCacheMissMs: ms(warmCacheMissMs), cacheHits: statistics(cacheHitMs)
  };
}

type WorkerResult = Awaited<ReturnType<typeof runWorker>>;

function worker(repoRoot: string, distribution: RetrievalScaleDistribution, size: number, tuning: string): WorkerResult {
  const child = spawnSync(process.execPath, [
    ...process.execArgv, scriptPath, "--worker", "--repo-root", repoRoot,
    "--distribution", distribution, "--size", String(size), "--tuning", tuning, "--samples", String(samples)
  ], { cwd: scriptRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  assert.equal(child.status, 0, child.stderr || child.error?.message || "benchmark worker failed");
  return JSON.parse(child.stdout) as WorkerResult;
}

function compare(baseline: WorkerResult, current: WorkerResult) {
  assert.equal(current.key, baseline.key);
  for (const key of ["dependencyClosureWithoutAdmissionHash", "lockfileHash", "fixtureHash"] as const) {
    assert.equal(current.sourceIdentity[key], baseline.sourceIdentity[key], `non-dedupe source/input changed: ${key}`);
  }
  for (const key of ["fixtureInputHash", "candidateCount", "candidateHash", "completeResultHash", "selectedCount", "suppressedCount"] as const) {
    assert.equal(current[key], baseline[key], `quality/comparability changed: ${key}`);
  }
  return {
    key: current.key, completeOutputEqual: true, candidatePopulationEqual: true,
    qualityVerdict: current.quality.verdict,
    coldSpeedup: Number((baseline.coldRetrievalMs / current.coldRetrievalMs).toFixed(3)),
    warmUncachedSpeedup: Number((baseline.warmUncached.medianMs / current.warmUncached.medianMs).toFixed(3)),
    cacheHitSpeedup: Number((baseline.cacheHits.medianMs / current.cacheHits.medianMs).toFixed(3))
  };
}

if (values.worker) {
  process.stdout.write(`${JSON.stringify(await runWorker())}\n`);
} else {
  const sizes = values.sizes!.split(",").map(Number);
  assert(sizes.length > 0 && sizes.every((size) => Number.isInteger(size) && size > 0 && size <= 100_000), "invalid sizes");
  const repoRoot = resolve(values["repo-root"] ?? scriptRoot);
  const baselineRoot = values["baseline-root"] ? resolve(values["baseline-root"]) : undefined;
  const cases: Array<{ current: WorkerResult; baseline?: WorkerResult; comparison?: ReturnType<typeof compare> }> = [];
  for (const distribution of distributions) {
    for (const size of sizes) {
      for (const tuning of ["default", "context-quality-v1"]) {
        // Alternate pair order to avoid always giving the later checkout the same host-cache advantage.
        let baseline: WorkerResult | undefined;
        if (baselineRoot && cases.length % 2 === 0) baseline = worker(baselineRoot, distribution, size, tuning);
        const current = worker(repoRoot, distribution, size, tuning);
        if (baselineRoot && !baseline) baseline = worker(baselineRoot, distribution, size, tuning);
        cases.push({ current, ...(baseline ? { baseline, comparison: compare(baseline, current) } : {}) });
      }
    }
  }
  process.stdout.write(`${JSON.stringify({
    schema: "serai.native-retrieval-scale.v1", createdAt: new Date().toISOString(),
    environment: { node: process.version, v8: process.versions.v8, platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model, logicalCpus: cpus().length },
    method: {
      execution: "source via tsx; offline synthetic retained operational notes",
      cold: "first complete retrieval in a fresh worker, after source imports and fixture construction",
      warm: "forced uncached complete retrieval; process-local tokenizer caches may be warm",
      cacheHit: "complete native call including record assembly and dataset signature; result cache reports hit",
      sourceImportsTimedSeparately: true, samples, timingIsCiGate: false,
      limitations: "Synthetic operating-note distributions are not production latency or agent-outcome evidence. Pair order alternates; process/CPU contention can still affect timings. A single subject with many mutually dissimilar unique bodies still requires quadratic comparisons; no candidate cap or approximate index is introduced."
    },
    qualityVerdict: cases.some((item) => item.current.quality.verdict === "LIMITED") ? "LIMITED" : "PASS",
    cases
  }, null, 2)}\n`);
}
