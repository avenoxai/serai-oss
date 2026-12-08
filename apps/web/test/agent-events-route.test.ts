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
import { POST } from "../app/api/agent-events/route";
import { resetDbClientForTesting } from "../lib/db";

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO",
  "SERAI_STORE_PATH"
];

describe("apps/web /api/agent-events", () => {
  const original: Record<string, string | undefined> = {};
  let dir: string | undefined;

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    dir = mkdtempSync(join(tmpdir(), "serai-agent-events-route-"));
    process.env.SERAI_STORE_PATH = join(dir, "store.jsonl");
    resetDbClientForTesting();
  });

  afterEach(() => {
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    }
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  it("records events in the active request scope when the body omits scope", async () => {
    const response = await POST(
      new Request("http://localhost/api/agent-events", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "serai_workspace_id=ws_cookie; serai_project_id=proj_cookie"
        },
        body: JSON.stringify({
          surface: "openclaw",
          sourceEvent: "job.finished",
          externalEventId: "job_cookie_scope"
        })
      }) as NextRequest
    );

    expect(response.status).toBe(201);
    const payload = (await response.json()) as { event: { workspaceId: string; projectId?: string } };
    expect(payload.event.workspaceId).toBe("ws_cookie");
    expect(payload.event.projectId).toBe("proj_cookie");
  });
});
