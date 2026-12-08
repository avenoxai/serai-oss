import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createDemoDataset,
  InMemoryHubStore,
  hydrationSectionsForCliCommand,
  listSkillSummaries,
  type HubStoreHydrationFacetName
} from "@serai/core";

import { handleCrewCommand } from "../src/handlers/crew.js";
import { commands } from "../src/cli-help.js";
import { commandVariantFor } from "../src/dispatch/helpers.js";
import { hydrationDispatchSpellings, recordHydrationReads } from "./helpers/hydration-read-recorder.js";

// GPF A3 (re-ported onto main 2026-09-26): a per-command hydration diet is a claim about the
// facets a handler reads. These suites run the REAL `Hub.dispatch` over an isolated JSONL store
// and fail on any observed read whose production owner facet the declared diet does not select.
//
// Coverage is explicitly partial: only the commands named in the lists below are driven to a
// handler outcome. Every registered spelling is exercised on the denial arm (which proves only
// that the dispatcher declares a diet and reads nothing before identity resolves). An
// unexercised command, or an unexercised branch of an exercised one, is NOT validated here.

type Outcome = "success" | "argument-error";
interface Observation { command: string; argv: string[]; outcome: Outcome; declared: readonly HubStoreHydrationFacetName[]; observed: string[] }

// Read-only handlers with bounded fixture inputs, driven to a successful outcome.
const successDispatchCommands = [
  "whoami", "agents", "identify-agent", "agent-first",
  "goals", "souls", "seat-templates", "seat-template:list", "crew", "seat-profiles",
  "triggers", "inbound-events", "approvals", "handoffs", "tuning:show", "tuning:revisions", "workspace-settings",
  "receipts", "memory:list", "skill-list", "skill:list", "datasets", "dataset:list", "operations",
  "versions", "projects", "members", "seats", "runs", "schedules", "schedules-list", "schedules:list",
  "documents", "document-graph", "sources", "tools", "extensions", "integrations", "catalog", "extensions-catalog", "extensions:catalog",
  "recipes", "recipes-list", "recipes:list", "templates", "templates-list", "templates:list",
  "coach", "coach:list", "coach:cards", "coach:adoption", "mode", "mode:list", "worklog", "tasks-list", "tasks:list", "encryption",
  "mem0-status", "mem0-offload-plan", "skill-curation", "skill-improvements", "skill-improvements:list", "elevation", "roi",
  "task:messages", "status", "health", "skills-adoption", "adoption", "context-stats", "war-room-snapshot", "lane:env", "sync-status"
];
// Lookups against rows seeded through the real local store before observation starts.
const seededReadCommands = [
  "document-content", "document-context", "document-lines", "document-history", "document-backlinks", "document-provenance",
  "document-gardener", "document-search", "dataset:describe", "dataset:query", "operation:brief",
  "recipes-show", "recipes:show", "recipes-export", "recipes:export"
];
const extraSeededCommands = [
  "memory:search", "templates-show", "templates:show", "templates-export", "templates:export", "templates-status", "templates:status",
  "templates-plan-install", "templates:plan-install", "templates-validate", "templates:validate", "recipes-validate", "recipes:validate",
  "approval:sweep", "invocation-status", "metrics:trend", "metrics:guard", "task:brief", "lane:status"
];
// Commands whose required-argument refusal path is observed (reads before the refusal count too).
const missingArgumentCommands = [
  "rollback-plan", "tuning:propose", "tuning:activate", "create-project", "rename-project",
  "seat-profile", "bind-agent", "revoke-binding", "create-crew", "add-crew-member",
  "activate-member", "change-role", "disable-member", "trigger-register", "inbound-event", "agent-event",
  "seat-template:create", "seat-template:update", "seat-onboard", "policy-rule-upsert", "policy-bundle-set-status",
  "tool:register", "extensions-install", "extensions:install", "extensions-disable", "extensions:disable",
  "extensions-bind", "extensions:bind", "extensions-activate", "extensions:activate",
  "document-update", "document-move", "document-content", "document-context", "document-search", "document-lines", "document-history",
  "document-restore", "document-archive",
  "recipes-show", "recipes:show", "recipes-export", "recipes:export", "templates-show", "templates:show", "templates-export", "templates:export",
  "templates-status", "templates:status",
  "approval:decide", "approval:release-reservation", "elevation-grant", "elevation-revoke", "dataset:create", "dataset:void-ingest", "coach:card"
];
// Out-of-diet reads the recorder catches that are deliberately NOT corrected by widening the diet.
// Each entry is a ratchet both ways: a NEW out-of-diet read on the same case still fails, and every
// listed collection must still be observed by some case of its key (delete a stale one). Keyed by
// case label (see `gapKey`).
const knownOutOfDietReads: Readonly<Record<string, { collections: readonly string[]; reason: string }>> = {
  receipts: {
    collections: ["harnessProfiles"],
    reason: "Jev receipt-notability shadow consent read; dark on the live diet by decision (228d586c4), the off path's reads stay identical"
  },
  "context:compact": {
    collections: ["approvals", "checkpoints", "compactionArtifacts", "handoffs", "operationCycles", "operations", "receipts",
      "resourceVersions", "retrievalUsage", "runEvents", "runs", "scratchpadNotes", "skillUsage", "toolEnrichmentFeedback",
      "workflowTasks", "worklogEntries"],
    reason: "PR #987 declares preview workspace/host/capability authority; only the still-observed compact control-facet gaps remain deferred"
  },
  "context:full": {
    collections: ["checkpoints", "operationCycles", "operations", "resourceVersions"],
    reason: "CONTEXT_READ lacks operations/versionLedger (pending-work cycles, checkpoints); widening it also widens SESSION_BOOT_READ and the hook-start diet, which this wave excludes"
  }
};
function gapKey(command: string, flags: Record<string, unknown> = {}): string {
  if (command === "context") return flags.verbose === true ? "context:full" : "context:compact";
  if (command === "context-frame") return "context:full";
  return command;
}

const fixtureTemplate = { version: "serai.template.v1", id: "hydration-fixture", templateVersion: "1.0.0", displayName: "Hydration fixture", description: "Local recorder fixture", targetSurfaces: ["codex"] };
const fixtureRecipe = { version: "serai.recipe.v1", title: "Hydration fixture", description: "Local recorder fixture", purpose: "Read fixture", params: [], steps: [{ id: "read", title: "Read fixture", type: "context" }] };

describe("real CLI dispatch observed hydration boundary", () => {
  const dispatchSpellings = hydrationDispatchSpellings(commands, commandVariantFor);
  const observations: Observation[] = [];
  // Per knownOutOfDietReads key: every out-of-diet collection observed across that key's cases.
  const observedKnownGaps = new Map<string, Set<string>>();
  let fixtureRoot: string;
  let fixtureClockTick = 0;
  let recorder: ReturnType<typeof recordHydrationReads>;
  let Hub: typeof import("../src/index.js").Hub;
  let recordedDiet: readonly HubStoreHydrationFacetName[] | undefined;
  let deny = false;
  const denial = new Error("fixture authenticated-scope denial");
  const capturedEnv = new Map<string, string | undefined>();
  let fetchSpy: { mockRestore(): void; mock: { calls: unknown[] } };
  let cwdSpy: { mockRestore(): void };
  let runtimeBacking: Record<string, unknown>;
  let documentId: string;
  let datasetId: string;
  let operationId: string;
  let templateId: string;
  let taskId: string;
  const targetedSkills = vi.fn(async () => listSkillSummaries({ dataset: createDemoDataset(), workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" }));

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-26T12:00:00.000Z"));
    fixtureRoot = mkdtempSync(join(tmpdir(), "hydration-dispatch-"));
    for (const [key, value] of Object.entries(process.env)) capturedEnv.set(key, value);
    // Runner/OS plumbing only: provider credentials and host routing never enter this fixture.
    for (const key of Object.keys(process.env)) {
      if (!/^(PATH|TMPDIR|TMP|TEMP|SYSTEMROOT|WINDIR|LANG|LC_ALL|NODE_ENV|VITEST.*)$/.test(key)) delete process.env[key];
    }
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(fixtureRoot);
    Object.assign(process.env, {
      HOME: fixtureRoot, USERPROFILE: fixtureRoot, SERAI_STORE_PATH: join(fixtureRoot, "store.jsonl"),
      SERAI_RUNTIME_MODE: "demo", SERAI_DESKTOP_NOTIFY: "off", SERAI_RETRIEVAL_LOCAL_VECTOR: "off",
      SERAI_ENV_FILE: join(fixtureRoot, "absent.env"), SERAI_CONTEXT_CACHE_PATH: "off"
    });
    fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("hydration fixture prohibits network"));
    // Earlier imports may have constructed runtime singletons under another env; start fresh.
    vi.resetModules();
    const runtime = await import("../src/runtime-store.js");
    expect(runtime.runtimeStore.capabilities.backendKind).toBe("jsonl");
    expect(runtime.runtimeStore.snapshot().workspaces.some((row) => row.id === "ws_demo")).toBe(true);
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
    // Seed through real local store APIs BEFORE observation. Nothing here reaches an adapter.
    documentId = (await runtime.runtimeStore.upsertDocument({ ...scope, contextSourceId: "ctx_prd", path: "hydration/fixture.md",
      title: "Hydration fixture", content: "# Hydration fixture\n\nObserved local content for branch coverage." })).document.id;
    datasetId = (await runtime.runtimeStore.createDataset({ ...scope, name: "Hydration metrics", slug: "hydration_metrics",
      rowSchema: { type: "object", properties: { count: { type: "integer" } }, required: ["count"] } })).record.id;
    await runtime.runtimeStore.ingestDatasetRows({ ...scope, datasetRef: datasetId,
      rows: [{ observedAt: "2026-09-25T00:00:00.000Z", dims: {}, values: { count: 2 } }] });
    operationId = (await runtime.runtimeStore.createOperation({ ...scope, name: "Hydration operation", slug: "hydration_operation", status: "active", kpis: [] })).record.id;
    await runtime.runtimeStore.linkOperationDataset({ ...scope, operationRef: operationId, datasetRef: datasetId, role: "read" });
    templateId = (await runtime.runtimeStore.importAgentTemplate({ ...scope, manifest: fixtureTemplate, publish: true })).template.id;
    for (const [index, value] of [0.8, 0.9].entries()) runtime.runtimeStore.appendMetricSnapshot({
      id: `fixture-metric-${index}`, workspaceId: "ws_demo", projectId: "proj_serai",
      metricKey: "health.score", dims: {}, value, window: "7d", source: "manual",
      recordedAt: `2026-09-${24 + index}T00:00:00.000Z`
    });
    taskId = (await runtime.runtimeStore.createWorkflowTask({ ...scope, surface: "codex", kind: "scheduled-run", title: "Hydration task fixture",
      assignedActorId: "agent_codex", assignedSurface: "codex" })).task.id;
    mkdirSync(join(fixtureRoot, ".serai", "cache"), { recursive: true });
    writeFileSync(join(fixtureRoot, ".serai", "hosts.json"), JSON.stringify({ schemaVersion: 1, hosts: [] }));
    runtimeBacking = runtime.runtimeStore as unknown as Record<string, unknown>;
    // Model the production targeted-summary boundary explicitly (Supabase serves skill-list
    // through it); the JSONL resident fallback is observed separately below.
    runtimeBacking.listSkillSummariesTargeted = targetedSkills;
    recorder = recordHydrationReads(runtime.runtimeStore);
    const { Command } = await import("@oclif/core");
    const autoRun = vi.spyOn(Command, "run").mockResolvedValue(undefined);
    try { ({ Hub } = await import("../src/index.js")); } finally { autoRun.mockRestore(); }
  });

  afterAll(() => {
    vi.useRealTimers();
    recorder?.restore();
    if (runtimeBacking) delete runtimeBacking.listSkillSummariesTargeted;
    fetchSpy?.mockRestore(); cwdSpy?.mockRestore();
    for (const key of Object.keys(process.env)) if (!capturedEnv.has(key)) delete process.env[key];
    for (const [key, value] of capturedEnv) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });
    // Optional census for humans: SERAI_HYDRATION_CENSUS_OUT=<path> writes every observation.
    const censusOut = capturedEnv.get("SERAI_HYDRATION_CENSUS_OUT");
    if (censusOut) {
      const successful = new Set(observations.filter((row) => row.outcome === "success").map((row) => row.command));
      writeFileSync(censusOut, JSON.stringify({ registeredCommands: commands.length, successfulHandlerCommands: successful.size,
        uncoveredSuccessCommands: commands.filter((command) => !successful.has(command)), observations }, null, 2) + "\n");
    }
  });

  async function dispatchCase(command: string, argv: string[], flags: Record<string, unknown> = {}): Promise<unknown> {
    // Distinct deterministic instants keep append identities distinct across aliases.
    vi.setSystemTime(new Date(Date.parse("2026-09-26T12:00:00.000Z") + ++fixtureClockTick));
    recorder.reset(); recordedDiet = undefined; targetedSkills.mockClear();
    const instance = Object.create(Hub.prototype) as {
      argv: string[]; dispatch(command: string, flags: Record<string, unknown>): Promise<unknown>;
      resolveAuthenticatedScope(command: string, flags: Record<string, unknown>, options: { sections?: readonly HubStoreHydrationFacetName[] }): Promise<unknown>;
    };
    instance.argv = argv;
    // The production dispatcher chooses the hydration plan; authentication is a deterministic
    // fixture boundary (credentials are tested elsewhere). Capture the plan it asked for.
    instance.resolveAuthenticatedScope = async (_command, _flags, options) => {
      recordedDiet = options.sections;
      if (deny) throw denial;
      return { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
    };
    const defaults = Object.fromEntries(Object.entries(Hub.flags as Record<string, { default?: unknown }>).flatMap(([key, spec]) =>
      spec.default !== undefined && typeof spec.default !== "function" ? [[key, spec.default]] : []));
    const priorArgv = process.argv;
    const suppliedFlags = Object.entries(flags).flatMap(([key, value]) =>
      value === undefined || argv.some((arg) => arg === `--${key}` || arg.startsWith(`--${key}=`)) ? []
        : value === true ? [`--${key}`] : [`--${key}=${typeof value === "string" ? value : String(value)}`]);
    process.argv = [priorArgv[0]!, priorArgv[1]!, ...argv, ...suppliedFlags];
    try {
      return await instance.dispatch(command, { ...defaults, surface: "codex", workspace: "ws_demo", project: "proj_serai", actor: "agent_codex",
        projectRoot: fixtureRoot, homeDir: fixtureRoot, json: true, ...flags });
    } finally { process.argv = priorArgv; }
  }

  function expectWithinDiet(label: string, key: string) {
    // PR #987's forceFresh read syncs the real JSONL journal and its latency sidecar.
    // This is resident adapter state, not a Supabase metrics hydration request. Admit it
    // only when the recorder observed the adapter's actual sync boundary; a handler read
    // without that boundary still fails, and no live diet or known-gap list is widened.
    const resident = recorder.methods.has("syncFromDisk") ? ["benchLatencySpans"] : [];
    const violations = recorder.violations(recordedDiet, resident);
    const known = Object.hasOwn(knownOutOfDietReads, key) ? knownOutOfDietReads[key]!.collections : [];
    const unexplained = violations.filter((violation) => !known.includes(violation.slice(0, violation.indexOf(":"))));
    expect(unexplained, `${label}: ${unexplained.join("; ")}`).toEqual([]);
    if (Object.hasOwn(knownOutOfDietReads, key)) {
      const seen = observedKnownGaps.get(key) ?? new Set<string>();
      for (const violation of violations) seen.add(violation.slice(0, violation.indexOf(":")));
      observedKnownGaps.set(key, seen);
    }
    expect(fetchSpy.mock.calls, `${label}: fixture reached the network`).toEqual([]);
  }

  it("names only registered commands in its coverage lists", () => {
    const registered = new Set<string>(commands);
    const unknown = [...successDispatchCommands, ...seededReadCommands, ...extraSeededCommands, ...missingArgumentCommands]
      .filter((command) => !registered.has(command));
    expect(unknown).toEqual([]);
  });

  it.each(dispatchSpellings)("denial declares a diet and reads no handler data for $label", async ({ command, argv }) => {
    deny = true;
    try {
      await expect(dispatchCase(command, argv)).rejects.toBe(denial);
    } finally { deny = false; }
    expect(recordedDiet, `${command}: missing declared dispatch diet`).toBeDefined();
    expect([...recorder.reads]).toEqual([]);
  });

  it.each([
    { projectId: "proj_serai", lifecycle: "session-start", session: undefined, defaultIdentity: false },
    { projectId: "proj_serai", lifecycle: "manual", session: "fixture-session", defaultIdentity: false },
    { projectId: undefined, lifecycle: "compaction", session: "fixture-global", defaultIdentity: false },
    { projectId: "proj_serai", lifecycle: "session-start", session: undefined, defaultIdentity: true }
  ])("preserves crew stack selection for $projectId/$lifecycle/$defaultIdentity without mutations", ({ projectId, lifecycle, session, defaultIdentity }) => {
    const dataset = createDemoDataset();
    if (defaultIdentity) dataset.actors.find(actor => actor.id === "agent_codex")!.label = "";
    const store = new InMemoryHubStore(dataset);
    const before = structuredClone(store.snapshot());
    const scope = { workspaceId: "ws_demo", projectId, actorId: "agent_codex", surface: "codex" as const, limit: 8 };
    const expected = new InMemoryHubStore(structuredClone(before)).getContext(scope).contextStack;
    const context = vi.spyOn(store, "getContext");
    const usage = vi.spyOn(store, "appendRetrievalUsage");
    try {
      const result = handleCrewCommand({ command: "crew", runtimeStore: store, ...scope,
        flags: { surface: "codex", limit: 8, lifecycle, session } }) as { stack: unknown };
      expect(result.stack).toEqual(expected);
      expect(context).not.toHaveBeenCalled();
      expect(usage).not.toHaveBeenCalled();
      expect(store.snapshot()).toEqual(before);
    } finally { context.mockRestore(); usage.mockRestore(); }
  });

  it("crew returns the same stack without building context or appending retrieval artifacts", async () => {
    const result = await dispatchCase("crew", ["crew"]) as { stack: unknown };
    expect(recorder.methods).not.toContain("appendRetrievalReceipt");
    expectWithinDiet("crew stack-only read", "crew");
    const reference = new InMemoryHubStore(createDemoDataset()).getContext({
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex", limit: 8
    });
    expect(result.stack).toEqual(reference.contextStack);
  });

  it.each(dispatchSpellings.filter((row) => successDispatchCommands.includes(row.command)))("executes $label within its declared diet", async ({ command, argv }) => {
    const result = await dispatchCase(command, argv);
    expect(result).toBeDefined();
    expect(result).not.toHaveProperty("error");
    if (command === "skill-list" || command === "skill:list") {
      expect(targetedSkills).toHaveBeenCalledOnce();
      expect(recorder.reads).not.toContain("skills");
    }
    expectWithinDiet(argv.join(" "), gapKey(command));
    observations.push({ command, argv, outcome: "success", declared: recordedDiet!, observed: [...recorder.reads].sort() });
  });

  it.each(dispatchSpellings.filter((row) => seededReadCommands.includes(row.command)))("observes the seeded lookup branch of $label", async ({ command, argv }) => {
    const flags: Record<string, unknown> = command.startsWith("document-")
      ? { documentId, query: "Hydration fixture" }
      : command.startsWith("dataset:") ? { dataset: datasetId, input: JSON.stringify({ dataset: datasetId, aggregates: [{ fn: "count" }] }) }
      : command === "operation:brief" ? { resourceId: operationId }
      : { resourceId: "recipe_release_review" };
    const result = await dispatchCase(command, argv, flags);
    expect(result).toBeDefined();
    expect(result).not.toHaveProperty("error");
    expectWithinDiet(argv.join(" "), gapKey(command));
    observations.push({ command, argv, outcome: "success", declared: recordedDiet!, observed: [...recorder.reads].sort() });
  });

  it.each(dispatchSpellings.filter((row) => extraSeededCommands.includes(row.command)))("observes the read/plan branch of $label", async ({ command, argv }) => {
    const flags: Record<string, unknown> = command === "memory:search" ? { query: "Serai" }
      : command === "approval:sweep" ? { dryRun: true }
      : command === "invocation-status" ? { handle: "fixture-absent-handle" }
      : command.startsWith("metrics:") ? { metric: "health.score" }
      : command === "lane:status" || command === "task:brief" ? { taskId }
      : command.startsWith("recipes") ? { input: JSON.stringify(fixtureRecipe) }
      : { resourceId: templateId, input: JSON.stringify(fixtureTemplate) };
    const result = await dispatchCase(command, argv, flags);
    expect(result).toBeDefined();
    expect(result).not.toHaveProperty("error");
    if (command.includes("validate")) expect(result).toMatchObject({ valid: true });
    if (command === "approval:sweep") expect(result).toMatchObject({ dryRun: true });
    if (command === "metrics:trend") expect(result).toMatchObject({ metricKey: "health.score", series: [{ value: 0.9, delta: 0.1 }, { value: 0.8, delta: null }] });
    if (command === "lane:status") expect(result).toMatchObject({ task: { id: taskId } });
    if (command === "task:brief") expect(result).toMatchObject({ taskId });
    expectWithinDiet(argv.join(" "), gapKey(command));
    observations.push({ command, argv, outcome: "success", declared: recordedDiet!, observed: [...recorder.reads].sort() });
  });

  it("records the JSONL skill-list fallback as resident data without widening the live diet", async () => {
    delete runtimeBacking.listSkillSummariesTargeted;
    try {
      const result = await dispatchCase("skill-list", ["skill-list"]) as { skills: unknown[] };
      expect(result.skills.length).toBeGreaterThan(0);
      expect(recorder.reads).toContain("skills");
      expect(recordedDiet).not.toContain("skills");
      expect(targetedSkills).not.toHaveBeenCalled();
      // Supabase serves this through the compact targeted adapter; the local store's resident
      // skills must not widen the live request to every skill body and embedding.
      expect(recorder.violations([...recordedDiet!, "skills", "skillUsage"])).toEqual([]);
    } finally { runtimeBacking.listSkillSummariesTargeted = targetedSkills; }
  });

  it.each(dispatchSpellings.filter((row) => missingArgumentCommands.includes(row.command)))("observes the required-argument refusal of $label", async ({ command, argv }) => {
    await expect(dispatchCase(command, argv)).rejects.toThrow(/requires|required|must provide|missing|not found/i);
    expect(recordedDiet).toBeDefined();
    expectWithinDiet(argv.join(" "), gapKey(command));
    observations.push({ command, argv, outcome: "argument-error", declared: recordedDiet!, observed: [...recorder.reads].sort() });
  });

  it.each([
    { command: "context", flags: { verbose: false } },
    { command: "context", flags: { verbose: true } },
    { command: "context-frame", flags: { purpose: "reanchor" } },
    { command: "context-frame", flags: { purpose: "boot" } }
  ])("observes context branch $command $flags with external memory disabled", async ({ command, flags }) => {
    const result = await dispatchCase(command, [command], { ...flags, memoryMode: "wiki", noExternalMemory: true, forceRefresh: true });
    expect(result).toBeDefined();
    expect(result).not.toHaveProperty("error");
    expect(recorder.reads).toContain("actors");
    if (command === "context-frame") {
      expect(recorder.methods).toContain("syncFromDisk");
      expect(recorder.reads).toContain("benchLatencySpans");
      expect(recordedDiet).not.toContain("metrics");
    }
    expectWithinDiet(`${command} ${JSON.stringify(flags)}`, gapKey(command, flags));
    observations.push({ command, argv: [command], outcome: "success", declared: recordedDiet!, observed: [...recorder.reads].sort() });
  });

  it("still observes every excused read in knownOutOfDietReads (no stale entries)", () => {
    // Each listed collection must still be read out of diet by at least one case of its key; a read
    // that disappears must be deleted from the list so it cannot silently excuse a future one.
    // Only keys whose cases ran in this invocation are checked, so a `-t` filter does not misfire.
    expect(observedKnownGaps.size, "no knownOutOfDietReads case ran").toBeGreaterThan(0);
    const stale = [...observedKnownGaps].flatMap(([key, seen]) =>
      knownOutOfDietReads[key]!.collections.filter((collection) => !seen.has(collection)).map((collection) => `${key}: ${collection}`));
    expect(stale).toEqual([]);
  });

  it("keeps the recorded plan identical to the core diet for every successfully observed command", () => {
    // The dispatcher may bound or extend a diet (fleet preflight); for the read-only rows above it
    // must hand core's declared diet through unchanged, so the recorded proof pins the map itself.
    const drift = observations
      .filter((row) => row.outcome === "success" && row.command !== "context" && row.command !== "context-frame")
      .filter((row) => {
        const core = hydrationSectionsForCliCommand(row.command);
        return core !== undefined && JSON.stringify([...core].sort()) !== JSON.stringify([...row.declared].sort());
      })
      .map((row) => row.argv.join(" "));
    expect(drift).toEqual([]);
  });
});
