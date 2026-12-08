// Domain persistence fixture: isolate the web configuration wall; production
// anonymous JSONL refusal is exercised without mocks in execution-trust.test.ts.
vi.mock("../lib/data-source-coherence", async () => {
  const actual = await vi.importActual<typeof import("../lib/data-source-coherence")>("../lib/data-source-coherence");
  return { ...actual, assertCoherentDataSource: (source: Parameters<typeof actual.assertCoherentDataSource>[0]) =>
    actual.assertCoherentDataSource(source, { env: { ...process.env, SERAI_STORE_PATH: undefined } }) };
});

import { vi } from "vitest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { NextRequest } from "next/server";
import { createRuntimeStore, demoDataset, type InMemoryHubStore } from "@serai/core";
import { FleetVerificationPanel } from "../app/app/fleet/fleet-verification";
import { resetDbClientForTesting } from "../lib/db";
import { getFleetDashboard, getFleetDetail, reapFleetRunsRecord } from "../lib/dao/fleet";
import { GET as getFleetRoute } from "../app/api/fleet/route";
import { POST as postFleetReap } from "../app/api/fleet/reap/route";

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO",
  "SERAI_STORE_PATH"
];

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

function seedStore() {
  return createRuntimeStore(JSON.parse(JSON.stringify(demoDataset)) as typeof demoDataset) as unknown as InMemoryHubStore;
}

describe("apps/web fleet DAO + routes", () => {
  const original: Record<string, string | undefined> = {};
  let tempDir: string | undefined;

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
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it("returns a coherent demo-source dashboard in pure demo mode", async () => {
    const dashboard = await getFleetDashboard();
    expect(dashboard.source).toBe("demo");
    expect(dashboard.staleHours).toBeGreaterThan(0);
    expect(Array.isArray(dashboard.overview.active)).toBe(true);
    expect(Array.isArray(dashboard.overview.settled)).toBe(true);
    const { stats } = dashboard.overview;
    expect(stats.totalFleets).toBe(stats.activeFleets + stats.settledFleets);
    expect(stats.liveLanes).toBeLessThanOrEqual(stats.totalLanes);
    const { totals } = dashboard.hygiene;
    expect(totals.openLanes).toBeLessThanOrEqual(totals.lanes);
    expect(totals.lanes).toBeLessThanOrEqual(totals.tasks);
    expect(totals.openRuns).toBeLessThanOrEqual(totals.runs);
    expect(dashboard.reapPreview.reapable).toBeLessThanOrEqual(dashboard.reapPreview.scanned);
    expect(dashboard.reapPreview.ids).toHaveLength(dashboard.reapPreview.reapable);
  });

  it("projects a delegate-batch fan-out through the dashboard, detail, and dialogue (JSONL durability)", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "serai-web-fleet-"));
    process.env.SERAI_STORE_PATH = join(tempDir, "store.jsonl");
    resetDbClientForTesting();

    const store = seedStore();
    const batch = store.delegateBatch({
      ...scope,
      items: [
        {
          instructions: "Port the secrets module",
          providerAdapter: "codex/gpt-5.5/high",
          assignedSurface: "codex",
          laneClaims: ["packages/core/src/secrets.ts"]
        },
        { instructions: "Port the encryption module", providerAdapter: "codex/gpt-5.5/medium", assignedSurface: "codex" }
      ]
    });
    store.askDelegationQuestion({
      ...scope,
      taskId: batch.items[0]!.task.id,
      body: "Keep the legacy keyring shim?",
      options: ["yes", "no"],
      proposedDefault: "no"
    });

    const key = `fanout:${batch.fanOutGroupId}`;
    const dashboard = await getFleetDashboard();
    expect(dashboard.source).toBe("demo");
    const fleet = dashboard.overview.active.find((group) => group.key === key);
    expect(fleet).toBeDefined();
    expect(fleet!.kind).toBe("fan-out");
    expect(fleet!.laneCount).toBe(2);
    expect(fleet!.pendingQuestions).toBe(1);
    // Batch children share one createdAt, so lane order tie-breaks on random task
    // ids — assert adapter membership, not order.
    expect([...fleet!.adapters].sort()).toEqual(["codex/gpt-5.5/high", "codex/gpt-5.5/medium"]);

    const detail = await getFleetDetail({ key });
    expect(detail.fleet?.key).toBe(key);
    expect(detail.dialogue).toHaveLength(1);
    expect(detail.dialogue[0]).toMatchObject({
      kind: "question",
      effectiveStatus: "pending",
      body: "Keep the legacy keyring shim?"
    });

    const missing = await getFleetDetail({ key: "fanout:00000000-0000-0000-0000-000000000000" });
    expect(missing.fleet).toBeUndefined();
    expect(missing.dialogue).toEqual([]);

    const response = await getFleetRoute(
      new Request("http://localhost/api/fleet") as unknown as NextRequest
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as { source: string; overview: { active: Array<{ key: string }> } };
    expect(payload.source).toBe("demo");
    expect(payload.overview.active.some((group) => group.key === key)).toBe(true);
  });

  it("renders reviewer independence projected from persisted fleet tasks and the actor directory", async () => {
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), "serai-web-fleet-independence-")));
    process.env.SERAI_STORE_PATH = join(tempDir, "store.jsonl");
    resetDbClientForTesting();

    const store = seedStore();
    const batch = store.delegateBatch({
      ...scope,
      items: [
        { instructions: "Implement the fleet view", laneRole: "executor", laneClaims: ["apps/web/app/app/fleet"] },
        { instructions: "Review the fleet view", laneRole: "reviewer" }
      ]
    });
    const [executor, reviewer] = batch.items;
    store.completeWorkflowTask({
      ...scope,
      taskId: executor!.task.id,
      status: "succeeded",
      safeResult: {
        summary: "implemented",
        commands: ["pnpm --filter @serai/web test"],
        touchedFiles: ["apps/web/app/app/fleet/fleet-verification.tsx"],
        diagnostics: [{
          command: "pnpm --filter @serai/web test",
          scope: "apps/web/app/app/fleet/fleet-verification.tsx",
          status: "passed",
          evidenceRef: "apps/web/test/fleet-dao.test.ts"
        }],
        evidenceRefs: ["apps/web/test/fleet-dao.test.ts"],
        verificationStatus: "passed"
      }
    });
    store.completeWorkflowTask({
      ...scope,
      taskId: reviewer!.task.id,
      status: "succeeded",
      safeResult: {
        summary: "reviewed",
        reviewDecision: "approve",
        findings: ["no blocking issues"],
        evidenceRefs: ["apps/web/test/fleet-dao.test.ts"],
        reviewedTaskIds: [executor!.task.id]
      }
    });

    const detail = await getFleetDetail({ key: `fanout:${batch.fanOutGroupId}` });
    expect(detail.fleet?.fleetVerification?.independence).toEqual({
      sameActorVerifierTaskIds: [reviewer!.task.id],
      sameOwnerVerifierTaskIds: [reviewer!.task.id],
      ownerUnresolvedTaskIds: []
    });

    const html = renderToStaticMarkup(createElement(FleetVerificationPanel, { group: detail.fleet! }));
    expect(html).toContain("Reviewer independence");
    expect(html).toContain("Same actor");
    expect(html).toContain(reviewer!.task.id.slice(0, 8));
    expect(html).toContain("Same owner");
    expect(html).toContain("Owner unresolved");

    // An empty bucket reads "none" (here: no unresolved owner), and the section is labelled advisory.
    const section = html.slice(html.indexOf("Reviewer independence"));
    expect(section).toContain("advisory; does not change readiness");
    expect(section.slice(section.indexOf("Owner unresolved"))).toContain("none");

    // Without an actor directory the overview carries no independence block: the panel must not
    // invent an empty one that reads as "every reviewer was independent".
    const verification = { ...detail.fleet!.fleetVerification! };
    delete verification.independence;
    const withoutIndependence = renderToStaticMarkup(
      createElement(FleetVerificationPanel, { group: { ...detail.fleet!, fleetVerification: verification } })
    );
    expect(withoutIndependence).not.toContain("Reviewer independence");
    expect(withoutIndependence).not.toContain("Same actor");
  });

  it("reaps a stale taskless run: dry-run by default, applied only on explicit dryRun:false", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "serai-web-fleet-reap-"));
    process.env.SERAI_STORE_PATH = join(tempDir, "store.jsonl");
    resetDbClientForTesting();

    const store = seedStore();
    const staleNow = new Date(Date.now() - 3 * 3_600_000).toISOString();
    const started = store.startRun({
      ...scope,
      title: "Abandoned fleet run",
      now: staleNow
    });

    const preview = await reapFleetRunsRecord({ olderThanHours: 1 });
    expect(preview.result.dryRun).toBe(true);
    expect(preview.result.ids).toContain(started.run.id);
    expect(preview.result.settlements).toEqual([]);

    // Route defaults to dry-run when dryRun is omitted.
    const defaultResponse = await postFleetReap(
      new Request("http://localhost/api/fleet/reap", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ olderThanHours: 1 })
      }) as unknown as NextRequest
    );
    expect(defaultResponse.status).toBe(200);
    const defaultPayload = (await defaultResponse.json()) as { result: { dryRun: boolean; reaped: number } };
    expect(defaultPayload.result.dryRun).toBe(true);
    expect(defaultPayload.result.reaped).toBe(0);

    const applied = await reapFleetRunsRecord({ dryRun: false, olderThanHours: 1 });
    expect(applied.result.dryRun).toBe(false);
    expect(applied.result.reaped).toBeGreaterThanOrEqual(1);
    expect(applied.result.ids).toContain(started.run.id);

    // The settled run no longer shows up as reapable.
    const after = await reapFleetRunsRecord({ olderThanHours: 1 });
    expect(after.result.ids).not.toContain(started.run.id);
  });

  it("rejects malformed reap payloads with invalid_json", async () => {
    const response = await postFleetReap(
      new Request("http://localhost/api/fleet/reap", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not json"
      }) as unknown as NextRequest
    );
    expect(response.status).toBe(400);
    const payload = (await response.json()) as { error: string };
    expect(payload.error).toBe("invalid_json");
  });

  it("abandonStalled forwards to the core reaper: dry-run surfaces evidence, apply abandons the lane", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "serai-web-fleet-abandon-"));
    process.env.SERAI_STORE_PATH = join(tempDir, "store.jsonl");
    resetDbClientForTesting();

    const store = seedStore();
    // A delegated lane that never checked in and went quiet ~80h ago: waiting_agent, no claim
    // lease, last activity older than the 72h window — the abandon lane's exact target.
    const staleNow = new Date(Date.now() - 80 * 3_600_000).toISOString();
    const batch = store.delegateBatch({
      ...scope,
      now: staleNow,
      items: [{ instructions: "Port the abandoned lane", providerAdapter: "codex/gpt-5.5/high", assignedSurface: "codex" }]
    });
    const stalledTaskId = batch.items[0]!.task.id;
    await (store as { flush?: () => Promise<void> }).flush?.();

    // A plain reap (abandonStalled absent) leaves the lane untouched: default behavior unchanged.
    const plain = await reapFleetRunsRecord({ olderThanHours: 1 });
    expect(plain.result.abandonable).toEqual([]);
    expect(plain.result.abandonedTaskIds).toEqual([]);
    expect(plain.result.ids).not.toContain(batch.parentRun.id);

    // Dry-run abandon: evidence surfaces, nothing is written yet.
    const preview = await reapFleetRunsRecord({ abandonStalled: true, olderThanHours: 72 });
    expect(preview.result.dryRun).toBe(true);
    expect(preview.result.abandonable.map((evidence) => evidence.taskId)).toContain(stalledTaskId);
    expect(preview.result.abandonedTaskIds).toEqual([]);

    // Apply abandon: the stalled lane is abandoned and its parent run settles.
    const applied = await reapFleetRunsRecord({ dryRun: false, abandonStalled: true, olderThanHours: 72 });
    expect(applied.result.dryRun).toBe(false);
    expect(applied.result.abandonedTaskIds).toContain(stalledTaskId);
    expect(applied.result.ids).toContain(batch.parentRun.id);

    // Idempotent: the settled run and abandoned lane no longer resurface.
    const after = await reapFleetRunsRecord({ abandonStalled: true, olderThanHours: 72 });
    expect(after.result.abandonable.map((evidence) => evidence.taskId)).not.toContain(stalledTaskId);
  });

  it.each([
    ["negative", -5],
    ["zero", 0],
    ["above the 720h ceiling", 100_000],
    ["non-numeric", "72"]
  ])("rejects olderThanHours that is %s with invalid_olderThanHours", async (_label, olderThanHours) => {
    const response = await postFleetReap(
      new Request("http://localhost/api/fleet/reap", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ olderThanHours })
      }) as unknown as NextRequest
    );
    expect(response.status).toBe(400);
    const payload = (await response.json()) as { error: string };
    expect(payload.error).toBe("invalid_olderThanHours");
  });

  it("rejects abandonStalled without an olderThanHours window", async () => {
    const response = await postFleetReap(
      new Request("http://localhost/api/fleet/reap", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ abandonStalled: true })
      }) as unknown as NextRequest
    );
    expect(response.status).toBe(400);
    const payload = (await response.json()) as { error: string };
    expect(payload.error).toBe("abandonStalled_requires_olderThanHours");
  });

  it("accepts a valid abandonStalled window (demo mode admits the request and runs the reaper)", async () => {
    const response = await postFleetReap(
      new Request("http://localhost/api/fleet/reap", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ abandonStalled: true, olderThanHours: 72 })
      }) as unknown as NextRequest
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as { result: { dryRun: boolean; abandonable: unknown[] } };
    expect(payload.result.dryRun).toBe(true);
    expect(Array.isArray(payload.result.abandonable)).toBe(true);
  });
});
