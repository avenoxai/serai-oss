/**
 * Read-only activation diagnostics, deliberately separate from passing regression assertions.
 * Run: pnpm --filter @serai/core exec node --import tsx test/perf/retrieval-authority-activation.mts
 * Exit zero means observations completed, never that the candidate is safe to activate.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ContextBundleInput, FactRecord, HubDataset, MemoryRecord } from "../../src/types.js";

// Import core only inside a child with a throwaway home and a minimal environment. This probe
// uses no runtime store, credential resolver, provider, .env loader or persistent workspace.
if (!process.argv.includes("--fixture-child")) {
  const fixtureHome = mkdtempSync(join(tmpdir(), "serai-authority-activation-"));
  try {
    const child = spawnSync(process.execPath, [
      "--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), "--fixture-child"
    ], {
      cwd: fixtureHome,
      stdio: "inherit",
      env: {
        PATH: process.env.PATH,
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        HOME: fixtureHome,
        USERPROFILE: fixtureHome,
        APPDATA: join(fixtureHome, "AppData", "Roaming"),
        LOCALAPPDATA: join(fixtureHome, "AppData", "Local"),
        SERAI_HYDRATE_SLOT_DIR: join(fixtureHome, "hydrate-slots")
      }
    });
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1;
  } finally {
    rmSync(fixtureHome, { recursive: true, force: true });
  }
} else {
  const { mock } = await import("node:test");
  const { createDemoDataset } = await import("../../src/fixtures.js");
  const { buildContextBundle, buildContextFrame, buildContextFrameFromBundle } = await import("../../src/context.js");
  const { buildSearchableRecords, retrieveForContextFromSqlRows } = await import("../../src/retrieval.js");
  const { applyTuningOverrides, DEFAULT_TUNING } = await import("../../src/tuning/index.js");
  const now = new Date("2026-08-08T12:00:00.000Z");
  const candidateValues = {
    "retrieval.requirePositiveEvidenceEnabled": 1,
    "retrieval.explicitSupersessionDropEnabled": 1,
    "retrieval.authorityAnnotationEnabled": 1,
    "retrieval.authorityDemotionEnabled": 1
  };
  const candidate = applyTuningOverrides(DEFAULT_TUNING, candidateValues, 1);
  const input = {
    workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
    task: "zephyr checksum window", forceRefresh: true,
    budget: { tier: "custom", maxItems: 20, maxTokens: 20_000, perSourceSoftCap: 1 },
    maxFrameTokens: 99_999
  } satisfies ContextBundleInput & { maxFrameTokens: number };
  const memory = (id: string, extra: Partial<MemoryRecord> = {}): MemoryRecord => ({
    id, workspaceId: "ws_demo", projectId: "proj_serai", scope: "project",
    namespace: "authority-observation", subject: id,
    content: `zephyr checksum window evidence ${id}`, source: "human", confidence: 1,
    createdAt: now.toISOString(), ...extra
  });
  const fact = (id: string, extra: Partial<FactRecord> = {}): FactRecord => ({
    id, workspaceId: "ws_demo", projectId: "proj_serai", scope: "project",
    entityType: "zephyr", entityId: id, predicate: "checksum-window",
    value: `zephyr checksum window evidence ${id}`, source: "human", confidence: 1,
    createdAt: now.toISOString(), ...extra
  });
  const fixture = (): HubDataset => {
    const data = createDemoDataset();
    // The demo owner may read private rows; exercise an actual viewer seat instead.
    data.actors.find(actor => actor.id === "agent_codex")!.ownerId = "user_reader";
    data.memories = [];
    data.facts = [];
    return data;
  };
  const sqlRows = (data: HubDataset, scores: Record<string, number>) => {
    const recordIds = new Map(buildSearchableRecords(data, input, now).map(record => [record.sourceId, record.id]));
    return Object.entries(scores).map(([id, score], index) => {
      const retrievalRecordId = recordIds.get(id);
      if (!retrievalRecordId) throw new Error(`Probe fixture did not assemble ${id}`);
      return {
        id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        source_metadata: { retrievalRecordId }, lexical_score: 1, semantic_score: 0, fused_relevance: score
      };
    });
  };
  let observedBlockers = 0;
  const report = (observation: string, activationConcernObserved: boolean, evidence: Record<string, unknown>) => {
    observedBlockers += Number(activationConcernObserved);
    console.log(JSON.stringify({ observation, activationConcernObserved, ...evidence }));
  };

  mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  try {
    {
      const data = fixture();
      data.memories = [memory("target"), memory("hidden", { workspaceId: "ws_other", supersedes: ["target"] })];
      const frame = buildContextFrame(data, { ...input, tuning: candidate });
      const target = frame.retrieval.items.filter(item => item.sourceId === "target");
      if (target.length !== 1) throw new Error("Annotation fixture did not retrieve its visible target");
      const hiddenReturned = frame.retrieval.items.some(item => item.sourceId === "hidden");
      report("frame-annotation-scope", hiddenReturned || target.some(item => item.content.includes("[authority: superseded]")), {
        hiddenReturned,
        target: target.map(item => ({ id: item.sourceId, content: item.content }))
      });
    }
    {
      const data = fixture();
      data.memories = [
        memory("claimed_answer", { content: "zephyr checksum window is fifteen minutes" }),
        memory("contradiction", { content: "zephyr checksum window is forty-five minutes", confidence: 0.4 }),
        memory("context_detail", { content: "zephyr checksum window has a reporting dashboard" })
      ];
      const rows = sqlRows(data, { claimed_answer: 100, contradiction: 90, context_detail: 60 });
      const observe = (demotion: number) => {
        const tuning = applyTuningOverrides(DEFAULT_TUNING, {
          ...candidateValues, "retrieval.authorityDemotionEnabled": demotion
        }, 1);
        const result = retrieveForContextFromSqlRows(data, {
          ...input, tuning, budget: { ...input.budget, maxItems: 2 }
        }, rows, now);
        return result.items.map(item => ({ id: item.sourceId, score: item.score }));
      };
      const demotionOff = observe(0);
      const demotionOn = observe(1);
      report("unretired-conflict-tight-budget",
        demotionOff.some(item => item.id === "contradiction") && !demotionOn.some(item => item.id === "contradiction"),
        { demotionOff, demotionOn });
    }
    {
      const data = fixture();
      data.memories = [
        memory("retired_memory"), memory("replacement_memory", { supersedes: ["retired_memory"] }),
        memory("sql_window_hit")
      ];
      data.facts = [fact("retired_fact"), fact("replacement_fact", { supersedes: ["retired_fact"] })];
      const compileInput: ContextBundleInput & { maxFrameTokens: number } = {
        ...input, tuning: candidate, include: ["memories", "facts"]
      };
      const retrieval = retrieveForContextFromSqlRows(data, compileInput, sqlRows(data, { sql_window_hit: 100 }), now);
      const bundle = buildContextBundle(data, compileInput, { retrieval });
      const frame = buildContextFrameFromBundle(bundle, compileInput);
      const includedMemories = frame.included?.memories?.map(item => item.id) ?? [];
      const includedFacts = frame.included?.facts?.map(item => item.id) ?? [];
      report("sql-window-collection-retirement",
        includedMemories.includes("retired_memory") || includedFacts.includes("retired_fact"), {
          sqlWindowSourceIds: ["sql_window_hit"],
          retrievalIds: frame.retrieval.items.map(item => item.sourceId),
          admissionSelection: retrieval.receipt.metadata?.admissionSelection,
          includedMemories, includedFacts
        });
    }
    {
      const data = fixture();
      const claim = (minutes: number) => `zephyr checksum window for replication audit requires precisely ${minutes} minutes before the final ledger reconciliation checkpoint can release the pending settlement report for this workspace`;
      data.memories = [
        memory("claim_fifteen", { subject: "checksum window", content: claim(15) }),
        memory("claim_forty_five", { subject: "checksum window", content: claim(45) })
      ];
      const rows = sqlRows(data, { claim_fifteen: 100, claim_forty_five: 90 });
      const observe = (tuning: typeof candidate) => {
        const result = retrieveForContextFromSqlRows(data, { ...input, tuning }, rows, now);
        return {
          ids: result.items.map(item => item.sourceId),
          nearDedup: result.receipt.metadata?.nearDedup
        };
      };
      const defaults = observe(DEFAULT_TUNING);
      const profile = observe(candidate);
      report("same-subject-numeric-contradiction", profile.ids.length !== 2, { defaults, profile });
    }
    console.log(JSON.stringify({
      observation: "activation-summary", observedBlockers,
      recommendation: observedBlockers > 0 ? "keep-context-quality-v1-offline" : "listed-probes-clear-requires-broader-activation-evidence"
    }));
  } finally {
    mock.timers.reset();
  }
}
