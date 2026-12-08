import { describe, expect, it } from "vitest";
import { buildLifecyclePlan } from "../src/data-lifecycle/plan.js";
import {
  assertDataLifecyclePlanRegistryOperation,
  dataLifecycleRegistry,
  type LifecycleRegistryEntry,
  type LifecycleTerminalPath
} from "../src/data-lifecycle/registry.js";

const NOW = "2026-08-20T00:00:00.000Z";
const LATER = "2026-08-20T00:15:00.000Z";

interface PlanItemSeed {
  id: string;
  registryId: string;
  operation: string;
  queryId?: string;
  candidateIds?: string[];
  applyEnabled?: boolean;
}

function planWith(items: PlanItemSeed[]) {
  return buildLifecyclePlan({
    planId: "registry-contract-plan",
    authority: { kind: "system-maintenance", authorityId: "system-maintenance:agent_codex" },
    scope: { workspaceId: "ws_demo", level: "system" },
    actorId: "agent_codex",
    surface: "codex",
    createdAt: NOW,
    expiresAt: LATER,
    idempotencyKey: "registry-contract-plan",
    requestFingerprintVersion: "janitor-plan-request.v1",
    requestFingerprint: "a".repeat(64),
    items: items.map((item) => {
      const candidateIds = item.candidateIds ?? [];
      return {
        id: item.id,
        registryId: item.registryId,
        operation: item.operation,
        queryId: item.queryId ?? `registry-contract:${item.id}`,
        candidateIds,
        eligibleRows: candidateIds.length,
        estimatedBytes: candidateIds.length * 512,
        estimateStatus: "estimated" as const,
        applyEnabled: item.applyEnabled ?? false,
        blockedCandidateIds: [],
        holdIds: []
      };
    })
  });
}

const tableEntries = dataLifecycleRegistry.filter((entry) => entry.storeKind === "supabase-table");

type ExecutableEntry = LifecycleRegistryEntry & {
  terminalPath: Extract<LifecycleTerminalPath, { kind: "executable" }>;
};

const executableEntries = tableEntries.filter(
  (entry): entry is ExecutableEntry => entry.terminalPath.kind === "executable"
);

const retainedEntries = tableEntries.filter((entry) => entry.terminalPath.kind === "retain-explicit");

/** Deterministic candidate rows: three per relation, so eligibility is never zero. */
function seedCandidates(entry: LifecycleRegistryEntry): string[] {
  return [1, 2, 3].map((index) => `${entry.relation}-row-${index}`);
}

describe("data lifecycle registry planner contract", () => {
  it("drives every executable classification to a terminal, apply-enabled result over real rows", () => {
    // Non-vacuity: the executable set must not be empty, or the assertions below prove nothing.
    expect(executableEntries.length).toBeGreaterThan(0);

    const plan = planWith(executableEntries.map((entry, index) => ({
      id: `executable-item-${index}`,
      registryId: entry.id,
      operation: entry.terminalAction,
      // Plan through the selector the registry declares, not an ad-hoc query id.
      queryId: entry.terminalPath.selectors[0]!,
      candidateIds: seedCandidates(entry),
      applyEnabled: true
    })));

    expect(plan.items).toHaveLength(executableEntries.length);
    expect(plan.totals.eligibleRows).toBe(executableEntries.length * 3);
    expect(plan.totals.eligibleRows).toBeGreaterThan(0);
    expect(plan.totals.blockedRows).toBe(0);
    expect(plan.totals.estimatedBytes).toBe(executableEntries.length * 3 * 512);

    for (const [index, item] of plan.items.entries()) {
      const entry = executableEntries[index]!;
      expect(item.registryId, entry.id).toBe(entry.id);
      expect(item.applyEnabled, entry.id).toBe(true);
      expect(item.eligibleRows, entry.id).toBe(3);
      expect(item.candidateIds, entry.id).toEqual(seedCandidates(entry).sort());
      expect(item.blockedCandidateIds, entry.id).toEqual([]);
      expect(item.selectorHash, entry.id).toMatch(/^[a-f0-9]{64}$/);
      expect(entry.terminalPath.selectors, entry.id).toContain(item.queryId);
      // The plan can only act because a named executor exists behind the classification.
      expect(entry.terminalPath.executors.length, entry.id).toBeGreaterThan(0);
      expect(entry.terminalPath.cadence.trim(), entry.id).not.toBe("");
      const resolved = assertDataLifecyclePlanRegistryOperation({
        registryId: item.registryId,
        operation: item.operation,
        applyEnabled: true
      });
      expect(resolved.terminalAction, entry.id).toBe(entry.terminalAction);
    }
  });

  it("rebinds the frozen selector when the eligible rows change", () => {
    const entry = executableEntries[0]!;
    const item = (candidateIds: string[]) => ({
      id: "selector-binding",
      registryId: entry.id,
      operation: entry.terminalAction,
      queryId: entry.terminalPath.selectors[0]!,
      candidateIds,
      applyEnabled: true
    });
    const first = planWith([item(seedCandidates(entry))]);
    const repeated = planWith([item(seedCandidates(entry))]);
    const narrowed = planWith([item(seedCandidates(entry).slice(0, 2))]);

    expect(repeated.items[0]!.selectorHash).toBe(first.items[0]!.selectorHash);
    expect(narrowed.items[0]!.selectorHash).not.toBe(first.items[0]!.selectorHash);
    expect(narrowed.totals.eligibleRows).toBe(2);
  });

  it("admits every durable classification for read-only planning, which is diagnosis and not coverage", () => {
    // This sweep proves the classification/operation contract holds for all 126 relations. It
    // deliberately does NOT prove any of them can act: apply stays off, and the assertion below
    // pins how much of the registry is still un-executable.
    const plan = planWith(tableEntries.map((entry, index) => ({
      id: `registry-item-${index}`,
      registryId: entry.id,
      operation: entry.terminalAction
    })));

    expect(plan.items).toHaveLength(tableEntries.length);
    expect(new Set(tableEntries.map((entry) => entry.id)).size).toBe(tableEntries.length);
    expect(plan.items.every((item) => item.applyEnabled)).toBe(false);
    expect(plan.totals.eligibleRows).toBe(0);
    expect(tableEntries.filter((entry) => entry.relation === "skill_forge_observations")).toHaveLength(1);
    expect(retainedEntries.length).toBeGreaterThan(executableEntries.length);
  });

  it("refuses to enable apply for a relation with no executable lifecycle", () => {
    const retained = retainedEntries[0]!;
    expect(() => planWith([{
      id: "retain-explicit-apply",
      registryId: retained.id,
      operation: retained.terminalAction,
      candidateIds: seedCandidates(retained),
      applyEnabled: true
    }])).toThrow(/cannot enable apply.*no executable lifecycle.*retain-explicit/s);

    // The same item is still plannable read-only, so the gap stays visible instead of hidden.
    const visible = planWith([{
      id: "retain-explicit-plan",
      registryId: retained.id,
      operation: retained.terminalAction,
      candidateIds: seedCandidates(retained)
    }]);
    expect(visible.items[0]).toMatchObject({ applyEnabled: false, eligibleRows: 3 });
  });

  it("refuses apply for every retain-explicit relation, not just the first", () => {
    for (const retained of retainedEntries) {
      expect(() => assertDataLifecyclePlanRegistryOperation({
        registryId: retained.id,
        operation: retained.terminalAction,
        applyEnabled: true
      }), retained.id).toThrow(/cannot enable apply/);
    }
  });

  it("rejects an operation that contradicts the registry classification", () => {
    expect(() => planWith([{
      id: "skill-forge-wrong-action",
      registryId: "table:skill_forge_observations",
      operation: "expire"
    }])).toThrow(/registry classification.*derived-index.*rebuild-delete/i);
  });

  it("rejects unknown and local-only registry ids from durable plans", () => {
    expect(() => planWith([{
      id: "unknown-entry",
      registryId: "table:not_registered",
      operation: "expire"
    }])).toThrow(/not present in the data lifecycle registry/i);

    expect(() => planWith([{
      id: "local-entry",
      registryId: "local:snapshot",
      operation: "delete-after-source"
    }])).toThrow(/owned by local-cache-lifecycle/i);
  });
});
