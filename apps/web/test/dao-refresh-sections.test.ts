import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readDashboardDaoFamily } from "./helpers/dashboard-dao-family";

// Pins the per-DAO Supabase refresh scoping contract. An unsectioned
// loadRuntimeStore()/refresh() hydrates the ENTIRE ~74-query workspace dataset on every
// page render — the single biggest driver of slow hub navigation. Each read DAO must
// hydrate only the facets it actually consumes (kernel is always force-included by
// shouldRefreshSection, so viewer auth stays correct).
//
// Equally load-bearing in the other direction: any path that appends a resource version
// (document saves, graph mutations) MUST stay on a full unsectioned refresh unless its
// validation/write fan-out has a deliberately complete section list. Read paths that only
// inspect the version ledger should ask for the explicit "versionLedger" hydration section.

function read(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

function functionSource(source: string, name: string): string {
  const start = source.indexOf(`function ${name}`);
  expect(start, `missing function ${name}`).toBeGreaterThanOrEqual(0);
  const nextExport = source.indexOf("\nexport ", start + `function ${name}`.length);
  return source.slice(start, nextExport === -1 ? undefined : nextExport);
}

describe("section-scoped DAO refreshes (hub navigation hot path)", () => {
  it("documents DAO scopes reads to knowledge + governance", () => {
    const source = read("../lib/dao/documents.ts");
    expect(source).toContain(
      'const DOCUMENT_READ_SECTIONS: RuntimeRefreshOptions["sections"] = ["knowledge", "governance"]'
    );
    const scopedCalls = source.match(/loadStore\(\{ workspaceId, projectId \}, \{ sections: DOCUMENT_READ_SECTIONS \}\)/g) ?? [];
    expect(scopedCalls.length).toBe(7);
  });

  it("triggers DAO scopes dashboard + trigger/inbound writes to execution", () => {
    const source = read("../lib/dao/triggers.ts");
    expect(source).toContain('const TRIGGER_SECTIONS: RuntimeRefreshOptions["sections"] = ["execution"]');
    for (const name of ["triggerDashboardRecord", "registerTriggerRecord", "recordInboundEventRecord"]) {
      expect(functionSource(source, name)).toContain("{ sections: TRIGGER_SECTIONS }");
    }
    // The post-write reconcile refresh must be scoped too, or the savings evaporate.
    expect(functionSource(source, "refreshStore")).toContain("{ sections: TRIGGER_SECTIONS }");
  });

  it.each([
    ["extensions", "../lib/dao/extensions.ts", '{ sections: ["capabilities"] }'],
    ["recipes", "../lib/dao/recipes.ts", '{ sections: ["capabilities", "knowledge"] }'],
    ["sharing", "../lib/dao/sharing.ts", '{ sections: ["governance", "knowledge", "capabilities"] }'],
    ["owner-elevation", "../lib/dao/owner-elevation.ts", '{ sections: ["governance"] }'],
    ["agents", "../lib/dao/agents.ts", '{ sections: ["kernel"] }'],
    ["workflows", "../lib/dao/workflows.ts", '{ sections: ["execution"] }'],
    ["run-events", "../lib/dao/run-events.ts", '{ sections: ["execution"] }'],
    ["approvals", "../lib/dao/approvals.ts", '{ sections: ["governance"] }'],
    ["operations", "../lib/dao/operations.ts", '{ sections: ["operations", "execution"] }']
  ])("%s DAO passes a scoped sections array to loadRuntimeStore", (_name, path, expected) => {
    expect(read(path)).toContain(expected);
  });

  it("war-room scopes emits to execution and snapshots to execution + resource audience", () => {
    const source = read("../lib/dao/war-room.ts");
    expect(source).toContain('const WAR_ROOM_EMIT_SECTIONS: RuntimeRefreshOptions["sections"] = ["execution"]');
    expect(source).toContain('const WAR_ROOM_SNAPSHOT_SECTIONS: RuntimeRefreshOptions["sections"] = ["execution", "resourceAudience"]');
    expect(functionSource(source, "loadEmitStore")).toContain("{ sections: WAR_ROOM_EMIT_SECTIONS }");
    expect(functionSource(source, "loadSnapshotStore")).toContain("{ sections: WAR_ROOM_SNAPSHOT_SECTIONS }");
  });

  it("graph read snapshots hydrate the projection and live-overlay facets without a full-store refresh", () => {
    const source = read("../lib/dao/graph.ts");
    expect(source).toContain('const GRAPH_BASE_SECTIONS: RuntimeRefreshOptions["sections"] = [');
    for (const section of [
      "approvals",
      "capabilities",
      "documents",
      "goals",
      "handoffs",
      "receipts",
      "resourceAudience",
      "skills",
      "versionLedger",
      "workspace"
    ]) {
      expect(source).toContain(`"${section}"`);
    }
    expect(source).toContain('const GRAPH_LIVE_SECTIONS: RuntimeRefreshOptions["sections"] = [...GRAPH_BASE_SECTIONS, "execution"]');
    expect(functionSource(source, "loadGraphStore")).toContain("includeLive ? GRAPH_LIVE_SECTIONS : GRAPH_BASE_SECTIONS");
  });

  it("runtime store memoizes scoped hydration by primitive scope and section signature", () => {
    const source = read("../lib/runtime-store.ts");
    expect(source).toContain('import { cache } from "react"');
    expect(source).toContain("function sectionSignature");
    expect(source).toContain("[...new Set(sections)].sort().join(\"|\")");
    expect(source).toContain("const loadRuntimeStoreMemo = cache(");
  });

  it("positions (dashboard DAO + API route) scope to the workspace facet", () => {
    expect(functionSource(readDashboardDaoFamily(), "loadPositionsRuntimeStore")).toContain(
      '{ sections: ["workspace"] }'
    );
    expect(read("../app/api/positions/route.ts")).toContain('{ sections: ["workspace"] }');
  });
});

describe("per-request dedupe (hub navigation hot path)", () => {
  it("scope resolution is memoized per (client, normalized refs) via React cache()", () => {
    // One hub render used to resolve the same scope up to three times (layout listProjects,
    // page DAO requireWebScope, store-internal resolveScope), each costing 1-4 Supabase
    // queries. The memo keys on the client instance + normalized primitive refs so parallel
    // layout/page segments share one resolution; outside a request scope (unit tests) React
    // cache() does not memoize, so test fakes stay isolated.
    const source = read("../lib/scope-resolver.ts");
    expect(source).toContain("const resolveSupabaseScopeMemo = cache(");
    expect(source).toContain("normalizeWorkspaceReference(input.workspaceId)");
  });

  it("every store-backed DAO shares the request-scoped db client (one getUser per render)", () => {
    // getRequestDbClient is React-cache()d; DAOs that built their own client paid their own
    // GoTrue getUser() round-trip because the WeakMap dedup is keyed per client instance.
    for (const file of [
      "agents", "approvals", "dashboard", "diagnostics", "documents", "extensions", "graph",
      "memory-page", "owner-elevation", "projects", "recipes", "run-events", "sharing",
      "skills", "soul-page", "triggers", "trust-presets", "war-room", "workflows", "workspaces"
    ]) {
      // The dashboard DAO is a re-export surface over lib/dao/dashboard/*.ts: read the whole
      // family, whose modules sit one directory deeper and would import the client as ../../db.
      const source = file === "dashboard" ? readDashboardDaoFamily() : read(`../lib/dao/${file}.ts`);
      expect(source, `${file}.ts must use getRequestDbClient`).toContain("getRequestDbClient");
      expect(source, `${file}.ts must not import getDbClient from ../db`).not.toMatch(
        /import \{[^}]*\bgetDbClient\b[^}]*\} from "(?:\.\.\/)+db"/
      );
    }
  });
});

describe("version-ledger safety: full unsectioned refresh where versions are involved", () => {
  it("document saves stay on a full refresh (upsertDocument appends a resource version)", () => {
    const source = read("../lib/dao/documents.ts");
    for (const name of ["saveDocument", "saveDocumentFrontmatter"]) {
      const body = functionSource(source, name);
      expect(body).toContain("loadStore({ workspaceId, projectId });");
      expect(body).not.toContain("sections");
    }
  });

  it("harness run ingest stays on a full refresh (multi-facet write fan-out)", () => {
    const body = functionSource(read("../lib/dao/triggers.ts"), "ingestHarnessRunReportRecord");
    expect(body).not.toContain("sections");
  });

  it("graph mutation writes stay on a full refresh before appending receipts, versions, and events", () => {
    const source = read("../lib/dao/graph.ts");
    expect(functionSource(source, "loadGraphMutationStore")).toContain("return loadRuntimeStore(scope);");
  });

  it("diagnostics DAO stays on a full refresh while it reads the broad version ledger bundle", () => {
    const source = read("../lib/dao/diagnostics.ts");
    expect(source).toContain("loadRuntimeStore(scope)");
    expect(source).not.toContain("sections:");
  });
});
