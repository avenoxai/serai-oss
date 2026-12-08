import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contextSourceMatchesReference, findContextSourceByReference } from "../src/context-sources.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import { handleIdentityConfig } from "../src/tool-executors/native-handlers/identity-config.js";
import type { ContextSource, HubDataset } from "../src/types.js";

function source(overrides: Partial<ContextSource> = {}): ContextSource {
  return {
    id: "ctx_docs",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    type: "markdown-folder",
    name: "Docs",
    alias: "docs",
    rootUri: "file:///vault/Docs",
    includeGlobs: ["**/*.md"],
    excludeGlobs: [],
    indexStrategy: "watch",
    enabled: true,
    ...overrides
  };
}

function datasetWith(contextSources: ContextSource[]): HubDataset {
  const dataset = createDemoDataset();
  dataset.contextSources = contextSources;
  return dataset;
}

function inScope(source: ContextSource, workspaceId: string, projectId?: string): boolean {
  return source.workspaceId === workspaceId && (source.scope === "global" || source.projectId === projectId);
}

describe("hub.register_context_source exclude globs", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());

  it.each([
    { caller: undefined, extras: [] },
    { caller: [], extras: [] },
    { caller: ["**/drafts/**"], extras: ["**/drafts/**"] },
    { caller: ["**/.env*", "**/drafts/**", "**/drafts/**", "**/scratch/**"], extras: ["**/drafts/**", "**/scratch/**"] }
  ])("persists defaults followed by unique caller excludes: $caller", async ({ caller, extras }) => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const tool = dataset.tools.find((item) => item.name === "hub.register_context_source")!;
    expect(tool).toBeDefined();
    await handleIdentityConfig({
      dataset, store, tool, executorBackend: "direct", workspaceId: "ws_demo", projectId: "proj_serai",
      actorId: "agent_codex", surface: "codex"
    }, { type: "markdown-folder", name: "Filtered Docs", rootUri: "file:///fixture/docs", excludeGlobs: caller });
    const registered = store.snapshot().contextSources.find((item) => item.name === "Filtered Docs")!;
    expect(registered.includeGlobs).toEqual(["**/*.md"]);
    expect(registered.excludeGlobs).toEqual(["**/.mcp.json", "**/.env*", "**/node_modules/**", ...extras]);
  });
});

describe("contextSourceMatchesReference", () => {
  const docs = source({
    id: "ctx_current",
    alias: "repo-docs",
    rootUri: "file:///Users/me/project/docs/",
    metadata: {
      originalId: "ctx_original",
      originalSourceId: "ctx_legacy",
      semanticId: "serai-docs",
      vaultSync: {
        originalId: "vault_original",
        originalSourceId: "vault_legacy",
        sourceId: "vault_source",
        contextSourceId: "vault_context"
      }
    }
  });

  it.each([
    "ctx_current",
    "repo-docs",
    "file:///Users/me/project/docs/",
    "docs",
    "ctx_original",
    "ctx_legacy",
    "serai-docs",
    "vault_original",
    "vault_legacy",
    "vault_source",
    "vault_context"
  ])("matches reference candidate %s", (reference) => {
    expect(contextSourceMatchesReference(docs, reference)).toBe(true);
  });

  it.each([undefined, "", "   ", "missing", "Repo-docs"])("does not match invalid or non-exact reference %s", (reference) => {
    expect(contextSourceMatchesReference(docs, reference)).toBe(false);
  });
});

describe("findContextSourceByReference", () => {
  it("returns the first in-scope source that matches the reference", () => {
    const first = source({ id: "ctx_first", alias: "shared" });
    const second = source({ id: "ctx_second", alias: "shared" });

    const found = findContextSourceByReference({
      dataset: datasetWith([first, second]),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      contextSourceId: "shared",
      inScope
    });

    expect(found?.id).toBe("ctx_first");
  });

  it("honors enabledOnly and scope filtering", () => {
    const disabled = source({ id: "ctx_disabled", alias: "shared", enabled: false });
    const wrongProject = source({ id: "ctx_wrong_project", alias: "shared", projectId: "proj_other" });
    const enabled = source({ id: "ctx_enabled", alias: "shared" });

    const found = findContextSourceByReference({
      dataset: datasetWith([disabled, wrongProject, enabled]),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      contextSourceId: "shared",
      enabledOnly: true,
      inScope
    });

    expect(found?.id).toBe("ctx_enabled");
  });

  it("returns undefined when no candidate matches", () => {
    const found = findContextSourceByReference({
      dataset: datasetWith([source({ id: "ctx_one", alias: "one" })]),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      contextSourceId: "missing",
      inScope
    });

    expect(found).toBeUndefined();
  });
});
