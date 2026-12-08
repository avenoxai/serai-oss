import { describe, expect, it } from "vitest";
import {
  naturalKeyPolicyForTable,
  type NaturalKeyPolicy,
  type NaturalKeyPolicyEntry
} from "../src/supabase/natural-key-policy.js";

class PermanentNaturalKeyConflict extends Error {
  readonly code = "23505";
  readonly permanent = true;

  constructor(readonly table: string, readonly naturalKey: string) {
    super(`${table} violates its registered natural key: ${naturalKey}`);
    this.name = "PermanentNaturalKeyConflict";
  }
}

interface SimulatedWrite {
  status: "inserted" | "healed";
  id: string;
}

class NaturalKeyStoreSimulation {
  private readonly rows = new Map<string, string>();

  write(input: {
    table: string;
    naturalKey: string;
    requestedId: string;
    policy: NaturalKeyPolicy;
  }): SimulatedWrite {
    const rowKey = `${input.table}:${input.naturalKey}`;
    const existingId = this.rows.get(rowKey);
    const effectiveId = input.policy === "deterministic-id"
      ? `deterministic:${rowKey}`
      : input.requestedId;
    if (!existingId) {
      this.rows.set(rowKey, effectiveId);
      return { status: "inserted", id: effectiveId };
    }
    if (existingId === effectiveId) return { status: "healed", id: existingId };

    if (input.policy === "durable-lookup-heal") {
      return { status: "healed", id: existingId };
    }
    if (input.policy === "conflict-target") {
      this.rows.set(rowKey, effectiveId);
      return { status: "healed", id: effectiveId };
    }
    throw new PermanentNaturalKeyConflict(input.table, input.naturalKey);
  }

  count(table: string): number {
    return [...this.rows.keys()].filter((key) => key.startsWith(`${table}:`)).length;
  }
}

function registered(table: string, persistPath: string): NaturalKeyPolicyEntry {
  const matches = naturalKeyPolicyForTable(table).filter((entry) => entry.persistPath === persistPath);
  expect(matches, `${table}:${persistPath} must have exactly one policy`).toHaveLength(1);
  return matches[0]!;
}

function simulateTwoIds(entry: NaturalKeyPolicyEntry, naturalKey: string) {
  const store = new NaturalKeyStoreSimulation();
  const first = store.write({
    table: entry.table,
    naturalKey,
    requestedId: "id-from-writer-a",
    policy: entry.policy
  });
  const second = () => store.write({
    table: entry.table,
    naturalKey,
    requestedId: "id-from-writer-b",
    policy: entry.policy
  });
  return { store, first, second };
}

describe("two ids for one registered natural key", () => {
  it("heals the coach-suppression reference pattern through durable lookup", () => {
    const entry = registered("coach_suppressions", "coach-suppressions.ts");
    expect(entry.policy).toBe("durable-lookup-heal");
    const { store, first, second } = simulateTwoIds(entry, "ws:global:coach-card:seat-1");

    expect(second()).toEqual({ status: "healed", id: first.id });
    expect(store.count(entry.table)).toBe(1);
  });

  it("heals concurrent live skill candidates through durable lookup and id aliasing", () => {
    const entry = registered("skill_candidates", "skills.ts");
    expect(entry.policy).toBe("durable-lookup-heal");
    const { store, first, second } = simulateTwoIds(entry, "ws-1:project-1:canonical-skill");

    expect(second()).toEqual({ status: "healed", id: first.id });
    expect(store.count(entry.table)).toBe(1);
  });

  it("converges the skill-usage reference pattern on its explicit conflict target", () => {
    const entry = registered("skill_usage_records", "skills.ts");
    expect(entry.policy).toBe("conflict-target");
    const { store, first, second } = simulateTwoIds(entry, "ws-1:skill-1");

    expect(first.id).toBe("id-from-writer-a");
    expect(second()).toEqual({ status: "healed", id: "id-from-writer-b" });
    expect(store.count(entry.table)).toBe(1);
  });

  it("registers resource versions as database-serialized allocation, never accepted default ids", () => {
    const entry = registered("resource_versions", "versioning.ts");

    expect(entry.policy).toBe("serialized-allocation");
    expect(entry.rationale).toMatch(/transaction advisory lock/i);
    expect(entry.evidence).toContain("supabase/migrations/20260713004000_atomic_resource_version_append.sql");
  });

  it.each([
    ["agent_handoffs", "sharing.ts", "ws-1:handoff-sha256"],
    ["documents", "documents.ts", "ws-1:project-1:source://brief:active"],
    ["trigger_registrations", "triggers.ts", "ws-1:project-1:managed:github:push:deploy"],
    ["workspace_tuning_overrides", "tuning-overrides.ts", "ws-1:revision-7:active"]
  ])("surfaces %s default-id collisions as permanent conflicts", (table, persistPath, naturalKey) => {
    const entry = registered(table, persistPath);
    expect(entry.policy).toBe("accepted-default-id");
    const { store, second } = simulateTwoIds(entry, naturalKey);

    expect(second).toThrowError(PermanentNaturalKeyConflict);
    try {
      second();
    } catch (error) {
      expect(error).toMatchObject({ code: "23505", permanent: true, table, naturalKey });
    }
    expect(store.count(table)).toBe(1);
  });
});
