// Domain persistence fixture: isolate the web configuration wall; production
// anonymous JSONL refusal is exercised without mocks in execution-trust.test.ts.
vi.mock("../lib/data-source-coherence", async () => {
  const actual = await vi.importActual<typeof import("../lib/data-source-coherence")>("../lib/data-source-coherence");
  return { ...actual, assertCoherentDataSource: (source: Parameters<typeof actual.assertCoherentDataSource>[0]) =>
    actual.assertCoherentDataSource(source, { env: { ...process.env, SERAI_STORE_PATH: undefined } }) };
});

import { vi } from "vitest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { NextRequest } from "next/server";
import { createRuntimeStore, demoDataset, invokeToolThroughHub } from "@serai/core";
import { POST as postDiagnostics } from "../app/api/diagnostics/route";
import { diagnosticsRecord } from "../lib/dao/diagnostics";
import { resetDbClientForTesting } from "../lib/db";

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO",
  "SERAI_STORE_PATH"
];

describe("apps/web diagnostics bundle DAO + route", () => {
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

  it("generates a scoped diagnostics receipt and redacted policy timeline through DAO and API", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-web-diagnostics-"));
    process.env.SERAI_STORE_PATH = join(dir, "store.jsonl");
    resetDbClientForTesting();
    try {
      const store = createRuntimeStore(JSON.parse(JSON.stringify(demoDataset)) as typeof demoDataset);
      const started = store.startRun({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        sessionId: "session_skeleton",
        title: "Diagnostics run"
      });
      await invokeToolThroughHub({
        store,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        sessionId: "session_skeleton",
        runId: started.run.id,
        toolName: "hub.get_context",
        toolInput: { task: "inspect https://unknown-egress.example/diagnostics" },
        enrichment: false,
        idempotencyKey: "diagnostics-inspection"
      });
      await (store as { flush?: () => Promise<void> }).flush?.();

      const dao = await diagnosticsRecord({ actorId: "agent_codex", runId: started.run.id });
      expect(dao.source).toBe("demo");
      expect(dao.bundle.receiptId).toBe(dao.receipt.id);
      expect(JSON.stringify(dao.bundle)).not.toContain("sk-FAKE_TEST_TOKEN");

      const response = await postDiagnostics(
        new Request(`http://localhost/api/diagnostics?projectId=proj_serai&actorId=agent_codex&runId=${started.run.id}`, { method: "POST" }) as NextRequest
      );
      expect(response.status).toBe(200);
      const payload = await response.json();
      expect(payload.bundle.sections.policyTimeline.status).toBe("available");
      expect(JSON.stringify(payload.bundle.sections.policyTimeline)).toContain("ToolInspectionCompleted");
      expect(JSON.stringify(payload.bundle.sections.policyTimeline)).toContain("known allowlist");
      expect(payload.receipt.toolName).toBe("hub_generate_diagnostics_bundle");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("clamps public diagnostics limits to the support bundle window", () => {
    const routeSource = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../app/api/diagnostics/route.ts"), "utf8");
    expect(routeSource).toContain("boundedIntegerParam");
    expect(routeSource).toContain("max: 100");
  });

  it("bundle creation is a write-gated POST, never a GET mutation (T1-17)", () => {
    const routeSource = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../app/api/diagnostics/route.ts"), "utf8");
    expect(routeSource).toContain("export async function POST");
    expect(routeSource).not.toContain("export async function GET");
    const daoSource = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../lib/dao/diagnostics.ts"), "utf8");
    expect(daoSource).toContain("requireWrite: true");
  });
});
