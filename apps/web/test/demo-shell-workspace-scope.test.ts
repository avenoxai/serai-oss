import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { demoDataset } from "@serai/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listWorkspaces } from "../lib/dao/workspaces";
import { resetDbClientForTesting } from "../lib/db";
import { MemoryPageClient } from "../app/app/memory/page-client";
import { createTestQueryClient, renderWithHubProviders } from "./helpers/render-with-hub-providers";

// FE-Q2: README documents `SERAI_RUNTIME_MODE=demo pnpm dev:web` as a supported opt-in path, but
// `listWorkspaces` returned a bare `{ kind: "demo" }` with no rows while `listProjects` returned
// real demo rows. The shell layout collapsed that asymmetry to an empty workspace list, so
// `HubScopeProvider` resolved `workspaceId` to null and every scoped page printed
// "Workspace scope is required." These tests pin the DAO payload, the layout mapping, and the
// downstream render that the payload unblocks.

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO",
  "SUPABASE_URL"
];

describe("documented demo mode resolves a workspace scope for the hub shell", () => {
  const original: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    resetDbClientForTesting();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  it("listWorkspaces carries the demo workspace rows, not just a demo flag", async () => {
    const result = await listWorkspaces();

    expect(result.kind).toBe("demo");
    if (result.kind === "error") throw new Error("demo mode must not surface an error result");
    // Invariant, not a literal id: the demo payload mirrors the shared fixture workspaces.
    expect(result.rows.length).toBe(demoDataset.workspaces.length);
    expect(result.rows.length).toBeGreaterThan(0);
    expect(result.rows.map((row) => row.id)).toEqual(demoDataset.workspaces.map((workspace) => workspace.id));
    expect(result.rows.map((row) => row.slug)).toEqual(demoDataset.workspaces.map((workspace) => workspace.slug));
  });

  it("listWorkspaces honours the row limit in demo mode", async () => {
    const result = await listWorkspaces({ limit: 0 });

    if (result.kind === "error") throw new Error("demo mode must not surface an error result");
    expect(result.rows).toEqual([]);
  });

  it("the shell layout only collapses a hard error to an empty workspace list", async () => {
    const layout = await readFile(resolve(appRoot, "app/app/layout.tsx"), "utf8");

    // Structural guard: `loadShellData` is module-private (Next rejects extra layout exports),
    // so the mapping is pinned at source level. A demo result must not be discarded.
    expect(layout).toMatch(/workspaceResult\.kind === "error"\s*\n?\s*\?\s*\[\]/);
    expect(layout).not.toMatch(/workspaceResult\.kind === "ok"\s*\n?\s*\?/);
  });

  it("the demo workspace rows give a scoped page a concrete workspace instead of the refusal", async () => {
    const result = await listWorkspaces();
    if (result.kind === "error") throw new Error("demo mode must not surface an error result");
    // Mirrors loadShellData: every non-error result feeds the picker, and HubScopeProvider
    // falls back to workspaceIds[0] when no scope cookie is set (hub-scope-context.tsx).
    const workspaceIds = result.rows.map((row) => row.id);

    const html = renderWithHubProviders(createElement(MemoryPageClient), {
      client: createTestQueryClient(),
      scope: { workspaceId: "", projectId: null },
      workspaceIds
    });

    expect(html).toContain("Memory Provider");
    expect(html).not.toContain("Workspace scope is required");
  });

  it("still refuses when there genuinely is no workspace", () => {
    const html = renderWithHubProviders(createElement(MemoryPageClient), {
      client: createTestQueryClient(),
      scope: { workspaceId: "", projectId: null },
      workspaceIds: []
    });

    expect(html).toContain("Workspace scope is required");
  });
});
