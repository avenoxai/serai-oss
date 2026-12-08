import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import {
  buildWorklogDigest,
  createWorklogEntry,
  listWorklogEntries
} from "../src/worklog.js";
import type { CreateWorklogEntryInput } from "../src/worklog.js";
import type { HubDataset, WorklogEntry } from "../src/types.js";

const WORKSPACE = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const NOW = "2026-07-06T12:00:00.000Z";

afterEach(() => {
  vi.useRealTimers();
});

function baseInput(dataset: HubDataset) {
  return {
    dataset,
    workspaceId: WORKSPACE,
    projectId: PROJECT,
    actorId: ACTOR,
    surface: "codex" as const,
    kind: "decision" as const,
    title: "Keep worklog append-only",
    summary: "The worklog is a durable breadcrumb stream for later agents.",
    now: NOW,
    recordedAt: NOW
  };
}

type WorklogEntryOverrides = Partial<CreateWorklogEntryInput> & {
  global?: boolean;
};

function makeEntry(dataset: HubDataset, overrides: WorklogEntryOverrides = {}): WorklogEntry {
  const { global, ...entryOverrides } = overrides;
  const input = {
    ...baseInput(dataset),
    ...entryOverrides
  };
  if (global) {
    const { projectId: _projectId, ...withoutProject } = input;
    return createWorklogEntry(withoutProject).record;
  }
  return createWorklogEntry(input).record;
}

describe("createWorklogEntry", () => {
  it.each([
    ["invalid kind", { kind: "note" }, /Worklog kind must be one of: decision, milestone, direction\./],
    ["blank title", { title: "   " }, /Worklog title must be non-empty\./],
    ["long title", { title: "x".repeat(81) }, /Worklog title must be at most 80 characters\./],
    ["blank summary", { summary: "" }, /Worklog summary must be non-empty\./],
    ["long summary", { summary: "x".repeat(401) }, /Worklog summary must be at most 400 characters\./],
    ["bad refs", { refs: { commits: ["abc"], links: [123] } }, /Worklog refs\.links must be an array of strings\./]
  ])("throws exact validation message for %s", (_label, overrides, message) => {
    const dataset = createDemoDataset();
    expect(() => createWorklogEntry({ ...baseInput(dataset), ...(overrides as object) })).toThrow(message);
  });

  it.each(["not-a-date", "2026-07-06T10:00:00", "2026-02-30T10:00:00Z"])("rejects an unparseable recordedAt or now (%s)", (bad) => {
    const dataset = createDemoDataset();
    expect(() => createWorklogEntry({ ...baseInput(dataset), recordedAt: bad })).toThrow(/Worklog recordedAt must be an ISO-8601 timestamp with a zone/);
    expect(() => createWorklogEntry({ ...baseInput(dataset), now: bad })).toThrow(/Worklog now must be an ISO-8601 timestamp with a zone/);
    expect(dataset.worklogEntries ?? []).toEqual([]);
  });

  it("stores a bare calendar recordedAt as UTC midnight of that day", () => {
    const dataset = createDemoDataset();
    const { record } = createWorklogEntry({ ...baseInput(dataset), recordedAt: "2026-07-05" });
    expect(record.recordedAt).toBe("2026-07-05T00:00:00.000Z");
    expect(record.createdAt).toBe(NOW);
    // The stored value and the since filter agree on what that date means.
    dataset.worklogEntries = [record];
    expect(listWorklogEntries(dataset, { workspaceId: WORKSPACE, projectId: PROJECT, since: "2026-07-05" })).toEqual([record]);
    expect(listWorklogEntries(dataset, { workspaceId: WORKSPACE, projectId: PROJECT, since: "2026-07-05T00:00:00.001Z" })).toEqual([]);
  });

  it("stores a zoned recordedAt exactly as given", () => {
    const dataset = createDemoDataset();
    expect(createWorklogEntry({ ...baseInput(dataset), recordedAt: "2026-07-06T12:30:00+03:00" }).record.recordedAt)
      .toBe("2026-07-06T12:30:00+03:00");
  });

  it.each(["", "2026-02-30", "2026-13-01", "2026-07", " 2026-07-05", "2026-07-05T10:00"])("rejects a recordedAt that is not a real date or zoned instant (%j)", (bad) => {
    const dataset = createDemoDataset();
    expect(() => createWorklogEntry({ ...baseInput(dataset), recordedAt: bad }))
      .toThrow(`Worklog recordedAt must be an ISO-8601 timestamp with a zone, or a YYYY-MM-DD date; got ${JSON.stringify(bad)}.`);
  });

  it("does not accept a bare calendar date as the injected now", () => {
    const dataset = createDemoDataset();
    expect(() => createWorklogEntry({ ...baseInput(dataset), now: "2026-07-05" }))
      .toThrow('Worklog now must be an ISO-8601 timestamp with a zone; got "2026-07-05".');
  });

  it("settles the demo-store write receipt to executed with safe display metadata", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const store = new InMemoryHubStore(createDemoDataset());

    const result = store.createWorklogEntry({
      ...baseInput(store.snapshot()),
      refs: {
        receiptIds: ["receipt_1"],
        commits: ["abc123"],
        docs: ["docs/adr.md"],
        tasks: ["task_1"],
        links: ["https://example.com/worklog"]
      },
      sessionId: "session_1"
    });

    expect(result.record).toMatchObject({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      scope: "project",
      actorId: ACTOR,
      surface: "codex",
      sessionId: "session_1",
      kind: "decision",
      title: "Keep worklog append-only",
      summary: "The worklog is a durable breadcrumb stream for later agents.",
      recordedAt: NOW,
      createdAt: NOW
    });
    expect(result.receipt).toMatchObject({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: ACTOR,
      sessionId: "session_1",
      toolName: "hub_append_worklog",
      riskLevel: "write",
      status: "executed",
      outputHash: expect.any(String),
      inputHash: expect.any(String),
      completedAt: NOW
    });
    expect(result.receipt.metadata).toMatchObject({
      display: {
        kind: "decision",
        title: "Keep worklog append-only",
        scope: "project",
        projectId: PROJECT
      }
    });
    expect(store.snapshot().worklogEntries).toEqual([result.record]);
    expect(store.snapshot().receipts.at(-1)).toEqual(result.receipt);
  });

  it("sets project/global scope as an XOR", () => {
    const dataset = createDemoDataset();

    const projectEntry = makeEntry(dataset, { projectId: PROJECT });
    const globalEntry = makeEntry(dataset, { global: true, title: "Global direction" });

    expect(projectEntry).toMatchObject({ scope: "project", projectId: PROJECT });
    expect(globalEntry.scope).toBe("global");
    expect(globalEntry).not.toHaveProperty("projectId");
  });

  it("requires a write-capable actor", () => {
    const dataset = createDemoDataset();
    expect(() => createWorklogEntry({ ...baseInput(dataset), actorId: "missing_actor" })).toThrow(
      /Worklog mutations require an editor-capable agent identity\./
    );
  });
});

describe("listWorklogEntries", () => {
  it("returns newest-first project entries plus workspace-global entries with filters and limit", () => {
    const dataset = createDemoDataset();
    const oldGlobal = makeEntry(dataset, {
      global: true,
      kind: "direction",
      title: "Old global",
      recordedAt: "2026-07-06T09:00:00.000Z"
    });
    const newestProject = makeEntry(dataset, {
      kind: "milestone",
      title: "Newest project",
      recordedAt: "2026-07-06T11:00:00.000Z"
    });
    const middleProject = makeEntry(dataset, {
      kind: "milestone",
      title: "Middle project",
      recordedAt: "2026-07-06T10:00:00.000Z"
    });
    const otherProject = makeEntry(dataset, {
      projectId: "proj_other",
      kind: "milestone",
      title: "Other project",
      recordedAt: "2026-07-06T12:00:00.000Z"
    });
    dataset.worklogEntries.push(oldGlobal, newestProject, middleProject, otherProject);

    expect(listWorklogEntries(dataset, { workspaceId: WORKSPACE, projectId: PROJECT }).map((entry) => entry.title)).toEqual([
      "Newest project",
      "Middle project",
      "Old global"
    ]);
    expect(listWorklogEntries(dataset, {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      kind: "milestone",
      since: "2026-07-06T09:30:00.000Z",
      limit: 1
    })).toEqual([newestProject]);
  });

  it("rejects an unparseable since and compares an offset since by instant", () => {
    const dataset = createDemoDataset();
    dataset.worklogEntries.push(makeEntry(dataset, { title: "At ten UTC", recordedAt: "2026-07-06T10:00:00.000Z" }));

    expect(() => listWorklogEntries(dataset, { workspaceId: WORKSPACE, projectId: PROJECT, since: "not-a-date" }))
      .toThrow(/Worklog since must be an ISO-8601 timestamp/);
    // 12:30+03:00 is 09:30Z, so the 10:00Z entry is inside the window.
    expect(listWorklogEntries(dataset, { workspaceId: WORKSPACE, projectId: PROJECT, since: "2026-07-06T12:30:00+03:00" })
      .map((entry) => entry.title)).toEqual(["At ten UTC"]);
  });

  it("keeps a date-only since as UTC midnight and refuses a time without a zone or an impossible date", () => {
    const dataset = createDemoDataset();
    dataset.worklogEntries.push(makeEntry(dataset, { title: "Late on the fifth", recordedAt: "2026-07-05T23:59:59.999Z" }));
    dataset.worklogEntries.push(makeEntry(dataset, { title: "Midnight on the sixth", recordedAt: "2026-07-06T00:00:00.000Z" }));
    const titles = (since: string) => listWorklogEntries(dataset, { workspaceId: WORKSPACE, projectId: PROJECT, since, limit: -1 })
      .map((entry) => entry.title);

    // Exactly what Date.parse("2026-07-06") selected before since was validated.
    expect(titles("2026-07-06")).toEqual(titles("2026-07-06T00:00:00.000Z"));
    expect(titles("2026-07-06")).toContain("Midnight on the sixth");
    expect(titles("2026-07-06")).not.toContain("Late on the fifth");

    for (const since of ["2026-07-06T00:00:00", "2026-02-30", "2026-13-01", "07/06/2026", "Jul 2026", " "]) {
      expect(() => titles(since)).toThrow(/^Worklog since must be an ISO-8601 timestamp with a zone, or a YYYY-MM-DD date; got /);
    }
    // An empty since is still "no lower bound".
    expect(titles("")).toEqual(listWorklogEntries(dataset, { workspaceId: WORKSPACE, projectId: PROJECT, limit: -1 }).map((entry) => entry.title));
  });

  it("defaults to a 20-entry limit without imposing a hidden window cap", () => {
    const dataset = createDemoDataset();
    for (let index = 0; index < 25; index += 1) {
      dataset.worklogEntries.push(makeEntry(dataset, {
        title: `Entry ${index}`,
        recordedAt: `2026-07-06T10:${String(index).padStart(2, "0")}:00.000Z`
      }));
    }

    expect(listWorklogEntries(dataset, { workspaceId: WORKSPACE, projectId: PROJECT })).toHaveLength(20);
    expect(listWorklogEntries(dataset, { workspaceId: WORKSPACE, projectId: PROJECT, limit: 25 })).toHaveLength(25);
  });
});

describe("buildWorklogDigest", () => {
  it("formats the last five in-scope entries with project+global merge", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const dataset = createDemoDataset();
    for (let index = 0; index < 6; index += 1) {
      dataset.worklogEntries.push(makeEntry(dataset, {
        global: index === 5,
        kind: index % 2 === 0 ? "milestone" : "direction",
        title: `Digest ${index}`,
        recordedAt: `2026-07-06T0${index + 1}:00:00.000Z`
      }));
    }

    const digest = buildWorklogDigest(dataset, {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      now: NOW
    });

    expect(digest).toHaveLength(5);
    expect(digest[0]).toBe("[direction] 6h ago · Digest 5 (codex)");
    expect(digest[4]).toBe("[direction] 10h ago · Digest 1 (codex)");
  });

  it.each([["invalid-date", NOW], [NOW, "invalid-date"]])("outputs unknown age for recordedAt=%s now=%s", (recordedAt, now) => {
    const dataset = createDemoDataset();
    dataset.worklogEntries = [{
      id: "corrupted_1",
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      scope: "project",
      actorId: ACTOR,
      surface: "codex",
      kind: "decision",
      title: "Corrupted timestamp",
      summary: "This entry has a corrupted recordedAt date.",
      recordedAt,
      createdAt: NOW
    } as WorklogEntry];

    const digest = buildWorklogDigest(dataset, {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      now
    });

    expect(digest[0]).toBe("[decision] unknown age · Corrupted timestamp (codex)");
  });
});

describe("append-only store behavior", () => {
  it.each([
    ["InMemoryHubStore", () => new InMemoryHubStore(createDemoDataset())],
    ["JsonlHubStore", () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-worklog-worm-"));
      const filePath = join(tempDir, "events.jsonl");
      const store = new JsonlHubStore(createDemoDataset(), filePath);
      return Object.assign(store, { __tempDir: tempDir });
    }]
  ])("throws on worklog mutation attempts for %s", (_label, makeStore) => {
    const store = makeStore() as InMemoryHubStore & { __tempDir?: string };
    try {
      const entry = makeEntry(store.snapshot());
      expect(store.appendWorklogEntry(entry)).toEqual(entry);
      expect(store.appendWorklogEntry({ ...entry })).toEqual(entry);
      expect(() => store.appendWorklogEntry({ ...entry, title: "Tampered" })).toThrow(
        /Worklog entry .* already exists and cannot be mutated\./
      );
    } finally {
      if (store.__tempDir) rmSync(store.__tempDir, { recursive: true, force: true });
    }
  });
});

// A84 fix #3: the receipt handed back by createWorklogEntry is what `hub log --json` and the MCP
// worklog tool serialize, so it must already read `executed` on EVERY backend. The Supabase store
// enqueues its durable writes, and an earlier draft of this fix deferred the receipt append into
// that flush queue — which left the synchronous return saying `planned` on the live backend only.
// This pins the two halves together: same settled status, same completedAt stamp, no drift between
// the in-memory store the CLI tests exercise and the Supabase store production actually runs.
describe("worklog receipt settlement parity across backends", () => {
  // Offline SupabaseHubStore (store-behavioral-parity.test.ts pattern): a Proxy query builder makes
  // every PostgREST method a chainable no-op resolving to an empty result, so the enqueued
  // persistence chain runs without a network while the synchronous append math executes for real.
  function makeOfflineSupabaseStore(dataset: HubDataset): SupabaseHubStore {
    function makeBuilder(): Record<string, unknown> {
      let single = false;
      const base: Record<string, unknown> = {
        maybeSingle: () => {
          single = true;
          return proxy;
        },
        then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve({ data: single ? null : [], error: null }).then(onFulfilled, onRejected)
      };
      const proxy: Record<string, unknown> = new Proxy(base, {
        get: (target, prop, receiver) =>
          prop in target ? Reflect.get(target, prop, receiver) : () => proxy
      });
      return proxy;
    }
    return new SupabaseHubStore(dataset, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: { from: () => makeBuilder() } as unknown as SupabaseClient
    });
  }

  const settlementBackends = (): Array<[string, () => InMemoryHubStore | SupabaseHubStore]> => [
    ["InMemoryHubStore", () => new InMemoryHubStore(createDemoDataset())],
    ["SupabaseHubStore (offline)", () => makeOfflineSupabaseStore(createDemoDataset())]
  ];

  it.each(settlementBackends())(
    "%s returns an executed, completedAt-stamped receipt synchronously",
    (_label, makeStore) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(NOW));
      const store = makeStore();

      const result = store.createWorklogEntry(baseInput(store.snapshot()));

      expect(result.receipt).toMatchObject({
        toolName: "hub_append_worklog",
        riskLevel: "write",
        status: "executed",
        completedAt: NOW
      });
      // The settled receipt is the one in the ledger — not a second, divergent copy.
      const ledgerReceipt = store.snapshot().receipts.find((receipt) => receipt.id === result.receipt.id);
      expect(ledgerReceipt?.status).toBe("executed");
      expect(store.snapshot().worklogEntries.some((entry) => entry.id === result.record.id)).toBe(true);
    }
  );

  it("settles identically on both backends for the same input", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const project = (store: InMemoryHubStore | SupabaseHubStore) => {
      const { receipt } = store.createWorklogEntry(baseInput(store.snapshot()));
      return { status: receipt.status, completedAt: receipt.completedAt, toolName: receipt.toolName };
    };
    const [inMemory, supabase] = settlementBackends().map(([, make]) => project(make()));
    expect(supabase, "SupabaseHubStore diverged from InMemoryHubStore").toEqual(inMemory);
    expect(inMemory).toEqual({ status: "executed", completedAt: NOW, toolName: "hub_append_worklog" });
  });
});
