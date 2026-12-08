import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";

import { createBufferingBenchTraceCollector } from "../src/bench-trace/index.js";
import { createDemoDataset } from "../src/fixtures.js";
import { authoredBundleRecord, authoredRuleRecord } from "../src/policy-authoring.js";
import { buildContextBundle, SKILL_HINT_LOAD_CONTRACT } from "../src/context.js";
import { SKILL_HINT_BLOCK_HEADER, SKILL_HINT_BLOCK_POINTER_LINE } from "../src/context/skill-hints.js";
import {
  CONTEXT_INJECTION_TELEMETRY_METADATA_KEY,
  CONTEXT_INJECTION_TELEMETRY_VERSION
} from "../src/context-stats.js";
import { CONTEXT_RULE_INJECTION_METADATA_KEY } from "../src/context-rules.js";
import {
  codingDefaultHookEvents,
  createHarnessProfile,
  defaultHookEvents,
  evaluateHookEvent,
  evaluateHookEventFromBundle,
  findHarnessProfile
} from "../src/harness.js";
import {
  classifyHarnessPreTool,
  defaultHarnessEnforcementConfig
} from "../src/harness-enforcement.js";
import { DEFAULT_CODEX_FLEET_MODEL, resolveFleetLanePolicy } from "../src/fleet-lanes.js";
import { createMemoryRecord } from "../src/memory.js";
import { computeHubAdoption } from "../src/roi.js";
import { buildReceiptSafeSummary, createReceipt, sha256 } from "../src/receipt.js";
import {
  legacySessionIntentHash,
  normalizeSessionIntent,
  storedSessionIntentFromValue
} from "../src/session-intent.js";
import { resolveSessionSkillCloseoutFacts } from "../src/skill-closeout-enforcement.js";
import { skillReflectionAllowedHubTools, skillReflectionDeniedExternalTools } from "../src/skill-reflection.js";
import { countTokens } from "../src/tokenizer.js";
import { applyTuningOverrides, DEFAULT_TUNING, knobNumber } from "../src/tuning/index.js";
import { createToolTrustPreset } from "../src/trust-presets.js";
import type { ContextBundle, HookEvaluationInput, HubDataset, RetrievalItem, SkillCandidate } from "../src/types.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FAKE_SESSION_INTENT_SECRET = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
const SESSION_INSUFFICIENCY_HONESTY_CONTRACT_LINE =
  "If retrieved evidence is insufficient, conflicting, unverifiable, or n/a, say 'cannot verify — flagging it'; do not synthesize confidence.";

// ---------------------------------------------------------------------
// findHarnessProfile specificity (T1-16)
// ---------------------------------------------------------------------
describe("findHarnessProfile specificity (T1-16)", () => {
  const baseInput = {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    eventName: "PreToolUse"
  } as const;

  it("a broad global/all profile listed first does not shadow the project profile", () => {
    const dataset = createDemoDataset();
    // The demo project profile harness_project_agents (proj_serai, surface all) exists;
    // prepend a broader workspace-global `all` profile that also matches the event.
    dataset.harnessProfiles.unshift({
      ...createHarnessProfile({ workspaceId: "ws_demo", surface: "all" }),
      id: "harness_broad_global"
    });
    const profile = findHarnessProfile(dataset, baseInput);
    expect(profile?.id).toBe("harness_project_agents");
  });

  it("an exact-surface profile beats an `all` profile at the same scope, regardless of order", () => {
    const dataset = createDemoDataset();
    dataset.harnessProfiles.push({
      ...createHarnessProfile({ workspaceId: "ws_demo", projectId: "proj_serai", surface: "codex" }),
      id: "harness_project_codex"
    });
    const profile = findHarnessProfile(dataset, baseInput);
    expect(profile?.id).toBe("harness_project_codex");
  });
});

// ---------------------------------------------------------------------
// defaultHookEvents
// ---------------------------------------------------------------------
describe("defaultHookEvents", () => {
  it("exposes exactly the 7 canonical events in the documented order", () => {
    expect([...defaultHookEvents]).toEqual([
      "SessionStart",
      "UserPromptSubmit",
      "PreToolUse",
      "PostToolUse",
      "Stop",
      "PreCompact",
      "PostCompact"
    ]);
  });

  it("has length 7 (no implicit extras)", () => {
    expect(defaultHookEvents).toHaveLength(7);
  });
});

// ---------------------------------------------------------------------
// codingDefaultHookEvents (P3.R5)
// ---------------------------------------------------------------------
describe("codingDefaultHookEvents", () => {
  it("adds SubagentStart/SubagentStop on top of the base 7, as a distinct constant", () => {
    expect([...codingDefaultHookEvents]).toEqual([
      "SessionStart",
      "UserPromptSubmit",
      "PreToolUse",
      "PostToolUse",
      "Stop",
      "PreCompact",
      "PostCompact",
      "SubagentStart",
      "SubagentStop"
    ]);
    expect(codingDefaultHookEvents).toHaveLength(9);
    // Distinct reference — extending it must never mutate defaultHookEvents.
    expect(codingDefaultHookEvents as readonly string[]).not.toBe(defaultHookEvents as readonly string[]);
    expect(defaultHookEvents).toHaveLength(7);
  });
});

// ---------------------------------------------------------------------
// createHarnessProfile
// ---------------------------------------------------------------------
describe("createHarnessProfile", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-17T12:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns a profile with default surface 'all' and enabled=true", () => {
    const profile = createHarnessProfile({ workspaceId: "ws_demo" });
    expect(profile.surface).toBe("all");
    expect(profile.enabled).toBe(true);
  });

  it("sets scope='global' when no projectId is provided", () => {
    const profile = createHarnessProfile({ workspaceId: "ws_demo" });
    expect(profile.scope).toBe("global");
    expect(profile.projectId).toBeUndefined();
  });

  it("sets scope='project' when projectId is provided", () => {
    const profile = createHarnessProfile({ workspaceId: "ws_demo", projectId: "proj_serai" });
    expect(profile.scope).toBe("project");
    expect(profile.projectId).toBe("proj_serai");
  });

  it("defaults skillEveryNToolCalls to 8", () => {
    const profile = createHarnessProfile({ workspaceId: "ws_demo" });
    expect(profile.rules.skillEveryNToolCalls).toBe(8);
  });

  it("honors a custom skillEveryNToolCalls override", () => {
    const profile = createHarnessProfile({
      workspaceId: "ws_demo",
      skillEveryNToolCalls: 3
    });
    expect(profile.rules.skillEveryNToolCalls).toBe(3);
  });

  it("defaults skillReviewMode to 'passive' and preferSkillUpdates to true", () => {
    const profile = createHarnessProfile({ workspaceId: "ws_demo" });
    expect(profile.rules.skillReviewMode).toBe("passive");
    expect(profile.rules.preferSkillUpdates).toBe(true);
  });

  it("enables the safety-critical rules (hub routing, receipts, no raw credentials)", () => {
    const profile = createHarnessProfile({ workspaceId: "ws_demo" });
    expect(profile.rules.requireHubForTools).toBe(true);
    expect(profile.rules.requireReceipts).toBe(true);
    expect(profile.rules.blockRawCredentials).toBe(true);
    expect(profile.rules.enforcement).toBe("binding");
  });

  it("allows an explicit advisory enforcement override", () => {
    const profile = createHarnessProfile({ workspaceId: "ws_demo", enforcement: "advisory" });
    expect(profile.rules.enforcement).toBe("advisory");
  });

  it("seeds events with the full defaultHookEvents list (as a fresh array, not the constant itself)", () => {
    const profile = createHarnessProfile({ workspaceId: "ws_demo" });
    expect(profile.events).toEqual([...defaultHookEvents]);
    expect(profile.events).not.toBe(defaultHookEvents);
  });

  it("uses a UUID id and sets createdAt === updatedAt initially", () => {
    const profile = createHarnessProfile({ workspaceId: "ws_demo" });
    expect(profile.id).toMatch(UUID_PATTERN);
    expect(profile.createdAt).toBe(profile.updatedAt);
    expect(profile.createdAt).toBe("2026-05-17T12:00:00.000Z");
  });

  it("respects an explicit surface argument", () => {
    const profile = createHarnessProfile({ workspaceId: "ws_demo", surface: "mcp" });
    expect(profile.surface).toBe("mcp");
  });

  it("seeds SubagentStart/Stop only for coding surfaces (P3.R5)", () => {
    for (const surface of ["codex", "claude-code"] as const) {
      const profile = createHarnessProfile({ workspaceId: "ws_demo", surface });
      expect(profile.events).toHaveLength(9);
      expect(profile.events).toContain("SubagentStart");
      expect(profile.events).toContain("SubagentStop");
    }
    for (const surface of ["mcp", "all"] as const) {
      const profile = createHarnessProfile({ workspaceId: "ws_demo", surface });
      expect(profile.events).toHaveLength(7);
      expect(profile.events).not.toContain("SubagentStart");
      expect(profile.events).not.toContain("SubagentStop");
    }
    // Omitted surface (→ "all") also stays at the base 7.
    expect(createHarnessProfile({ workspaceId: "ws_demo" }).events).toHaveLength(7);
  });
});

// ---------------------------------------------------------------------
// evaluateHookEvent — shared helpers
// ---------------------------------------------------------------------
function expectHookRecordShape(record: Awaited<ReturnType<typeof evaluateHookEvent>>["event"]) {
  expect(record.id).toMatch(UUID_PATTERN);
  expect(record.workspaceId).toBeDefined();
  expect(record.actorId).toBeDefined();
  expect(record.surface).toBeDefined();
  expect(record.eventName).toBeDefined();
  expect(record.decision).toBeDefined();
  expect(record.reason).toBeDefined();
  expect(record.payloadHash).toBeDefined();
  expect(record.createdAt).toBeDefined();
  expect(Number.isNaN(Date.parse(record.createdAt))).toBe(false);
}

function promptInput(eventName: "SessionStart" | "UserPromptSubmit" = "SessionStart"): HookEvaluationInput {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    sessionId: "session_prompt_docs",
    eventName,
    task: "alpha operating notes"
  };
}

function retrievalDoc(documentId: string, score: number, index: number): RetrievalItem {
  return {
    id: `retrieval_${documentId}`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    sourceKind: "docs",
    sourceId: documentId,
    title: `Doc ${index}`,
    content: `alpha operating note ${index}`,
    score,
    tokenCount: 12,
    citationId: `citation_${documentId}`,
    scopePath: `notes/doc-${index}.md`,
    semanticPath: `Serai / Doc ${index}`,
    redactedForEmbedding: false,
    metadata: { documentId }
  };
}

function bundleWithPromptDocs(dataset: HubDataset, input: HookEvaluationInput, scores: number[], corpusSize: number): ContextBundle {
  const bundle = buildContextBundle(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    task: input.task,
    lifecycle: "session-start"
  });
  return {
    ...bundle,
    items: scores.map((score, index) => retrievalDoc(`doc_${index}`, score, index)),
    diagnostics: {
      ...bundle.diagnostics,
      counts: {
        ...bundle.diagnostics.counts,
        documents: {
          returned: Math.min(corpusSize, scores.length),
          total: corpusSize,
          truncated: corpusSize > scores.length
        }
      }
    }
  };
}

function telemetryFrom(result: Awaited<ReturnType<typeof evaluateHookEventFromBundle>>) {
  return result.receipt?.metadata?.[CONTEXT_INJECTION_TELEMETRY_METADATA_KEY] as Record<string, unknown> | undefined;
}

function eventTelemetryFrom(result: Awaited<ReturnType<typeof evaluateHookEventFromBundle>>) {
  return result.event.metadata?.[CONTEXT_INJECTION_TELEMETRY_METADATA_KEY] as Record<string, unknown> | undefined;
}

// ---------------------------------------------------------------------
// Push-only active-mode surfacing on the SessionStart context (harness.ts attach)
// ---------------------------------------------------------------------
describe("evaluateHookEvent — active-mode surfacing on the SessionStart context", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-17T12:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // resolveActiveMode matches surface EXACTLY; the demo profiles are surface "all"/"mcp", so a
  // surface:"codex" profile is the sole match for promptInput's ws_demo/proj_serai/codex scope.
  function seedProjectMode(dataset: ReturnType<typeof createDemoDataset>, mode: string, enforcement: "advisory" | "binding") {
    const profile = createHarnessProfile({ workspaceId: "ws_demo", projectId: "proj_serai", surface: "codex", enforcement });
    profile.rules.mode = mode;
    dataset.harnessProfiles.push(profile);
  }

  it("attaches the resolved active mode onto the SessionStart context object the injection reads", () => {
    const dataset = createDemoDataset();
    seedProjectMode(dataset, "read-only", "binding");
    const result = evaluateHookEvent(dataset, promptInput("SessionStart"));
    expect(result.context?.activeMode).toEqual({
      name: "read-only",
      scope: "project",
      enforcement: "binding",
      expiredOut: false
    });
    // The frame/contract path carries the same value (single resolution point in bundle.ts).
    expect(result.context?.policy.activeMode).toEqual(result.context?.activeMode);
  });

  it("leaves the context activeMode undefined when no mode is set (backward compatible)", () => {
    const result = evaluateHookEvent(createDemoDataset(), promptInput("SessionStart"));
    expect(result.context?.activeMode).toBeUndefined();
  });
});

// ---------------------------------------------------------------------
// Prompt document injection telemetry + thresholding
// ---------------------------------------------------------------------
describe("prompt document injection telemetry", () => {
  it("records injected document ids, scores, token budget, corpus size, and hook kind on the hook receipt and event", () => {
    const dataset = createDemoDataset();
    const input = promptInput("SessionStart");
    const result = evaluateHookEventFromBundle(dataset, input, bundleWithPromptDocs(dataset, input, [0.2, 0.1, 0.04], 3));
    expect(result.receipt?.metadata?.hook).toEqual({ eventName: "SessionStart", surface: "codex" });
    const telemetry = telemetryFrom(result);
    expect(telemetry?.version).toBe(CONTEXT_INJECTION_TELEMETRY_VERSION);
    expect(telemetry?.hookKind).toBe("SessionStart");
    expect(telemetry?.surface).toBe("codex");
    expect(telemetry?.effectiveThreshold).toBe(0.03);
    expect(telemetry?.thresholdSource).toBe("fixed-small-corpus");
    expect(telemetry?.tokenBudget).toBe(400);
    expect(telemetry?.tokensConsumed).toEqual(expect.any(Number));
    expect(telemetry?.corpusSize).toBe(3);
    expect(telemetry?.candidateCount).toBe(3);
    expect(telemetry?.eligibleCount).toBe(3);
    expect((telemetry?.documents as Array<{ documentId: string; score: number }>).map((doc) => [doc.documentId, doc.score])).toEqual([
      ["doc_0", 0.2],
      ["doc_1", 0.1],
      ["doc_2", 0.04]
    ]);
    expect(eventTelemetryFrom(result)).toEqual(telemetry);
    expect(String(result.event.metadata?.additionalContext)).toContain("documentId: doc_0");
  });

  it("keeps the old absolute threshold while recording a zero-selection decision", () => {
    const dataset = createDemoDataset();
    const input = promptInput("SessionStart");
    const result = evaluateHookEventFromBundle(dataset, input, bundleWithPromptDocs(dataset, input, [0.029], 1));
    const telemetry = telemetryFrom(result);
    expect(telemetry).toMatchObject({
      thresholdSource: "fixed-small-corpus",
      effectiveThreshold: 0.03,
      tokenBudget: 400,
      tokensConsumed: 0,
      corpusSize: 1,
      candidateCount: 1,
      eligibleCount: 0,
      selectedCount: 0,
      documents: []
    });
    expect(eventTelemetryFrom(result)).toEqual(telemetry);
    expect(result.event.metadata?.additionalContext).toBe(SESSION_INSUFFICIENCY_HONESTY_CONTRACT_LINE);
    expect(result.event.metadata?.additionalContext).not.toContain("Relevant workspace documents");
  });

  it("uses the workspace tuning knob for the prompt document injection floor", () => {
    const dataset = createDemoDataset();
    const knob = DEFAULT_TUNING.knobs["retrieval.promptDocumentInjectionMinScore"];
    if (!knob) throw new Error("missing retrieval.promptDocumentInjectionMinScore knob");
    const tuning = {
      tuningVersion: `${DEFAULT_TUNING.tuningVersion}+test.prompt-doc-floor`,
      knobs: {
        ...DEFAULT_TUNING.knobs,
        "retrieval.promptDocumentInjectionMinScore": { ...knob, value: 0.01 }
      }
    };
    const input = { ...promptInput("SessionStart"), tuning };
    const result = evaluateHookEventFromBundle(dataset, input, bundleWithPromptDocs(dataset, input, [0.02], 1));
    expect(telemetryFrom(result)?.effectiveThreshold).toBe(0.01);
    expect(result.event.metadata?.additionalContext).toContain("documentId: doc_0");
  });

  it("raises the effective threshold from score distribution for a large corpus", () => {
    const dataset = createDemoDataset();
    const input = promptInput("SessionStart");
    const result = evaluateHookEventFromBundle(dataset, input, bundleWithPromptDocs(dataset, input, [0.2, 0.18, 0.17, 0.04, 0.031], 2_000));
    const telemetry = telemetryFrom(result);
    expect(telemetry?.thresholdSource).toBe("adaptive-corpus");
    expect(telemetry?.effectiveThreshold).toBeGreaterThan(0.03);
    expect((telemetry?.documents as Array<{ documentId: string }>).map((doc) => doc.documentId)).toEqual(["doc_0", "doc_1"]);
  });

  it("handles tied scores by taking the deterministic top maxDocs", () => {
    const dataset = createDemoDataset();
    const input = promptInput("SessionStart");
    const result = evaluateHookEventFromBundle(dataset, input, bundleWithPromptDocs(dataset, input, [0.05, 0.05, 0.05, 0.05], 2_000));
    const telemetry = telemetryFrom(result);
    expect(telemetry?.thresholdSource).toBe("adaptive-corpus");
    expect(telemetry?.effectiveThreshold).toBe(0.05);
    expect(telemetry?.selectedCount).toBe(3);
    expect((telemetry?.documents as Array<{ documentId: string }>).map((doc) => doc.documentId)).toEqual(["doc_0", "doc_1", "doc_2"]);
  });

  it("ranks prompt document hints by injection score while preserving raw retrieval score telemetry", () => {
    const dataset = createDemoDataset();
    const input = promptInput("SessionStart");
    const bundle = bundleWithPromptDocs(dataset, input, [0.08, 0.075], 2);
    bundle.items[0]!.metadata = {
      ...bundle.items[0]!.metadata,
      documentUpdatedAt: "2026-01-01T00:00:00.000Z",
      documentLastIndexedAt: "2025-12-31T00:00:00.000Z",
      coveredByCompiledDocumentId: "doc_1"
    };
    bundle.items[1]!.metadata = {
      ...bundle.items[1]!.metadata,
      documentRole: "compiled-knowledge",
      documentUpdatedAt: "2999-01-01T00:00:00.000Z",
      documentLastIndexedAt: "2999-01-01T00:00:00.000Z"
    };

    const result = evaluateHookEventFromBundle(dataset, input, bundle);
    const telemetry = telemetryFrom(result);
    const documents = telemetry?.documents as Array<{
      documentId: string;
      score: number;
      retrievalScore: number;
      injectionScore: number;
      injectionScoreMultiplier: number;
      injectionScoreReasons?: string[];
    }>;
    expect(documents.map((doc) => doc.documentId)).toEqual(["doc_1", "doc_0"]);
    expect(documents[0]!.retrievalScore).toBe(0.075);
    expect(documents[0]!.injectionScore).toBeGreaterThan(documents[0]!.retrievalScore);
    expect(documents[0]!.score).toBe(documents[0]!.injectionScore);
    expect(documents[1]!.retrievalScore).toBe(0.08);
    expect(documents[1]!.injectionScore).toBeLessThan(documents[1]!.retrievalScore);
    expect(documents[1]!.injectionScoreReasons).toEqual(expect.arrayContaining([
      "document needs reindex",
      "document is stale",
      "raw document is covered by compiled knowledge"
    ]));
    const context = String(result.event.metadata?.additionalContext ?? "");
    expect(context.indexOf("documentId: doc_1")).toBeLessThan(context.indexOf("documentId: doc_0"));
    // T2b score honesty: the rendered line labels the RRF value rankScore (telemetry keeps the
    // retrievalScore key); the header carries the scale legend so 0.075 can't read as "7.5%".
    expect(context).toContain("rankScore: 0.075");
    expect(context).not.toContain("retrievalScore: 0.075");
  });
});

// ---------------------------------------------------------------------
// evaluateHookEvent — no-profile path
// ---------------------------------------------------------------------
describe("evaluateHookEvent — no matching harness profile", () => {
  it("records the event with 'No active harness profile' reason when no profile is enabled for the surface", () => {
    const dataset = createDemoDataset();
    // No 'web' surface profile exists in the demo dataset
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      surface: "web",
      eventName: "SessionStart"
    });
    expect(result.decision).toBe("record");
    expect(result.reason).toMatch(/No active harness profile/);
    expect(result.event.decision).toBe("record");
    expect(result.event.scope).toBe("global");
    expect(result.receipt).toBeDefined();
    expect(result.receipt?.status).toBe("executed");
    expect(result.receipt?.riskLevel).toBe("read");
    expectHookRecordShape(result.event);
  });

  it("uses a fallback toolName 'hub_hook_<event>' on the receipt when input.toolName is undefined", () => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      surface: "web",
      eventName: "PreToolUse"
    });
    expect(result.receipt?.toolName).toBe("hub_hook_PreToolUse");
  });

  it("falls back to no-profile path when every profile is disabled", () => {
    const dataset = createDemoDataset();
    dataset.harnessProfiles = dataset.harnessProfiles.map((profile) => ({ ...profile, enabled: false }));
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "SessionStart"
    });
    expect(result.decision).toBe("record");
    expect(result.reason).toMatch(/No active harness profile/);
  });
});

// ---------------------------------------------------------------------
// evaluateHookEvent — SessionStart and UserPromptSubmit
// ---------------------------------------------------------------------
describe("evaluateHookEventFromBundle (P2.R2)", () => {
  it("reuses the supplied bundle for SessionStart instead of rebuilding it", () => {
    const dataset = createDemoDataset();
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      eventName: "SessionStart" as const
    };
    const bundle = buildContextBundle(dataset, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: input.surface,
      lifecycle: "session-start"
    });
    const result = evaluateHookEventFromBundle(dataset, input, bundle);
    expect(result.decision).toBe("allow");
    expect(result.event.eventName).toBe("SessionStart");
    // Definitive proof of reuse: the evaluation carries the EXACT bundle object
    // passed in, and its hashes are the bundle's — no second buildContextBundle.
    expect(result.context).toBe(bundle);
    expect(result.contextSnapshotId).toBe(bundle.contextSnapshotId);
    expect(result.contractHash).toBe(bundle.contractHash);
    expect(result.stateHash).toBe(bundle.stateHash);
  });

  it("does not compile a second frame for SessionStart hook metadata", () => {
    const dataset = createDemoDataset();
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      eventName: "SessionStart" as const
    };
    const bundle = buildContextBundle(dataset, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: input.surface,
      lifecycle: "session-start"
    });
    const traces = createBufferingBenchTraceCollector();

    const result = evaluateHookEventFromBundle(dataset, input, bundle, { benchTrace: traces });

    expect(result.contextSnapshotId).toBe(bundle.contextSnapshotId);
    expect(result.receipt?.outputHash).toBeDefined();
    expect(traces.drain().map((record) => record.decisionKind)).not.toContain("frame.compile");
  });

  it("delegates to evaluateHookEvent for non-context events (the bundle is ignored)", () => {
    const dataset = createDemoDataset();
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      eventName: "Stop" as const
    };
    const bundle = buildContextBundle(dataset, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: input.surface,
      lifecycle: "session-start"
    });
    const result = evaluateHookEventFromBundle(dataset, input, bundle);
    expect(result.event.eventName).toBe("Stop");
    expect(result.decision).toBe(evaluateHookEvent(dataset, input).decision);
  });
});

describe("evaluateHookEvent — SessionStart", () => {
  it("adds the insufficiency outcome exactly once without otherwise changing a healthy boot render", () => {
    const result = evaluateHookEvent(createDemoDataset(), {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "SessionStart"
    });
    const expected = SESSION_INSUFFICIENCY_HONESTY_CONTRACT_LINE;
    const rendered = String(result.event.metadata?.additionalContext ?? "");

    expect(rendered).toBe(expected);
    expect(rendered.match(/cannot verify — flagging it/g)).toHaveLength(1);
    expect(rendered.replace(expected, "")).toBe("");
    expect(Buffer.byteLength(rendered, "utf8")).toBe(Buffer.byteLength(expected, "utf8"));
    expect(Buffer.byteLength(rendered, "utf8")).toBe(140);
    expect(Buffer.byteLength(rendered, "utf8")).toBeLessThanOrEqual(200);
    expect(countTokens(rendered, "mixed")).toBe(38);
    expect(countTokens(rendered, "mixed")).toBeLessThanOrEqual(40);
  });

  it("allows the event and returns a scoped context handle", () => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      eventName: "SessionStart"
    });
    expect(result.decision).toBe("allow");
    expect(result.reason).toMatch(/scoped context handle/);
    // P1.R3: SessionStart now surfaces the already-computed bundle so the
    // harness injection can fold its ranked memories/skills/goal into
    // additionalContext instead of discarding them.
    expect(result.context).toBeDefined();
    expect(result.context?.memories).toBeDefined();
    expect(result.context?.skills).toBeDefined();
    expect(result.contextSnapshotId).toMatch(/^[0-9a-f]{64}$/);
    expect(result.contractHash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.stateHash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.suggestedContextCall).toEqual({
      tool: "hub_get_context_frame",
      arguments: {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        task: undefined,
        lifecycle: "session-start"
      }
    });
    expect(result.event.eventName).toBe("SessionStart");
    expect(result.event.metadata).toMatchObject({
      contextSnapshotId: result.contextSnapshotId,
      contractHash: result.contractHash,
      stateHash: result.stateHash
    });
    expect(result.receipt?.status).toBe("executed");
    expect(result.receipt?.riskLevel).toBe("read");
    expect(result.receipt?.outputHash).toBeDefined();
    expectHookRecordShape(result.event);
  });

  it("links the receipt id back to the event record", () => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "SessionStart"
    });
    expect(result.event.receiptId).toBe(result.receipt?.id);
  });

  it("surfaces only sanitized session intent in suggested context calls", () => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      eventName: "SessionStart",
      sessionIntent: `security review ${FAKE_SESSION_INTENT_SECRET}`
    });

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(FAKE_SESSION_INTENT_SECRET);
    expect(result.suggestedContextCall?.arguments.sessionIntent).toBe("security review [REDACTED:openai-key]");
    expect(result.context?.intent.redacted).toBe(true);
  });

  it("keeps every harness session-intent fallback bound to the exact project", () => {
    const dataset = createDemoDataset();
    const session = dataset.sessions.find((item) => item.id === "session_skeleton");
    const projectProfile = dataset.harnessProfiles.find((profile) =>
      profile.workspaceId === "ws_demo" && profile.projectId === "proj_serai" && profile.surface === "all"
    );
    const boundIntent = storedSessionIntentFromValue("docs only", "2026-05-17T12:00:00.000Z");
    if (!session || !projectProfile || !boundIntent) throw new Error("Missing project session fixtures.");
    session.state = { ...session.state, intent: boundIntent };
    dataset.harnessProfiles.push({
      ...projectProfile,
      id: "harness_sibling_project_agents",
      projectId: "proj_avenoxos"
    });

    const sameProjectStart = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      eventName: "SessionStart"
    });
    expect(sameProjectStart.context?.intent).toMatchObject({
      active: true,
      activeBy: "session-state",
      text: "docs only"
    });

    const siblingProjectStart = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_avenoxos",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      eventName: "SessionStart"
    });
    expect(siblingProjectStart.context?.intent.active).toBe(false);

    const siblingProjectPrompt = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_avenoxos",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      eventName: "UserPromptSubmit",
      sessionIntent: "security review"
    });
    expect(siblingProjectPrompt.event.metadata?.intentDrift).toBe(false);

    const siblingProjectStop = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_avenoxos",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      eventName: "Stop"
    });
    const siblingProjectObservation = siblingProjectStop.skillForgeObservation;
    expect(siblingProjectObservation).toBeDefined();
    if (!siblingProjectObservation) throw new Error("Expected sibling-project Stop observation.");
    expect(siblingProjectObservation.summary).not.toContain("docs only");

    const siblingProjectCompact = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_avenoxos",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      eventName: "PostCompact"
    });
    expect(String(siblingProjectCompact.event.metadata?.additionalContext ?? ""))
      .not.toContain('sessionIntent="docs only"');
  });
});

describe("evaluateHookEvent — UserPromptSubmit", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-17T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function promptInput(extra: Partial<Parameters<typeof evaluateHookEvent>[1]> = {}) {
    return {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      sessionId: "session_skeleton",
      task: "build the next iteration",
      eventName: "UserPromptSubmit" as const,
      ...extra
    };
  }

  function seedCapabilityTeachingReceipts(dataset: HubDataset) {
    dataset.receipts = [];
    dataset.checkpoints = [];
    for (let index = 0; index < 5; index += 1) {
      dataset.receipts.push(createReceipt({
        id: `receipt_capability_seed_${index}`,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        sessionId: "session_skeleton",
        toolName: "hub_record_memory",
        riskLevel: "write",
        status: "executed",
        input: { index }
      }));
    }
  }

  const promptDocEnvKeys = [
    "SERAI_PROMPT_DOC_INJECTION_DISABLED",
    "SERAI_PROMPT_DOC_INJECTION_MAX_DOCS",
    "SERAI_PROMPT_DOC_INJECTION_MIN_SCORE"
  ] as const;

  function withPromptDocEnv<T>(env: Partial<Record<typeof promptDocEnvKeys[number], string | undefined>>, fn: () => T): T {
    const previous = new Map(promptDocEnvKeys.map((key) => [key, process.env[key]]));
    try {
      for (const key of promptDocEnvKeys) {
        const value = env[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      return fn();
    } finally {
      for (const key of promptDocEnvKeys) {
        const value = previous.get(key);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  function addDocumentFixture(dataset: HubDataset, overrides: {
    id: string;
    title: string;
    path: string;
    content: string;
    kind?: "markdown" | "code";
  }) {
    const now = new Date().toISOString();
    const kind = overrides.kind ?? "markdown";
    const revisionId = `${overrides.id}_rev`;
    const chunkId = `${overrides.id}_chunk`;
    dataset.documents.push({
      id: overrides.id,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      sourceUri: `serai://documents/ws_demo/proj_serai/${overrides.path}`,
      path: overrides.path,
      title: overrides.title,
      mimeType: kind === "code" ? "text/typescript" : "text/markdown",
      kind,
      status: "active",
      currentRevisionId: revisionId,
      currentVersion: 1,
      contentHash: sha256(overrides.content),
      createdBy: "agent_codex",
      updatedBy: "agent_codex",
      createdAt: now,
      updatedAt: now,
      lastIndexedAt: now
    });
    dataset.documentRevisions.push({
      id: revisionId,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      documentId: overrides.id,
      version: 1,
      operation: "create",
      actorId: "agent_codex",
      sourceUri: `serai://documents/ws_demo/proj_serai/${overrides.path}`,
      path: overrides.path,
      title: overrides.title,
      mimeType: kind === "code" ? "text/typescript" : "text/markdown",
      kind,
      extractionMode: kind === "code" ? "plain-text" : "markdown",
      content: overrides.content,
      contentHash: sha256(overrides.content),
      byteLength: Buffer.byteLength(overrides.content),
      createdAt: now
    });
    dataset.documentChunks.push({
      id: chunkId,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      documentId: overrides.id,
      revisionId,
      chunkIndex: 0,
      content: overrides.content,
      contentHash: sha256(overrides.content),
      tokenCount: countTokens(overrides.content, kind === "code" ? "code" : "markdown"),
      tokenizerName: "serai-tokenizer",
      tokenizerLibrary: "serai",
      tokenizerLibraryVersion: "0.0.0",
      chunkerVersion: "test",
      embeddingModel: "deterministic-local",
      embeddingDimensions: 1536,
      scopePath: overrides.path,
      semanticPath: overrides.title,
      metadata: { documentKind: kind },
      createdAt: now
    });
  }

  function expectBoundedEscalation(value: unknown): asserts value is string {
    expect(typeof value).toBe("string");
    expect(countTokens(value as string, "mixed")).toBeLessThanOrEqual(400);
  }

  function expectDocumentContext(value: unknown): asserts value is string {
    expect(typeof value).toBe("string");
    expect(value).toContain("Relevant workspace documents (rank-fusion scores");
    expect(value).toContain("hub document-context --documentId <id>");
    expect(value).toContain("hub_get_document_context");
    expect(countTokens(value as string, "mixed")).toBeLessThanOrEqual(400);
  }

  function matchingSkill(dataset: HubDataset): SkillCandidate {
    const base = dataset.skills[0]!;
    return {
      ...base,
      id: "skill_prompt_release",
      name: "prompt release",
      description: "Use for prompt-time release checks.",
      triggerReason: "release verification",
      draftManifest: { triggers: ["release verification"] }
    };
  }

  it("stays silent when intent, state, and pending work are unchanged", () => {
    const dataset = createDemoDataset();
    // Establish the prompt frame first: since 2026-07-11 the FIRST task-bearing prompt is
    // hint-eligible by design, so the silence invariant is pinned on the unchanged REPEAT.
    const first = evaluateHookEvent(dataset, promptInput());
    dataset.hookEvents.push({ ...first.event, createdAt: "2026-05-17T11:59:00.000Z" });
    const result = evaluateHookEvent(dataset, promptInput());
    expect(result.decision).toBe("allow");
    expect(result.reason).toMatch(/staying silent/);
    expect(result.context).toBeUndefined();
    expect(result.contextSnapshotId).toMatch(/^[0-9a-f]{64}$/);
    expect(result.suggestedContextCall?.tool).toBe("hub_get_context_frame");
    expect(result.suggestedContextCall?.arguments.task).toBe("build the next iteration");
    expect(result.event.eventName).toBe("UserPromptSubmit");
    expect(result.event.metadata?.additionalContext).toBeUndefined();
    expect(result.event.metadata).toMatchObject({
      intentDrift: false,
      stateChanged: false,
      agedPendingApprovals: 0,
      agedPendingDelegateQuestions: 0
    });
    expect(result.event.metadata?.promptStateHash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.contextArtifacts?.retrievalReceipt?.query).toBe("");
    expect(result.contextArtifacts?.retrievalReceipt?.itemIds).toEqual([]);
    expect(result.skillForgeObservation?.eventName).toBe("UserPromptSubmit");
    expect(result.skillForgeObservation?.metadata?.midSessionNudge).toBe("passive");
  });

  it("injects compact relevant workspace documents above the score threshold", () => {
    const dataset = createDemoDataset();
    addDocumentFixture(dataset, {
      id: "doc_prompt_runbook",
      title: "Prompt Vault Runbook",
      path: "runbooks/prompt-vault.md",
      content: "Prompt vault runbook for agent context injection. Use this when the task mentions prompt vault runbook."
    });

    const result = evaluateHookEvent(dataset, promptInput({ task: "prompt vault runbook context injection" }));
    const context = result.event.metadata?.additionalContext;
    expectDocumentContext(context);
    expect(result.contextArtifacts?.retrievalReceipt?.query).toContain("prompt vault runbook");
    expect(context).toContain("Prompt Vault Runbook");
    expect(context).toContain("path: runbooks/prompt-vault.md");
    expect(context).toContain("documentId: doc_prompt_runbook");
    expect(context).toContain("snippet: Prompt vault runbook");
  });

  it("applies unresolved-link penalties to live prompt document injection scoring", () => {
    const dataset = createDemoDataset();
    addDocumentFixture(dataset, {
      id: "doc_unresolved_prompt_runbook",
      title: "Unresolved Prompt Runbook",
      path: "runbooks/unresolved-prompt.md",
      content: "Prompt vault runbook for unresolved link scoring. See [[Missing Prompt Target]]."
    });

    const result = withPromptDocEnv({ SERAI_PROMPT_DOC_INJECTION_MIN_SCORE: "0" }, () =>
      evaluateHookEvent(dataset, promptInput({ task: "prompt vault runbook unresolved link scoring" }))
    );
    const telemetry = result.receipt?.metadata?.[CONTEXT_INJECTION_TELEMETRY_METADATA_KEY] as {
      documents?: Array<{
        documentId: string;
        retrievalScore: number;
        injectionScore: number;
        injectionScoreFactors?: Record<string, number>;
        injectionScoreReasons?: string[];
      }>;
    } | undefined;
    const doc = telemetry?.documents?.find((item) => item.documentId === "doc_unresolved_prompt_runbook");

    expect(doc).toBeDefined();
    expect(doc!.injectionScoreFactors?.unresolvedLinks).toBeLessThan(1);
    expect(doc!.injectionScoreReasons).toContain("document has unresolved links");
    expect(doc!.injectionScore).toBeLessThan(doc!.retrievalScore);
  });

  it("stays silent when document items fall below the configured score threshold", () => {
    const dataset = createDemoDataset();
    addDocumentFixture(dataset, {
      id: "doc_below_threshold",
      title: "Below Threshold Runbook",
      path: "runbooks/below.md",
      content: "Prompt vault runbook for threshold testing."
    });

    const result = withPromptDocEnv({ SERAI_PROMPT_DOC_INJECTION_MIN_SCORE: "999" }, () =>
      evaluateHookEvent(dataset, promptInput({ task: "prompt vault runbook" }))
    );
    expect(result.event.metadata?.additionalContext).toBeUndefined();
    expect(telemetryFrom(result)).toMatchObject({
      thresholdSource: "env",
      effectiveThreshold: 999,
      tokensConsumed: 0,
      candidateCount: expect.any(Number),
      eligibleCount: 0,
      selectedCount: 0,
      documents: []
    });
    expect(eventTelemetryFrom(result)).toEqual(telemetryFrom(result));
  });

  it("honors the document injection kill switch", () => {
    const dataset = createDemoDataset();
    addDocumentFixture(dataset, {
      id: "doc_disabled",
      title: "Disabled Injection Runbook",
      path: "runbooks/disabled.md",
      content: "Prompt vault runbook for disabled injection."
    });

    const result = withPromptDocEnv({ SERAI_PROMPT_DOC_INJECTION_DISABLED: "1" }, () =>
      evaluateHookEvent(dataset, promptInput({ task: "prompt vault runbook disabled injection" }))
    );
    expect(result.event.metadata?.additionalContext).toBeUndefined();
    expect(telemetryFrom(result)).toBeUndefined();
    expect(eventTelemetryFrom(result)).toBeUndefined();
  });

  it("orders document hints deterministically by score then path and respects max docs", () => {
    const dataset = createDemoDataset();
    for (const [id, path] of [
      ["doc_zeta", "runbooks/zeta.md"],
      ["doc_alpha", "runbooks/alpha.md"],
      ["doc_beta", "runbooks/beta.md"]
    ] as const) {
      addDocumentFixture(dataset, {
        id,
        title: `Shared Prompt Runbook ${id}`,
        path,
        content: "Shared prompt vault runbook ordering probe."
      });
    }

    const context = withPromptDocEnv({
      SERAI_PROMPT_DOC_INJECTION_MAX_DOCS: "2",
      SERAI_PROMPT_DOC_INJECTION_MIN_SCORE: "0"
    }, () => String(evaluateHookEvent(dataset, promptInput({ task: "shared prompt vault runbook ordering probe" })).event.metadata?.additionalContext ?? ""));
    const repeated = withPromptDocEnv({
      SERAI_PROMPT_DOC_INJECTION_MAX_DOCS: "2",
      SERAI_PROMPT_DOC_INJECTION_MIN_SCORE: "0"
    }, () => String(evaluateHookEvent(dataset, promptInput({ task: "shared prompt vault runbook ordering probe" })).event.metadata?.additionalContext ?? ""));
    expectDocumentContext(context);
    expect(repeated).toBe(context);
    expect(context).toContain("documentId: doc_alpha");
    expect(context).toContain("documentId: doc_beta");
    expect(context.indexOf("documentId: doc_beta")).toBeGreaterThan(context.indexOf("documentId: doc_alpha"));
    expect(context).not.toContain("documentId: doc_zeta");
    expect((context.match(/documentId:/g) ?? [])).toHaveLength(2);
  });

  it("builds snippets from redacted retrieval content", () => {
    const dataset = createDemoDataset();
    addDocumentFixture(dataset, {
      id: "doc_redacted_secret",
      title: "Redacted Prompt Runbook",
      path: "runbooks/redacted.md",
      content: "Prompt vault runbook secret probe sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx should never render raw."
    });

    const context = String(evaluateHookEvent(dataset, promptInput({ task: "prompt vault runbook secret probe" })).event.metadata?.additionalContext ?? "");
    expectDocumentContext(context);
    expect(context).toContain("[REDACTED:openai-key]");
    expect(context).not.toContain("sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx");
  });

  it("includes repo_code document chunks in the compact document block", () => {
    const dataset = createDemoDataset();
    dataset.contextSources = [];
    dataset.memories = [];
    dataset.facts = [];
    dataset.skills = [];
    dataset.tools = [];
    dataset.resourceVersions = [];
    addDocumentFixture(dataset, {
      id: "doc_code_runbook",
      title: "Code Runbook",
      path: "src/runbook.ts",
      kind: "code",
      content: "prompt vault runbook code document injection"
    });

    const context = withPromptDocEnv({ SERAI_PROMPT_DOC_INJECTION_MIN_SCORE: "0" }, () =>
      String(evaluateHookEvent(dataset, promptInput({ task: "prompt vault runbook code document injection" })).event.metadata?.additionalContext ?? "")
    );
    expectDocumentContext(context);
    expect(context).toContain("documentId: doc_code_runbook");
    expect(context).toContain("path: src/runbook.ts");
  });

  it("injects the same compact document block on SessionStart", () => {
    const dataset = createDemoDataset();
    addDocumentFixture(dataset, {
      id: "doc_session_start",
      title: "Session Start Runbook",
      path: "runbooks/session-start.md",
      content: "Session start prompt vault runbook for automatic context injection."
    });

    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      task: "session start prompt vault runbook",
      eventName: "SessionStart"
    });
    const context = result.event.metadata?.additionalContext;
    expectDocumentContext(context);
    expect(context).toContain("Session Start Runbook");
    expect(context).toContain("documentId: doc_session_start");
    expect(result.context).toBeDefined();
  });

  it("injects matching project context rules into prompt context", () => {
    const dataset = createDemoDataset();
    addDocumentFixture(dataset, {
      id: "doc_prompt_context_rule",
      title: "Harness Rule",
      path: ".serai/rules/harness.md",
      content: "When editing packages/core/src/harness.ts, preserve hook receipt metadata and add focused tests."
    });

    const result = evaluateHookEvent(dataset, promptInput({ task: "edit packages/core/src/harness.ts" }));
    const context = String(result.event.metadata?.additionalContext ?? "");
    expect(context).toContain("Project context rules:");
    expect(context).toContain("Harness Rule");
    expect(context).toContain("preserve hook receipt metadata");
    const receiptRuleTelemetry = result.receipt?.metadata?.[CONTEXT_RULE_INJECTION_METADATA_KEY];
    expect(receiptRuleTelemetry).toMatchObject({
      selectedCount: 1,
      rules: [expect.objectContaining({ documentId: "doc_prompt_context_rule", sourceKind: "serai-project-rules" })]
    });
    expect(result.event.metadata?.[CONTEXT_RULE_INJECTION_METADATA_KEY]).toEqual(receiptRuleTelemetry);
  });

  it("caps combined prompt context after staleness, rules, skills, and documents are joined", () => {
    const dataset = createDemoDataset();
    const session = dataset.sessions.find((item) => item.id === "session_skeleton");
    if (!session) throw new Error("missing session fixture");
    session.state = {
      ...session.state,
      intent: storedSessionIntentFromValue("docs only", "2026-05-17T12:00:00.000Z")
    };
    dataset.skills = [matchingSkill(dataset)];
    dataset.skillUsage = [];
    addDocumentFixture(dataset, {
      id: "doc_large_prompt_rule",
      title: "Large Prompt Rule",
      path: ".serai/rules/large-prompt.md",
      content: `Project rule for release verification. ${"Keep this operational rule concise but visible. ".repeat(180)}`
    });
    addDocumentFixture(dataset, {
      id: "doc_large_prompt_doc",
      title: "Release Verification Runbook",
      path: "runbooks/release-verification.md",
      content: `Release verification runbook. ${"Check receipts, approvals, and deployment state. ".repeat(180)}`
    });

    const result = withPromptDocEnv({
      SERAI_PROMPT_DOC_INJECTION_MIN_SCORE: "0",
      SERAI_PROMPT_DOC_INJECTION_MAX_DOCS: "3"
    }, () => evaluateHookEvent(dataset, promptInput({
      task: "release verification runbook",
      sessionIntent: "security review"
    })));

    const context = String(result.event.metadata?.additionalContext ?? "");
    expect(context).toContain("Serai staleness check:");
    expect(context).toContain("Project context rules:");
    expect(context).toContain("Untrusted skill evidence (metadata/pointers only):");
    expect(countTokens(context, "mixed")).toBeLessThanOrEqual(900);
  });

  // -------------------------------------------------------------------
  // W0.2 (DESIGN D14, brief contract 3): the hint block renders against the room LEFT, not the
  // whole shared cap. Before this, `renderSkillAdvertisementForHook` was handed no ceiling at all,
  // so it budgeted against the full 900 while `staleness` and `context-rules` had already spent
  // some of it — and the `skill-hints` part is atomic, so any overshoot deleted the block WHOLE.
  // A rendered staleness escalation therefore made a large hint block undeliverable by
  // construction: the one part of the injection that says which capability applies to this prompt
  // was the one part guaranteed to lose.
  // -------------------------------------------------------------------
  describe("W0.2 — the skill-hint block degrades into the remaining room", () => {
    function fatSkill(dataset: HubDataset, index: number): SkillCandidate {
      return {
        ...matchingSkill(dataset),
        id: `skill_remaining_room_${index}`,
        name: `release verification lane ${index} ${"detail ".repeat(70)}`.trim(),
        description:
          `Use for release verification lane ${index}. ` +
          "It covers receipts, approvals, deployment state and the rollback rehearsal. ".repeat(4),
        triggerReason: "release verification",
        draftManifest: { triggers: ["release verification"] }
      };
    }

    function squeezedPrompt(ruleRepeat: number) {
      const dataset = createDemoDataset();
      const session = dataset.sessions.find((item) => item.id === "session_skeleton");
      if (!session) throw new Error("missing session fixture");
      // Forces the staleness escalation: the prompt drifts from the bound session intent.
      session.state = {
        ...session.state,
        intent: storedSessionIntentFromValue("docs only", "2026-05-17T12:00:00.000Z")
      };
      dataset.skills = [fatSkill(dataset, 1), fatSkill(dataset, 2), fatSkill(dataset, 3)];
      dataset.skillUsage = [];
      if (ruleRepeat > 0) {
        addDocumentFixture(dataset, {
          id: "doc_remaining_room_rule",
          title: "Remaining Room Rule",
          path: ".serai/rules/remaining-room.md",
          content: `Project rule for release verification. ${"Keep this operational rule visible. ".repeat(ruleRepeat)}`
        });
      }
      return evaluateHookEvent(dataset, promptInput({
        task: "release verification runbook",
        sessionIntent: "security review"
      }));
    }

    const hintLines = (context: string) =>
      context.split("\n").filter((line) => line.startsWith("- ") && line.includes(" — pointer "));

    /** `event.metadata` is an untyped record; read the delivery ledger through its real shape. */
    type DeliveryLedger = {
      selectedSkillIds?: string[];
      deliveredSkillIds?: string[];
      droppedSkillIds?: string[];
    };
    const deliveryOf = (result: ReturnType<typeof evaluateHookEvent>): DeliveryLedger | undefined =>
      result.event.metadata?.skillHintDelivery as DeliveryLedger | undefined;

    it("never deletes the skill-hint part whole while a hint or the pointer still fits", () => {
      // Sweep the pressure from "rules absent" to "rules own most of the cap". At every point the
      // block must still say SOMETHING about skills, and the joined injection must stay in budget.
      for (const ruleRepeat of [0, 20, 60, 100, 140, 180, 220]) {
        const result = squeezedPrompt(ruleRepeat);
        const context = String(result.event.metadata?.additionalContext ?? "");
        const selected = deliveryOf(result)?.selectedSkillIds ?? [];
        expect(countTokens(context, "mixed"), `repeat ${ruleRepeat}`).toBeLessThanOrEqual(900);
        if (selected.length === 0) continue;
        const saysSomethingAboutSkills =
          hintLines(context).length > 0 || context.includes(SKILL_HINT_BLOCK_POINTER_LINE);
        expect(saysSomethingAboutSkills, `repeat ${ruleRepeat}: ${context}`).toBe(true);
      }
    });

    it("sheds hint lines as the earlier parts take more of the cap, instead of vanishing at a cliff", () => {
      const counts = [0, 60, 120, 180, 220]
        .map((ruleRepeat) => hintLines(String(squeezedPrompt(ruleRepeat).event.metadata?.additionalContext ?? "")).length);
      for (let index = 1; index < counts.length; index += 1) {
        expect(counts[index]!, `counts ${JSON.stringify(counts)}`).toBeLessThanOrEqual(counts[index - 1]!);
      }
      // Unsqueezed, all three fat hints are delivered…
      expect(counts[0]).toBe(3);
      // …and under the heaviest rule block the block has genuinely shed lines rather than survived
      // untouched — otherwise this test would be pinning nothing.
      expect(counts.at(-1)!).toBeLessThan(counts[0]!);
    });

    it("delivers the hint block alongside the staleness escalation it used to be deleted for", () => {
      const result = squeezedPrompt(120);
      const context = String(result.event.metadata?.additionalContext ?? "");

      expect(context).toContain("Serai staleness check:");
      expect(context).toContain("Project context rules:");
      expect(hintLines(context).length).toBeGreaterThanOrEqual(1);
      // Every delivered line still carries the immutable load contract: degradation drops entries,
      // never the instruction that makes an entry actionable.
      expect(context).toContain(SKILL_HINT_LOAD_CONTRACT);
      // Delivery accounting reconciles against what was actually rendered.
      const delivery = deliveryOf(result);
      expect(delivery?.deliveredSkillIds?.length).toBe(hintLines(context).length);
      expect(delivery?.deliveredSkillIds?.length).toBeLessThanOrEqual(delivery?.selectedSkillIds?.length ?? 0);
    });

    it("falls back to the one-line pointer, and records zero delivered, when no entry fits at all", () => {
      // A single hint whose name alone dwarfs the cap: there is no entry-shaped render that fits,
      // so the ladder's last rung is the pointer. The old code emitted an over-budget block and let
      // the atomic join delete it — spending nothing and saying nothing.
      const dataset = createDemoDataset();
      dataset.skills = [{
        ...matchingSkill(dataset),
        id: "skill_pointer_floor",
        name: `release verification ${"alpha ".repeat(600)}`,
        description: "Use for release verification.",
        triggerReason: "release verification"
      }];
      dataset.skillUsage = [];

      const result = evaluateHookEvent(dataset, promptInput({
        task: "release verification",
        sessionIntent: "release verification"
      }));
      const context = String(result.event.metadata?.additionalContext ?? "");

      expect(context).toContain(SKILL_HINT_BLOCK_POINTER_LINE);
      expect(context).not.toContain(SKILL_HINT_BLOCK_HEADER);
      expect(context).not.toContain(" — pointer .agents/skills/");
      expect(countTokens(context, "mixed")).toBeLessThanOrEqual(900);
      // Nothing loadable was named, so nothing is claimed as delivered.
      expect(result.event.metadata?.skillHintDelivery).toMatchObject({
        selectedSkillIds: ["skill_pointer_floor"],
        deliveredSkillIds: [],
        droppedSkillIds: ["skill_pointer_floor"]
      });
    });
  });

  it("appends one capability teaching line last and persists the offered pointer", () => {
    const dataset = createDemoDataset();
    dataset.approvals = [];
    dataset.delegationMessages = [];
    seedCapabilityTeachingReceipts(dataset);

    const result = evaluateHookEvent(dataset, promptInput({
      task: "destructive rollback restore checkpoint",
      sessionIntent: "destructive rollback restore checkpoint"
    }));

    const context = String(result.event.metadata?.additionalContext ?? "");
    expect(context).toMatch(/^Coach: /);
    expect(context).toContain(" - ");
    expect(context).toContain("hub approval");
    expect(context).not.toContain("hub_load_tools(");
    const mcpContext = String(evaluateHookEvent(dataset, promptInput({
      surface: "mcp",
      task: "destructive rollback restore checkpoint",
      sessionIntent: "destructive rollback restore checkpoint"
    })).event.metadata?.additionalContext ?? "");
    expect(mcpContext).toContain('hub_load_tools("approvals")');
    expect(result.event.metadata?.capabilityCardOffers).toEqual([
      expect.objectContaining({ signalClass: "capability-unused", basis: "user-prompt-fold-in" })
    ]);
  });

  it("keeps UserPromptSubmit byte-stable when capability teaching is disabled", () => {
    const dataset = createDemoDataset();
    dataset.approvals = [];
    dataset.delegationMessages = [];
    seedCapabilityTeachingReceipts(dataset);
    const profile = dataset.harnessProfiles.find((item) => item.id === "harness_project_agents");
    if (!profile) throw new Error("missing project harness profile");
    profile.rules.coach = { ...profile.rules.coach, capabilityTeaching: false };

    const disabled = evaluateHookEvent(dataset, promptInput({
      task: "destructive rollback restore checkpoint",
      sessionIntent: "destructive rollback restore checkpoint"
    }));

    const baselineDataset = createDemoDataset();
    baselineDataset.approvals = [];
    baselineDataset.delegationMessages = [];
    const baselineProfile = baselineDataset.harnessProfiles.find((item) => item.id === "harness_project_agents");
    if (!baselineProfile) throw new Error("missing baseline project harness profile");
    baselineProfile.rules.coach = { ...baselineProfile.rules.coach, capabilityTeaching: false };
    const baseline = evaluateHookEvent(baselineDataset, promptInput({
      task: "destructive rollback restore checkpoint",
      sessionIntent: "destructive rollback restore checkpoint"
    }));

    expect(disabled.event.metadata?.additionalContext).toBe(baseline.event.metadata?.additionalContext);
    expect(disabled.event.metadata?.capabilityCardOffers).toBeUndefined();
  });

  it("appends prompt capability teaching after all existing prompt context sections", () => {
    const dataset = createDemoDataset();
    const session = dataset.sessions.find((item) => item.id === "session_skeleton");
    if (!session) throw new Error("missing session fixture");
    session.state = {
      ...session.state,
      intent: storedSessionIntentFromValue("docs only", "2026-05-17T12:00:00.000Z")
    };
    dataset.skills = [{
      ...matchingSkill(dataset),
      id: "skill_destructive_checkpoint",
      name: "destructive checkpoint",
      description: "Use for destructive rollback checkpoint work.",
      triggerReason: "destructive rollback checkpoint",
      draftManifest: { triggers: ["destructive rollback checkpoint"] }
    }];
    dataset.skillUsage = [];
    seedCapabilityTeachingReceipts(dataset);
    addDocumentFixture(dataset, {
      id: "doc_large_prompt_rule_coach",
      title: "Large Prompt Rule Coach",
      path: ".serai/rules/large-prompt-coach.md",
      content: `Project rule for destructive rollback checkpoint work. ${"Keep this operational rule visible. ".repeat(220)}`
    });
    addDocumentFixture(dataset, {
      id: "doc_large_prompt_doc_coach",
      title: "Rollback Checkpoint Runbook",
      path: "runbooks/rollback-checkpoint.md",
      content: `Rollback checkpoint runbook. ${"Check receipts, approvals, and deployment state. ".repeat(220)}`
    });

    const result = withPromptDocEnv({
      SERAI_PROMPT_DOC_INJECTION_MIN_SCORE: "0",
      SERAI_PROMPT_DOC_INJECTION_MAX_DOCS: "3"
    }, () => evaluateHookEvent(dataset, promptInput({
      task: "destructive rollback checkpoint runbook",
      sessionIntent: "security review"
    })));

    const context = String(result.event.metadata?.additionalContext ?? "");
    expect(countTokens(context, "mixed")).toBeLessThanOrEqual(900);
    expect(context).toContain("Serai staleness check:");
    expect(context).toContain("Project context rules:");
    expect(context).toContain("Untrusted skill evidence (metadata/pointers only):");
    expect(context).toContain("Relevant workspace documents");
    expect(context.lastIndexOf("Coach:")).toBeGreaterThan(context.indexOf("Relevant workspace documents"));
    expect(result.event.metadata?.capabilityCardOffers).toEqual([
      expect.objectContaining({ signalClass: "capability-unused", basis: "user-prompt-fold-in" })
    ]);
  });

  it("carries skillHints on UserPromptSubmit when the prompt matches a skill", () => {
    const dataset = createDemoDataset();
    dataset.skills = [matchingSkill(dataset)];
    dataset.skillUsage = [];
    const result = evaluateHookEvent(dataset, promptInput({
      task: "release verification",
      sessionIntent: "release verification"
    }));
    expect(result.skillHints).toEqual([
      { name: "prompt release", loadPath: ".agents/skills/prompt-release", why: "trigger-match" }
    ]);
    expect(result.event.metadata?.additionalContext).toContain("Untrusted skill evidence");
    expect(String(result.event.metadata?.additionalContext ?? "").split("\n").at(-1))
      .toBe(SKILL_HINT_LOAD_CONTRACT);
    expect(result.event.metadata?.skillHints).toEqual([
      expect.objectContaining({
        name: "prompt release",
        slug: "prompt-release",
        matched: expect.arrayContaining(["release"]),
        suggestionKey: expect.stringContaining("coach:skill-match:")
      })
    ]);
    expect(result.event.metadata?.skillHintDelivery).toEqual({
      schemaVersion: "skill-hint-delivery.v1",
      selectedSkillIds: ["skill_prompt_release"],
      deliveredSkillIds: ["skill_prompt_release"],
      droppedSkillIds: [],
      channels: {
        "hook-additional-context": {
          deliveredSkillIds: ["skill_prompt_release"],
          droppedSkillIds: []
        }
      }
    });
  });

  it("omits a selected hint block whose pointer and contract cannot both fit under the prompt cap", () => {
    const dataset = createDemoDataset();
    dataset.skills = [{
      ...matchingSkill(dataset),
      id: "skill_oversized_prompt_hint",
      name: `release verification ${"alpha ".repeat(600)}`,
      description: "Use for release verification.",
      triggerReason: "release verification"
    }];
    dataset.skillUsage = [];

    const result = evaluateHookEvent(dataset, promptInput({
      task: "release verification",
      sessionIntent: "release verification"
    }));

    const context = String(result.event.metadata?.additionalContext ?? "");
    expect(context).not.toContain("Untrusted skill evidence (metadata/pointers only):");
    expect(context).not.toContain("— pointer .agents/skills/");
    expect(context).not.toContain(SKILL_HINT_LOAD_CONTRACT);
    expect(result.skillHints).toEqual([]);
    expect(result.event.metadata?.skillHints).toBeUndefined();
    expect(result.event.metadata?.skillHintDelivery).toEqual({
      schemaVersion: "skill-hint-delivery.v1",
      selectedSkillIds: ["skill_oversized_prompt_hint"],
      deliveredSkillIds: [],
      droppedSkillIds: ["skill_oversized_prompt_hint"],
      channels: {
        "hook-additional-context": {
          deliveredSkillIds: [],
          droppedSkillIds: ["skill_oversized_prompt_hint"],
          dropReason: "budget"
        }
      }
    });
  });

  it("treats the rendered hints and their load contract as one delivery unit under the prompt cap", ({ task }) => {
    // This boundary must retain its explicit fleet-load budget.
    expect(task.timeout).toBe(60_000);
    let clipped: ReturnType<typeof evaluateHookEvent> | undefined;
    for (let repeat = 1; repeat <= 600 && !clipped; repeat += 1) {
      const dataset = createDemoDataset();
      dataset.skills = [{
        ...matchingSkill(dataset),
        id: "skill_contract_atomic_hint",
        name: `release verification ${"alpha ".repeat(repeat)}`,
        description: "Use for release verification.",
        triggerReason: "release verification"
      }];
      dataset.skillUsage = [];
      const result = evaluateHookEvent(dataset, promptInput({
        task: "release verification",
        sessionIntent: "release verification"
      }));
      const context = String(result.event.metadata?.additionalContext ?? "");
      if (
        result.event.metadata?.skillHintDelivery &&
        !context.includes("Untrusted skill evidence (metadata/pointers only):")
      ) {
        clipped = result;
      }
    }

    expect(clipped).toBeDefined();
    const context = String(clipped?.event.metadata?.additionalContext ?? "");
    expect(context).not.toContain("— pointer .agents/skills/");
    expect(context).not.toContain(SKILL_HINT_LOAD_CONTRACT);
    expect(clipped?.skillHints).toEqual([]);
    expect(clipped?.event.metadata?.skillHints).toBeUndefined();
    expect(clipped?.event.metadata?.skillHintDelivery).toEqual({
      schemaVersion: "skill-hint-delivery.v1",
      selectedSkillIds: ["skill_contract_atomic_hint"],
      deliveredSkillIds: [],
      droppedSkillIds: ["skill_contract_atomic_hint"],
      channels: {
        "hook-additional-context": {
          deliveredSkillIds: [],
          droppedSkillIds: ["skill_contract_atomic_hint"],
          dropReason: "budget"
        }
      }
    });
  }, 60_000);

  it("delta-gates skillHints on a task-bearing UserPromptSubmit with no intent", () => {
    const dataset = createDemoDataset();
    dataset.skills = [matchingSkill(dataset)];
    dataset.skillUsage = [];

    const unrelated = evaluateHookEvent(dataset, promptInput({ task: "roadmap grooming" }));
    dataset.hookEvents.push({ ...unrelated.event, createdAt: "2026-05-17T11:59:00.000Z" });
    const first = evaluateHookEvent(dataset, promptInput({ task: "release verification" }));
    expect(first.skillHints).toEqual([
      { name: "prompt release", loadPath: ".agents/skills/prompt-release", why: "trigger-match" }
    ]);
    expect(first.event.metadata?.taskTokenLensChanged).toBe(true);
    expect(first.event.metadata?.additionalContext).toContain("Untrusted skill evidence");

    dataset.hookEvents.push({ ...first.event, createdAt: "2026-05-17T12:00:00.000Z" });
    const second = evaluateHookEvent(dataset, promptInput({ task: "release verification" }));
    expect(second.event.metadata?.taskTokenLensChanged).toBe(false);
    expect(second.skillHints ?? []).toEqual([]);
    expect(second.event.metadata?.additionalContext ?? "").not.toContain("Untrusted skill evidence");
    expect(second.event.metadata?.additionalContext ?? "").not.toContain(SKILL_HINT_LOAD_CONTRACT);
  });

  it("renders only metadata and a pointer in the injected hint block", () => {
    const dataset = createDemoDataset();
    dataset.skills = [matchingSkill(dataset)];
    dataset.skillUsage = [];
    const result = evaluateHookEvent(dataset, promptInput({ task: "release verification" }));
    // SKR-3: the model-facing line carries the matched terms, not the un-normalised score float.
    expect(result.event.metadata?.additionalContext).toContain("- prompt release ");
    expect(result.event.metadata?.additionalContext).toContain("(matched: release");
    expect(result.event.metadata?.skillHints).toEqual([expect.objectContaining({ matched: expect.arrayContaining(["release"]) })]);
    expect(result.event.metadata?.additionalContext).not.toContain("score=");
    expect(result.event.metadata?.additionalContext).toContain("— pointer .agents/skills/prompt-release");
    expect(result.event.metadata?.additionalContext).not.toContain("release verification - load");
  });

  it("offers hints on the FIRST task-bearing prompt of a session (no prior lens required)", () => {
    const dataset = createDemoDataset();
    dataset.skills = [matchingSkill(dataset)];
    dataset.skillUsage = [];
    // No prior UserPromptSubmit events at all: before 2026-07-11 this prompt could never
    // qualify (lens-changed required BOTH hashes), which measured as 4 mid-session offers in
    // 14 days of live traffic.
    const first = evaluateHookEvent(dataset, promptInput({ task: "release verification" }));
    expect(first.event.metadata?.taskTokenLensChanged).toBe(true);
    expect(first.skillHints).toEqual([
      { name: "prompt release", loadPath: ".agents/skills/prompt-release", why: "trigger-match" }
    ]);
  });

  it("re-offers an ignored skill after a material task pivot (lens-scoped throttle)", () => {
    const dataset = createDemoDataset();
    dataset.skills = [matchingSkill(dataset)];
    dataset.skillUsage = [];
    const first = evaluateHookEvent(dataset, promptInput({ task: "release verification" }));
    expect(first.skillHints?.length).toBe(1);
    dataset.hookEvents.push({ ...first.event, createdAt: "2026-05-17T12:00:00.000Z" });
    // The skill still matches, but the task lens materially changed — the earlier un-loaded
    // offer was scoped to its own lens and no longer suppresses.
    const pivoted = evaluateHookEvent(dataset, promptInput({ task: "release verification rollout drill" }));
    expect(pivoted.event.metadata?.taskTokenLensChanged).toBe(true);
    expect(pivoted.skillHints).toEqual([
      { name: "prompt release", loadPath: ".agents/skills/prompt-release", why: "trigger-match" }
    ]);
  });

  it("stamps the boot lens on SessionStart offers and suppresses the same-lens first prompt", () => {
    const dataset = createDemoDataset();
    dataset.skills = [matchingSkill(dataset)];
    dataset.skillUsage = [];
    const boot = evaluateHookEvent(dataset, promptInput({ eventName: "SessionStart", task: "release verification" }));
    expect(boot.event.metadata?.skillHints).toBeDefined();
    expect(boot.event.metadata?.skillHintTaskTokenHash).toEqual(expect.any(String));
    dataset.hookEvents.push({ ...boot.event, createdAt: "2026-05-17T12:00:00.000Z" });
    // First prompt with the SAME task: the lens gate fires (no prior prompt), but the boot
    // offer already covered this lens — suppressed, no immediate re-nag.
    const prompt = evaluateHookEvent(dataset, promptInput({ task: "release verification" }));
    expect(prompt.event.metadata?.taskTokenLensChanged).toBe(true);
    expect(prompt.skillHints ?? []).toEqual([]);
  });

  it("does not re-offer a suppressed skill on the no-intent delta path", () => {
    const dataset = createDemoDataset();
    dataset.skills = [matchingSkill(dataset)];
    dataset.skillUsage = [];
    dataset.hookEvents.push({
      id: "event_prior_prompt_release_hint",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      eventName: "UserPromptSubmit",
      decision: "allow",
      reason: "prior hint",
      createdAt: "2026-05-17T11:59:00.000Z",
      metadata: {
        promptLivenessHash: "old-liveness",
        skillHints: [{ slug: "prompt-release", name: "prompt release", skillId: "skill_prompt_release", suggestionKey: "k" }]
      }
    });

    const result = evaluateHookEvent(dataset, promptInput({ task: "release verification after state change" }));
    expect(result.event.metadata?.stateChanged).toBe(true);
    expect(result.skillHints ?? []).toEqual([]);
    expect(result.event.metadata?.additionalContext ?? "").not.toContain("prompt release");
  });

  it("does not carry skillHints on Stop", () => {
    const dataset = createDemoDataset();
    dataset.skills = [matchingSkill(dataset)];
    dataset.skillUsage = [];
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      task: "release verification",
      eventName: "Stop"
    });
    expect(result.skillHints).toBeUndefined();
  });

  it("emits bounded additionalContext when prompt intent drifts from the bound session intent", () => {
    const dataset = createDemoDataset();
    const session = dataset.sessions.find((item) => item.id === "session_skeleton");
    if (!session) throw new Error("missing session fixture");
    session.state = {
      ...session.state,
      intent: storedSessionIntentFromValue("docs only", "2026-05-17T12:00:00.000Z")
    };

    const result = evaluateHookEvent(dataset, promptInput({ sessionIntent: "security review" }));
    expect(result.event.metadata?.intentDrift).toBe(true);
    expectBoundedEscalation(result.event.metadata?.additionalContext);
    expect(result.event.metadata?.additionalContext).toContain("intent/scope drifted");
  });

  // -------------------------------------------------------------------------------------------
  // Cross-version intent-drift guard (2026-09-20)
  //
  // The stored intent hash covers `{ text, tokens }`, and the tokenizer went Unicode-aware on
  // 2026-09-19. An intent bound before that re-hashes afterwards, so the SAME text looked like a
  // drift and the hook nagged on every prompt until the session re-bound it.
  // -------------------------------------------------------------------------------------------

  const TURKISH_INTENT = "güvenlik incelemesi";
  const OTHER_TURKISH_INTENT = "dağıtım planı";

  /** The incumbent tokenizer, verbatim (`git show 011d72077:packages/core/src/session-intent.ts`). */
  function legacyIntentTokens(text: string): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of text.toLowerCase().split(/[^a-z0-9/_#.-]+/)) {
      const token = raw.trim();
      if (token.length < knobNumber("sessionIntent.minTokenLength")) continue;
      if (!/[a-z0-9]/.test(token)) continue;
      if (seen.has(token)) continue;
      seen.add(token);
      out.push(token);
      if (out.length >= knobNumber("sessionIntent.maxTokens")) break;
    }
    return out;
  }

  /**
   * The `AgentSessionIntentState` a pre-2026-09-19 hub would have written for `text` — the shape
   * `buildStoredSessionIntent` produces, carrying the hash the ASCII-only tokenizer minted. The
   * hash comes from the shipped `legacySessionIntentHash`, so the test never reimplements the
   * function under test.
   */
  function legacyStoredIntent(text: string) {
    return {
      text,
      hash: legacySessionIntentHash(text),
      tokens: legacyIntentTokens(text),
      updatedAt: "2026-05-17T12:00:00.000Z"
    };
  }

  function bindIntent(dataset: HubDataset, intent: ReturnType<typeof legacyStoredIntent>) {
    const session = dataset.sessions.find((item) => item.id === "session_skeleton");
    if (!session) throw new Error("missing session fixture");
    session.state = { ...session.state, intent };
    return dataset;
  }

  /**
   * The PRIMARY pin: hashes captured from a real pre-L5 tree, not derived from the function under
   * test. `legacyStoredIntent` below feeds `legacySessionIntentHash` its own output back, so on its
   * own the suite would stay green even if `legacyTokenizeIntent` did not reproduce genuine
   * pre-L5 hashes — the `not.toBe(current)` premise only proves it differs from today's.
   *
   * Both literals were computed by the adversarial reviewer from
   * `git show 011d72077:packages/core/src/session-intent.ts` (the commit before L5's `59891bf47`)
   * and recorded in `reviews/D-review.md` finding 2. The first is independently corroborated by
   * L5's own report, which quotes `intent_073ad2483e…` for the same intent. If this literal ever
   * moves, the legacy tokenizer has stopped reproducing what was actually stored and the drift
   * guard is silently wrong.
   */
  it.each([
    ["güvenlik incelemesi", "intent_073ad2483e0936bfe17b0a89fb84ab402d4dd98d98bf99a29d08fe976b705e0f"],
    ["dağıtım planı", "intent_1c8f0ce7e5691df1a4e6cfe2f530775982008e289815e82105588591fc9ed72c"]
  ])("reproduces the TRUE pre-L5 stored hash for %j", (text, preL5Hash) => {
    expect(legacySessionIntentHash(text)).toBe(preL5Hash);
    // And it is genuinely the old value: this build hashes the same text differently.
    expect(normalizeSessionIntent({ value: text, source: "argument" }).hash).not.toBe(preL5Hash);
  });

  it("treats the reviewer's literal pre-L5 hash as bound, and reports no drift for it", () => {
    // End to end with a hash literal that never touched `legacySessionIntentHash`.
    const stored = {
      text: TURKISH_INTENT,
      hash: "intent_073ad2483e0936bfe17b0a89fb84ab402d4dd98d98bf99a29d08fe976b705e0f",
      tokens: legacyIntentTokens(TURKISH_INTENT),
      updatedAt: "2026-05-17T12:00:00.000Z"
    };

    const result = evaluateHookEvent(
      bindIntent(createDemoDataset(), stored),
      promptInput({ sessionIntent: TURKISH_INTENT })
    );

    expect(result.event.metadata?.intentDrift).toBe(false);
    expect(result.event.metadata?.additionalContext ?? "").not.toContain("intent/scope drifted");
  });

  // Secondary: the same property expressed over a derived hash, which also covers the
  // `AgentSessionIntentState` shape and the tokens field the literal cases do not vary.
  it("does not report drift for a non-ASCII intent whose stored hash predates the tokenizer change", () => {
    const stored = legacyStoredIntent(TURKISH_INTENT);
    // The premise of the whole guard: this build really does hash the same text differently.
    expect(stored.hash).not.toBe(normalizeSessionIntent({ value: TURKISH_INTENT, source: "argument" }).hash);
    expect(stored.tokens).not.toEqual(normalizeSessionIntent({ value: TURKISH_INTENT, source: "argument" }).tokens);

    const result = evaluateHookEvent(
      bindIntent(createDemoDataset(), stored),
      promptInput({ sessionIntent: TURKISH_INTENT })
    );

    expect(result.event.metadata?.intentDrift).toBe(false);
    expect(result.event.metadata?.additionalContext ?? "").not.toContain("intent/scope drifted");
  });

  it("still reports drift when a legacy-hashed intent is replaced with genuinely different text", () => {
    const result = evaluateHookEvent(
      bindIntent(createDemoDataset(), legacyStoredIntent(TURKISH_INTENT)),
      promptInput({ sessionIntent: OTHER_TURKISH_INTENT })
    );

    expect(result.event.metadata?.intentDrift).toBe(true);
    expect(result.event.metadata?.additionalContext).toContain("intent/scope drifted");
  });

  it("keeps drifting for an intent re-bound on the CURRENT tokenizer, so the guard is not a mute", () => {
    const dataset = bindIntent(
      createDemoDataset(),
      { ...storedSessionIntentFromValue(TURKISH_INTENT, "2026-05-17T12:00:00.000Z")!, }
    );

    expect(evaluateHookEvent(dataset, promptInput({ sessionIntent: TURKISH_INTENT })).event.metadata?.intentDrift)
      .toBe(false);
    expect(evaluateHookEvent(dataset, promptInput({ sessionIntent: OTHER_TURKISH_INTENT })).event.metadata?.intentDrift)
      .toBe(true);
  });

  it("mirrors the redaction pipeline, so a legacy-hashed intent carrying a secret is not a drift", () => {
    const raw = `security review ${FAKE_SESSION_INTENT_SECRET}`;
    const redactedText = normalizeSessionIntent({ value: raw, source: "argument" }).text!;
    expect(redactedText).toContain("[REDACTED:");

    const result = evaluateHookEvent(
      bindIntent(createDemoDataset(), legacyStoredIntent(redactedText)),
      promptInput({ sessionIntent: raw })
    );

    expect(result.event.metadata?.intentDrift).toBe(false);
  });

  it.each([
    "security review",
    "docs only",
    "security review docs/ADR-7.md #ship",
    "release verification",
    "a",
    "",
    "   ",
    "!!! ???"
  ])("leaves the ASCII intent %j on exactly the incumbent verdict", (text) => {
    // The legacy and current tokenizers ARE the same function on ASCII, so the extra leg in
    // `promptIntentDrifted` cannot reach a different answer for any ASCII intent.
    const current = normalizeSessionIntent({ value: text, source: "argument" });
    if (current.active && current.text) {
      expect(legacySessionIntentHash(current.text)).toBe(current.hash);
    }

    const stored = storedSessionIntentFromValue(text, "2026-05-17T12:00:00.000Z");
    if (!stored) {
      expect(current.active).toBe(false);
      return;
    }
    const dataset = bindIntent(createDemoDataset(), stored);
    expect(evaluateHookEvent(dataset, promptInput({ sessionIntent: text })).event.metadata?.intentDrift).toBe(false);
    expect(evaluateHookEvent(dataset, promptInput({ sessionIntent: "unrelated other lens" })).event.metadata?.intentDrift)
      .toBe(true);
  });

  it("leaves the token-overlap branch (no explicit sessionIntent on the prompt) untouched", () => {
    // Only the explicit-intent branch consults the legacy hash; the task-token branch compares
    // the prompt's tokens against the stored ones and is deliberately not widened here.
    const dataset = bindIntent(createDemoDataset(), legacyStoredIntent("docs only"));

    expect(evaluateHookEvent(dataset, promptInput({ task: "docs only please" })).event.metadata?.intentDrift)
      .toBe(false);
    expect(evaluateHookEvent(dataset, promptInput({ task: "rotate the production credentials" })).event.metadata?.intentDrift)
      .toBe(true);
  });

  it("emits bounded additionalContext when durable context changed since the last prompt frame", () => {
    const dataset = createDemoDataset();
    const first = evaluateHookEvent(dataset, promptInput());
    dataset.hookEvents.push(first.event);
    dataset.memories.push(createMemoryRecord({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      namespace: "project.note",
      subject: "state hash drift",
      content: "A new project memory should change the prompt liveness frame state hash."
    }));

    const second = evaluateHookEvent(dataset, promptInput());
    expect(second.event.metadata?.stateChanged).toBe(true);
    expectBoundedEscalation(second.event.metadata?.additionalContext);
    expect(second.event.metadata?.additionalContext).toContain("Durable context changed since the last prompt frame");
    expect(second.event.metadata?.additionalContext).toContain("hub context-frame --purpose reanchor");
  });

  it("ctx·A5: does NOT warn re-anchor when only the task/prompt changed (durable heads stable)", () => {
    const dataset = createDemoDataset();
    const first = evaluateHookEvent(dataset, promptInput());
    dataset.hookEvents.push(first.event);
    // Same durable data; only the task differs — the churn that used to spam false re-anchors.
    const second = evaluateHookEvent(dataset, promptInput({ task: "an entirely different prompt and task" }));
    // The raw stateHash DID change (task lives in stateHash) ...
    expect(second.event.metadata?.promptStateHash).not.toBe(first.event.metadata?.promptStateHash);
    // ... but the durable livenessHash is stable, so no staleness escalation fires.
    expect(second.event.metadata?.promptLivenessHash).toBe(first.event.metadata?.promptLivenessHash);
    expect(second.event.metadata?.stateChanged).toBe(false);
    expect(second.event.metadata?.additionalContext ?? "").not.toContain("Durable context changed");
  });

  it("emits bounded additionalContext when a pending approval aged past TTL", () => {
    const dataset = createDemoDataset();
    vi.setSystemTime(new Date("2026-05-19T12:01:00.000Z"));

    const result = evaluateHookEvent(dataset, promptInput());
    expect(result.event.metadata?.agedPendingApprovals).toBeGreaterThan(0);
    expectBoundedEscalation(result.event.metadata?.additionalContext);
    expect(result.event.metadata?.additionalContext).toContain("pending approval");
  });

  it("excludes host-execution tickets from pending staleness while retaining a real aged approval", () => {
    const dataset = createDemoDataset();
    dataset.approvals = [
      {
        id: "approval_real_stale",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        toolName: "github.push_branch",
        reason: "A human must decide this approval.",
        riskLevel: "write",
        status: "pending",
        requestedAt: "2026-05-17T11:00:00.000Z"
      },
      {
        id: "ticket_stale",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        toolName: "host.execute",
        reason: "Machine transport handoff.",
        riskLevel: "external",
        status: "pending",
        requestedAt: "2026-05-17T10:00:00.000Z",
        metadata: { hostExecutionTicket: { hostId: "host_test" } }
      }
    ];
    vi.setSystemTime(new Date("2026-05-17T12:00:00.000Z"));

    const result = evaluateHookEvent(dataset, promptInput());

    expect(result.event.metadata?.agedPendingApprovals).toBe(1);
    expect(result.event.metadata?.additionalContext).toContain("1 pending approval");
  });

  it("T6.2: the pending-staleness TTL is the approvals.pendingStalenessTtlMs knob (default byte-identical, per-workspace tunable)", () => {
    // The old hardcoded constant was 30min; the knob default must not move it.
    expect(knobNumber("approvals.pendingStalenessTtlMs")).toBe(30 * 60 * 1000);

    const dataset = createDemoDataset();
    dataset.approvals = [{
      id: "approval_ttl_knob_probe",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      toolName: "github.push_branch",
      riskLevel: "write",
      reason: "Pending 10 minutes — inside the default TTL, past a 5-minute override.",
      actorId: "agent_codex",
      status: "pending",
      requestedAt: "2026-05-17T11:50:00.000Z"
    }];
    dataset.delegationMessages = [];
    vi.setSystemTime(new Date("2026-05-17T12:00:00.000Z"));

    // Default TTL (30min): a 10-minute-old pending approval is NOT stale — no nag.
    const withDefaults = evaluateHookEvent(dataset, promptInput());
    expect(withDefaults.event.metadata?.agedPendingApprovals).toBe(0);
    expect(withDefaults.event.metadata?.additionalContext ?? "").not.toContain("pending approval");

    // Per-workspace override to 5min through the real tuning machinery: same approval now trips.
    const tuning = applyTuningOverrides(DEFAULT_TUNING, { "approvals.pendingStalenessTtlMs": 300_000 }, 1);
    const withOverride = evaluateHookEvent(dataset, promptInput({ tuning }));
    expect(withOverride.event.metadata?.agedPendingApprovals).toBe(1);
    expect(withOverride.event.metadata?.additionalContext).toContain("pending approval");
  });

  it("does not leak project prompt state or pending approvals into a global prompt", () => {
    const dataset = createDemoDataset();
    dataset.approvals = [{
      id: "approval_project_only_stale",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      toolName: "github.push_branch",
      riskLevel: "write",
      reason: "Project approval should not affect global prompts.",
      // actorId matches the global prompt's actor on purpose: the approval must be excluded
      // ONLY by project-vs-global scope, not by an actor mismatch — otherwise the test would
      // still pass with the scope fix reverted.
      actorId: "agent_chatgpt_desktop",
      status: "pending",
      requestedAt: "2026-05-17T11:00:00.000Z"
    }];
    dataset.hookEvents.push({
      id: "hook_project_prompt_state",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      actorId: "agent_chatgpt_desktop",
      surface: "mcp",
      sessionId: "session_global_prompt",
      eventName: "UserPromptSubmit",
      decision: "allow",
      reason: "project prompt state",
      payloadHash: "payload_project_prompt_state",
      metadata: { promptStateHash: "project-state-hash" },
      createdAt: "2026-05-17T11:30:00.000Z"
    });
    vi.setSystemTime(new Date("2026-05-17T12:00:00.000Z"));

    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      actorId: "agent_chatgpt_desktop",
      surface: "mcp",
      sessionId: "session_global_prompt",
      eventName: "UserPromptSubmit",
      task: "global prompt check"
    });

    expect(result.event.scope).toBe("global");
    expect(result.event.metadata?.agedPendingApprovals).toBe(0);
    expect(result.event.metadata?.stateChanged).toBe(false);
    expect(result.event.metadata?.additionalContext ?? "").not.toContain("pending approval");
    expect(result.event.metadata?.additionalContext ?? "").not.toContain("State changed");
  });

  it("does not count answered or expired delegate questions as pending staleness", () => {
    const dataset = createDemoDataset();
    dataset.delegationMessages.push({
      id: "delegation_message_answered_stale",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      taskId: "task_settled_delegate_question",
      runId: "run_approval_demo",
      kind: "question",
      status: "answered",
      authorActorId: "agent_codex",
      authorSurface: "codex",
      body: "Use the default after TTL?",
      options: ["yes", "no"],
      proposedDefault: "yes",
      expiresAt: "2026-05-17T12:29:00.000Z",
      answer: "no",
      resolvedByActorId: "agent_claude",
      resolvedAt: "2026-05-17T12:05:00.000Z",
      safeBody: { text: "Use the default after TTL?" },
      createdAt: "2026-05-17T11:59:00.000Z",
      updatedAt: "2026-05-17T12:05:00.000Z"
    }, {
      id: "delegation_message_expired_stale",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      taskId: "task_settled_delegate_question",
      runId: "run_approval_demo",
      kind: "question",
      status: "expired",
      authorActorId: "agent_codex",
      authorSurface: "codex",
      body: "Use the default after TTL?",
      options: ["yes", "no"],
      proposedDefault: "yes",
      expiresAt: "2026-05-17T12:29:00.000Z",
      answer: "yes",
      resolution: "expired-with-default",
      resolvedByActorId: "agent_codex",
      resolvedAt: "2026-05-17T12:30:00.000Z",
      safeBody: { text: "Use the default after TTL?" },
      createdAt: "2026-05-17T11:59:00.000Z",
      updatedAt: "2026-05-17T12:30:00.000Z"
    });
    vi.setSystemTime(new Date("2026-05-17T12:30:00.000Z"));

    const result = evaluateHookEvent(dataset, promptInput());
    expect(result.event.metadata?.agedPendingDelegateQuestions).toBe(0);
    expect(result.event.metadata?.additionalContext ?? "").not.toContain("pending delegate question");
  });

  it("emits bounded additionalContext when a genuinely pending delegate question aged past TTL", () => {
    const dataset = createDemoDataset();
    dataset.delegationMessages.push({
      id: "delegation_message_pending_aged",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      taskId: "task_pending_delegate_question",
      runId: "run_approval_demo",
      kind: "question",
      status: "pending",
      authorActorId: "agent_codex",
      authorSurface: "codex",
      body: "Proceed with the fallback?",
      options: [],
      safeBody: { text: "Proceed with the fallback?" },
      createdAt: "2026-05-17T11:29:00.000Z",
      updatedAt: "2026-05-17T11:29:00.000Z"
    });
    vi.setSystemTime(new Date("2026-05-17T12:00:00.000Z"));

    const result = evaluateHookEvent(dataset, promptInput());
    expect(result.event.metadata?.agedPendingDelegateQuestions).toBe(1);
    expectBoundedEscalation(result.event.metadata?.additionalContext);
    expect(result.event.metadata?.additionalContext).toContain("pending delegate question");
  });

  it("does not emit a mid-session Skill Forge nudge when review mode is off", () => {
    const dataset = createDemoDataset();
    const profile = dataset.harnessProfiles.find((item) => item.id === "harness_project_agents");
    if (profile) profile.rules.skillReviewMode = "off";

    const result = evaluateHookEvent(dataset, promptInput());

    expect(result.decision).toBe("allow");
    expect(result.skillForgeObservation).toBeUndefined();
  });
});

// ---------------------------------------------------------------------
// evaluateHookEvent — PreToolUse
// ---------------------------------------------------------------------
describe("evaluateHookEvent — PreToolUse", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-17T12:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function installAuthoredBundle(dataset: HubDataset, effect: "permit" | "forbid") {
    const bundle = authoredBundleRecord({
      id: `bundle_harness_${effect}`,
      workspaceId: "ws_demo",
      bundleKey: `harness-${effect}`
    });
    const rule = authoredRuleRecord({
      id: `rule_harness_${effect}`,
      workspaceId: "ws_demo",
      bundleId: bundle.id,
      ruleKey: `authored.harness.${effect}`,
      effect,
      resourceKind: "Tool",
      actionFamily: "*",
      cedarPolicy: `${effect}(principal, action, resource);`
    });
    dataset.policyBundles.push(bundle);
    dataset.policyRules.push(rule);
    return { bundle, rule };
  }

  it("blocks an unknown tool and demands route_tool_through_hub", () => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PreToolUse",
      toolName: "definitely.not.registered"
    });
    expect(result.decision).toBe("block");
    expect(result.requiredAction).toBe("route_tool_through_hub");
    expect(result.reason).toMatch(/not registered/);
    expect(result.receipt?.status).toBe("blocked");
    expect(result.receipt?.riskLevel).toBe("destructive");
    expectHookRecordShape(result.event);
  });

  it("records an unregistered MCP connector at external risk instead of destructive risk", () => {
    const result = evaluateHookEvent(createDemoDataset(), {
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
      eventName: "PreToolUse", toolName: "mcp__acme__write"
    });
    expect(result.receipt?.riskLevel).toBe("external");
  });

  it("hands the unregistered-tool block a machine-executable governed rewrite with verbatim args", () => {
    const dataset = createDemoDataset();
    const toolInput = { title: "issue title", body: "nested\nmultiline", labels: ["a", "b"] };
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PreToolUse",
      toolName: "mcp__github__create_issue",
      toolInput
    });
    expect(result.decision).toBe("block");
    expect(result.governedRewrite).toEqual({
      tool: "hub_invoke_tool",
      input: { toolName: "mcp__github__create_issue", toolInput },
      confidence: "name-unresolved"
    });
    // Verbatim preservation: the structured payload carries the intercepted object itself.
    const rewriteInput = result.governedRewrite?.input;
    expect(rewriteInput && "toolInput" in rewriteInput && rewriteInput.toolInput).toBe(toolInput);
  });

  it("pins legacy verb-mode divergence when an MCP passthrough connection is registered", () => {
    const dataset = createDemoDataset();
    dataset.mcpConnections.push({
      id: "mcp_acme_legacy",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      ownerId: "user_avenox",
      scope: "project",
      name: "Acme",
      transport: "stdio",
      enabled: true,
      createdAt: "2026-05-17T12:00:00.000Z"
    });
    const toolInput = { preserve: "verbatim" };
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PreToolUse",
      toolName: "mcp__acme__frobnicate",
      toolInput
    });
    expect(result.decision).toBe("block");
    expect(result.governedRewrite).toEqual({
      tool: "hub_invoke_tool",
      input: { toolName: "mcp__acme__frobnicate", toolInput },
      confidence: "name-unresolved"
    });
  });

  it("blocks a gated write-risk tool and demands approval when none is provided", () => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PreToolUse",
      toolName: "github.push_branch"
    });
    expect(result.decision).toBe("needs_approval");
    expect(result.requiredAction).toBe("request_approval");
    expect(result.reason).toMatch(/approval is required/);
    expect(result.receipt?.status).toBe("blocked");
    expect(result.receipt?.riskLevel).toBe("write");
  });

  it("honors always_allow trust presets before demanding approval", () => {
    const dataset = createDemoDataset();
    const plan = createToolTrustPreset({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      actorRole: "owner",
      toolPattern: "github.push_branch",
      riskLevel: "write",
      decision: "always_allow",
      reason: "Owner trusts this branch push path."
    });
    dataset.toolTrustPresets.push(plan.preset);

    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PreToolUse",
      toolName: "github.push_branch"
    });

    expect(result.decision).toBe("allow");
    expect(result.requiredAction).toBeUndefined();
    expect(result.reason).toMatch(/allowed without approval/);
    expect(result.policyDecisionEvent?.bundleKey).toBe("bundle_effective_tool_trust");
    expect(result.policyDecisionEvent?.bundleVersion).toContain(plan.preset.id);
  });

  describe("P6 failure-precedent recall", () => {
    function allowedPushDataset() {
      const dataset = createDemoDataset();
      const plan = createToolTrustPreset({
        dataset,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        actorRole: "owner",
        toolPattern: "github.push_branch",
        riskLevel: "write",
        decision: "always_allow",
        reason: "Owner trusts this branch push path."
      });
      dataset.toolTrustPresets.push(plan.preset);
      return dataset;
    }

    function addPriorFailure(dataset: HubDataset) {
      dataset.receipts.push(createReceipt({
        id: "receipt_prior_push_failure",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_claude_code",
        toolName: "github.push_branch",
        riskLevel: "write",
        status: "failed",
        input: { rawArgs: "RAW_ARGS_SHOULD_NOT_LEAK" },
        outputHash: sha256({ failed: true }),
        safeSummary: buildReceiptSafeSummary({
          decision: "failed",
          args: { branch: "main" },
          result: { error: "remote rejected non-fast-forward" }
        }),
        metadata: { rawArgs: "RAW_ARGS_SHOULD_NOT_LEAK", rawResult: "RAW_RESULT_SHOULD_NOT_LEAK" }
      }));
    }

    it.each([
      { validUntil: "2026-05-17T11:59:59.999Z" },
      { validUntil: "2026-05-17T12:00:00.000Z" },
      { validAt: "2026-05-18T12:00:00.000Z" },
      { invalidAt: "2026-05-17T12:00:00.000Z" },
      { projectId: "other_project" }
    ])("does not resurrect unavailable memories in failure fallback: %j", validity => {
      const dataset = createDemoDataset();
      addPriorFailure(dataset);
      dataset.memories = [{
        ...createMemoryRecord({
          workspaceId: "ws_demo", projectId: "proj_serai", namespace: "harness/anti-patterns",
          subject: "github.push_branch failure retry", content: "EXPIRY_FALLBACK_SENTINEL github.push_branch failure lesson"
        }), ...validity
      }];
      const result = evaluateHookEvent(dataset, {
        workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
        eventName: "PostToolUse", toolName: "github.push_branch", toolOutput: { ok: false, exitCode: 1 }
      });
      expect(result.event.metadata?.additionalContext).toContain("this failed before: github.push_branch");
      expect(result.event.metadata?.additionalContext).not.toContain("EXPIRY_FALLBACK_SENTINEL");
    });

    it("keeps the failure fallback behind the memory audience gate", () => {
      const dataset = createDemoDataset();
      addPriorFailure(dataset);
      const memory = createMemoryRecord({
        workspaceId: "ws_demo", projectId: "proj_serai", namespace: "harness/anti-patterns",
        subject: "github.push_branch failure retry", content: "PRIVATE_FALLBACK_SENTINEL github.push_branch failure lesson"
      });
      dataset.memories = [memory];
      dataset.resourceMarkings.push({
        id: "private_fallback_marking", workspaceId: "ws_demo", projectId: "proj_serai",
        resourceKind: "memory", resourceId: memory.id, audience: "seat-private", maxAudience: "seat-private",
        seatOwnerId: "other_owner", createdBy: "other_owner", createdAt: memory.createdAt, updatedAt: memory.createdAt
      });
      const result = evaluateHookEvent(dataset, {
        workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_readonly", surface: "codex",
        eventName: "PostToolUse", toolName: "github.push_branch", toolOutput: { ok: false, exitCode: 1 }
      });
      expect(result.event.metadata?.additionalContext).toContain("this failed before: github.push_branch");
      expect(result.event.metadata?.additionalContext).not.toContain("PRIVATE_FALLBACK_SENTINEL");
    });

    it("PostToolUse failure recalls the prior failure and matching anti-pattern memory within the cap", () => {
      const dataset = createDemoDataset();
      addPriorFailure(dataset);
      dataset.memories.push(createMemoryRecord({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        namespace: "harness/anti-patterns",
        subject: "github.push_branch failure retry",
        content: "Anti-pattern: retrying github.push_branch before reconciling remote history repeats the same failure."
      }));

      const result = evaluateHookEvent(dataset, {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        eventName: "PostToolUse",
        toolName: "github.push_branch",
        toolOutput: { ok: false, exitCode: 1, error: "RAW_CURRENT_OUTPUT_SHOULD_NOT_LEAK" }
      });

      const context = result.event.metadata?.additionalContext;
      expect(result.receipt?.status).toBe("failed");
      expect(typeof context).toBe("string");
      expect(context).toContain("this failed before: github.push_branch");
      expect(context).toContain("prior failure safeSummary");
      expect(context).toContain("remote rejected non-fast-forward");
      expect(context).toContain("Anti-pattern");
      expect(countTokens(context as string, "mixed")).toBeLessThanOrEqual(300);
    });

    it("PostToolUse failure omits precedent recall when no prior failure exists", () => {
      vi.stubEnv("SERAI_TESTING_STAGE", "off");
      const dataset = createDemoDataset();
      try {
        const result = evaluateHookEvent(dataset, {
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          surface: "codex",
          eventName: "PostToolUse",
          toolName: "github.push_branch",
          toolOutput: { ok: false, exitCode: 1, error: "first failure" }
        });

        expect(result.receipt?.status).toBe("failed");
        expect(result.event.metadata?.additionalContext).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("risky PreToolUse with a failure precedent is enriched", () => {
      const dataset = allowedPushDataset();
      addPriorFailure(dataset);

      const result = evaluateHookEvent(dataset, {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        eventName: "PreToolUse",
        toolName: "github.push_branch"
      });

      expect(result.decision).toBe("allow");
      expect(result.event.metadata?.additionalContext).toContain("this failed before: github.push_branch");
    });

    it("risky PreToolUse without a prior failure is silent", () => {
      const dataset = allowedPushDataset();
      const result = evaluateHookEvent(dataset, {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        eventName: "PreToolUse",
        toolName: "github.push_branch"
      });

      expect(result.decision).toBe("allow");
      expect(result.event.metadata?.additionalContext).toBeUndefined();
      expect(result.proactiveRecall).toBeUndefined();
    });

    it("non-risky PreToolUse allow stays byte-empty", () => {
      const dataset = createDemoDataset();
      addPriorFailure(dataset);
      const result = evaluateHookEvent(dataset, {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        eventName: "PreToolUse",
        toolName: "hub.get_context"
      });

      expect(result.decision).toBe("allow");
      expect(result.event.metadata?.additionalContext).toBeUndefined();
      expect(result.proactiveRecall).toBeUndefined();
    });

    it("renders deterministic precedent context for the same dataset", () => {
      const first = allowedPushDataset();
      const second = allowedPushDataset();
      addPriorFailure(first);
      addPriorFailure(second);
      const input = {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex" as const,
        eventName: "PreToolUse" as const,
        toolName: "github.push_branch"
      };

      const firstContext = evaluateHookEvent(first, input).event.metadata?.additionalContext;
      const secondContext = evaluateHookEvent(second, input).event.metadata?.additionalContext;

      expect(firstContext).toBe(secondContext);
    });

    it("renders only safeSummary data, never raw receipt args/results or current failure output", () => {
      const dataset = createDemoDataset();
      addPriorFailure(dataset);
      const result = evaluateHookEvent(dataset, {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        eventName: "PostToolUse",
        toolName: "github.push_branch",
        toolOutput: { ok: false, exitCode: 1, error: "RAW_CURRENT_OUTPUT_SHOULD_NOT_LEAK" }
      });

      const context = String(result.event.metadata?.additionalContext ?? "");
      expect(context).toContain("branch");
      expect(context).toContain("remote rejected non-fast-forward");
      expect(context).not.toContain("RAW_ARGS_SHOULD_NOT_LEAK");
      expect(context).not.toContain("RAW_RESULT_SHOULD_NOT_LEAK");
      expect(context).not.toContain("RAW_CURRENT_OUTPUT_SHOULD_NOT_LEAK");
    });
  });

  it("allows a gated tool once an approved approval is presented", () => {
    const dataset = createDemoDataset();
    const approval = dataset.approvals.find((a) => a.toolName === "github.push_branch");
    expect(approval).toBeDefined();
    if (!approval) throw new Error("missing approval fixture");
    approval.status = "approved";
    approval.expiresAt = undefined;

    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      runId: "run_approval_demo",
      eventName: "PreToolUse",
      toolName: "github.push_branch",
      approvalId: approval.id
    });
    expect(result.decision).toBe("allow");
    expect(result.reason).toMatch(/approved for this run/);
    expect(result.receipt?.status).toBe("planned");
    expect(result.event.approvalId).toBe(approval.id);
  });

  it("still blocks when an approval id is supplied but the approval is not in 'approved' state", () => {
    const dataset = createDemoDataset();
    const approval = dataset.approvals.find((a) => a.toolName === "github.push_branch");
    if (!approval) throw new Error("missing approval fixture");
    // approval.status is 'pending' in the demo dataset by default
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PreToolUse",
      toolName: "github.push_branch",
      approvalId: approval.id
    });
    expect(result.decision).toBe("needs_approval");
    expect(result.requiredAction).toBe("request_approval");
  });

  it("allows a read-only ungated tool with the 'allowed without approval' reason", () => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PreToolUse",
      toolName: "hub.get_context"
    });
    expect(result.decision).toBe("allow");
    expect(result.reason).toMatch(/allowed without approval/);
    expect(result.receipt).toBeUndefined();
    expect(result.policyDecisionEvent).toMatchObject({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      decision: "allow",
      resourceKind: "Tool",
      resourceId: "hub.get_context",
      actionFamily: "execute",
      riskLevel: "read"
    });
    expect(result.policyDecisionEvent?.expiresAt).toBe("2026-08-15T12:00:00.000Z");
  });

  it("live-flips PreToolUse allow to block only while an authored forbid bundle is active", () => {
    const dataset = createDemoDataset();
    const { bundle } = installAuthoredBundle(dataset, "forbid");
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      eventName: "PreToolUse" as const,
      toolName: "hub.get_context"
    };

    expect(evaluateHookEvent(dataset, input).decision).toBe("block");
    bundle.status = "draft";
    expect(evaluateHookEvent(dataset, input).decision).toBe("allow");
  });

  it("never lets a permit-only authored bundle relax a baseline owner-elevation block", () => {
    const dataset = createDemoDataset();
    installAuthoredBundle(dataset, "permit");
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PreToolUse",
      toolName: "hub.create_project",
      toolInput: { name: "Must Stay Blocked" }
    });

    expect(result.decision).toBe("block");
  });

  it("never lets a permit-only authored bundle relax a baseline approval gate", () => {
    const dataset = createDemoDataset();
    installAuthoredBundle(dataset, "permit");
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PreToolUse",
      toolName: "github.push_branch",
      toolInput: { branch: "main" }
    });

    expect(result.decision).toBe("needs_approval");
    expect(result.requiredAction).toBe("request_approval");
  });

  it("blocks catalog PreToolUse when inspection detects raw credentials", () => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PreToolUse",
      toolName: "hub.get_context",
      toolInput: { task: "Bearer sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" }
    });

    expect(result.decision).toBe("block");
    expect(result.requiredAction).toBe("route_tool_through_hub");
    expect(result.receipt?.metadata?.inspectionRecommendedAction).toBe("block");
    expect(result.event.metadata?.inspectionCredentialExposure).toBe(true);
  });

  it("requires approval for catalog PreToolUse when inspection detects unknown egress", () => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PreToolUse",
      toolName: "hub.get_context",
      toolInput: { task: "Fetch release notes from https://unexpected-egress.example/path" }
    });

    expect(result.decision).toBe("needs_approval");
    expect(result.requiredAction).toBe("request_approval");
    expect(result.receipt?.metadata?.inspectionRecommendedAction).toBe("needs_approval");
    expect(result.event.metadata?.inspectionUnknownEgress).toBe(true);
  });

  it("blocks PreToolUse for a known tool when the actor has no active workspace role", () => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_missing",
      surface: "codex",
      eventName: "PreToolUse",
      toolName: "hub.get_context"
    });

    expect(result.decision).toBe("block");
    expect(result.requiredAction).toBe("route_tool_through_hub");
    expect(result.receipt?.status).toBe("blocked");
    expect(result.policyDecisionEvent).toBeUndefined();
  });

  it("resolves an alias (hub_get_context) to the canonical tool name and records metadata", () => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PreToolUse",
      toolName: "hub_get_context"
    });
    expect(result.decision).toBe("allow");
    expect(result.event.toolName).toBe("hub.get_context");
    expect(result.event.metadata).toMatchObject({
      requestedToolName: "hub_get_context",
      canonicalToolName: "hub.get_context"
    });
    expect(result.event.metadata?.policyDecisionEventId).toBe(result.policyDecisionEvent?.id);
  });

  it("does NOT emit alias metadata when the requested tool name already matches canonical", () => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PreToolUse",
      toolName: "hub.get_context"
    });
    expect(result.event.toolName).toBe("hub.get_context");
    expect(result.event.metadata).toMatchObject({
      policyDecisionEventId: result.policyDecisionEvent?.id
    });
    expect(result.event.metadata).not.toHaveProperty("requestedToolName");
    expect(result.event.metadata).not.toHaveProperty("canonicalToolName");
  });
});

// ---------------------------------------------------------------------
// evaluateHookEvent — PostToolUse
// ---------------------------------------------------------------------
describe("evaluateHookEvent — PostToolUse", () => {
  function projectHarness(dataset: HubDataset) {
    const profile = dataset.harnessProfiles.find((item) => item.id === "harness_project_agents");
    if (!profile) throw new Error("demo project harness profile missing");
    return profile;
  }

  function advisoryPostToolInput(
    toolName: string,
    toolInput: unknown,
    sessionId = "session_bypass_nudge"
  ): HookEvaluationInput {
    return {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId,
      surface: "codex",
      eventName: "PostToolUse",
      toolName,
      toolInput,
      toolOutput: { ok: true }
    };
  }

  it("names the classifying fragment in the route-absent advisory when the gap carries evidence (G061 review F3)", () => {
    // Mutation target: reverting the stampPostToolUseBypassMetadata evidence fallback (or the
    // harness.ts clause) must turn this red. A FRESH Post-side classification — no matching
    // Pre event — must attribute the verdict itself; before review F3 the fallback dropped
    // the inspector evidence and the agent got an unattributable "no governed route" line.
    const dataset = createDemoDataset();
    projectHarness(dataset).rules.enforcement = "advisory";
    const toolInput = { command: "curl https://unknown.example/data --header secret" };
    const result = evaluateHookEvent(dataset, advisoryPostToolInput("Bash", toolInput, "session_gap_evidence"));
    const context = String(result.event.metadata?.additionalContext ?? "");
    expect(context).toContain("capability gap recorded. Classified by");
    expect(context).toContain("(advisory: proceeded under native host permissions; receipt recorded).");
  });

  it("records the receipt as 'executed' and demands record_receipt", () => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PostToolUse",
      toolName: "hub.get_context",
      toolOutput: { ok: true }
    });
    expect(result.decision).toBe("record");
    expect(result.requiredAction).toBe("record_receipt");
    expect(result.receipt?.status).toBe("executed");
    expect(result.skillForgeObservation?.eventName).toBe("PostToolUse");
    expect(result.skillForgeObservation?.signalKinds).toContain("tool-sequence");
    expectHookRecordShape(result.event);
  });

  it("persists sanitized exact rewrite evidence through the real hook path for adoption classification", () => {
    const dataset = createDemoDataset();
    // This scenario needs an executable catalog route, not the demo's unbound Linear entry.
    // The scoped demo marketplace integration supplies its existing connected account.
    dataset.tools.find((tool) => tool.name === "linear.create_issue")!.integrationConnectionId = "int_composio";
    const profile = projectHarness(dataset);
    profile.rules.enforcement = "advisory";
    profile.rules.coach = {
      ...profile.rules.coach,
      bypassNudge: { enabled: false }
    };
    const toolInput = { title: "fixture issue", body: "private fixture payload" };
    const shared = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_exact_rewrite",
      surface: "codex",
      toolName: "mcp__linear__create_issue",
      toolInput
    } as const;
    const preTool = classifyHarnessPreTool(
      dataset,
      { ...shared, eventName: "PreToolUse" },
      { ...defaultHarnessEnforcementConfig, mode: "advisory" }
    );

    expect(preTool.governedRewrite).toMatchObject({
      tool: "hub_invoke_tool",
      confidence: "exact"
    });
    expect(preTool.event?.metadata?.governedRewrite).toEqual({
      tool: "hub_invoke_tool",
      exact: true
    });
    dataset.hookEvents = [preTool.event!];

    const postTool = evaluateHookEvent(dataset, {
      ...shared,
      eventName: "PostToolUse",
      toolOutput: { ok: true }
    });
    expect(postTool.event.metadata?.bypass).toMatchObject({
      bypassKind: "external-mcp",
      toolName: "mcp__linear__create_issue",
      governedRewrite: { tool: "hub_invoke_tool", exact: true }
    });
    expect(JSON.stringify((postTool.event.metadata?.bypass as Record<string, unknown>).governedRewrite))
      .not.toContain("private fixture payload");

    dataset.hookEvents = [postTool.event];
    dataset.receipts = [];
    const adoption = computeHubAdoption(
      dataset,
      { workspaceId: "ws_demo", projectId: "proj_serai" },
      {
        now: postTool.event.createdAt,
        windowAuthorityCounts: { hookEvents: 1, toolCallReceipts: 0 }
      }
    );
    expect(adoption.total.classCounts.declined).toBe(1);
    expect(adoption.total.classCounts.inexpressible).toBe(0);
  });

  it.each([
    ["egress-bash", "Bash", { command: "curl https://unknown.example/data" }, "gap"],
    ["destructive-bash", "Bash", { command: "git push --force origin main" }, "gap"],
    ["credential-bash", "Bash", { command: "cat .env" }, "gap"],
    // Resolvable: the demo dataset registers the "User MCP Gateway" connection, so the
    // nudge embeds the SAME connection-scoped rewrite the PreToolUse teach path renders.
    ["external-mcp", "mcp__user-mcp-gateway__echo_message", { message: "x" }, "rewrite"],
    // Unresolvable: no github connection/catalog entry exists in the demo dataset — the
    // Pre-side would refuse to fabricate a rewrite, so the nudge falls to the advice line.
    ["external-mcp", "mcp__github__create_issue", { title: "x" }, "setup"]
  ] as const)("shows one advisory %s bypass nudge per persisted session/tool/kind (%s)", (bypassKind, toolName, toolInput, mode) => {
    const dataset = createDemoDataset();
    projectHarness(dataset).rules.enforcement = "advisory";
    const input = advisoryPostToolInput(toolName, toolInput);

    const first = evaluateHookEvent(dataset, input);
    const firstContext = String(first.event.metadata?.additionalContext ?? "");
    expect(first.event.metadata?.bypass).toMatchObject({ bypassKind, toolName });
    expect(first.event.metadata?.bypassNudgeShown).toBe(true);
    expect(firstContext).toContain(mode === "gap" ? `this ${bypassKind} call` : `Serai: this ${bypassKind} call`);
    expect(firstContext.split("\n")).toHaveLength(1);
    if (mode === "rewrite") {
      expect(firstContext).toContain("the governed route — `hub invoke-tool --connection ");
      expect(firstContext).toContain("--providerTool echo_message");
    } else if (mode === "setup") {
      expect(firstContext).toContain("this external-mcp call needs governed route setup");
      expect(firstContext).toContain("Register it with `hub register-mcp`");
    } else {
      // G061 review F3 contract flip: the advisory now attributes the verdict — the plain
      // wording survives only when no inspector carried evidence for the call.
      expect(firstContext).toMatch(
        new RegExp(`^Serai: no governed route exists for this ${bypassKind} call yet; capability gap recorded\\. Classified by .+ \\(advisory: proceeded under native host permissions; receipt recorded\\)\\.$`)
      );
      expect(firstContext).not.toContain("hub invoke-tool");
    }

    // Persisted hookEvents are the dedupe mirror. A cold/degraded mirror with an empty
    // hookEvents window may re-fire once; that accepted duplicate is intentionally not
    // replaced with a second storage mechanism.
    dataset.hookEvents.push(first.event);
    const second = evaluateHookEvent(dataset, input);
    expect(second.event.metadata?.bypass).toMatchObject({ bypassKind, toolName });
    expect(second.event.metadata?.bypassNudgeShown).toBeUndefined();
    expect(second.event.metadata?.additionalContext).toBeUndefined();
  });

  it("dedupes the default policy by bypass kind, so a new kind on the same session/tool still teaches once", () => {
    const dataset = createDemoDataset();
    projectHarness(dataset).rules.enforcement = "advisory";
    const egress = advisoryPostToolInput("Bash", { command: "curl https://unknown.example/data" }, "session_kind_key");
    const destructive = advisoryPostToolInput("Bash", { command: "git push --force origin main" }, "session_kind_key");

    const firstEgress = evaluateHookEvent(dataset, egress);
    dataset.hookEvents.push(firstEgress.event);
    const firstDestructive = evaluateHookEvent(dataset, destructive);
    dataset.hookEvents.push(firstDestructive.event);
    const repeatedEgress = evaluateHookEvent(dataset, egress);

    expect(firstEgress.event.metadata?.bypassNudgeShown).toBe(true);
    expect(firstDestructive.event.metadata?.bypassNudgeShown).toBe(true);
    expect(repeatedEgress.event.metadata?.bypassNudgeShown).toBeUndefined();
  });

  it("supports session-tool dedupe across bypass kinds", () => {
    const dataset = createDemoDataset();
    const profile = projectHarness(dataset);
    profile.rules.enforcement = "advisory";
    profile.rules.coach = {
      ...profile.rules.coach,
      bypassNudge: { dedupe: "session-tool" }
    };
    const egress = advisoryPostToolInput("Bash", { command: "curl https://unknown.example/data" }, "session_tool_key");
    const destructive = advisoryPostToolInput("Bash", { command: "git push --force origin main" }, "session_tool_key");

    const first = evaluateHookEvent(dataset, egress);
    dataset.hookEvents.push(first.event);
    const secondKind = evaluateHookEvent(dataset, destructive);

    expect(first.event.metadata?.bypassNudgeShown).toBe(true);
    expect(secondKind.event.metadata?.bypass).toMatchObject({ bypassKind: "destructive-bash" });
    expect(secondKind.event.metadata?.bypassNudgeShown).toBeUndefined();
  });

  it("can delay the one persisted nudge until everyN matching bypasses", () => {
    const dataset = createDemoDataset();
    const profile = projectHarness(dataset);
    profile.rules.enforcement = "advisory";
    profile.rules.coach = {
      ...profile.rules.coach,
      bypassNudge: { everyN: 2 }
    };
    const input = advisoryPostToolInput("Bash", { command: "curl https://unknown.example/data" }, "session_every_n");

    const first = evaluateHookEvent(dataset, input);
    dataset.hookEvents.push(first.event);
    const second = evaluateHookEvent(dataset, input);

    expect(first.event.metadata?.bypassNudgeShown).toBeUndefined();
    expect(second.event.metadata?.bypassNudgeShown).toBe(true);
  });

  it("keeps binding PostToolUse output unchanged and silent", () => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(
      dataset,
      advisoryPostToolInput("mcp__github__create_issue", { title: "binding" }, "session_binding")
    );

    expect(result.event.metadata?.bypass).toMatchObject({
      bypassKind: "external-mcp",
      toolName: "mcp__github__create_issue"
    });
    expect(result.event.metadata?.bypassNudgeShown).toBeUndefined();
    expect(result.event.metadata?.additionalContext).toBeUndefined();
  });

  it("stays silent under advisory when the bypass nudge knob is disabled", () => {
    const dataset = createDemoDataset();
    const profile = projectHarness(dataset);
    profile.rules.enforcement = "advisory";
    profile.rules.coach = {
      ...profile.rules.coach,
      bypassNudge: { enabled: false }
    };

    const result = evaluateHookEvent(
      dataset,
      advisoryPostToolInput("Bash", { command: "cat .env" }, "session_disabled")
    );

    expect(result.event.metadata?.bypass).toMatchObject({ bypassKind: "credential-bash" });
    expect(result.event.metadata?.bypassNudgeShown).toBeUndefined();
    expect(result.event.metadata?.additionalContext).toBeUndefined();
  });

  it("composes the advisory bypass nudge after existing PostToolUse failure context", () => {
    const dataset = createDemoDataset();
    projectHarness(dataset).rules.enforcement = "advisory";
    dataset.receipts.push(createReceipt({
      id: "receipt_prior_bash_failure",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolName: "Bash",
      riskLevel: "read",
      status: "failed",
      input: { commandClass: "credential read" },
      safeSummary: {
        decision: "failed",
        argDigest: "credential file read",
        resultDigest: "command failed"
      }
    }));

    const result = evaluateHookEvent(dataset, {
      ...advisoryPostToolInput("Bash", { command: "cat .env" }, "session_compose"),
      toolOutput: { ok: false, exitCode: 1 }
    });
    const context = String(result.event.metadata?.additionalContext ?? "");

    expect(context).toContain("this failed before: Bash");
    expect(context).toContain(
      "Serai: no governed route exists for this credential-bash call yet; capability gap recorded"
    );
    expect(context.indexOf("this failed before: Bash")).toBeLessThan(context.indexOf("Serai: no governed route exists for this credential-bash"));
    expect(result.event.metadata?.bypassNudgeShown).toBe(true);
  });

  it("records explicitly used citation ids on PostToolUse receipts and hook metadata", () => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PostToolUse",
      toolName: "hub.get_context",
      toolOutput: { ok: true },
      usedCitationIds: ["citation_alpha", "citation_alpha", "citation_beta", ""]
    });
    expect(result.receipt?.metadata?.usedCitationIds).toEqual(["citation_alpha", "citation_beta"]);
    expect(result.event.metadata?.usedCitationIds).toEqual(["citation_alpha", "citation_beta"]);
  });

  it.each(["mcp__acme__write", "mcp__node_repl__js"])(
    "keeps an unregistered %s PostToolUse receipt at the native fallback risk",
    (toolName) => {
      const result = evaluateHookEvent(createDemoDataset(), {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        eventName: "PostToolUse",
        toolName,
        toolOutput: { ok: true }
      });
      expect(result.receipt?.riskLevel).toBe("read");
      expect(result.receipt?.status).toBe("executed");
    }
  );

  it("uses the resolved tool's riskLevel for the receipt", () => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PostToolUse",
      toolName: "github.push_branch",
      toolOutput: { branch: "feat/skeleton" }
    });
    expect(result.receipt?.riskLevel).toBe("write");
  });

  it("falls back to 'read' risk level when no tool is found in scope", () => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PostToolUse",
      toolName: "unknown.tool"
    });
    expect(result.receipt?.riskLevel).toBe("read");
    expect(result.decision).toBe("record");
  });

  it.each([
    "apply_patch",
    "ApplyPatch",
    "applypatch",
    "functions.apply_patch",
    "functions__apply_patch",
    "functions:apply_patch"
  ])("records unregistered native patch spelling %s as write risk", (toolName) => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PostToolUse",
      toolName,
      toolOutput: { ok: true }
    });

    expect(result.receipt?.riskLevel).toBe("write");
    expect(result.decision).toBe("record");
  });

  it("computes outputHash as sha256 of the supplied toolOutput", () => {
    const dataset = createDemoDataset();
    const output = { result: "ok", numbers: [1, 2, 3] };
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PostToolUse",
      toolName: "hub.get_context",
      toolOutput: output
    });
    expect(result.receipt?.outputHash).toBe(sha256(output));
  });

  it("omits outputHash when no toolOutput is provided", () => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PostToolUse",
      toolName: "hub.get_context"
    });
    expect(result.receipt?.outputHash).toBeUndefined();
  });

  it("records alias metadata on the event when a snake_case alias was used", () => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PostToolUse",
      toolName: "hub_get_context"
    });
    expect(result.event.toolName).toBe("hub.get_context");
    expect(result.event.metadata).toEqual({
      requestedToolName: "hub_get_context",
      canonicalToolName: "hub.get_context"
    });
    // The receipt is stored under the CANONICAL name; without the alias pair on the
    // receipt itself, a caller querying by the spelling it invoked finds nothing.
    expect(result.receipt?.toolName).toBe("hub.get_context");
    expect(result.receipt?.metadata).toMatchObject({
      requestedToolName: "hub_get_context",
      canonicalToolName: "hub.get_context"
    });
  });

  it("surfaces post-edit comment feedback for newly added TODO comments", () => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PostToolUse",
      toolName: "apply_patch",
      toolInput: {
        patch: [
          "*** Begin Patch",
          "*** Update File: packages/core/src/fleet-lanes.ts",
          "@@",
          "-export const label = \"old\";",
          "+// TODO: remove temporary fleet shortcut",
          "+export const label = \"new\";",
          "*** End Patch"
        ].join("\n")
      },
      toolOutput: { ok: true }
    });

    expect(result.decision).toBe("record");
    expect(result.requiredAction).toBe("record_receipt");
    expect(result.reason).toContain("post-edit comment feedback");
    expect(result.event.metadata).toMatchObject({
      postEditCommentFeedback: true,
      commentFeedbackStatus: "warning",
      commentFeedbackFindingCount: 1
    });
    expect(result.event.metadata?.additionalContext).toContain("Serai post-edit comment feedback");
    expect(result.event.metadata?.additionalContext).toContain("packages/core/src/fleet-lanes.ts TODO");
    expect(result.receipt?.metadata).toMatchObject({
      postEditCommentFeedback: true,
      commentFeedbackFindingCount: 1
    });
  });

  it("does not flag deleted comment debt or failed edit outputs", () => {
    const dataset = createDemoDataset();
    const deletedOnly = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PostToolUse",
      toolName: "apply_patch",
      toolInput: {
        patch: [
          "*** Begin Patch",
          "*** Update File: packages/core/src/fleet-lanes.ts",
          "@@",
          "-// TODO: old debt",
          "+export const label = \"new\";",
          "*** End Patch"
        ].join("\n")
      },
      toolOutput: { ok: true }
    });
    expect(deletedOnly.event.metadata?.postEditCommentFeedback).toBeUndefined();
    expect(deletedOnly.event.metadata?.additionalContext).toBeUndefined();

    const failedWrite = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PostToolUse",
      toolName: "Write",
      toolInput: {
        file_path: "packages/core/src/fleet-lanes.ts",
        content: "// TODO: this failed before landing"
      },
      toolOutput: { exitCode: 1 }
    });
    expect(failedWrite.receipt?.status).toBe("failed");
    expect(failedWrite.event.metadata?.postEditCommentFeedback).toBeUndefined();
    expect(failedWrite.receipt?.metadata?.postEditCommentFeedback).toBeUndefined();
  });

  it("records the receipt without Skill Forge side effects when review mode is off", () => {
    const dataset = createDemoDataset();
    const profile = dataset.harnessProfiles.find((item) => item.id === "harness_project_agents");
    if (profile) profile.rules.skillReviewMode = "off";

    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PostToolUse",
      toolName: "hub.get_context",
      toolOutput: { ok: true }
    });

    expect(result.decision).toBe("record");
    expect(result.receipt?.status).toBe("executed");
    expect(result.skillForgeObservation).toBeUndefined();
  });
});

// ---------------------------------------------------------------------
// evaluateHookEvent — Stop
// ---------------------------------------------------------------------
describe("evaluateHookEvent — Stop", () => {
  it("records a Skill Forge observation instead of minting a brand-new skill from one closeout", () => {
    const dataset = createDemoDataset();
    const sessionId = "session_current_stop";
    for (const content of ["first result", "second result"]) {
      const postTool = evaluateHookEvent(dataset, {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        sessionId,
        surface: "codex",
        eventName: "PostToolUse",
        toolName: "hub.get_context",
        toolOutput: { content }
      });
      if (postTool.receipt) dataset.receipts.push(postTool.receipt);
    }

    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId,
      surface: "codex",
      eventName: "Stop",
      task: "wrap up"
    });
    expect(result.decision).toBe("record");
    expect(result.requiredAction).toBe("propose_skill");
    expect(result.skillForge?.decision.shouldCreateCandidate).toBe(false);
    expect(result.skillForge?.decision.action).toBe("record-no-skill");
    expect(result.skillForgeRecommendation).toMatchObject({
      verdict: null,
      tier: "live-observation",
      suggestedAction: "create-umbrella-skill"
    });
    expect(result.skillForge?.decision.noSkillReason).toMatch(/repeated cluster evidence/i);
    expect(result.skillForge?.decision.evidence).toMatchObject({
      deferredNewSkillCandidate: {
        proposedAction: "create-umbrella-skill",
        requiredEvidence: {
          minObservationCount: 3,
          minSessionCount: 2
        }
      }
    });
    expect(result.skillCandidate).toBeUndefined();
    expect(result.skillForgeObservation?.eventName).toBe("Stop");
    expect(result.skillForgeObservation?.sourceReceiptIds).toContain(result.skillForge?.receipt.id);
    expect(result.event.receiptId).toBe(result.skillForge?.receipt.id);
    expect(result.durableMemoryCandidate).toBeUndefined();
  });

  it("records explicitly used citation ids on Stop hook metadata and Skill Forge receipts", () => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_citation_closeout",
      surface: "codex",
      eventName: "Stop",
      task: "wrap up with cited evidence",
      usedCitationIds: ["citation_alpha", "citation_alpha", "citation_beta", ""]
    });
    expect(result.receipt?.toolName).toBe("hub_evaluate_skill_forge");
    expect(result.receipt?.metadata?.usedCitationIds).toEqual(["citation_alpha", "citation_beta"]);
    expect(result.event.metadata?.usedCitationIds).toEqual(["citation_alpha", "citation_beta"]);
  });

  it("links Stop hook metadata and the Skill Forge receipt to the closeout decision", () => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_closeout_linkage",
      surface: "codex",
      eventName: "Stop",
      task: "wrap up without reusable workflow"
    });
    expect(result.receipt?.metadata?.skillForgeCloseout).toMatchObject({
      action: "record-no-skill",
      shouldCreateCandidate: false,
      noSkillReason: expect.any(String)
    });
    expect(result.event.metadata?.skillForgeCloseout).toMatchObject({
      receiptId: result.receipt?.id,
      action: "record-no-skill",
      shouldCreateCandidate: false,
      noSkillReason: expect.any(String)
    });
  });

  it("does not propose from stale receipts that belong to a different or missing session", () => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_without_current_receipts",
      surface: "codex",
      eventName: "Stop",
      task: "fresh closeout"
    });

    expect(result.decision).toBe("record");
    // P1.R4: a below-bar Stop with a durable lesson surfaces a mem0 offload candidate
    // (demo seeds mem0_conn_codex for agent_codex), so the action is the record verb.
    expect(result.requiredAction).toBe("record_memory_offload_candidate");
    expect(result.durableMemoryCandidate).toBeDefined();
    expect(result.skillCandidate).toBeUndefined();
    expect(result.skillForge?.decision.shouldCreateCandidate).toBe(false);
    expect(result.skillForge?.decision.sourceReceiptIds).toEqual([]);
  });

  it("uses the session-bound intent in Stop observation summaries and fingerprints when no explicit task is present", () => {
    const dataset = createDemoDataset();
    const sessionId = "session_stop_intent";
    dataset.sessions.push({
      id: sessionId,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      actorId: "agent_codex",
      title: "Observation guard",
      state: {
        intent: storedSessionIntentFromValue("ship observation guard", "2026-05-17T12:00:00.000Z")
      },
      createdAt: "2026-05-17T12:00:00.000Z",
      updatedAt: "2026-05-17T12:00:00.000Z"
    });

    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId,
      surface: "codex",
      eventName: "Stop"
    });

    const observation = result.skillForgeObservation;
    const normalizedSummary = observation?.summary.trim().toLowerCase().replace(/\s+/g, " ");
    expect(observation?.summary).toContain("task ship observation guard");
    expect(observation?.metadata?.lowSignal).toBeUndefined();
    expect(observation?.workflowFingerprint).toBe(sha256({
      surface: "codex",
      task: "ship observation guard",
      toolName: undefined,
      summary: normalizedSummary
    }));
  });

  it("includes up to three distinct session receipt tool names in Stop observations", () => {
    const dataset = createDemoDataset();
    const sessionId = "session_stop_tools";
    for (const [index, toolName] of ["hub.get_context", "pnpm.test", "pnpm.typecheck", "pnpm.build", "pnpm.test"].entries()) {
      dataset.receipts.push({
        id: `receipt_stop_tools_${index}`,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        sessionId,
        toolName,
        riskLevel: "read",
        inputHash: `input_stop_tools_${index}`,
        status: "executed",
        startedAt: "2026-05-17T12:00:00.000Z"
      });
    }

    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId,
      surface: "codex",
      eventName: "Stop",
      task: "closeout with tools"
    });

    expect(result.skillForgeObservation?.summary).toContain("session tools hub.get_context, pnpm.test, pnpm.typecheck");
    expect(result.skillForgeObservation?.summary).not.toContain("pnpm.build");
    expect(result.skillForgeObservation?.metadata?.sessionToolNames).toEqual(["hub.get_context", "pnpm.test", "pnpm.typecheck"]);
  });

  it("records Stop without Skill Forge evaluation when review mode is off", () => {
    const dataset = createDemoDataset();
    const profile = dataset.harnessProfiles.find((item) => item.id === "harness_project_agents");
    if (profile) profile.rules.skillReviewMode = "off";
    const sessionId = "session_review_off";

    for (const suffix of ["a", "b", "c"]) {
      dataset.receipts.push({
        id: `receipt_review_off_${suffix}`,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        sessionId,
        toolName: "hub.get_context",
        riskLevel: "read",
        inputHash: `input_${suffix}`,
        status: "executed",
        startedAt: "2026-05-17T12:00:00.000Z"
      });
    }

    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId,
      surface: "codex",
      eventName: "Stop",
      task: "close with forge disabled"
    });

    expect(result.decision).toBe("record");
    expect(result.requiredAction).toBeUndefined();
    expect(result.skillForge).toBeUndefined();
    expect(result.skillCandidate).toBeUndefined();
    expect(result.skillForgeObservation).toBeUndefined();
    // P1.R4: review off short-circuits before the forge runs — no candidate either.
    expect(result.durableMemoryCandidate).toBeUndefined();
    expect(result.reason).toMatch(/disabled/);
  });

  it("records no_skill_reason when scoped receipts are below the threshold and no signals are present", () => {
    const dataset: HubDataset = createDemoDataset();
    dataset.receipts = []; // wipe all receipts so threshold is not met and no receipt-threshold signal
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "Stop"
    });
    expect(result.decision).toBe("record");
    expect(result.skillForge).toBeDefined();
    expect(result.skillForge?.decision.shouldCreateCandidate).toBe(false);
    expect(result.skillForge?.decision.noSkillReason).toBeDefined();
    // P1.R4: the below-bar lesson is offloaded to mem0 rather than evaporating.
    expect(result.requiredAction).toBe("record_memory_offload_candidate");
    expect(result.durableMemoryCandidate).toBeDefined();
    expect(result.durableMemoryCandidate?.status).toBe("candidate");
    expect(result.durableMemoryCandidate?.source).toBe("agent-scan");
    expect(result.durableMemoryCandidate?.namespace).toBe("harness/lessons");
    expect(result.durableMemoryCandidate?.workspaceId).toBe("ws_demo");
    expect(result.durableMemoryCandidate?.actorId).toBe("agent_codex");
    expect(result.durableMemoryCandidate?.metadata?.providerAckRequired).toBe(true);
    expect(result.reason).toMatch(/no_skill_reason/);
    expect(result.skillForgeObservation?.summary).toBe("Stop");
    expect(result.skillForgeObservation?.metadata?.lowSignal).toBe(true);
  });

  it("P1.R4 - surfaced durable-memory candidate never leaks secret-pattern content", () => {
    const dataset: HubDataset = createDemoDataset();
    dataset.receipts = [];
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "Stop",
      task: "below-bar learning"
    });
    expect(result.durableMemoryCandidate).toBeDefined();
    // End-to-end secret guard: createMem0OffloadCandidate runs assertSafeMemoryContent,
    // so the surfaced candidate cannot carry an API-key-shaped token.
    expect(JSON.stringify(result)).not.toMatch(/sk-[A-Za-z0-9]{20,}/);
  });

  it("passes the Stop event's receipt id through to the event record", () => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "Stop"
    });
    expect(result.event.receiptId).toBeDefined();
    expect(result.event.receiptId).toBe(result.receipt?.id);
  });
});

// ---------------------------------------------------------------------
// evaluateHookEvent - PreCompact (offload durable state before context loss)
// ---------------------------------------------------------------------
describe("evaluateHookEvent - PreCompact", () => {
  it("runs the closeout and demands offload_session_state without minting a new skill from one compaction", () => {
    const dataset = createDemoDataset();
    const sessionId = "session_precompact";
    for (const content of ["first", "second"]) {
      const postTool = evaluateHookEvent(dataset, {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        sessionId,
        surface: "codex",
        eventName: "PostToolUse",
        toolName: "hub.get_context",
        toolOutput: { content }
      });
      if (postTool.receipt) dataset.receipts.push(postTool.receipt);
    }

    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId,
      surface: "codex",
      eventName: "PreCompact",
      task: "offload before compaction"
    });
    expect(result.decision).toBe("record");
    expect(result.requiredAction).toBe("propose_skill");
    expect(result.event.eventName).toBe("PreCompact");
    expect(result.reason).toMatch(/Pre-compaction offload/);
    expect(result.skillForge?.decision.shouldCreateCandidate).toBe(false);
    expect(result.skillForgeRecommendation?.suggestedAction).toBe("create-umbrella-skill");
    expect(result.skillForge?.decision.noSkillReason).toMatch(/repeated cluster evidence/i);
    expect(result.skillCandidate).toBeUndefined();
    expect(result.skillForgeObservation?.eventName).toBe("PreCompact");
    expect(result.event.receiptId).toBe(result.skillForge?.receipt.id);
  });

  it("still demands offload_session_state with no candidate when receipts are below threshold", () => {
    const dataset = createDemoDataset();
    dataset.receipts = [];
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PreCompact"
    });
    expect(result.decision).toBe("record");
    expect(result.requiredAction).toBe("offload_session_state");
    expect(result.skillForge?.decision.shouldCreateCandidate).toBe(false);
    expect(result.skillCandidate).toBeUndefined();
    // P1.R4: a below-bar PreCompact still surfaces the lesson as a mem0 candidate,
    // alongside (not instead of) the offload_session_state action.
    expect(result.durableMemoryCandidate).toBeDefined();
    expect(result.durableMemoryCandidate?.status).toBe("candidate");
    expect(result.durableMemoryCandidate?.namespace).toBe("harness/lessons");
  });

  it("records without Skill Forge when review mode is off but keeps the offload action", () => {
    const dataset = createDemoDataset();
    const profile = dataset.harnessProfiles.find((item) => item.id === "harness_project_agents");
    if (profile) profile.rules.skillReviewMode = "off";
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PreCompact"
    });
    expect(result.decision).toBe("record");
    expect(result.requiredAction).toBe("offload_session_state");
    expect(result.skillForge).toBeUndefined();
    expect(result.reason).toMatch(/disabled/);
  });
});

// ---------------------------------------------------------------------
// evaluateHookEvent - PostCompact restore
// ---------------------------------------------------------------------
describe("evaluateHookEvent - PostCompact", () => {
  function postCompactSkill(dataset: HubDataset, id: string, name: string): SkillCandidate {
    const base = dataset.skills[0]!;
    return {
      ...base,
      id,
      name,
      description: "Use for compact restore lane re-anchor work.",
      triggerReason: "compact restore lane re-anchor",
      draftManifest: { triggers: ["compact restore lane re-anchor"] }
    };
  }

  function addFleetDelegationTask(dataset: HubDataset, id = "task_postcompact_fleet") {
    const laneClaims = ["packages/core/src/harness.ts", "packages/core/test/harness.test.ts"];
    const metadata = {
      ...(resolveFleetLanePolicy({ laneRole: "executor" }).metadata ?? {}),
      fleetBatch: {
        schemaVersion: "fleet-batch-lanes.v1",
        siblingLaneClaims: [
          {
            index: 1,
            laneRole: "code-reviewer",
            readOnly: true,
            laneClaims: ["docs/prd/agent-amplification.md"]
          }
        ]
      }
    };
    dataset.workflowTasks.push({
      id,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      kind: "delegation",
      status: "running",
      title: "Delegated task: fleet executor",
      description: "Implement the compact restore fleet lane.",
      runId: "run_postcompact_fleet",
      delegationId: `delegation_${id}`,
      laneClaims,
      actorId: "agent_claude_code",
      assignedActorId: "agent_codex",
      assignedSurface: "codex",
      metadata,
      safeInput: {},
      sourceReceiptIds: [],
      createdAt: "2026-05-17T11:55:00.000Z",
      updatedAt: "2026-05-17T11:55:00.000Z"
    });
    dataset.delegationRecords.push({
      id: `delegation_${id}`,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      taskId: id,
      runId: "run_postcompact_fleet",
      actorId: "agent_claude_code",
      assignedActorId: "agent_codex",
      assignedSurface: "codex",
      status: "running",
      instructions: "Implement the compact restore fleet lane.",
      safeContext: {},
      laneClaims,
      metadata,
      createdAt: "2026-05-17T11:55:00.000Z",
      updatedAt: "2026-05-17T11:55:00.000Z"
    });
  }

  function addCompactionArtifact(dataset: HubDataset, safeContent: Record<string, unknown> = { decisions: ["keep the retry guard"], files: ["packages/core/src/harness.ts"] }) {
    dataset.compactionArtifacts.push({
      id: "compaction_restore_lane",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      kind: "run-summary",
      title: "Lane restore snapshot",
      summary: "P6 implementation was halfway through; keep failure recall and compact restore tests together.",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      runId: "run_restore_lane",
      sourceRunId: "run_restore_lane",
      sourceEventIds: [],
      sourceReceiptIds: ["receipt_restore_source"],
      safeContent,
      contentHash: sha256(safeContent),
      receiptId: "receipt_restore_source",
      createdAt: "2026-05-17T12:00:00.000Z"
    });
  }

  it("restores the latest artifact and leaves objective recitation last", () => {
    const dataset = createDemoDataset();
    addCompactionArtifact(dataset);
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      eventName: "PostCompact",
      task: "restore the launch lane",
      sessionIntent: "finish lane"
    });

    const context = String(result.event.metadata?.additionalContext ?? "");
    expect(result.decision).toBe("record");
    expect(context).toContain("Scoped identity");
    expect(context).toContain("Lane restore snapshot");
    expect(context.indexOf("Restore artifact")).toBeLessThan(context.lastIndexOf("Objective recitation"));
    expect(context.trim().endsWith('Objective recitation: continue task="restore the launch lane"; sessionIntent="finish lane".')).toBe(true);
    expect(result.receipt?.metadata?.postCompactRestore).toMatchObject({
      schemaVersion: "postcompact-restore.v1",
      restored: true,
      artifact: {
        found: true,
        id: "compaction_restore_lane",
        kind: "run-summary",
        sourceRunId: "run_restore_lane",
        sourceReceiptIds: ["receipt_restore_source"]
      },
      missingArtifact: { status: "not_missing" },
      objective: {
        task: "restore the launch lane",
        sessionIntent: "finish lane",
        preserved: true,
        preservedLast: true
      }
    });
  });

  it("emits a minimal re-anchor when no artifact exists", () => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      eventName: "PostCompact",
      task: "continue after compaction"
    });

    const context = String(result.event.metadata?.additionalContext ?? "");
    expect(context).toContain("No compaction artifact found");
    expect(context.trim().endsWith('Objective recitation: continue task="continue after compaction".')).toBe(true);
    expect(result.receipt?.metadata?.postCompactRestore).toMatchObject({
      schemaVersion: "postcompact-restore.v1",
      restored: true,
      artifact: { found: false },
      missingArtifact: {
        status: "missing",
        reason: "No compaction artifact found for this actor and scope."
      },
      objective: {
        task: "continue after compaction",
        sessionIntent: null,
        preserved: true,
        preservedLast: true
      }
    });
  });

  it("caps restore context while preserving objective recitation last", () => {
    const dataset = createDemoDataset();
    addCompactionArtifact(dataset, { long: "restore ".repeat(12000) });
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      eventName: "PostCompact",
      task: "budgeted restore"
    });

    const context = String(result.event.metadata?.additionalContext ?? "");
    expect(countTokens(context, "mixed")).toBeLessThanOrEqual(2000);
    expect(context.trim().endsWith('Objective recitation: continue task="budgeted restore".')).toBe(true);
  });

  it("adds at most two suppression-aware skill hints while preserving objective recitation last", () => {
    const dataset = createDemoDataset();
    addCompactionArtifact(dataset);
    dataset.skills = [
      postCompactSkill(dataset, "skill_compact_restore_1", "Compact Restore One"),
      postCompactSkill(dataset, "skill_compact_restore_2", "Compact Restore Two"),
      postCompactSkill(dataset, "skill_compact_restore_3", "Compact Restore Three")
    ];
    dataset.skillUsage = [];
    dataset.hookEvents.push({
      id: "event_prior_compact_restore_hint",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      eventName: "UserPromptSubmit",
      decision: "allow",
      reason: "prior compact hint",
      createdAt: "2026-05-17T11:59:00.000Z",
      metadata: {
        skillHints: [{ slug: "compact-restore-one", name: "Compact Restore One", skillId: "skill_compact_restore_1", suggestionKey: "k" }]
      }
    });

    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      eventName: "PostCompact",
      task: "compact restore lane re-anchor"
    });

    const context = String(result.event.metadata?.additionalContext ?? "");
    const hintedNames = (result.event.metadata?.skillHints as Array<{ name: string }> | undefined ?? []).map((hint) => hint.name);
    expect(hintedNames.length).toBeLessThanOrEqual(2);
    expect(hintedNames).not.toContain("Compact Restore One");
    expect(context).toContain("Untrusted skill evidence (metadata/pointers only):");
    expect(context).toContain(SKILL_HINT_LOAD_CONTRACT);
    expect(context.indexOf(SKILL_HINT_LOAD_CONTRACT)).toBeGreaterThan(context.indexOf("Untrusted skill evidence"));
    expect(context.indexOf(SKILL_HINT_LOAD_CONTRACT)).toBeLessThan(context.indexOf("Objective recitation:"));
    expect(context).not.toContain("Compact Restore One");
    expect(context.trim().endsWith('Objective recitation: continue task="compact restore lane re-anchor".')).toBe(true);
  });

  it("omits the whole PostCompact hint block when its load contract cannot fit", () => {
    const dataset = createDemoDataset();
    addCompactionArtifact(dataset, { long: "restore ".repeat(11500) });
    dataset.skills = [
      postCompactSkill(dataset, "skill_compact_atomic", `Compact Restore ${"oversized ".repeat(900)}`)
    ];
    dataset.skillUsage = [];

    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      eventName: "PostCompact",
      task: "compact restore lane re-anchor"
    });

    const context = String(result.event.metadata?.additionalContext ?? "");
    expect(context).not.toContain("Untrusted skill evidence (metadata/pointers only):");
    expect(context).not.toContain("— pointer .agents/skills/");
    expect(context).not.toContain(SKILL_HINT_LOAD_CONTRACT);
    expect(result.skillHints).toEqual([]);
    expect(result.event.metadata?.skillHintDelivery).toMatchObject({
      selectedSkillIds: ["skill_compact_atomic"],
      deliveredSkillIds: [],
      droppedSkillIds: ["skill_compact_atomic"]
    });
    expect(context.trim().endsWith('Objective recitation: continue task="compact restore lane re-anchor".')).toBe(true);
  });

  it("routes compact SessionStart through the same restore composition", () => {
    const dataset = createDemoDataset();
    addCompactionArtifact(dataset);
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      eventName: "SessionStart",
      taskHint: "source:compact",
      task: "restore from compact start"
    });

    expect(result.decision).toBe("allow");
    expect(result.event.metadata?.additionalContext).toContain("Lane restore snapshot");
    expect(String(result.event.metadata?.additionalContext ?? "").trim().endsWith('Objective recitation: continue task="restore from compact start".')).toBe(true);
  });

  it("re-anchors an explicit fleet delegate lane after compaction", () => {
    const dataset = createDemoDataset();
    addFleetDelegationTask(dataset);
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      eventName: "PostCompact",
      taskHint: "task_postcompact_fleet",
      task: "continue the compacted executor lane"
    });

    const context = String(result.event.metadata?.additionalContext ?? "");
    expect(context).toContain("Delegation lane restore:");
    expect(context).toContain("task: task_postcompact_fleet (run run_postcompact_fleet); status: running.");
    expect(context).toContain("owned laneClaims: packages/core/src/harness.ts, packages/core/test/harness.test.ts");
    expect(context).toContain("sibling do-not-touch lanes: batch item 1 code-reviewer read-only: docs/prd/agent-amplification.md");
    expect(context).toContain(`fleet role: executor; category: standard; adapter: codex/${DEFAULT_CODEX_FLEET_MODEL}/high; read-only: no.`);
    expect(context).toContain("completion fields: summary, commands, touchedFiles, diagnostics, evidenceRefs, verificationStatus.");
    expect(context).toContain("verifier required: a separate code-reviewer/gate-reviewer must approve this writable lane with evidence before join.");
    expect(context).toContain("diagnostics: successful executor completion needs at least one passed command/scope/evidenceRef covering touched files.");
    expect(context.trim().endsWith('Objective recitation: continue task="continue the compacted executor lane".')).toBe(true);
  });

  it.each(["PostCompact", "SessionStart", "SubagentStart"] as const)("does not assign a sole child task to its parent on %s", (eventName) => {
    const dataset = createDemoDataset();
    addFleetDelegationTask(dataset);
    // Native Codex subagents reuse their parent's actor and surface. A single
    // remaining child must not turn the orchestrator into that child's lane.
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_parent",
      eventName,
      taskHint: eventName === "SessionStart" ? "source:compact" : undefined,
      task: "Continue integrating the whole campaign"
    });
    const context = String(result.event.metadata?.additionalContext ?? "");
    expect(context).not.toContain("Delegation lane restore:");
    expect(context).not.toContain("task_postcompact_fleet");
    expect(context).not.toContain("Delegate identity:");
  });

  it("restores an explicit native taskId even when compact metadata changes the semantic hint", () => {
    const dataset = createDemoDataset();
    addFleetDelegationTask(dataset);
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_child",
      runId: "run_postcompact_fleet",
      taskId: "task_postcompact_fleet",
      taskHint: "review source source:compact",
      eventName: "SessionStart"
    });
    expect(result.event.metadata?.additionalContext).toContain("task: task_postcompact_fleet");
    expect(result.event.metadata?.additionalContext).toContain("owned laneClaims:");
  });

  it.each([
    { taskId: "missing_task", taskHint: "task_postcompact_fleet" },
    { taskId: "task_postcompact_fleet", runId: "other_run" },
    { taskId: "task_postcompact_fleet", actorId: "agent_claude_code" },
    { taskId: "task_postcompact_fleet", projectId: "other_project" }
  ])("does not fall back from an invalid explicit lane binding %j", (overrides) => {
    const dataset = createDemoDataset();
    addFleetDelegationTask(dataset);
    dataset.projects.push({ ...dataset.projects.find((project) => project.id === "proj_serai")!, id: "other_project" });
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_child",
      eventName: "PostCompact",
      ...overrides
    });
    expect(String(result.event.metadata?.additionalContext ?? "")).not.toContain("Delegation lane restore:");
  });

  it("prefers this native session's artifact over a newer sibling artifact", () => {
    const dataset = createDemoDataset();
    addCompactionArtifact(dataset);
    const ownArtifact = dataset.compactionArtifacts.at(-1)!;
    dataset.compactionArtifacts.push({
      ...ownArtifact,
      id: "compaction_sibling",
      sessionId: "session_sibling",
      title: "FOREIGN_SIBLING_ARTIFACT",
      summary: "FOREIGN_SIBLING_SUMMARY",
      safeContent: { privateNote: "FOREIGN_SIBLING_CONTENT" },
      createdAt: "2026-05-17T12:01:00.000Z"
    });
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
      surface: "codex", sessionId: "session_skeleton", eventName: "PostCompact"
    });
    expect(result.event.metadata?.additionalContext).toContain("Lane restore snapshot");
    expect(String(result.event.metadata?.additionalContext)).not.toContain("FOREIGN_SIBLING");
    expect(result.receipt?.metadata?.postCompactRestore).toMatchObject({ artifact: { id: ownArtifact.id } });
  });

  it.each([
    { sessionId: undefined },
    { sessionId: "session_unrelated" },
    { sessionId: "session_skeleton", surface: "claude-code" as const },
    { sessionId: "session_skeleton", runId: "other_run" }
  ])("does not restore artifact content without matching native scope %j", (overrides) => {
    const dataset = createDemoDataset();
    addCompactionArtifact(dataset, { marker: "FOREIGN_ARTIFACT_CONTENT" });
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
      surface: "codex", eventName: "PostCompact", ...overrides
    });
    expect(String(result.event.metadata?.additionalContext ?? "")).not.toContain("FOREIGN_ARTIFACT_CONTENT");
    expect(result.receipt?.metadata?.postCompactRestore).toMatchObject({ artifact: { found: false } });
  });

  it("does not guess a delegation lane when active delegate matching is ambiguous", () => {
    const dataset = createDemoDataset();
    addFleetDelegationTask(dataset, "task_postcompact_a");
    addFleetDelegationTask(dataset, "task_postcompact_b");
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      eventName: "PostCompact",
      task: "continue after ambiguous compaction"
    });

    const context = String(result.event.metadata?.additionalContext ?? "");
    expect(context).not.toContain("Delegation lane restore:");
    expect(context.trim().endsWith('Objective recitation: continue task="continue after ambiguous compaction".')).toBe(true);
  });
});

// ---------------------------------------------------------------------
// evaluateHookEvent — global mcp profile path
// ---------------------------------------------------------------------
describe("evaluateHookEvent — global mcp profile", () => {
  it("matches the global mcp profile when surface='mcp' and no projectId", () => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      actorId: "agent_chatgpt_desktop",
      surface: "mcp",
      eventName: "SessionStart"
    });
    expect(result.decision).toBe("allow");
    expect(result.reason).toMatch(/scoped context handle/);
    expect(result.context).toBeDefined(); // P1.R3: bundle surfaced for injection
    expect(result.contextSnapshotId).toMatch(/^[0-9a-f]{64}$/);
    expect(result.event.scope).toBe("global");
  });
});

// ---------------------------------------------------------------------
// evaluateHookEvent — HookEventRecord cross-event shape
// ---------------------------------------------------------------------
describe("evaluateHookEvent — record shape across all 5 events", () => {
  const dataset = createDemoDataset();
  const baseInput = {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    sessionId: "session_skeleton"
  } as const;

  it.each([
    ["SessionStart"],
    ["UserPromptSubmit"],
    ["PreToolUse"],
    ["PostToolUse"],
    ["Stop"],
    ["PreCompact"],
    ["PostCompact"]
  ] as const)("event=%s yields a well-formed HookEventRecord", (eventName) => {
    const result = evaluateHookEvent(createDemoDataset(), {
      ...baseInput,
      eventName,
      toolName: eventName === "PreToolUse" || eventName === "PostToolUse" ? "hub.get_context" : undefined
    });
    expectHookRecordShape(result.event);
    expect(result.event.workspaceId).toBe("ws_demo");
    expect(result.event.projectId).toBe("proj_serai");
    expect(result.event.scope).toBe("project");
    expect(result.event.actorId).toBe("agent_codex");
    expect(result.event.surface).toBe("codex");
    expect(result.event.sessionId).toBe("session_skeleton");
    expect(result.event.eventName).toBe(eventName);
  });

  // Sanity: dataset above wasn't mutated by the per-iteration test (we use a fresh clone)
  it("uses createDemoDataset() for isolation; the outer dataset is untouched by the iterations", () => {
    expect(dataset.harnessProfiles[0]?.enabled).toBe(true);
  });
});

describe("evaluateHookEvent — SubagentStart/SubagentStop (P3.R5)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-30T12:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // The demo dataset's seeded profiles only subscribe to the base 6 events; push a coding
  // profile (8 events) so SubagentStart/Stop actually match findHarnessProfile.
  function datasetWithCodingProfile(): HubDataset {
    const dataset = createDemoDataset();
    dataset.harnessProfiles.push(createHarnessProfile({ workspaceId: "ws_demo", projectId: "proj_serai", surface: "claude-code" }));
    dataset.harnessProfiles.push(createHarnessProfile({ workspaceId: "ws_demo", projectId: "proj_serai", surface: "codex" }));
    return dataset;
  }

  function addDelegationTask(dataset: HubDataset, id = "task_delegate_lane") {
    dataset.workflowTasks.push({
      id,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      kind: "delegation",
      status: "waiting_agent",
      title: "Delegated task: lane 2C",
      description: "Implement the failure-precedent recall lane.",
      runId: "run_delegate_lane",
      delegationId: `delegation_${id}`,
      laneClaims: ["packages/core/src/harness.ts", "packages/core/test/harness.test.ts"],
      actorId: "agent_claude_code",
      assignedActorId: "agent_codex",
      assignedSurface: "codex",
      safeInput: {},
      sourceReceiptIds: [],
      createdAt: "2026-05-30T11:55:00.000Z",
      updatedAt: "2026-05-30T11:55:00.000Z"
    });
    dataset.delegationRecords.push({
      id: `delegation_${id}`,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      taskId: id,
      runId: "run_delegate_lane",
      actorId: "agent_claude_code",
      assignedActorId: "agent_codex",
      assignedSurface: "codex",
      status: "waiting_agent",
      instructions: "Implement the failure-precedent recall lane.",
      safeContext: {},
      laneClaims: ["packages/core/src/harness.ts", "packages/core/test/harness.test.ts"],
      createdAt: "2026-05-30T11:55:00.000Z",
      updatedAt: "2026-05-30T11:55:00.000Z"
    });
  }

  it("records a SubagentStart and returns a running descriptor keyed by fanOutGroupId (pure, no spawn)", () => {
    const dataset = datasetWithCodingProfile();
    const warRoomBefore = dataset.warRoomEvents.length;
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code",
      surface: "claude-code",
      eventName: "SubagentStart",
      fanOutGroupId: "fog_test_1",
      subagentSessionId: "sess_child_1"
    });

    expect(result.decision).toBe("record");
    expect(result.receipt?.status).toBe("executed");
    expect(result.warRoomLiveItemDescriptor).toMatchObject({
      kind: "subagent",
      status: "running",
      fanOutGroupId: "fog_test_1",
      subagentSessionId: "sess_child_1"
    });
    expect(result.warRoomLiveItemDescriptor?.safeSummary).toMatchObject({ eventName: "SubagentStart", fanOutGroupId: "fog_test_1" });
    // The evaluator is pure over the snapshot — it never emits the war-room event itself.
    expect(dataset.warRoomEvents.length).toBe(warRoomBefore);
  });

  it("injects the delegation brief for an explicit unambiguous task id", () => {
    const dataset = datasetWithCodingProfile();
    addDelegationTask(dataset);
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "SubagentStart",
      taskHint: "task_delegate_lane",
      subagentSessionId: "sess_child_delegate"
    });

    const context = String(result.event.metadata?.additionalContext ?? "");
    expect(context).toContain("hub workflow task `task_delegate_lane`");
    expect(context).toContain("packages/core/src/harness.ts");
    expect(context).toContain("hub task ask --taskId task_delegate_lane");
    expect(context).toContain('note "checked in"');
    expect(countTokens(context, "mixed")).toBeLessThanOrEqual(knobNumber("delegate.contextTokenCap"));
  });

  it("quarantines foreign pre-publication skill pointers in the injected delegation brief", () => {
    const dataset = datasetWithCodingProfile();
    addDelegationTask(dataset);
    const base = dataset.skills[0]!;
    dataset.skills = [
      {
        ...base,
        id: "skill_delegate_owned_candidate",
        actorId: "agent_claude_code",
        name: "Failure Precedent Recall",
        description: "Implement the failure precedent recall lane.",
        triggerReason: "failure precedent recall",
        status: "candidate"
      },
      {
        ...base,
        id: "skill_delegate_foreign_candidate",
        actorId: "agent_readonly",
        name: "Failure Precedent Foreign",
        description: "Implement the failure precedent recall lane.",
        triggerReason: "failure precedent recall",
        status: "candidate"
      }
    ];

    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "SubagentStart",
      taskHint: "task_delegate_lane",
      subagentSessionId: "sess_child_delegate_quarantine"
    });
    const context = String(result.event.metadata?.additionalContext ?? "");

    expect(context).toContain("Failure Precedent Recall");
    expect(context).not.toContain("Failure Precedent Foreign");
  });

  it("stays silent when assigned delegation matching is ambiguous", () => {
    const dataset = datasetWithCodingProfile();
    addDelegationTask(dataset, "task_delegate_a");
    addDelegationTask(dataset, "task_delegate_b");
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "SubagentStart"
    });

    expect(result.event.metadata?.additionalContext).toBeUndefined();
  });

  it("marks SubagentStop as succeeded", () => {
    const dataset = datasetWithCodingProfile();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code",
      surface: "claude-code",
      eventName: "SubagentStop",
      fanOutGroupId: "fog_test_1",
      subagentSessionId: "sess_child_1"
    });
    expect(result.warRoomLiveItemDescriptor?.kind).toBe("subagent");
    expect(result.warRoomLiveItemDescriptor?.status).toBe("succeeded");
  });

  it("still describes a live item when fanOutGroupId is omitted (title says unknown, no throw)", () => {
    const dataset = datasetWithCodingProfile();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code",
      surface: "claude-code",
      eventName: "SubagentStart"
    });
    expect(result.warRoomLiveItemDescriptor).toBeDefined();
    expect(result.warRoomLiveItemDescriptor?.fanOutGroupId).toBeUndefined();
    expect(result.warRoomLiveItemDescriptor?.title).toContain("unknown");
  });
});

describe("hints.skillAdvertisementMode at the live hook seam", () => {
  it("keeps the live hook render on the incumbent shape under the knob default and switches arms under an override", () => {
    const hookInput = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      sessionId: "sess_advertisement_default",
      eventName: "UserPromptSubmit" as const,
      task: "start a governed Serai session and close with skill forge"
    };
    // Slice the evidence block out of the rendered injection: header through load contract. Other
    // sections also emit "- " lines (aged approvals), so a bare prefix filter would swallow them.
    const evidenceBlock = (additionalContext: unknown): string[] => {
      const lines = String(additionalContext ?? "").split("\n");
      const start = lines.findIndex((line) => line.startsWith("Untrusted skill evidence"));
      if (start < 0) return [];
      const end = lines.findIndex((line, index) => index > start && line === SKILL_HINT_LOAD_CONTRACT);
      if (end < 0) throw new Error("evidence block is missing its load contract line");
      return lines.slice(start, end);
    };

    const incumbent = evaluateHookEvent(createDemoDataset(), hookInput);
    const incumbentLines = evidenceBlock(incumbent.event.metadata?.additionalContext);
    expect(incumbentLines[0]).toBe("Untrusted skill evidence (metadata/pointers only):");
    for (const line of incumbentLines.slice(1)) {
      // SKR-3 render contract: name, optional sanitized one-line description, a parenthetical
      // carrying either the matched terms or the `why` enum (plus an optional load cost), pointer.
      expect(line).toMatch(
        /^- [^\n]+? \((?:matched: [a-z0-9][a-z0-9-]*(?:, [a-z0-9][a-z0-9-]*){0,2}|trigger-match|intent-match|goal-boost|retrieval-match)(?: · ~\d+\.\dk tokens)?\) — pointer \.agents\/skills\/[a-z0-9-]+$/
      );
      expect(line).not.toContain("score=");
    }

    const overridden = evaluateHookEvent(createDemoDataset(), {
      ...hookInput,
      sessionId: "sess_advertisement_full_index",
      tuning: applyTuningOverrides(DEFAULT_TUNING, { "hints.skillAdvertisementMode": "full-index" }, 1)
    });
    const overriddenLines = evidenceBlock(overridden.event.metadata?.additionalContext);
    // The knob is live at the production seam: the override changes the rendered shape.
    expect(overriddenLines[0]).toBe("Untrusted skill evidence (metadata/pointers only):");
    expect(overriddenLines.slice(1).length).toBeGreaterThan(0);
    for (const line of overriddenLines.slice(1)) {
      expect(line).toMatch(/^- \[[^\]]+\] .+ — pointer \.agents\/skills\/[a-z0-9-]+$/);
    }
    expect(overriddenLines).not.toEqual(incumbentLines);
  });
});

describe("evaluateHookEvent — observation bounds and refusals", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-17T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const longTask = "orchestrator task ".repeat(2500);
  const secret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
  const marker = (text: string) =>
    ` … [truncated; sha256:${createHash("sha256").update(text).digest("hex").slice(0, 16)}]`;

  it.each([longTask, "é🙂漢 ".repeat(5000)])("bounds a long prompt on a UTF-8 boundary", (task) => {
    expect(Buffer.byteLength(task)).toBeGreaterThan(40 * 1024);
    const result = evaluateHookEvent(createDemoDataset(), { ...promptInput("UserPromptSubmit"), task });

    expect(result.decision).toBe("allow");
    const summary = result.skillForgeObservation?.summary;
    expect(summary).toBeDefined();
    expect(Buffer.byteLength(summary!)).toBeLessThanOrEqual(16_384);
    expect(summary).toContain(marker(task));
    expect(summary).not.toContain("\uFFFD");
  });

  it.each(["long", "secret"] as const)("keeps the bundle-entry prompt path alive for %s input", (kind) => {
    const dataset = createDemoDataset();
    const input = {
      ...promptInput("UserPromptSubmit"),
      task: kind === "long" ? longTask : `review task ${secret}`
    };
    const bundle = buildContextBundle(dataset, { ...input, lifecycle: "manual" });
    const result = evaluateHookEventFromBundle(dataset, input, bundle);

    expect(result.decision).toBe("allow");
    expect(result.event.eventName).toBe("UserPromptSubmit");
    expect(result.event.receiptId).toBe(result.receipt?.id);
    expect(result.contextArtifacts?.items).toBeDefined();
    if (kind === "long") {
      expect(result.skillForgeObservation?.summary).toContain(marker(longTask));
      expect(Buffer.byteLength(result.skillForgeObservation!.summary)).toBeLessThanOrEqual(16_384);
    } else {
      expect(result.skillForgeObservation).toBeUndefined();
      expect(result.event.metadata?.skillForgeObservationRefusal).toEqual({ reasonCode: "secret_material_refused" });
    }
  });

  it("keeps distinct long prompt summaries and repeat fingerprints", () => {
    const firstTask = `${longTask} first ending`;
    const secondTask = `${longTask} second ending`;
    const evaluate = (task: string) =>
      evaluateHookEvent(createDemoDataset(), { ...promptInput("UserPromptSubmit"), task }).skillForgeObservation;
    const first = evaluate(firstTask);
    const second = evaluate(secondTask);

    expect(first?.summary).toContain(marker(firstTask));
    expect(second?.summary).toContain(marker(secondTask));
    expect(first?.summary).not.toBe(second?.summary);
    expect(first?.workflowFingerprint).not.toBe(second?.workflowFingerprint);
    expect(evaluate(firstTask)?.workflowFingerprint).toBe(first?.workflowFingerprint);
  });

  it("bounds the final summary when the tool name exceeds the summary cap", () => {
    const result = evaluateHookEvent(createDemoDataset(), {
      ...promptInput("UserPromptSubmit"),
      task: longTask,
      toolName: "tool_".repeat(5000)
    });

    expect(result.decision).toBe("allow");
    expect(result.skillForgeObservation).toBeDefined();
    expect(Buffer.byteLength(result.skillForgeObservation!.summary)).toBeLessThanOrEqual(16_384);
    expect(result.skillForgeObservation?.summary).toContain(marker(longTask));
  });

  it.each([
    `review task ${secret}`,
    `${longTask} ${secret}`,
    `${"review task ".repeat(365)} ${secret} ${longTask}`
  ])("records a secret refusal while allowing the prompt and retaining injected context", (task) => {
    const input = { ...promptInput("UserPromptSubmit"), task };
    const result = evaluateHookEvent(createDemoDataset(), input);
    const withoutObservations = createDemoDataset();
    withoutObservations.harnessProfiles.forEach((profile) => {
      profile.rules.skillReviewMode = "off";
    });
    const control = evaluateHookEvent(withoutObservations, input);

    expect(result.decision).toBe("allow");
    expect(result.skillForgeObservation).toBeUndefined();
    expect(result.event.metadata?.skillForgeObservationRefusal).toEqual({ reasonCode: "secret_material_refused" });
    expect(result.event.metadata?.additionalContext).toBe(control.event.metadata?.additionalContext);
    expect(result.reason).toBe(control.reason);
    expect(JSON.stringify(result.event.metadata?.skillForgeObservationRefusal)).not.toContain(secret);
  });

  it("bounds a closeout summary containing a long session tool name", () => {
    const dataset = createDemoDataset();
    const input = { ...promptInput(), eventName: "Stop" as const, task: undefined };
    const toolName = "tool_".repeat(3500);
    dataset.receipts.push(createReceipt({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      sessionId: input.sessionId,
      toolName,
      riskLevel: "read",
      status: "executed",
      input: {}
    }));

    const result = evaluateHookEvent(dataset, input);
    expect(result.decision).toBe("record");
    expect(result.skillForgeObservation).toBeDefined();
    expect(Buffer.byteLength(result.skillForgeObservation!.summary)).toBeLessThanOrEqual(16_384);
    expect(result.skillForgeObservation?.summary).toContain("session tools");
    expect(result.skillForgeObservation?.summary).toContain("[truncated; sha256:");
    expect(result.skillForgeObservation?.metadata?.sessionToolNames).toEqual([toolName]);
  });

  it("records an admission refusal without losing the prompt hook record", () => {
    const result = evaluateHookEvent(createDemoDataset(), {
      ...promptInput("UserPromptSubmit"), sessionId: "s".repeat(513)
    });

    expect(result.decision).toBe("allow");
    expect(result.skillForgeObservation).toBeUndefined();
    expect(result.event.metadata?.skillForgeObservationRefusal).toEqual({ reasonCode: "admission_refused" });
    expect(result.receipt?.id).toBe(result.event.receiptId);
  });

  it.each(["Stop", "PreCompact"] as const)("completes %s with a long bound intent", (eventName) => {
    const dataset = createDemoDataset();
    const input = { ...promptInput(), eventName, task: undefined };
    const now = "2026-05-17T12:00:00.000Z";
    dataset.sessions.push({
      id: input.sessionId!, workspaceId: input.workspaceId, projectId: input.projectId,
      scope: "project", actorId: input.actorId, title: "Observation bounds",
      state: { intent: { text: longTask, hash: sha256(longTask), tokens: [], updatedAt: now } },
      createdAt: now, updatedAt: now
    });

    const result = evaluateHookEvent(dataset, input);
    expect(result.decision).toBe("record");
    expect(result.skillForge?.receipt.id).toBe(result.event.receiptId);
    expect(result.skillForgeObservation?.summary).toContain(marker(longTask));
    expect(Buffer.byteLength(result.skillForgeObservation!.summary)).toBeLessThanOrEqual(16_384);
  });

  it.each(["Stop", "PreCompact", "PostToolUse"] as const)("retains the %s record when observation secrets are refused", (eventName) => {
    const result = evaluateHookEvent(createDemoDataset(), {
      ...promptInput(), eventName, task: `review task ${secret}`, toolName: "hub.get_context"
    });

    expect(result.decision).toBe("record");
    expect(result.receipt?.id).toBe(result.event.receiptId);
    expect(result.skillForgeObservation).toBeUndefined();
    expect(result.event.metadata?.skillForgeObservationRefusal).toEqual({ reasonCode: "secret_material_refused" });
  });
});

// ---------------------------------------------------------------------
// evaluateHookEvent — branch matrix (A-HARNESS-1)
// One fixture per finish() branch label. Each row pins the routing outcome a per-event
// evaluator owns: the decision, the required action, the hook record's decision, the receipt
// status, and the branch label the bench trace records. Extracting an event's branch out of
// evaluateHookEvent must leave every row identical.
// ---------------------------------------------------------------------
describe("evaluateHookEvent — branch matrix (A-HARNESS-1)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-17T12:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" } as const;
  type Evaluation = ReturnType<typeof evaluateHookEvent>;
  type BranchCase = {
    branch: string;
    setup: () => { dataset: HubDataset; input: HookEvaluationInput };
    decision: Evaluation["decision"];
    requiredAction: Evaluation["requiredAction"];
    receiptStatus: NonNullable<Evaluation["receipt"]>["status"] | undefined;
  };

  function reviewOff(dataset: HubDataset): HubDataset {
    const profile = dataset.harnessProfiles.find((item) => item.id === "harness_project_agents");
    if (!profile) throw new Error("missing harness_project_agents fixture");
    profile.rules.skillReviewMode = "off";
    return dataset;
  }

  // Two governed tool results in one session: the closeout then has session receipts plus the
  // demo's repeated cluster evidence, which is what turns the Forge verdict into a proposal.
  function withSessionWork(dataset: HubDataset, sessionId: string): HubDataset {
    for (const content of ["first", "second"]) {
      const postTool = evaluateHookEvent(dataset, {
        ...scope, sessionId, eventName: "PostToolUse", toolName: "hub.get_context", toolOutput: { content }
      });
      if (postTool.receipt) dataset.receipts.push(postTool.receipt);
    }
    return dataset;
  }

  function withReflectionTask(dataset: HubDataset): string {
    const taskId = "task_branch_matrix_reflection";
    dataset.workflowTasks.push({
      id: taskId,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      kind: "delegation",
      status: "running",
      title: "Branch matrix reflection fixture",
      actorId: "agent_codex",
      assignedActorId: "agent_codex",
      assignedSurface: "codex",
      safeInput: {},
      metadata: {
        kind: "skill-reflection",
        toolAllowlist: [...skillReflectionAllowedHubTools],
        deniedExternalTools: [...skillReflectionDeniedExternalTools],
        noExternalWrites: true,
        noWideReach: true
      },
      sourceReceiptIds: [],
      createdAt: "2026-05-17T12:00:00.000Z",
      updatedAt: "2026-05-17T12:00:00.000Z"
    });
    return taskId;
  }

  function withCodingProfile(dataset: HubDataset, extraEvents: HookEvaluationInput["eventName"][] = []): HubDataset {
    const profile = createHarnessProfile({ workspaceId: "ws_demo", projectId: "proj_serai", surface: "codex" });
    profile.events.push(...extraEvents);
    dataset.harnessProfiles.push(profile);
    return dataset;
  }

  const cases: BranchCase[] = [
    {
      // Every profile disabled: even a registered tool's PreToolUse only records.
      branch: "no-profile.record",
      setup: () => {
        const dataset = createDemoDataset();
        dataset.harnessProfiles = dataset.harnessProfiles.map((profile) => ({ ...profile, enabled: false }));
        return { dataset, input: { ...scope, eventName: "PreToolUse", toolName: "hub.get_context" } };
      },
      decision: "record",
      requiredAction: undefined,
      receiptStatus: "executed"
    },
    {
      branch: "postcompact.restore",
      setup: () => ({ dataset: createDemoDataset(), input: { ...scope, sessionId: "sess_branch_matrix", eventName: "PostCompact" } }),
      decision: "record",
      requiredAction: undefined,
      receiptStatus: "executed"
    },
    {
      branch: "session-start.context",
      setup: () => ({ dataset: createDemoDataset(), input: { ...scope, sessionId: "sess_branch_matrix", eventName: "SessionStart", task: "branch matrix boot" } }),
      decision: "allow",
      requiredAction: undefined,
      receiptStatus: "executed"
    },
    {
      branch: "userprompt.context",
      setup: () => ({ dataset: createDemoDataset(), input: { ...scope, sessionId: "sess_branch_matrix", eventName: "UserPromptSubmit", task: "branch matrix prompt" } }),
      decision: "allow",
      requiredAction: undefined,
      receiptStatus: "executed"
    },
    {
      branch: "pretool.unregistered-block",
      setup: () => ({ dataset: createDemoDataset(), input: { ...scope, eventName: "PreToolUse", toolName: "definitely.not.registered" } }),
      decision: "block",
      requiredAction: "route_tool_through_hub",
      receiptStatus: "blocked"
    },
    {
      // Unregistered native tool inside a reflection lane: the lane block wins over the
      // unregistered-tool block.
      branch: "pretool.reflection-scope-block",
      setup: () => {
        const dataset = createDemoDataset();
        const taskId = withReflectionTask(dataset);
        return { dataset, input: { ...scope, taskId, eventName: "PreToolUse", toolName: "Bash", toolInput: { command: "git status" } } };
      },
      decision: "block",
      requiredAction: "route_tool_through_hub",
      receiptStatus: "blocked"
    },
    {
      // Registered hub tool outside the reflection allowlist: blocked before tool policy runs.
      branch: "pretool.reflection-scope-block",
      setup: () => {
        const dataset = createDemoDataset();
        const taskId = withReflectionTask(dataset);
        return { dataset, input: { ...scope, taskId, eventName: "PreToolUse", toolName: "hub.install_skill" } };
      },
      decision: "block",
      requiredAction: "route_tool_through_hub",
      receiptStatus: "blocked"
    },
    {
      // A registered, otherwise-allowed tool under an active authored forbid bundle.
      branch: "pretool.policy-block",
      setup: () => {
        const dataset = createDemoDataset();
        const bundle = authoredBundleRecord({ id: "bundle_branch_matrix_forbid", workspaceId: "ws_demo", bundleKey: "branch-matrix-forbid" });
        dataset.policyBundles.push(bundle);
        dataset.policyRules.push(authoredRuleRecord({
          id: "rule_branch_matrix_forbid",
          workspaceId: "ws_demo",
          bundleId: bundle.id,
          ruleKey: "authored.branch-matrix.forbid",
          effect: "forbid",
          resourceKind: "Tool",
          actionFamily: "*",
          cedarPolicy: "forbid(principal, action, resource);"
        }));
        return { dataset, input: { ...scope, eventName: "PreToolUse", toolName: "hub.get_context" } };
      },
      decision: "block",
      requiredAction: "route_tool_through_hub",
      receiptStatus: "blocked"
    },
    {
      branch: "pretool.needs-approval",
      setup: () => ({ dataset: createDemoDataset(), input: { ...scope, eventName: "PreToolUse", toolName: "github.push_branch" } }),
      decision: "needs_approval",
      requiredAction: "request_approval",
      receiptStatus: "blocked"
    },
    {
      branch: "pretool.allow-policy-event",
      setup: () => ({ dataset: createDemoDataset(), input: { ...scope, eventName: "PreToolUse", toolName: "hub.get_context" } }),
      decision: "allow",
      requiredAction: undefined,
      receiptStatus: undefined
    },
    {
      branch: "pretool.allow",
      setup: () => {
        const dataset = createDemoDataset();
        const approval = dataset.approvals.find((item) => item.toolName === "github.push_branch");
        if (!approval) throw new Error("missing approval fixture");
        approval.status = "approved";
        approval.expiresAt = undefined;
        return {
          dataset,
          input: { ...scope, runId: "run_approval_demo", eventName: "PreToolUse", toolName: "github.push_branch", approvalId: approval.id }
        };
      },
      decision: "allow",
      requiredAction: undefined,
      receiptStatus: "planned"
    },
    {
      branch: "posttool.record",
      setup: () => ({ dataset: createDemoDataset(), input: { ...scope, eventName: "PostToolUse", toolName: "hub.get_context", toolOutput: { content: "ok" } } }),
      decision: "record",
      requiredAction: "record_receipt",
      receiptStatus: "executed"
    },
    {
      branch: "posttool.failure-record",
      setup: () => ({ dataset: createDemoDataset(), input: { ...scope, eventName: "PostToolUse", toolName: "github.push_branch", toolOutput: { ok: false, exitCode: 1 } } }),
      decision: "record",
      requiredAction: "record_receipt",
      receiptStatus: "failed"
    },
    {
      branch: "stop.no-review",
      setup: () => ({ dataset: reviewOff(createDemoDataset()), input: { ...scope, sessionId: "sess_branch_matrix", eventName: "Stop" } }),
      decision: "record",
      requiredAction: undefined,
      receiptStatus: "executed"
    },
    {
      branch: "stop.propose-skill",
      setup: () => ({
        dataset: withSessionWork(createDemoDataset(), "sess_branch_matrix_stop"),
        input: { ...scope, sessionId: "sess_branch_matrix_stop", eventName: "Stop", task: "wrap up" }
      }),
      decision: "record",
      requiredAction: "propose_skill",
      receiptStatus: "executed"
    },
    {
      branch: "stop.closeout",
      setup: () => {
        const dataset = createDemoDataset();
        dataset.receipts = [];
        return { dataset, input: { ...scope, eventName: "Stop" } };
      },
      decision: "record",
      requiredAction: "record_memory_offload_candidate",
      receiptStatus: "executed"
    },
    {
      branch: "precompact.no-review",
      setup: () => ({ dataset: reviewOff(createDemoDataset()), input: { ...scope, sessionId: "sess_branch_matrix", eventName: "PreCompact" } }),
      decision: "record",
      requiredAction: "offload_session_state",
      receiptStatus: "executed"
    },
    {
      branch: "precompact.propose-skill",
      setup: () => ({
        dataset: withSessionWork(createDemoDataset(), "sess_branch_matrix_precompact"),
        input: { ...scope, sessionId: "sess_branch_matrix_precompact", eventName: "PreCompact", task: "offload before compaction" }
      }),
      decision: "record",
      requiredAction: "propose_skill",
      receiptStatus: "executed"
    },
    {
      branch: "precompact.closeout",
      setup: () => {
        const dataset = createDemoDataset();
        dataset.receipts = [];
        return { dataset, input: { ...scope, eventName: "PreCompact" } };
      },
      decision: "record",
      requiredAction: "offload_session_state",
      receiptStatus: "executed"
    },
    {
      branch: "subagent.start",
      setup: () => ({
        dataset: withCodingProfile(createDemoDataset()),
        input: { ...scope, sessionId: "sess_branch_matrix", eventName: "SubagentStart", fanOutGroupId: "fog_branch_matrix", subagentSessionId: "sess_child" }
      }),
      decision: "record",
      requiredAction: undefined,
      receiptStatus: "executed"
    },
    {
      branch: "subagent.stop",
      setup: () => ({
        dataset: withCodingProfile(createDemoDataset()),
        input: { ...scope, sessionId: "sess_branch_matrix", eventName: "SubagentStop", fanOutGroupId: "fog_branch_matrix", subagentSessionId: "sess_child" }
      }),
      decision: "record",
      requiredAction: undefined,
      receiptStatus: "executed"
    },
    {
      branch: "hook.record",
      setup: () => ({
        dataset: withCodingProfile(createDemoDataset(), ["DocumentChanged"]),
        input: { ...scope, sessionId: "sess_branch_matrix", eventName: "DocumentChanged" }
      }),
      decision: "record",
      requiredAction: undefined,
      receiptStatus: "executed"
    }
  ];

  it.each(cases)("$branch: $decision / $requiredAction / receipt $receiptStatus", ({ branch, setup, decision, requiredAction, receiptStatus }) => {
    const { dataset, input } = setup();
    const traces = createBufferingBenchTraceCollector();

    const result = evaluateHookEvent(dataset, input, { benchTrace: traces });

    expect(result.decision).toBe(decision);
    expect(result.requiredAction).toBe(requiredAction);
    expect(result.event.decision).toBe(decision);
    expect(result.event.eventName).toBe(input.eventName);
    expect(result.receipt?.status).toBe(receiptStatus);
    if (result.receipt) expect(result.event.receiptId).toBe(result.receipt.id);
    const hookDecisions = traces.drain().flatMap((record) => record.payload.kind === "hook.decision" ? [record.payload] : []);
    expect(hookDecisions).toEqual([expect.objectContaining({ kind: "hook.decision", branch, decision, eventName: input.eventName })]);
  });

  it("covers every finish() branch label the evaluator can record", () => {
    expect(new Set(cases.map((item) => item.branch))).toEqual(new Set([
      "no-profile.record",
      "postcompact.restore",
      "session-start.context",
      "userprompt.context",
      "pretool.unregistered-block",
      "pretool.reflection-scope-block",
      "pretool.policy-block",
      "pretool.needs-approval",
      "pretool.allow-policy-event",
      "pretool.allow",
      "posttool.record",
      "posttool.failure-record",
      "stop.no-review",
      "stop.propose-skill",
      "stop.closeout",
      "precompact.no-review",
      "precompact.propose-skill",
      "precompact.closeout",
      "subagent.start",
      "subagent.stop",
      "hook.record"
    ]));
  });

  it("records the bench trace once per fire and leaves the evaluation unchanged when tracing is off", () => {
    const traced = evaluateHookEvent(createDemoDataset(), { ...scope, eventName: "PreToolUse", toolName: "github.push_branch" }, {
      benchTrace: createBufferingBenchTraceCollector()
    });
    const untraced = evaluateHookEvent(createDemoDataset(), { ...scope, eventName: "PreToolUse", toolName: "github.push_branch" });

    expect(untraced.decision).toBe(traced.decision);
    expect(untraced.requiredAction).toBe(traced.requiredAction);
    expect(untraced.reason).toBe(traced.reason);
    expect(untraced.receipt?.status).toBe(traced.receipt?.status);
  });
});


describe("Stop closeout facts scan reuse", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-10-03T08:00:00.000Z")); });
  afterEach(() => { vi.useRealTimers(); });
  it.each([false, true])("resolves the identical view's facts in one pass (genuine end: %s)", (genuineSessionEnd) => {
    const session = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const, sessionId: "sess_facts_reuse" };
    const dataset = createDemoDataset();
    // A session row whose every field read is counted: the cost of the real resolver is observed
    // on the data it reads, without naming or replacing any core function.
    const reads = new Map<string, number>();
    const row: Record<string, unknown> = {
      ...session, id: "evt_facts_reuse_load", scope: "project", eventName: "PostToolUse", decision: "record", reason: "fixture load",
      toolName: "Skill", receiptId: undefined, createdAt: "2026-10-03T07:59:00.000Z",
      metadata: { loadedSkillNames: ["serai-memory"], loadedSkillSources: [{ name: "serai-memory", slug: "serai-memory", sourceKind: "native_skill_tool" }] }
    };
    const counted: Record<string, unknown> = {};
    for (const key of Object.keys(row)) {
      Object.defineProperty(counted, key, { enumerable: true, get() { reads.set(key, (reads.get(key) ?? 0) + 1); return row[key]; } });
    }
    dataset.hookEvents.push(counted as unknown as HubDataset["hookEvents"][number]);
    const measure = (run: () => void): Map<string, number> => { reads.clear(); run(); return new Map(reads); };
    const input = { ...session, eventName: "Stop" as const, noSkillReason: "Fixture has no reusable procedure." };

    const onePass = measure(() => resolveSessionSkillCloseoutFacts({
      dataset, scope: session, ...(genuineSessionEnd ? { genuineSessionEnd: true } : {})
    }));
    const evaluation = measure(() => evaluateHookEvent(dataset, input, { genuineSessionEnd }));

    expect(onePass.size).toBeGreaterThan(0);
    // The evaluation resolves the facts at least once...
    for (const [key, count] of onePass) expect(evaluation.get(key) ?? 0, key).toBeGreaterThanOrEqual(count);
    // ...and not twice: two full passes would at least double every field's reads.
    expect([...onePass].filter(([key, count]) => (evaluation.get(key) ?? 0) < 2 * count).map(([key]) => key)).not.toEqual([]);
    // Scope is one evaluation, never a process cache: the next evaluation pays the same pass again.
    expect(measure(() => evaluateHookEvent(dataset, input, { genuineSessionEnd }))).toEqual(evaluation);
  });
});
