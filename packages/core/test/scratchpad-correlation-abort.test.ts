import { createClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDemoDataset,
  createScratchpadNote,
  InMemoryHubStore,
  intakeObservation,
  SCRATCHPAD_CORRELATION_LOOKUP_TIMEOUT_MS
} from "../src/index.js";
import { SupabaseHubStore } from "../src/supabase-store.js";

const WORKSPACE_ID = "10000000-0000-4000-8000-000000000001";
const PROJECT_ID = "20000000-0000-4000-8000-000000000001";
const ACTOR_ID = "40000000-0000-4000-8000-000000000001";
const PARTNER_ID = "50000000-0000-4000-8000-000000000001";
const NOW = "2026-10-02T12:00:00.000Z";

function emptyDataset() {
  const dataset = createDemoDataset();
  dataset.scratchpadNotes = [];
  dataset.scratchpadNoteOccurrences = [];
  dataset.receipts = [];
  return dataset;
}

function supabaseStore(fetch: typeof globalThis.fetch): SupabaseHubStore {
  class FixtureWebSocket {}
  const client = createClient("http://scratchpad.test", "FAKE_TEST_SERVICE_ROLE_VALUE_NOT_A_CREDENTIAL", {
    global: { fetch },
    auth: { persistSession: false, autoRefreshToken: false },
    realtime: { transport: FixtureWebSocket as never }
  });
  return new SupabaseHubStore(emptyDataset(), {
    url: "http://scratchpad.test",
    serviceRoleKey: "FAKE_TEST_SERVICE_ROLE_VALUE_NOT_A_CREDENTIAL",
    client
  });
}

function partnerRow(area = "tool: hub_call") {
  return {
    id: PARTNER_ID,
    workspace_id: WORKSPACE_ID,
    project_id: PROJECT_ID,
    scope: "project",
    owner_id: ACTOR_ID,
    created_by: ACTOR_ID,
    surface: "codex",
    runtime_family: "coding-agent",
    kind: "bug",
    area,
    severity: "medium",
    status: "open",
    title: "Legacy correlation partner",
    body: "Legacy correlation partner",
    source_receipt_ids: [],
    labels: [],
    metadata: {},
    occurrence_count: 1,
    first_seen_at: NOW,
    last_seen_at: NOW,
    reporter_actor_ids: [ACTOR_ID],
    reporter_surfaces: ["codex"],
    duplicate_of_id: null,
    related_note_ids: [],
    created_at: NOW,
    updated_at: NOW
  };
}

describe("scratchpad correlation HTTP cancellation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([false, true])("aborts both pending lookup reads at the deadline (page continuation: %s) and still persists snapshot correlation", async (continuation) => {
    const started: AbortSignal[] = [];
    const ranges: string[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>((input, init) => {
      const url = new URL(String(input));
      ranges.push(`${url.searchParams.get("offset")}:${url.searchParams.get("limit")}`);
      if (continuation && url.searchParams.get("offset") === "0") {
        return Promise.resolve(new Response(JSON.stringify(Array.from({ length: 1000 }, () => partnerRow())), {
          status: 200,
          headers: { "content-type": "application/json" }
        }));
      }
      return new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) return;
        started.push(signal);
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    const remote = supabaseStore(fetch);
    const local = new InMemoryHubStore(emptyDataset());
    const partner = createScratchpadNote({
      dataset: local.snapshot(),
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      surface: "codex",
      kind: "bug",
      area: "tool:hub_call",
      title: "Snapshot partner",
      body: "Snapshot partner",
      now: NOW
    }).record;
    local.appendScratchpadNote(partner);

    const pending = intakeObservation({
      dataset: local.snapshot(),
      repository: {
        findCorrelationPartnerId: remote.findCorrelationPartnerId.bind(remote),
        intakeScratchpadNote: local.intakeScratchpadNote.bind(local),
        appendReceipt: local.appendReceipt.bind(local)
      },
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      surface: "codex"
    }, {
      title: "Deadline fallback",
      body: "Deadline fallback",
      area: "tool:hub_call",
      toolName: "hub_call"
    });

    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(continuation ? 4 : 2));
    expect(ranges).toEqual(continuation
      ? ["0:1000", "0:1000", "1000:1000", "1000:1000"]
      : ["0:1000", "0:1000"]);
    expect(started).toHaveLength(2);
    expect(started.every((signal) => !signal.aborted)).toBe(true);
    await vi.advanceTimersByTimeAsync(SCRATCHPAD_CORRELATION_LOOKUP_TIMEOUT_MS);
    const result = await pending;

    expect(started.every((signal) => signal.aborted)).toBe(true);
    expect(result.outcome).toBe("created");
    expect(result.note.relatedNoteIds).toEqual([partner.id]);
    expect(result.audit.status).toBe("recorded");
    expect(local.snapshot().scratchpadNotes.find((note) => note.id === result.note.id)?.relatedNoteIds)
      .toEqual([partner.id]);
    // PostgREST may retry a timed-out GET, but it must reuse the already-aborted
    // signal and never advance pagination after cancellation.
    await vi.advanceTimersByTimeAsync(SCRATCHPAD_CORRELATION_LOOKUP_TIMEOUT_MS);
    expect(started.every((signal) => signal.aborted)).toBe(true);
    expect([...new Set(ranges)]).toEqual(continuation ? ["0:1000", "1000:1000"] : ["0:1000"]);
  });

  it.each([false, true])("clears the deadline after a successful lookup without aborting (partner: %s)", async (hasPartner) => {
    const signals: AbortSignal[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      if (init?.signal) signals.push(init.signal);
      return new Response(JSON.stringify(hasPartner ? [partnerRow("tool:hub_call")] : []), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    });
    const remote = supabaseStore(fetch);
    const local = new InMemoryHubStore(emptyDataset());
    const result = await intakeObservation({
      dataset: local.snapshot(),
      repository: {
        findCorrelationPartnerId: remote.findCorrelationPartnerId.bind(remote),
        intakeScratchpadNote: local.intakeScratchpadNote.bind(local),
        appendReceipt: local.appendReceipt.bind(local)
      },
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      surface: "codex"
    }, { title: "Success", body: "Success", area: "tool:hub_call", toolName: "hub_call" });

    expect(result.note.relatedNoteIds).toEqual(hasPartner ? [PARTNER_ID] : []);
    expect(result.audit.status).toBe("recorded");
    expect(signals).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(SCRATCHPAD_CORRELATION_LOOKUP_TIMEOUT_MS);
    expect(signals.every((signal) => !signal.aborted)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each(["tool:hub_call", "tool: hub_call"])("queries %s tool areas without widening scope", async (area) => {
    const urls: URL[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      urls.push(url);
      const isAreaRead = url.searchParams.has("area");
      const filter = url.searchParams.get("area") ?? "";
      const matchesArea = filter === `eq.${area}` || filter === "in.(tool:hub_call,tool: hub_call)";
      const candidate = partnerRow(area);
      const invalidRows = [
        { ...candidate, workspace_id: "other-workspace" },
        { ...candidate, project_id: "other-project" },
        { ...candidate, created_by: "other-actor", reporter_actor_ids: ["other-actor"] },
        { ...candidate, area: "tool:hub_other" },
        { ...candidate, status: "closed" },
        { ...candidate, duplicate_of_id: "duplicate" },
        { ...candidate, last_seen_at: "2026-10-02T11:00:00.000Z" },
        { ...candidate, last_seen_at: "2026-10-02T12:05:00.000Z" }
      ].map((row, index) => ({ ...row, id: `invalid-${index}` }));
      return new Response(JSON.stringify(isAreaRead && matchesArea ? [...invalidRows, candidate] : []), {
        status: 200,
        headers: { "content-type": "application/json", "content-range": "0-0/1" }
      });
    });
    const store = supabaseStore(fetch);

    await expect(store.findCorrelationPartnerId({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      toolName: "hub_call",
      now: new Date(Date.parse(NOW) + 60_000)
    })).resolves.toBe(PARTNER_ID);

    const areaUrl = urls.find((url) => url.searchParams.has("area"));
    expect(areaUrl?.searchParams.get("area")).toBe("in.(tool:hub_call,tool: hub_call)");
    expect(areaUrl?.searchParams.get("workspace_id")).toBe(`eq.${WORKSPACE_ID}`);
    expect(areaUrl?.searchParams.get("project_id")).toBe(`eq.${PROJECT_ID}`);
    for (const url of urls) {
      expect(url.searchParams.get("status")).toBe("in.(open,triaged)");
      expect(url.searchParams.get("duplicate_of_id")).toBe("is.null");
      expect(url.searchParams.get("updated_at")).toBe("gte.2026-10-02T11:51:00.000Z");
      expect(url.searchParams.get("order")).toBe("updated_at.asc,id.asc");
      expect(url.searchParams.get("limit")).toBe("1000");
    }
  });
});
