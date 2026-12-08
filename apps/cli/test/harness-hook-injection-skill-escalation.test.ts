import { afterEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import type { HubDataset } from "@serai/core";
import {
  MAX_SKILLS_STATE_VERBS,
  renderSessionStartSkillsState,
  renderSkillEscalationAge
} from "../src/harness-hook.js";
import { summarizeEscalatedPersonalSkillSync } from "../src/harness-hook-core.js";

// W1-C (DESIGN §12 N4/N7). The SessionStart skills sentence gains a third clause for personal-tree
// sync escalations — ledger rows on `status: "conflict"` waiting for a human. The ledger row IS the
// escalation state of record and `lastSyncedAt` IS the escalation time; there is no `sync-conflict`
// work-item kind yet, so nothing here reads work items.

const PERSONAL_ROOT = join("/home", "op", ".agents", "skills");

type SkillSyncLedgerRow = HubDataset["skillSyncStates"][number];

function ledgerRow(overrides: Partial<SkillSyncLedgerRow> & { slug: string }): SkillSyncLedgerRow {
  return {
    id: `sync_${overrides.slug}`,
    workspaceId: "ws_demo",
    scope: "global",
    surface: "codex",
    rootPath: join(PERSONAL_ROOT, overrides.slug),
    contentSha: "sha-placeholder",
    lastSyncedAt: "2026-09-01T00:00:00.000Z",
    status: "conflict",
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
    ...overrides
  } as SkillSyncLedgerRow;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("renderSkillEscalationAge", () => {
  it.each([
    ["2026-09-01T00:00:00.000Z", "2026-09-12T00:00:00.000Z", "11d"],
    ["2026-09-11T00:00:00.000Z", "2026-09-12T00:00:00.000Z", "1d"],
    ["2026-09-11T23:00:00.000Z", "2026-09-12T00:00:00.000Z", "<1d"],
    ["2026-09-12T00:00:00.000Z", "2026-09-12T00:00:00.000Z", "<1d"]
  ])("renders %s at %s as %s", (oldestAt, now, expected) => {
    expect(renderSkillEscalationAge(oldestAt, new Date(now))).toBe(expected);
  });

  it("claims no age for an unparseable or clock-skewed future timestamp", () => {
    expect(renderSkillEscalationAge("not-a-date", new Date("2026-09-12T00:00:00.000Z"))).toBeUndefined();
    expect(renderSkillEscalationAge("2026-09-13T00:00:00.000Z", new Date("2026-09-12T00:00:00.000Z"))).toBeUndefined();
  });
});

describe("summarizeEscalatedPersonalSkillSync", () => {
  const scope = { personalRoot: PERSONAL_ROOT, workspaceId: "ws_demo", projectId: "proj_serai" };

  it("returns undefined when nothing escalated", () => {
    expect(summarizeEscalatedPersonalSkillSync([], scope)).toBeUndefined();
    expect(
      summarizeEscalatedPersonalSkillSync([ledgerRow({ slug: "alpha", status: "synced" })], scope)
    ).toBeUndefined();
  });

  it("counts only conflict rows and reports the oldest escalation time", () => {
    const summary = summarizeEscalatedPersonalSkillSync(
      [
        ledgerRow({ slug: "alpha", lastSyncedAt: "2026-09-05T00:00:00.000Z" }),
        ledgerRow({ slug: "beta", lastSyncedAt: "2026-09-02T00:00:00.000Z" }),
        ledgerRow({ slug: "gamma", lastSyncedAt: "2026-09-09T00:00:00.000Z" }),
        ledgerRow({ slug: "delta", status: "local-changed", lastSyncedAt: "2026-08-01T00:00:00.000Z" }),
        ledgerRow({ slug: "epsilon", status: "queued", lastSyncedAt: "2026-08-01T00:00:00.000Z" })
      ],
      scope
    );

    expect(summary).toEqual({ count: 3, oldestAt: "2026-09-02T00:00:00.000Z" });
  });

  it("ignores conflicts in a tree the daemon's watcher does not own", () => {
    const summary = summarizeEscalatedPersonalSkillSync(
      [
        ledgerRow({ slug: "alpha" }),
        ledgerRow({ slug: "repo-skill", rootPath: join("/work", "repo", ".agents", "skills", "repo-skill") }),
        ledgerRow({ slug: "claude-skill", surface: "claude-code", rootPath: join("/home", "op", ".claude", "skills", "claude-skill") }),
        // A sibling directory that merely shares the root's prefix is outside the root.
        ledgerRow({ slug: "decoy", rootPath: `${PERSONAL_ROOT}-backup` })
      ],
      scope
    );

    expect(summary).toEqual({ count: 1, oldestAt: "2026-09-01T00:00:00.000Z" });
  });

  it("counts a project-scoped row only inside its own project", () => {
    const rows = [
      ledgerRow({ slug: "alpha" }),
      ledgerRow({ slug: "foreign-ws", workspaceId: "ws_other" }),
      ledgerRow({ slug: "foreign-proj", scope: "project", projectId: "proj_other" }),
      ledgerRow({ slug: "same-proj", scope: "project", projectId: "proj_serai" })
    ];

    // `alpha` (global) + `same-proj` (this project). The foreign workspace and the foreign
    // project are both out, matching the skill-sync planner's own `inScope` predicate.
    expect(summarizeEscalatedPersonalSkillSync(rows, scope)).toEqual({
      count: 2,
      oldestAt: "2026-09-01T00:00:00.000Z"
    });
    // A project-scoped row must not leak into a global session; the global row still counts.
    expect(
      summarizeEscalatedPersonalSkillSync(rows, { ...scope, projectId: undefined })
    ).toEqual({ count: 1, oldestAt: "2026-09-01T00:00:00.000Z" });
  });

  it("omits oldestAt entirely when no row carries a parseable escalation time", () => {
    const summary = summarizeEscalatedPersonalSkillSync(
      [ledgerRow({ slug: "alpha", lastSyncedAt: "garbage" })],
      scope
    );

    expect(summary?.count).toBe(1);
    // Regression for review MAJOR-2: the first cut substituted `new Date(0)`, which the renderer
    // aged to `oldest 20708d` — a fabricated 56-year-old escalation.
    expect(summary?.oldestAt).toBeUndefined();
  });

  it("keeps the oldest PARSEABLE time when only some rows are garbage", () => {
    const summary = summarizeEscalatedPersonalSkillSync(
      [
        ledgerRow({ slug: "alpha", lastSyncedAt: "garbage" }),
        ledgerRow({ slug: "beta", lastSyncedAt: "2026-09-04T00:00:00.000Z" })
      ],
      scope
    );

    expect(summary).toEqual({ count: 2, oldestAt: "2026-09-04T00:00:00.000Z" });
  });

  it("counts distinct slugs, not ledger rows", () => {
    // One slug legitimately carries a global row AND a project row in the same workspace; both are
    // in scope, but the operator has ONE skill to triage (review MINOR-3, DESIGN §11 S8 per-slug).
    const summary = summarizeEscalatedPersonalSkillSync(
      [
        ledgerRow({ slug: "alpha", lastSyncedAt: "2026-09-05T00:00:00.000Z" }),
        ledgerRow({ slug: "alpha", scope: "project", projectId: "proj_serai", lastSyncedAt: "2026-09-03T00:00:00.000Z" }),
        ledgerRow({ slug: "beta", lastSyncedAt: "2026-09-06T00:00:00.000Z" })
      ],
      scope
    );

    expect(summary).toEqual({ count: 2, oldestAt: "2026-09-03T00:00:00.000Z" });
  });

  it("feeds the renderer through the REAL producer path without fabricating an age", () => {
    // MAJOR-2's actual defect was only observable end to end: the renderer-only test below passes
    // garbage straight in, which production never does.
    const summary = summarizeEscalatedPersonalSkillSync(
      [ledgerRow({ slug: "alpha", lastSyncedAt: "garbage" })],
      scope
    );
    const line = renderSessionStartSkillsState({
      ...(summary ? { escalated: summary } : {}),
      now: new Date("2026-09-12T00:00:00.000Z")
    });

    expect(line).toBe("skills: 1 escalated — `hub skill doctor`.");
    expect(line).not.toContain("20708d");
    expect(line).not.toContain("oldest");
  });
});

describe("renderSessionStartSkillsState — escalation clause", () => {
  const now = new Date("2026-09-12T00:00:00.000Z");

  it("renders the count, the age, and the verb that triages it", () => {
    const line = renderSessionStartSkillsState({
      escalated: { count: 2, oldestAt: "2026-09-09T00:00:00.000Z" },
      now
    });

    expect(line).toBe("skills: 2 escalated, oldest 3d — `hub skill doctor`.");
  });

  it("is absent when the count is zero", () => {
    expect(renderSessionStartSkillsState({ escalated: { count: 0, oldestAt: "2026-09-09T00:00:00.000Z" }, now }))
      .toBeUndefined();
    expect(renderSessionStartSkillsState({ now })).toBeUndefined();
  });

  it("sits after the existing clauses, and two clauses still render exactly two verbs", () => {
    const line = renderSessionStartSkillsState({
      divergedSlugs: ["alpha"],
      escalated: { count: 1, oldestAt: "2026-09-10T00:00:00.000Z" },
      surface: "codex",
      now
    });

    expect(line).toBe(
      "skills: 1 shipped copy locally modified — `hub update --include-local-modified`;" +
      " 1 escalated, oldest 2d — `hub skill doctor`."
    );
  });

  it("holds the two-verb ceiling when all three conditions hold, dropping the drift verb", () => {
    const line = renderSessionStartSkillsState({
      divergedSlugs: ["alpha"],
      localChanges: 2,
      escalated: { count: 1, oldestAt: "2026-09-10T00:00:00.000Z" },
      surface: "codex",
      now
    });

    // Regression for review MAJOR-1: the first cut rendered THREE verbs here and a test pinned it.
    // Escalation outranks push outranks drift, so the drift clause is the one that loses its verb —
    // it is the condition the auto-update nudge above this sentence already heals.
    expect(line).toBe(
      "skills: 1 shipped copy locally modified;" +
      " 2 local skill changes not in the hub — `hub sync-skills`;" +
      " 1 escalated, oldest 2d — `hub skill doctor`."
    );
    expect(line?.match(/`hub [^`]+`/g)).toEqual(["`hub sync-skills`", "`hub skill doctor`"]);
  });

  it("never renders more than MAX_SKILLS_STATE_VERBS commands, across every condition matrix", () => {
    for (const diverged of [[], ["alpha"]]) {
      for (const unstamped of [[], ["beta"]]) {
        for (const localChanges of [0, 2]) {
          for (const escalated of [0, 3]) {
            for (const autoUpdateIncomplete of [false, true]) {
              const line = renderSessionStartSkillsState({
                divergedSlugs: diverged,
                unstampedSlugs: unstamped,
                localChanges,
                ...(escalated ? { escalated: { count: escalated, oldestAt: "2026-09-01T00:00:00.000Z" } } : {}),
                autoUpdateIncomplete,
                surface: "codex",
                now
              });
              const verbs = line?.match(/`hub [^`]+`/g) ?? [];
              expect(verbs.length).toBeLessThanOrEqual(MAX_SKILLS_STATE_VERBS);
            }
          }
        }
      }
    }
  });

  it("honours the auto-update interlock: no second diagnosis verb in one sentence", () => {
    const line = renderSessionStartSkillsState({
      divergedSlugs: ["alpha"],
      unstampedSlugs: ["beta"],
      autoUpdateIncomplete: true,
      escalated: { count: 4, oldestAt: "2026-09-01T00:00:00.000Z" },
      surface: "codex",
      now
    });

    expect(line).toContain("auto-update incomplete for codex — see `hub doctor`");
    expect(line).toContain("4 escalated, oldest 11d");
    // The interlock already routed to `hub doctor`; the clause rides it rather than adding a
    // second diagnosis command (the documented two-verb ceiling).
    expect(line).not.toContain("hub skill doctor");
    expect(line).not.toContain("hub update");
  });

  it("drops the age when the escalation timestamp is unusable but keeps the count", () => {
    expect(renderSessionStartSkillsState({ escalated: { count: 3, oldestAt: "garbage" }, now }))
      .toBe("skills: 3 escalated — `hub skill doctor`.");
  });

  it("stays silent in hub-owned mode, where the hub's own sync is the only authority", () => {
    expect(
      renderSessionStartSkillsState({
        hubOwnedSync: { pushed: 0, pulled: 0, conflicts: 0 },
        escalated: { count: 5, oldestAt: "2026-09-01T00:00:00.000Z" },
        now
      })
    ).toBeUndefined();
  });
});
