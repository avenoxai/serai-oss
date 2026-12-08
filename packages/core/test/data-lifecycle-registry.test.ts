import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  assertDataLifecyclePlanRegistryOperation,
  dataLifecycleRegistry,
  inspectDataLifecycleRegistry,
  lifecycleDurableRelations,
  lifecycleLocalArtifactFamilies,
  resolveLifecycleTerminalPath,
  type LifecycleExecutionBinding,
  type LifecycleRegistryEntry,
  type LifecycleRetainDecision,
  type LifecycleTerminalPath
} from "../src/data-lifecycle/registry.js";
import {
  DATA_LIFECYCLE_POLICY_HASH,
  getLifecycleRelationPolicy,
  lifecycleClassPolicies,
  lifecycleMutationContracts
} from "../src/data-lifecycle/policy.js";

/** Direct-DML owners the canonical resolver still lets run. Read-only view of policy.ts. */
const activeDirectDmlOwners = new Set(
  lifecycleMutationContracts
    .filter((mutationContract) => mutationContract.status === "active")
    .map((mutationContract) => mutationContract.directDmlOwner)
);

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = join(here, "..", "..", "..", "supabase", "migrations");
const migrationSql = readdirSync(migrationsDir)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => readFileSync(join(migrationsDir, name), "utf8"))
  .join("\n")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/--[^\n]*/g, "")
  .toLowerCase();

const migrationRelations = [...new Set(
  [...migrationSql.matchAll(/create table\s+(?:if not exists\s+)?(?:public\.)?([a-z0-9_]+)\s*\(/g)]
    .map((match) => match[1]!)
)].sort();

/**
 * Pinned here rather than imported so the rule cannot follow the source it audits: anything
 * outside this closed list counts as row removal and therefore owes an executable lifecycle.
 * A terminal action added to policy.ts later lands on the demanding side by default.
 */
const retainingTerminalActions = new Set(["retain", "archive", "tier"]);

const stated = (value: string | undefined): boolean => Boolean(value && value.trim());

function validate(entries: readonly LifecycleRegistryEntry[], relations: readonly string[]): string[] {
  const errors: string[] = [];
  const tableEntries = entries.filter((entry) => entry.storeKind === "supabase-table");
  const byRelation = new Map<string, LifecycleRegistryEntry[]>();
  for (const entry of tableEntries) {
    if (!entry.relation) {
      errors.push(`${entry.id}: table entry has no relation`);
      continue;
    }
    byRelation.set(entry.relation, [...(byRelation.get(entry.relation) ?? []), entry]);
    if (entry.scope.kind === "workspace" && !entry.scope.workspaceField) {
      errors.push(`${entry.id}: workspace entry has no isolation field`);
    }
    if (
      entry.hardDelete &&
      (entry.lifecycleClass === "immutable-evidence" || entry.lifecycleClass === "user-resource")
    ) {
      errors.push(`${entry.id}: protected class permits hard deletion`);
    }
    if (entry.lifecycleClass === "derived-index" && !entry.rebuildSource) {
      errors.push(`${entry.id}: derived entry has no rebuild source`);
    }
    // A class that implies row removal must resolve to something that can actually run —
    // selector, executor, and cadence — or to an explicit, costed decision to keep the rows.
    // A class name with nothing behind it is silence one layer down, not a lifecycle.
    const path = entry.terminalPath as LifecycleTerminalPath | undefined;
    if (!path) {
      errors.push(`${entry.id}: entry has no terminal path`);
    } else if (!retainingTerminalActions.has(entry.terminalAction)) {
      if (path.kind === "class-terminal") {
        errors.push(`${entry.id}: mutating class has no executable lifecycle or explicit retain decision`);
      } else if (path.terminalAction !== entry.terminalAction) {
        errors.push(`${entry.id}: terminal path contradicts the classified terminal action`);
      } else if (path.kind === "executable") {
        const bound = path.selectors.length > 0 && path.selectors.every(stated);
        const runnable = path.executors.length > 0 && path.executors.every(stated);
        if (!bound || !runnable || !stated(path.cadence)) {
          errors.push(`${entry.id}: executable terminal path has no bound selector, executor, or cadence`);
        }
      } else if (
        !stated(path.reason) ||
        !stated(path.costDriver) ||
        !stated(path.writeBound) ||
        !stated(path.reviewCadence)
      ) {
        errors.push(`${entry.id}: retain-explicit terminal path is not costed`);
      }
    } else if (path.kind !== "class-terminal") {
      errors.push(`${entry.id}: retained class declares a mutation terminal path`);
    } else if (path.terminalAction !== entry.terminalAction) {
      errors.push(`${entry.id}: terminal path contradicts the classified terminal action`);
    }
  }
  for (const relation of relations) {
    const matches = byRelation.get(relation) ?? [];
    if (matches.length === 0) errors.push(`${relation}: missing registry entry`);
    if (matches.length > 1) errors.push(`${relation}: duplicate registry entries`);
  }
  for (const relation of byRelation.keys()) {
    if (!relations.includes(relation)) errors.push(`${relation}: registry names a missing table`);
  }
  return errors;
}

const executableBinding: LifecycleExecutionBinding = {
  driver: "janitor-store-sweep",
  selectors: ["probe-selector-v1"],
  executors: ["probeSweepOnStore"],
  cadence: "probe cadence"
};

const costedRetain: LifecycleRetainDecision = {
  reason: "probe: nothing can run",
  costDriver: "one row per probe",
  writeBound: "unbounded: probe",
  reviewCadence: "next probe"
};

describe("production data lifecycle registry", () => {
  it("classifies every migration base table exactly once", () => {
    // Non-vacuity guard for the two assertions below (which do the real work). Moves with the
    // Local catalog: 127 after the pending DB02 expand migration added the immutable delivery
    // ledger, 128 after the pending retrieval-maintenance stamp table (W-36-17). The verified
    // live 126-table catalog remains separately tracked in DB_PLAN.md.
    expect(migrationRelations).toHaveLength(128);
    expect(lifecycleDurableRelations).toEqual(migrationRelations);
    expect(validate(dataLifecycleRegistry, migrationRelations)).toEqual([]);
  });

  it("classifies every recognized local artifact family exactly once", () => {
    expect(lifecycleLocalArtifactFamilies).toHaveLength(18);
    expect(new Set(lifecycleLocalArtifactFamilies.map((entry) => entry.id)).size)
      .toBe(lifecycleLocalArtifactFamilies.length);
    expect(lifecycleLocalArtifactFamilies.every((entry) =>
      entry.scope.kind === "host-local" &&
      Boolean(entry.artifactPattern) &&
      entry.lifecycleClass === "runtime-cache"
    )).toBe(true);
    // Host-local families delete on a hot window, so each one owes a real sweeper too.
    for (const entry of lifecycleLocalArtifactFamilies) {
      if (retainingTerminalActions.has(entry.terminalAction)) {
        expect(entry.terminalPath, entry.id).toMatchObject({ kind: "class-terminal" });
        continue;
      }
      expect(entry.terminalPath, entry.id).toMatchObject({
        kind: "executable",
        driver: "local-cache-sweep",
        terminalAction: entry.terminalAction
      });
      const path = entry.terminalPath as Extract<LifecycleTerminalPath, { kind: "executable" }>;
      expect(path.selectors.length, entry.id).toBeGreaterThan(0);
      expect(path.executors, entry.id).toContain(entry.executor);
      expect(path.cadence.trim(), entry.id).not.toBe("");
    }
  });

  it("keeps all closeout-evidence protocol files under one mirror-owned safety unit", () => {
    const entries = lifecycleLocalArtifactFamilies.filter((entry) =>
      entry.artifactPattern?.startsWith("closeout-evidence")
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: "local:closeout-evidence-safety-unit",
      owner: "mirror-closeout-checkpoint",
      artifactPattern: "closeout-evidence*",
      terminalAction: "retain",
      hardDelete: false,
      planner: "mirror-closeout-checkpoint",
      executor: "mirror-closeout-checkpoint",
      terminalPath: { kind: "class-terminal", terminalAction: "retain" }
    });
    expect(entries[0]?.sourceOfTruth).toContain("closeout-evidence.json");
    expect(entries[0]?.sourceOfTruth).toContain("closeout-evidence.backup.json");
    expect(entries[0]?.sourceOfTruth).toContain("closeout-evidence.required");
    expect(entries[0]?.rebuildSource).toBeUndefined();
    expect(entries[0]?.hotWindowDays).toBeUndefined();
  });

  // LOAD-REGRESSION-0925 review F10: the two drain-preserved closeout sidecars the mirror reads
  // beside the closeout-evidence unit, each self-pruned by the mirror rather than swept on a window.
  it.each([
    ["local:closeout-repair-asks", "closeout-repair-asks.json"],
    ["local:closeout-session-rows", "closeout-session-rows.json"]
  ])("registers %s as a mirror-owned retained sidecar", (id, artifactPattern) => {
    const entries = lifecycleLocalArtifactFamilies.filter((entry) => entry.artifactPattern === artifactPattern);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id,
      owner: "mirror-closeout-checkpoint",
      storeKind: "local-artifact",
      terminalAction: "retain",
      hardDelete: false,
      planner: "mirror-closeout-checkpoint",
      executor: "mirror-closeout-checkpoint",
      terminalPath: { kind: "class-terminal", terminalAction: "retain" },
      sdkDisposition: "runtime-only"
    });
    expect(entries[0]?.sourceOfTruth).toContain(artifactPattern);
    expect(entries[0]?.hotWindowDays).toBeUndefined();
  });

  it("rejects missing, duplicate, unknown, unsafe, unscoped, and non-rebuildable entries", () => {
    const first = dataLifecycleRegistry.find((entry) => entry.relation === "documents")!;
    const unsafe: LifecycleRegistryEntry = { ...first, id: "unsafe", hardDelete: true };
    const unscoped: LifecycleRegistryEntry = {
      ...dataLifecycleRegistry.find((entry) => entry.relation === "projects")!,
      id: "unscoped",
      scope: { kind: "workspace", workspaceField: "" }
    };
    const derived: LifecycleRegistryEntry = {
      ...dataLifecycleRegistry.find((entry) => entry.relation === "embedding_docs")!,
      id: "derived",
      rebuildSource: undefined
    };
    const unknown: LifecycleRegistryEntry = {
      ...first,
      id: "unknown",
      relation: "not_a_real_table"
    };
    const withoutDocuments = dataLifecycleRegistry.filter((entry) => entry.relation !== "documents");
    const errors = validate(
      [...withoutDocuments, unsafe, unsafe, unscoped, derived, unknown],
      migrationRelations
    );

    expect(errors).toEqual(expect.arrayContaining([
      "documents: duplicate registry entries",
      "unsafe: protected class permits hard deletion",
      "unscoped: workspace entry has no isolation field",
      "derived: derived entry has no rebuild source",
      "not_a_real_table: registry names a missing table"
    ]));
  });

  it("reports stable class counts under one policy version", () => {
    const report = inspectDataLifecycleRegistry();
    expect(report.policyVersion).toBe("data-lifecycle.v2");
    expect(report.policyHash).toBe(DATA_LIFECYCLE_POLICY_HASH);
    expect(report.policyHash).toMatch(/^[a-f0-9]{64}$/);
    expect(Object.values(report.classCounts).reduce((sum, value) => sum + value, 0))
      .toBe(dataLifecycleRegistry.length);
    expect(Object.values(report.terminalPathCounts).reduce((sum, value) => sum + value, 0))
      .toBe(dataLifecycleRegistry.length);
  });

  it("classifies expiring pure-allow policy decisions as a live projection", () => {
    expect(dataLifecycleRegistry.find((entry) => entry.relation === "policy_decision_events"))
      .toMatchObject({
        lifecycleClass: "live-projection",
        hotWindowDays: 90,
        terminalAction: "delete-after-source",
        hardDelete: true
      });
  });

  it("derives relation classes and compatibility defaults from the canonical policy", () => {
    for (const entry of dataLifecycleRegistry.filter((candidate) => candidate.relation)) {
      const relationPolicy = getLifecycleRelationPolicy(entry.relation!);
      expect(relationPolicy, entry.relation).toBeDefined();
      const classPolicy = lifecycleClassPolicies[relationPolicy!.lifecycleClass];
      expect(entry).toMatchObject({
        lifecycleClass: relationPolicy!.lifecycleClass,
        ageSource: classPolicy.ageSource,
        terminalAction: classPolicy.terminalAction,
        hardDelete: relationPolicy!.genericDeletion === "allowed"
      });
      expect(entry.hotWindowDays).toBe(classPolicy.hotWindowDays);
      expect(entry.sourceOfTruth).toBe(classPolicy.sourceOfTruth);
      expect(entry.rebuildSource).toBe(classPolicy.rebuildSource);
    }
  });
});

describe("data lifecycle terminal paths", () => {
  const durableEntries = dataLifecycleRegistry.filter((entry) => entry.storeKind === "supabase-table");
  const mutatingEntries = durableEntries.filter((entry) =>
    !retainingTerminalActions.has(entry.terminalAction)
  );

  it("gives every mutation-implying relation an executable lifecycle or a stated retain decision", () => {
    // Non-vacuity: five of the eight classes classify their rows for removal.
    expect(mutatingEntries.length).toBeGreaterThan(0);
    const undecided = mutatingEntries.filter((entry) => entry.terminalPath.kind === "class-terminal");
    expect(undecided.map((entry) => entry.relation)).toEqual([]);
    expect(new Set(mutatingEntries.map((entry) => entry.terminalPath.kind)))
      .toEqual(new Set(["executable", "retain-explicit"]));
  });

  it("names the relations something can actually act on today", () => {
    const executable = durableEntries
      .filter((entry) => entry.terminalPath.kind === "executable")
      .map((entry) => entry.relation);
    // Every one of these is reachable from a janitor step or an active frozen-window RPC.
    // `war_room_events` was on this list until 2026-08-25: it shared hook_events' executor
    // (`apply_frozen_hub_event_retention`) and therefore its candidate set. The operator ruled
    // it retained evidence, the SQL was narrowed, and it is now a retain-explicit path with no
    // executor — see the dedicated assertion below.
    expect(executable).toEqual([
      "agent_enrollments",
      "approval_requests",
      "bench_latency_spans",
      "delegation_messages",
      "encrypted_payloads",
      "hook_events",
      "policy_decision_events",
      "runs"
    ]);
    expect(executable).not.toContain("war_room_events");
  });

  it("keeps war-room rows on a retain-explicit path with no executor at all", () => {
    // Before the 2026-08-25 split this entry was `kind: "executable"` bound to
    // `apply_frozen_hub_event_retention`, so every assertion here failed. The retain decision
    // must be a stated, costed one — not the generic "nothing targets it" retain, because the
    // executor DID exist and was removed by operator ruling.
    const warRoom = durableEntries.find((entry) => entry.relation === "war_room_events");
    expect(warRoom, "war_room_events must still be a durable registry entry").toBeDefined();
    const path = warRoom!.terminalPath;
    expect(path.kind).toBe("retain-explicit");
    if (path.kind !== "retain-explicit") throw new Error("unreachable: kind asserted above");
    expect(path.terminalAction).toBe(warRoom!.terminalAction);
    expect(path.reason).toContain("Operator ruling 2026-08-24");
    expect(path.reason).toContain("run_events.war_room_event_id");
    expect(path.reason).toContain("WORM trigger rejects direct UPDATE/DELETE/TRUNCATE");
    expect(path.reason).toContain("implicit FK SET NULL or CASCADE mutations");
    expect(path.writeBound).toMatch(/^(unbounded|bounded)/);
    expect(stated(path.costDriver)).toBe(true);
    expect(stated(path.reviewCadence)).toBe(true);
    // Not the shared boilerplate reason used by relations nothing ever targeted.
    expect(path.reason).not.toContain("Retention is the current decision, not an oversight.");

    // A retain-explicit path must be un-appliable: asking to apply it is a hard refusal, not
    // a silent no-op that would let a future janitor step quietly re-enable deletion.
    // `purge-live-projections` is the janitor operation that used to sweep this relation.
    expect(() => assertDataLifecyclePlanRegistryOperation({
      registryId: "table:war_room_events",
      operation: "purge-live-projections",
      applyEnabled: true
    })).toThrow(/cannot enable apply/);
    // Planning (dry-run) still resolves, so the relation stays visible in lifecycle reports
    // instead of disappearing from the plan surface entirely.
    expect(assertDataLifecyclePlanRegistryOperation({
      registryId: "table:war_room_events",
      operation: "purge-live-projections"
    }).relation).toBe("war_room_events");
  });

  it("binds every executable path to a selector, an executor, and a cadence", () => {
    const executable = durableEntries.filter(
      (entry): entry is LifecycleRegistryEntry & {
        terminalPath: Extract<LifecycleTerminalPath, { kind: "executable" }>;
      } => entry.terminalPath.kind === "executable"
    );
    expect(executable.length).toBeGreaterThan(0);
    for (const entry of executable) {
      const path = entry.terminalPath;
      expect(path.terminalAction, entry.id).toBe(entry.terminalAction);
      expect(path.selectors.every(stated), entry.id).toBe(true);
      expect(path.executors.every(stated), entry.id).toBe(true);
      expect(stated(path.cadence), entry.id).toBe(true);
      if (path.driver === "frozen-window-rpc") {
        // A SQL executor is only real if the canonical policy still lets it run.
        expect(path.executors.every((value) => /^public\.[a-z_]+\(/.test(value)), entry.id).toBe(true);
        expect(path.executors.every((value) => activeDirectDmlOwners.has(value)), entry.id).toBe(true);
        if (path.contractIds.length === 0) {
          // DBG-10, resolved 2026-08-25 — this is correct, not a gap. Read against the
          // effective SQL in 20260725190000_lifecycle_frozen_system_maintenance.sql,
          // `apply_frozen_agent_enrollment_retention` never DELETEs an agent_enrollments row:
          // it SETTLES them (`update public.agent_enrollments set status = 'expired'`) and its
          // only DELETE is `delete from public.workspaces` for the provisional workspace —
          // which is exactly what `frozen-agent-enrollment-expiry:workspaces` declares.
          // `lifecycleMutationContracts` tracks direct delete/truncate DML, so an
          // expire-settle relation legitimately owns zero of them. Adding a
          // `targetRelation: "agent_enrollments"` delete contract would make the declared set
          // diverge from the observed SQL and break the equality guard in
          // janitor-worm-guard.test.ts. Still pinned to the single instance so a relation that
          // genuinely does delete cannot slip in here with no contract.
          expect(entry.relation, entry.id).toBe("agent_enrollments");
          expect(entry.terminalAction, entry.id).toBe("expire-settle");
        }
      }
    }
  });

  it("costs every retain-explicit path instead of defaulting to retain-forever", () => {
    const retained = durableEntries.filter(
      (entry): entry is LifecycleRegistryEntry & {
        terminalPath: Extract<LifecycleTerminalPath, { kind: "retain-explicit" }>;
      } => entry.terminalPath.kind === "retain-explicit"
    );
    expect(retained.length).toBeGreaterThan(0);
    for (const entry of retained) {
      const path = entry.terminalPath;
      expect(path.terminalAction, entry.id).toBe(entry.terminalAction);
      expect(stated(path.reason), entry.id).toBe(true);
      expect(stated(path.costDriver), entry.id).toBe(true);
      expect(stated(path.writeBound), entry.id).toBe(true);
      expect(stated(path.reviewCadence), entry.id).toBe(true);
      // The bound has to be said out loud in either direction, never left implied.
      expect(path.writeBound, entry.id).toMatch(/^(unbounded|bounded)/);
    }
  });

  describe("validate() terminal-path failure modes", () => {
    const failureModes: ReadonlyArray<{
      label: string;
      relation: string;
      id: string;
      mutate: (entry: LifecycleRegistryEntry) => LifecycleRegistryEntry;
      error: string;
    }> = [
      {
        label: "an entry carries no terminal path at all",
        relation: "documents",
        id: "no-path",
        mutate: (entry) => ({
          ...entry,
          id: "no-path",
          terminalPath: undefined as unknown as LifecycleTerminalPath
        }),
        error: "no-path: entry has no terminal path"
      },
      {
        label: "a mutation-implying class falls back to the class terminal action",
        relation: "embedding_docs",
        id: "undecided-mutation",
        mutate: (entry) => ({
          ...entry,
          id: "undecided-mutation",
          terminalPath: { kind: "class-terminal", terminalAction: "retain" }
        }),
        error: "undecided-mutation: mutating class has no executable lifecycle or explicit retain decision"
      },
      {
        label: "a retain-explicit path states no cost",
        relation: "acp_sessions",
        id: "uncosted-retain",
        mutate: (entry) => ({
          ...entry,
          id: "uncosted-retain",
          terminalPath: {
            kind: "retain-explicit",
            terminalAction: "expire-settle",
            ...costedRetain,
            costDriver: "   "
          }
        }),
        error: "uncosted-retain: retain-explicit terminal path is not costed"
      },
      {
        label: "an executable path names no executor",
        relation: "hook_events",
        id: "unbound-executable",
        mutate: (entry) => ({
          ...entry,
          id: "unbound-executable",
          terminalPath: {
            kind: "executable",
            terminalAction: "delete-after-source",
            contractIds: [],
            ...executableBinding,
            executors: []
          }
        }),
        error: "unbound-executable: executable terminal path has no bound selector, executor, or cadence"
      },
      {
        label: "an executable path names no cadence",
        relation: "encrypted_payloads",
        id: "uncadenced-executable",
        mutate: (entry) => ({
          ...entry,
          id: "uncadenced-executable",
          terminalPath: {
            kind: "executable",
            terminalAction: "delete-safe-envelope",
            contractIds: [],
            ...executableBinding,
            cadence: " "
          }
        }),
        error: "uncadenced-executable: executable terminal path has no bound selector, executor, or cadence"
      },
      {
        label: "a terminal path drifts from the classified terminal action",
        relation: "runs",
        id: "drifted-path",
        mutate: (entry) => ({
          ...entry,
          id: "drifted-path",
          terminalPath: {
            kind: "executable",
            terminalAction: "compact-delete",
            contractIds: [],
            ...executableBinding
          }
        }),
        error: "drifted-path: terminal path contradicts the classified terminal action"
      },
      {
        label: "a retained class smuggles in a mutation terminal path",
        relation: "checkpoints",
        id: "retained-with-mutation",
        mutate: (entry) => ({
          ...entry,
          id: "retained-with-mutation",
          terminalPath: {
            kind: "retain-explicit",
            terminalAction: "expire-settle",
            ...costedRetain
          }
        }),
        error: "retained-with-mutation: retained class declares a mutation terminal path"
      },
      {
        label: "a retained class claims the wrong retaining action",
        relation: "audit_events",
        id: "retained-action-drift",
        mutate: (entry) => ({
          ...entry,
          id: "retained-action-drift",
          terminalPath: { kind: "class-terminal", terminalAction: "archive" }
        }),
        error: "retained-action-drift: terminal path contradicts the classified terminal action"
      }
    ];

    it.each(failureModes)("fails CI when $label", ({ relation, mutate, error }) => {
      const original = dataLifecycleRegistry.find((entry) => entry.relation === relation);
      expect(original, relation).toBeDefined();
      const entries = [
        ...dataLifecycleRegistry.filter((entry) => entry.relation !== relation),
        mutate(original!)
      ];
      // Exactly one error: the rule fires on the injected defect and nothing else moves.
      expect(validate(entries, migrationRelations)).toEqual([error]);
    });
  });

  describe("resolveLifecycleTerminalPath()", () => {
    it("refuses a mutation-implying relation that names neither an executor nor a retain decision", () => {
      expect(() => resolveLifecycleTerminalPath({
        subject: "embedding_docs",
        lifecycleClass: "derived-index",
        bindings: {},
        retainDecisions: {}
      })).toThrow(/Missing executable lifecycle for embedding_docs.*Silence is not a lifecycle/s);
    });

    it("refuses an active mutation contract that nothing drives", () => {
      expect(() => resolveLifecycleTerminalPath({
        subject: "hook_events",
        lifecycleClass: "live-projection",
        bindings: {},
        retainDecisions: {}
      })).toThrow(/hook_events has active mutation contracts .* but no declared execution binding/);
    });

    it("refuses a relation claimed as both executable and retained", () => {
      expect(() => resolveLifecycleTerminalPath({
        subject: "runs",
        lifecycleClass: "workflow-control",
        bindings: { runs: executableBinding },
        retainDecisions: { runs: costedRetain }
      })).toThrow(/runs is both executable and retained/);
    });

    it.each([
      ["no selector", { ...executableBinding, selectors: [] }, /declares no bound selector/],
      ["a blank selector", { ...executableBinding, selectors: ["  "] }, /declares no bound selector/],
      ["no executor", { ...executableBinding, executors: [] }, /declares no executor/],
      ["no cadence", { ...executableBinding, cadence: "" }, /declares no cadence/]
    ] as const)("refuses an execution binding with %s", (_label, binding, expected) => {
      expect(() => resolveLifecycleTerminalPath({
        subject: "sessions",
        lifecycleClass: "workflow-control",
        bindings: { sessions: binding },
        retainDecisions: {}
      })).toThrow(expected);
    });

    it("refuses a SQL executor the canonical policy no longer lets run", () => {
      expect(() => resolveLifecycleTerminalPath({
        subject: "sessions",
        lifecycleClass: "workflow-control",
        bindings: {
          sessions: {
            driver: "frozen-window-rpc",
            selectors: ["probe-selector-v1"],
            executors: ["public.purge_expired_policy_decision_events()"],
            cadence: "probe cadence"
          }
        },
        retainDecisions: {}
      })).toThrow(/does not own the exact sessions.*expire-settle tuple/);
    });

    it("refuses an active SQL executor owned by another relation and terminal action", () => {
      expect(() => resolveLifecycleTerminalPath({
        subject: "policy_decision_events",
        lifecycleClass: "live-projection",
        bindings: {
          policy_decision_events: {
            driver: "frozen-window-rpc",
            selectors: ["wrong-relation-selector-v1"],
            executors: ["public.apply_frozen_bench_telemetry_compaction(timestamptz,timestamptz,text)"],
            cadence: "probe cadence"
          }
        },
        retainDecisions: {}
      })).toThrow(/does not own the exact policy_decision_events.*delete-after-source tuple/);
    });

    it.each([
      ["reason", { ...costedRetain, reason: "" }],
      ["costDriver", { ...costedRetain, costDriver: " " }],
      ["writeBound", { ...costedRetain, writeBound: "" }],
      ["reviewCadence", { ...costedRetain, reviewCadence: "\t" }]
    ] as const)("refuses a retain decision missing %s", (field, decision) => {
      expect(() => resolveLifecycleTerminalPath({
        subject: "sessions",
        lifecycleClass: "workflow-control",
        bindings: {},
        retainDecisions: { sessions: decision }
      })).toThrow(new RegExp(`is not costed; missing ${field}`));
    });

    it("refuses stale ledger entries on a class that already retains its rows", () => {
      expect(() => resolveLifecycleTerminalPath({
        subject: "documents",
        lifecycleClass: "user-resource",
        bindings: { documents: executableBinding },
        retainDecisions: {}
      })).toThrow(/execution binding for documents is stale: archive does not remove rows/);

      expect(() => resolveLifecycleTerminalPath({
        subject: "documents",
        lifecycleClass: "user-resource",
        bindings: {},
        retainDecisions: { documents: costedRetain }
      })).toThrow(/retain decision for documents is stale: archive already retains rows/);
    });

    it("resolves a retained class to its class terminal action", () => {
      expect(resolveLifecycleTerminalPath({
        subject: "audit_events",
        lifecycleClass: "immutable-evidence",
        bindings: {},
        retainDecisions: {}
      })).toEqual({ kind: "class-terminal", terminalAction: "tier" });
    });

    it("attaches the active contract ids that back an executable SQL path", () => {
      const path = resolveLifecycleTerminalPath({
        subject: "policy_decision_events",
        lifecycleClass: "live-projection"
      });
      expect(path).toMatchObject({
        kind: "executable",
        terminalAction: "delete-after-source",
        driver: "frozen-window-rpc",
        contractIds: ["frozen-policy-expiry"]
      });
      // The disabled legacy RPC must not read as an executor.
      expect((path as Extract<LifecycleTerminalPath, { kind: "executable" }>).contractIds)
        .not.toContain("legacy-policy-expiry");
    });

    it("treats an unrecognized terminal action as row removal until someone says otherwise", () => {
      expect(() => resolveLifecycleTerminalPath({
        subject: "sessions",
        lifecycleClass: "workflow-control",
        terminalAction: "shred" as never,
        bindings: {},
        retainDecisions: {}
      })).toThrow(/Class workflow-control implies shred/);
    });
  });
});
