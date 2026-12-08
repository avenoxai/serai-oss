import { describe, expect, it, vi } from "vitest";
import {
  expandSemanticInvalidationSections,
  invalidationSectionsForTables,
  NON_HYDRATED_WRITE_TABLES,
  REFRESH_DOCUMENT_ROW_WINDOW,
  REFRESH_EVENT_WINDOW,
  REFRESH_ROW_WINDOW,
  refreshDocumentRowWindow,
  refreshEventWindow,
  refreshRowWindow,
  refreshRowWindowForTable,
  refreshSectionsForSupabaseTable,
  refreshSectionsForSupabaseTables,
  SUPABASE_RPC_WRITE_TABLES,
  SUPABASE_REFRESH_SECTIONS_BY_TABLE
} from "../src/supabase-store.js";
import { drainUnknownTableFullInvalidationCount } from "../src/supabase/refresh-config.js";

describe("Supabase refresh windows", () => {
  it("keeps the established defaults when env values are absent or blank", () => {
    expect(refreshEventWindow({})).toBe(REFRESH_EVENT_WINDOW);
    expect(refreshRowWindow({ SERAI_REFRESH_ROW_WINDOW: "   " })).toBe(REFRESH_ROW_WINDOW);
    expect(refreshDocumentRowWindow({})).toBe(REFRESH_DOCUMENT_ROW_WINDOW);
  });

  it("resolves positive env overrides and floors fractional values", () => {
    expect(refreshEventWindow({ SERAI_REFRESH_EVENT_WINDOW: "750" })).toBe(750);
    expect(refreshRowWindow({ SERAI_REFRESH_ROW_WINDOW: "432.9" })).toBe(432);
    expect(refreshDocumentRowWindow({ SERAI_REFRESH_DOCUMENT_ROW_WINDOW: "275" })).toBe(275);
  });

  it.each(["garbage", "0", "0.5", "-1", "Infinity"])("falls back for invalid value %s", (raw) => {
    expect(refreshEventWindow({ SERAI_REFRESH_EVENT_WINDOW: raw })).toBe(REFRESH_EVENT_WINDOW);
    expect(refreshRowWindow({ SERAI_REFRESH_ROW_WINDOW: raw })).toBe(REFRESH_ROW_WINDOW);
    expect(refreshDocumentRowWindow({ SERAI_REFRESH_DOCUMENT_ROW_WINDOW: raw })).toBe(REFRESH_DOCUMENT_ROW_WINDOW);
  });

  it("resolves a table-specific row window before the global override", () => {
    expect(refreshRowWindowForTable("sessions", {
      SERAI_REFRESH_ROW_WINDOW: "7",
      SERAI_REFRESH_ROW_WINDOW_SESSIONS: "5"
    })).toBe(5);
  });

  it("uses the global row window when the table-specific override is absent", () => {
    expect(refreshRowWindowForTable("sessions", {
      SERAI_REFRESH_ROW_WINDOW: "7"
    })).toBe(7);
  });

  it.each(["", "garbage", "0", "0.5", "-1", "Infinity"])(
    "falls back from invalid table-specific value %s to the resolved global window",
    (raw) => {
      expect(refreshRowWindowForTable("sessions", {
        SERAI_REFRESH_ROW_WINDOW: "7",
        SERAI_REFRESH_ROW_WINDOW_SESSIONS: raw
      })).toBe(7);
    }
  );
});

describe("Supabase refresh table map", () => {
  it("expands semantic invalidations without the physical kernel shortcut", () => {
    expect(expandSemanticInvalidationSections([])).toEqual([]);
    expect(expandSemanticInvalidationSections(["memory"])).toEqual(["memory"]);
    expect(expandSemanticInvalidationSections(["kernel"])).toEqual(["kernel"]);
    expect(expandSemanticInvalidationSections(["knowledge"])).toEqual([
      "knowledge",
      "documents",
      "contextSources",
      "retrieval",
      "memory",
      "skills",
      "skillUsage",
      "goals",
      "operations",
      "handoffs"
    ]);
    expect(expandSemanticInvalidationSections(["knowledge", "documents", "knowledge"]))
      .toEqual(expandSemanticInvalidationSections(["knowledge"]));
  });

  it("expands each composite invalidation only to its declared semantic facets", () => {
    expect(expandSemanticInvalidationSections(["governance"])).toEqual([
      "governance",
      "tuning",
      "approvals",
      "receipts",
      "policy",
      "resourceAudience",
      "encryption"
    ]);
    expect(expandSemanticInvalidationSections(["execution"])).toEqual([
      "execution",
      "scratchpad",
      "executionControl",
      "executionEvents"
    ]);
    expect(expandSemanticInvalidationSections(["executionControl"])).toEqual(["executionControl"]);
    expect(expandSemanticInvalidationSections(["metrics"])).toEqual(["metrics"]);
  });

  it("maps changed tables to their canonical refresh sections", () => {
    expect(refreshSectionsForSupabaseTable("memories")).toEqual(["memory"]);
    expect(refreshSectionsForSupabaseTable("public.tool_call_receipts")).toEqual(["receipts"]);
    expect(refreshSectionsForSupabaseTable('"resource_versions"')).toEqual(["versionLedger"]);
    expect(refreshSectionsForSupabaseTable("resource_version_heads")).toEqual(["versionLedger"]);
    expect(refreshSectionsForSupabaseTable("skill_forge_observations")).toEqual([
      "skillForgeObservationWindow",
      "skillForgeObservations"
    ]);
    expect(refreshSectionsForSupabaseTable("skill_attribution_events")).toEqual(["skillUsage"]);
    expect(refreshSectionsForSupabaseTable("workspace_members")).toEqual(["kernel"]);
    expect(refreshSectionsForSupabaseTable("hook_events")).toEqual(["host"]);
    expect(refreshSectionsForSupabaseTable("bench_latency_spans")).toEqual(["metrics"]);
  });

  it("deduplicates sections across a realtime debounce batch", () => {
    expect(refreshSectionsForSupabaseTables([
      "memories",
      "facts",
      "tool_call_receipts",
      "public.memories"
    ])).toEqual(["memory", "receipts"]);
  });

  it("covers representative high-churn and scope-critical tables", () => {
    expect(SUPABASE_REFRESH_SECTIONS_BY_TABLE.run_events).toEqual(["execution"]);
    expect(SUPABASE_REFRESH_SECTIONS_BY_TABLE.document_chunks).toEqual(["documents"]);
    expect(SUPABASE_REFRESH_SECTIONS_BY_TABLE.projects).toEqual(["kernel"]);
    expect(SUPABASE_REFRESH_SECTIONS_BY_TABLE.approval_requests).toEqual(["approvals"]);
    expect(SUPABASE_REFRESH_SECTIONS_BY_TABLE.skill_outcome_events).toEqual(["skillUsage"]);
    expect(SUPABASE_REFRESH_SECTIONS_BY_TABLE.health_score_snapshots).toEqual(["executionControl"]);
    expect(SUPABASE_REFRESH_SECTIONS_BY_TABLE.resource_version_heads).toEqual(["versionLedger"]);
    expect(SUPABASE_REFRESH_SECTIONS_BY_TABLE.skill_forge_observations).toEqual([
      "skillForgeObservationWindow",
      "skillForgeObservations"
    ]);
  });

  it("invalidates mapped tables precisely and treats non-hydrated writes as no-ops", () => {
    expect(invalidationSectionsForTables(["memories", "public.documents"])).toEqual({
      sections: ["memory", "documents"],
      clearAll: false
    });
    expect(invalidationSectionsForTables(["bench_traces", "embedding_memories"])).toEqual({
      sections: [],
      clearAll: false
    });
  });

  it("clears all freshness for unknown tables", () => {
    drainUnknownTableFullInvalidationCount();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(invalidationSectionsForTables(["memories", "public.future_table"])).toEqual({
        sections: ["memory"],
        clearAll: true
      });
      expect(drainUnknownTableFullInvalidationCount()).toBe(1);
      expect(warn).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(
        "[serai] unknown Supabase write table future_table; clearing all freshness stamps"
      );
    } finally {
      warn.mockRestore();
      drainUnknownTableFullInvalidationCount();
    }
  });

  it("keeps every bounded write RPC table either hydrated or explicitly non-hydrated", () => {
    for (const tables of Object.values(SUPABASE_RPC_WRITE_TABLES)) {
      if (tables === "*") continue;
      for (const table of tables) {
        expect(
          refreshSectionsForSupabaseTable(table).length > 0 || NON_HYDRATED_WRITE_TABLES.has(table),
          `${table} must map to a refresh section or be explicitly non-hydrated`
        ).toBe(true);
      }
    }
    expect(SUPABASE_RPC_WRITE_TABLES.enroll_agent).toBe("*");
  });

  it("tracks both tables written by atomic scratchpad intake", () => {
    expect(SUPABASE_RPC_WRITE_TABLES.scratchpad_intake_atomic).toEqual([
      "scratchpad_notes",
      "scratchpad_note_occurrences"
    ]);
    expect(SUPABASE_RPC_WRITE_TABLES.scratchpad_intake_atomic_v2).toEqual([
      "scratchpad_notes",
      "scratchpad_note_occurrences"
    ]);
    expect(NON_HYDRATED_WRITE_TABLES.has("scratchpad_note_occurrences")).toBe(true);
    for (const rpc of ["scratchpad_intake_atomic", "scratchpad_intake_atomic_v2"] as const) {
      expect(invalidationSectionsForTables(SUPABASE_RPC_WRITE_TABLES[rpc]!)).toEqual({
        sections: ["scratchpad"],
        clearAll: false
      });
    }
  });

  it("invalidates the exact lifecycle tables written by frozen maintenance RPCs", () => {
    // Every frozen-lifecycle PLAN rpc is read-only: it materializes its candidate set into
    // pg_temp staging tables that die with the transaction, and only the paired apply rpc
    // touches durable rows. A non-empty write set here would invalidate live cache sections
    // on a call that changed nothing.
    for (const planRpc of [
      "plan_frozen_policy_retention",
      "plan_frozen_hub_event_retention",
      "plan_frozen_agent_enrollment_retention",
      "plan_bench_telemetry_compaction"
    ] as const) {
      expect(SUPABASE_RPC_WRITE_TABLES[planRpc]).toEqual([]);
      expect(invalidationSectionsForTables(SUPABASE_RPC_WRITE_TABLES[planRpc]!)).toEqual({
        sections: [],
        clearAll: false
      });
    }
    expect(SUPABASE_RPC_WRITE_TABLES.apply_frozen_bench_telemetry_compaction).toEqual([
      "metric_snapshots",
      "bench_latency_spans"
    ]);
    // Frozen retention remains hook-only. The legacy purge signature is fail-closed and has
    // no write metadata: advertising even hook_events would preserve a runtime mutation
    // capability that 20260912060847 deliberately removed.
    expect(SUPABASE_RPC_WRITE_TABLES.apply_frozen_hub_event_retention).toEqual(["hook_events"]);
    expect(SUPABASE_RPC_WRITE_TABLES.purge_expired_hub_events).toBeUndefined();
    expect(SUPABASE_RPC_WRITE_TABLES.apply_frozen_hub_event_retention)
      .not.toContain("war_room_events");

    // DBG-10: `apply_frozen_agent_enrollment_retention` keeps the unbounded wildcard on
    // purpose. Its only DELETE is `delete from public.workspaces` for the provisional
    // workspace, and workspaces is the cascade root for the workspace-scoped catalog, so a
    // bounded list here would UNDER-invalidate. Verified against the effective SQL in
    // 20260725190000_lifecycle_frozen_system_maintenance.sql, which never deletes an
    // agent_enrollments row — it settles them with `set status = 'expired'`.
    expect(SUPABASE_RPC_WRITE_TABLES.apply_frozen_agent_enrollment_retention).toBe("*");
    expect(invalidationSectionsForTables(
      SUPABASE_RPC_WRITE_TABLES.apply_frozen_bench_telemetry_compaction!
    )).toEqual({
      sections: ["metrics"],
      clearAll: false
    });
  });
});
