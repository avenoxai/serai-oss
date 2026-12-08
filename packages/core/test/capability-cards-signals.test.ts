import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildCoachSuggestions,
  capabilityCardPrereqsPass,
  coachSuggestionKey
} from "../src/coach.js";
import { createCoachSuppression } from "../src/coach-suppression.js";
import {
  CAPABILITY_MOMENT_ROWS,
  DORMANT_CAPABILITY_MOMENT_KINDS,
  capabilityMomentForKind,
  capabilityMomentsForKind
} from "../src/capability-cards/moments.js";
import { capabilityCardBySlug } from "../src/capability-cards/registry.js";
import { computeDomainUsage } from "../src/capability-cards/usage.js";
import { createDemoDataset } from "../src/fixtures.js";
import type { CapabilityCard } from "../src/capability-cards/types.js";
import type { HubDataset, SkillForgeCluster, ToolCallReceipt } from "../src/types.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const NOW = "2026-06-07T10:00:00.000Z";

function makeReceipt(overrides: Partial<ToolCallReceipt> = {}): ToolCallReceipt {
  return {
    id: overrides.id ?? `rcpt_${Math.abs(hashId(`${overrides.toolName ?? "hub_invoke_tool"}:${overrides.inputHash ?? "x"}`))}`,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    toolName: "hub_invoke_tool",
    riskLevel: "read",
    inputHash: "deadbeef",
    status: "executed",
    startedAt: NOW,
    ...overrides
  };
}

function makeCluster(overrides: Partial<SkillForgeCluster> = {}): SkillForgeCluster {
  return {
    id: "cluster_test_1",
    workspaceId: WS,
    scope: "project",
    projectId: PROJECT,
    workflowFingerprint: "deploy-and-verify",
    observationIds: ["obs_1", "obs_2", "obs_3", "obs_4"],
    observationCount: 4,
    sessionCount: 2,
    actorIds: [ACTOR],
    signalKinds: [],
    recommendedAction: "create-umbrella-skill",
    confidence: 0.85,
    createdAt: NOW,
    updatedAt: NOW,
    // A new-skill cluster needs a usable proposal name to surface a forge card (FORGE-NOISE-0925 F2).
    metadata: { candidateSlug: "deploy-and-verify" },
    ...overrides
  };
}

function hashId(value: string): number {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) | 0;
  }
  return hash;
}

function blankCoachDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.skillForgeClusters = [];
  dataset.checkpoints = [];
  dataset.receipts = [];
  dataset.coachSuppressions = [];
  return dataset;
}

function seedReadActivity(dataset: HubDataset, count = 5): void {
  dataset.receipts = Array.from({ length: count }, (_unused, index) =>
    makeReceipt({ id: `read_${index}`, riskLevel: "read", inputHash: `read_${index}` })
  );
}

function checkpointCard(): CapabilityCard {
  const card = capabilityCardBySlug("checkpoints-versions");
  if (!card) throw new Error("checkpoints-versions card missing");
  return card;
}

describe("capability moment map", () => {
  it("keeps every moment kind unique and anchored to a registered capability card", () => {
    const momentKinds = CAPABILITY_MOMENT_ROWS.map((row) => row.momentKind);

    expect(new Set(momentKinds).size).toBe(momentKinds.length);
    for (const row of CAPABILITY_MOMENT_ROWS) {
      expect(capabilityCardBySlug(row.cardSlug), `${row.momentKind} points to missing card ${row.cardSlug}`).toBeDefined();
    }
    expect(capabilityMomentForKind("destructive-no-checkpoint")?.cardSlug).toBe("checkpoints-versions");
    expect(capabilityMomentsForKind("skill-forge-cluster")).toEqual([
      { momentKind: "skill-forge-cluster", cardSlug: "skills-loop" }
    ]);
    expect(capabilityMomentForKind("memory-write-guard")?.cardSlug).toBe("memory");
    expect(capabilityMomentForKind("skill-write-guard")?.cardSlug).toBe("skills-loop");
    expect(capabilityMomentForKind("fleet-write-boundary")?.cardSlug).toBe("delegation-fleet");
    expect(capabilityMomentForKind("approval-gate-hit")?.cardSlug).toBe("approvals");
    expect(capabilityMomentForKind("retry-loop")?.cardSlug).toBe("scratchpad");
    expect(capabilityMomentForKind("unlogged-session")?.cardSlug).toBe("worklog");
    expect(capabilityMomentForKind("concurrent-agents")?.cardSlug).toBe("war-room");
    expect(capabilityMomentForKind("retro-question")?.cardSlug).toBe("receipts-audit");
    expect(capabilityMomentForKind("unfinished-handoff")?.cardSlug).toBe("handoffs");
    expect(capabilityMomentForKind("direct-connector-ask")?.cardSlug).toBe("governed-routing");
    expect(capabilityMomentForKind("direct-bypass-observed")?.cardSlug).toBe("governed-routing");
    // The bypass rollup is a distinct kind from the per-call connector ask, even though both
    // teach the same card — reusing one kind would collide their suppression keys.
    expect(capabilityMomentForKind("direct-bypass-observed")?.momentKind).not.toBe("direct-connector-ask");
  });

  // RDM1001-30: half the catalogued moments have no Coach emitter. They stay catalogued and are
  // named dormant; this fails when an emitter is added or removed without the dormant set moving.
  it("marks exactly the moments Coach never emits as dormant", () => {
    const coachSource = readFileSync(new URL("../src/coach.ts", import.meta.url), "utf8");
    const constants = new Map(
      [...coachSource.matchAll(/const (\w+): CapabilityMomentKind = "([a-z-]+)"/g)].map((match) => [match[1]!, match[2]!])
    );
    const emitted = new Set<string>([
      ...[...coachSource.matchAll(/pushMoment\(\s*"([a-z-]+)"/g)].map((match) => match[1]!),
      ...[...coachSource.matchAll(/(?:pushMoment\(\s*|momentKind:\s*)([A-Z_]+_MOMENT)\b/g)]
        .map((match) => constants.get(match[1]!))
        .filter((kind): kind is string => kind !== undefined)
    ]);
    const catalogued = CAPABILITY_MOMENT_ROWS.map((row) => row.momentKind);

    expect([...DORMANT_CAPABILITY_MOMENT_KINDS].sort()).toEqual([
      "approval-gate-hit", "direct-connector-ask", "fleet-write-boundary", "memory-write-guard",
      "secret-write-guard", "skill-forge-cluster", "skill-write-guard"
    ]);
    expect([...emitted].filter((kind) => DORMANT_CAPABILITY_MOMENT_KINDS.has(kind as never))).toEqual([]);
    expect(catalogued.filter((kind) => !emitted.has(kind) && !DORMANT_CAPABILITY_MOMENT_KINDS.has(kind)).sort()).toEqual([]);
    expect([...emitted].filter((kind) => !(catalogued as readonly string[]).includes(kind))).toEqual([]);
    expect(emitted.size + DORMANT_CAPABILITY_MOMENT_KINDS.size).toBe(catalogued.length);
  });
});

describe("buildCoachSuggestions — capability-unused signal", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("fires only for unused card domains with relevant task or intent tokens", () => {
    const usedDomain = blankCoachDataset();
    seedReadActivity(usedDomain, 4);
    usedDomain.receipts.push(makeReceipt({ id: "used_versions", toolName: "hub_create_checkpoint", riskLevel: "write" }));
    expect(
      buildCoachSuggestions({
        dataset: usedDomain,
        workspaceId: WS,
        projectId: PROJECT,
        now: NOW,
        domainUsage: computeDomainUsage(usedDomain.receipts),
        promptTokens: ["destructive rollback restore checkpoint"],
        capabilityCards: [checkpointCard()],
        options: { maxSuggestions: 5 }
      }).some((suggestion) => suggestion.signalClass === "capability-unused")
    ).toBe(false);

    const noTokenMatch = blankCoachDataset();
    seedReadActivity(noTokenMatch);
    expect(
      buildCoachSuggestions({
        dataset: noTokenMatch,
        workspaceId: WS,
        projectId: PROJECT,
        now: NOW,
        domainUsage: computeDomainUsage(noTokenMatch.receipts),
        promptTokens: ["write docs quickly"],
        capabilityCards: [checkpointCard()],
        options: { maxSuggestions: 5 }
      }).some((suggestion) => suggestion.signalClass === "capability-unused")
    ).toBe(false);

    const relevantUnused = blankCoachDataset();
    seedReadActivity(relevantUnused);
    const suggestion = buildCoachSuggestions({
      dataset: relevantUnused,
      workspaceId: WS,
      projectId: PROJECT,
      now: NOW,
      domainUsage: computeDomainUsage(relevantUnused.receipts),
      promptTokens: ["destructive rollback restore checkpoint"],
      capabilityCards: [checkpointCard()],
      options: { maxSuggestions: 5 }
    }).find((candidate) => candidate.signalClass === "capability-unused");

    expect(suggestion).toMatchObject({
      suggestionKey: coachSuggestionKey("capability-unused", "checkpoints-versions:proj_serai"),
      action: "adopt-capability",
      title: checkpointCard().title,
      howTo: {
        durablePath: checkpointCard().agentDo.durablePath,
        tool: checkpointCard().agentDo.tool
      }
    });
    expect(suggestion?.expectedValue).toBe(16.5);
  });

  it("applies EV threshold edges for card utility", () => {
    const dataset = blankCoachDataset();
    seedReadActivity(dataset);
    const input = {
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      domainUsage: computeDomainUsage(dataset.receipts),
      promptTokens: ["destructive rollback restore checkpoint"],
      capabilityCards: [checkpointCard()]
    };

    expect(buildCoachSuggestions({ ...input, options: { showThreshold: 17 } })).toEqual([]);
    expect(buildCoachSuggestions({ ...input, options: { showThreshold: 16 } })).toHaveLength(1);
  });

  it("honors suppression anti-join for capability-unused keys", () => {
    const dataset = blankCoachDataset();
    seedReadActivity(dataset);
    const key = coachSuggestionKey("capability-unused", "checkpoints-versions:proj_serai");
    const { record } = createCoachSuppression({
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      suggestionKey: key,
      signalClass: "capability-unused",
      now: NOW
    });
    dataset.coachSuppressions.push(record);

    expect(
      buildCoachSuggestions({
        dataset,
        workspaceId: WS,
        projectId: PROJECT,
        now: NOW,
        domainUsage: computeDomainUsage(dataset.receipts),
        promptTokens: ["destructive rollback restore checkpoint"],
        options: { maxSuggestions: 5 }
      }).some((suggestion) => suggestion.suggestionKey === key)
    ).toBe(false);
  });

  it("is deterministic under vi.setSystemTime when now is injected by the clock", () => {
    const dataset = blankCoachDataset();
    seedReadActivity(dataset);
    const input = {
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      domainUsage: computeDomainUsage(dataset.receipts),
      promptTokens: ["destructive rollback restore checkpoint"],
      options: { maxSuggestions: 5 }
    };

    expect(buildCoachSuggestions(input)).toEqual(buildCoachSuggestions(input));
  });

  it("gates card prereqs before a capability can teach", () => {
    const dataset = blankCoachDataset();
    dataset.keyRecords = [];
    dataset.projectToolBindings = [];
    seedReadActivity(dataset);
    const card: CapabilityCard = {
      ...checkpointCard(),
      slug: "prereq-test",
      prereqs: [
        { kind: "min-receipts", count: 6 },
        { kind: "encryption-configured" },
        { kind: "extension-bound", toolNamePrefix: "github" }
      ]
    };

    expect(capabilityCardPrereqsPass({ card, dataset, workspaceId: WS, projectId: PROJECT, inScopeReceipts: dataset.receipts })).toBe(false);
    dataset.receipts.push(makeReceipt({ id: "read_5", riskLevel: "read" }));
    expect(capabilityCardPrereqsPass({ card, dataset, workspaceId: WS, projectId: PROJECT, inScopeReceipts: dataset.receipts })).toBe(false);

    dataset.keyRecords.push({
      id: "key_prereq",
      workspaceId: WS,
      scope: "project",
      projectId: PROJECT,
      keyScope: "project",
      provider: "env-master-kek",
      keyRef: "env://SERAI_MASTER_KEK",
      algorithm: "aes-256-gcm",
      status: "active",
      version: 1,
      createdAt: NOW
    });
    dataset.projectToolBindings.push({
      id: "binding_prereq",
      workspaceId: WS,
      scope: "project",
      projectId: PROJECT,
      installId: "install_prereq",
      catalogEntryId: "catalog_prereq",
      toolSlug: "github-push",
      toolId: "github_push",
      allowedSurfaces: ["codex"],
      status: "active",
      boundBy: ACTOR,
      boundAt: NOW
    });

    expect(capabilityCardPrereqsPass({ card, dataset, workspaceId: WS, projectId: PROJECT, inScopeReceipts: dataset.receipts })).toBe(true);
  });
});

describe("buildCoachSuggestions — capability-moment signal", () => {
  it("wires the destructive-no-checkpoint moment through the existing checkpoint scan", () => {
    const dataset = blankCoachDataset();
    dataset.receipts = [
      makeReceipt({ id: "destructive_1", riskLevel: "destructive" }),
      makeReceipt({ id: "destructive_2", riskLevel: "destructive" }),
      makeReceipt({ id: "destructive_3", riskLevel: "destructive" }),
      makeReceipt({ id: "write_1", riskLevel: "write" }),
      makeReceipt({ id: "write_2", riskLevel: "write" })
    ];

    const suggestions = buildCoachSuggestions({
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      now: NOW,
      promptTokens: [],
      options: { maxSuggestions: 5 }
    });
    const moment = suggestions.find((suggestion) => suggestion.signalClass === "capability-moment");

    expect(suggestions.some((suggestion) => suggestion.signalClass === "checkpoint-unused")).toBe(true);
    expect(moment).toMatchObject({
      suggestionKey: coachSuggestionKey("capability-moment", "checkpoints-versions:destructive-no-checkpoint"),
      action: "adopt-capability",
      confidence: 0.95,
      expectedValue: 16.5,
      evidence: { metrics: { destructiveReceipts: 3, utilitySeconds: 30 } }
    });
  });

  it("honors suppression anti-join for capability-moment keys", () => {
    const dataset = blankCoachDataset();
    dataset.receipts = [
      makeReceipt({ id: "destructive_1", riskLevel: "destructive" }),
      makeReceipt({ id: "destructive_2", riskLevel: "destructive" }),
      makeReceipt({ id: "destructive_3", riskLevel: "destructive" }),
      makeReceipt({ id: "write_1", riskLevel: "write" }),
      makeReceipt({ id: "write_2", riskLevel: "write" })
    ];
    const key = coachSuggestionKey("capability-moment", "checkpoints-versions:destructive-no-checkpoint");
    const { record } = createCoachSuppression({
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      suggestionKey: key,
      signalClass: "capability-moment",
      now: NOW
    });
    dataset.coachSuppressions.push(record);

    const suggestions = buildCoachSuggestions({
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      now: NOW,
      promptTokens: [],
      options: { maxSuggestions: 5 }
    });

    expect(suggestions.some((suggestion) => suggestion.suggestionKey === key)).toBe(false);
    expect(suggestions.some((suggestion) => suggestion.signalClass === "checkpoint-unused")).toBe(true);
  });
});

describe("capability teaching controls and legacy behavior", () => {
  it("capabilityTeaching:false disables only the new classes", () => {
    const dataset = blankCoachDataset();
    dataset.skillForgeClusters = [makeCluster()];
    dataset.receipts = [
      makeReceipt({ id: "destructive_1", riskLevel: "destructive" }),
      makeReceipt({ id: "destructive_2", riskLevel: "destructive" }),
      makeReceipt({ id: "destructive_3", riskLevel: "destructive" }),
      makeReceipt({ id: "write_1", riskLevel: "write" }),
      makeReceipt({ id: "write_2", riskLevel: "write" })
    ];

    const suggestions = buildCoachSuggestions({
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      now: NOW,
      domainUsage: computeDomainUsage(dataset.receipts),
      promptTokens: ["destructive rollback restore checkpoint"],
      options: { capabilityTeaching: false, maxSuggestions: 5 }
    });

    expect(suggestions.map((suggestion) => suggestion.signalClass)).toEqual(
      expect.arrayContaining(["skill-forge-cluster", "checkpoint-unused"])
    );
    expect(suggestions.some((suggestion) => suggestion.signalClass === "capability-unused")).toBe(false);
    expect(suggestions.some((suggestion) => suggestion.signalClass === "capability-moment")).toBe(false);
  });

  it("does not emit new capability classes when callers omit the new inputs", () => {
    const dataset = blankCoachDataset();
    dataset.receipts = [
      makeReceipt({ id: "destructive_1", riskLevel: "destructive" }),
      makeReceipt({ id: "destructive_2", riskLevel: "destructive" }),
      makeReceipt({ id: "destructive_3", riskLevel: "destructive" }),
      makeReceipt({ id: "write_1", riskLevel: "write" }),
      makeReceipt({ id: "write_2", riskLevel: "write" })
    ];

    expect(
      buildCoachSuggestions({
        dataset,
        workspaceId: WS,
        projectId: PROJECT,
        now: NOW,
        options: { maxSuggestions: 5 }
      }).map((suggestion) => suggestion.signalClass)
    ).toEqual(["checkpoint-unused"]);
  });

  it("keeps maxSuggestions as the final cap across old and new candidates", () => {
    const dataset = blankCoachDataset();
    dataset.skillForgeClusters = [makeCluster()];
    seedReadActivity(dataset);

    const suggestions = buildCoachSuggestions({
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      now: NOW,
      domainUsage: computeDomainUsage(dataset.receipts),
      promptTokens: ["destructive rollback restore checkpoint"],
      options: { maxSuggestions: 1 }
    });

    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]?.signalClass).toBe("skill-forge-cluster");
  });
});
