// Domain persistence fixture: isolate the web configuration wall; production
// anonymous JSONL refusal is exercised without mocks in execution-trust.test.ts.
vi.mock("../lib/data-source-coherence", async () => {
  const actual = await vi.importActual<typeof import("../lib/data-source-coherence")>("../lib/data-source-coherence");
  return { ...actual, assertCoherentDataSource: (source: Parameters<typeof actual.assertCoherentDataSource>[0]) =>
    actual.assertCoherentDataSource(source, { env: { ...process.env, SERAI_STORE_PATH: undefined } }) };
});

import { vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDemoDataset, createRuntimeStore } from "@serai/core";
import { GET as getWorklog } from "../app/api/worklog/route";
import { resetDbClientForTesting } from "../lib/db";

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO",
  "SERAI_STORE_PATH"
];

function request(path: string): NextRequest {
  return new Request(`http://localhost${path}`) as NextRequest;
}

function seedWorklogStore(path: string) {
  process.env.SERAI_STORE_PATH = path;
  resetDbClientForTesting();
  const store = createRuntimeStore(createDemoDataset());
  store.createWorklogEntry({
    dataset: store.snapshot(),
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    kind: "decision",
    title: "Older decision",
    summary: "The older decision should sort after newer rows.",
    now: "2026-07-06T09:00:00.000Z",
    recordedAt: "2026-07-06T09:00:00.000Z",
    refs: { commits: ["abc123"] }
  });
  store.createWorklogEntry({
    dataset: store.snapshot(),
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    kind: "milestone",
    title: "Newest milestone",
    summary: "The newest milestone should appear first.",
    now: "2026-07-06T11:00:00.000Z",
    recordedAt: "2026-07-06T11:00:00.000Z",
    refs: { tasks: ["task_web_lane"] }
  });
  store.createWorklogEntry({
    dataset: store.snapshot(),
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    kind: "direction",
    title: "Middle direction",
    summary: "The direction row should survive the kind filter.",
    now: "2026-07-06T10:00:00.000Z",
    recordedAt: "2026-07-06T10:00:00.000Z",
    refs: { links: ["https://example.com/worklog"] }
  });
  return store;
}

describe("/api/worklog", () => {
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

  it("rejects unauthenticated worklog reads", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon-key";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key";
    resetDbClientForTesting();

    const response = await getWorklog(request("/api/worklog?workspaceId=ws_demo&projectId=proj_serai"));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Authentication required." });
  });

  it("lists worklog entries newest-first from the runtime store", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-web-worklog-"));
    try {
      seedWorklogStore(join(dir, "store.jsonl"));

      const response = await getWorklog(request("/api/worklog?workspaceId=ws_demo&projectId=proj_serai&limit=50"));
      expect(response.status).toBe(200);
      const body = await response.json() as { entries: Array<{ title: string; actorLabel: string; scope: string; refs?: { tasks?: string[] } }> };

      expect(body.entries.map((entry) => entry.title)).toEqual([
        "Newest milestone",
        "Middle direction",
        "Older decision"
      ]);
      expect(body.entries[0]).toMatchObject({
        actorLabel: "Codex",
        scope: "project",
        refs: { tasks: ["task_web_lane"] }
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("applies the kind filter and caps oversized limits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-web-worklog-filter-"));
    try {
      seedWorklogStore(join(dir, "store.jsonl"));

      const response = await getWorklog(request("/api/worklog?workspaceId=ws_demo&projectId=proj_serai&kind=direction&limit=999"));
      expect(response.status).toBe(200);
      const body = await response.json() as { kind: string; limit: number; entries: Array<{ kind: string; title: string }> };

      expect(body.kind).toBe("direction");
      expect(body.limit).toBe(200);
      expect(body.entries).toEqual([
        expect.objectContaining({ kind: "direction", title: "Middle direction" })
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
