// Domain persistence fixture: isolate the web configuration wall; production
// anonymous JSONL refusal is exercised without mocks in execution-trust.test.ts.
vi.mock("../lib/data-source-coherence", async () => {
  const actual = await vi.importActual<typeof import("../lib/data-source-coherence")>("../lib/data-source-coherence");
  return { ...actual, assertCoherentDataSource: (source: Parameters<typeof actual.assertCoherentDataSource>[0]) =>
    actual.assertCoherentDataSource(source, { env: { ...process.env, SERAI_STORE_PATH: undefined } }) };
});

import { vi } from "vitest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentSurface,
  ScratchpadListItem,
  ScratchpadNote,
  ScratchpadNoteKind,
  ScratchpadNoteStatus
} from "@serai/core";
import { resetDbClientForTesting } from "../lib/db";
import { flushRuntimeStore, loadRuntimeStore } from "../lib/runtime-store";
import { getScratchpadDashboard, isScratchpadListStatus, isScratchpadStatus } from "../lib/dao/scratchpad";
import { groupScratchpadListItems } from "../lib/scratchpad-projection";

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO",
  "SERAI_STORE_PATH"
];

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" };

type SeedNoteInput = {
  actorId?: string;
  kind?: ScratchpadNoteKind;
  status?: ScratchpadNoteStatus;
  surface?: AgentSurface;
  body: string;
} & Partial<Pick<
  ScratchpadNote,
  | "area"
  | "severity"
  | "labels"
  | "occurrenceCount"
  | "firstSeenAt"
  | "lastSeenAt"
  | "reporterActorIds"
  | "reporterSurfaces"
  | "duplicateOfId"
  | "relatedNoteIds"
  | "updatedAt"
>>;

async function seedNote(input: SeedNoteInput): Promise<ScratchpadNote> {
  const store = await loadRuntimeStore(SCOPE);
  const result = store.createScratchpadNote({
    dataset: store.snapshot(),
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    actorId: input.actorId ?? "agent_codex",
    surface: input.surface ?? "codex",
    kind: input.kind,
    status: input.status,
    area: input.area,
    severity: input.severity,
    body: input.body
  });
  const record: ScratchpadNote = {
    ...result.record,
    ...(input.labels ? { labels: input.labels } : {}),
    ...(input.occurrenceCount !== undefined ? { occurrenceCount: input.occurrenceCount } : {}),
    ...(input.firstSeenAt ? { firstSeenAt: input.firstSeenAt } : {}),
    ...(input.lastSeenAt ? { lastSeenAt: input.lastSeenAt } : {}),
    ...(input.reporterActorIds ? { reporterActorIds: input.reporterActorIds } : {}),
    ...(input.reporterSurfaces ? { reporterSurfaces: input.reporterSurfaces } : {}),
    ...(input.duplicateOfId ? { duplicateOfId: input.duplicateOfId } : {}),
    ...(input.relatedNoteIds ? { relatedNoteIds: input.relatedNoteIds } : {}),
    ...(input.updatedAt ? { updatedAt: input.updatedAt } : {})
  };
  store.appendScratchpadNote(record);
  await flushRuntimeStore(store);
  return record;
}

function listItem(overrides: Partial<ScratchpadListItem> = {}): ScratchpadListItem {
  return {
    id: "note-solo",
    face: "scratchpad",
    kind: "friction",
    title: "Solo finding",
    severity: "low",
    status: "open",
    labels: ["ux"],
    occurrenceCount: 1,
    firstSeenAt: "2026-07-20T10:00:00.000Z",
    lastSeenAt: "2026-07-20T10:00:00.000Z",
    reporterActorIds: ["agent-solo"],
    reporterSurfaces: ["codex"],
    relatedNoteIds: [],
    createdAt: "2026-07-20T10:00:00.000Z",
    updatedAt: "2026-07-20T10:00:00.000Z",
    surface: "codex",
    runtimeFamily: "coding-agent",
    ...overrides
  };
}

describe("scratchpad canonical projection", () => {
  it("aggregates duplicate evidence into its canonical row and leaves solo rows unchanged", () => {
    const canonical = listItem({
      id: "note-canonical",
      labels: ["reliability"],
      occurrenceCount: 2,
      reporterActorIds: ["agent-one"],
      firstSeenAt: "2026-07-21T10:00:00.000Z",
      lastSeenAt: "2026-07-22T10:00:00.000Z"
    });
    const duplicate = listItem({
      id: "note-duplicate",
      duplicateOfId: canonical.id,
      labels: ["ux"],
      occurrenceCount: 3,
      reporterActorIds: ["agent-two"],
      reporterSurfaces: ["hermes"],
      firstSeenAt: "2026-07-19T10:00:00.000Z",
      lastSeenAt: "2026-07-23T10:00:00.000Z",
      updatedAt: "2026-07-23T10:00:00.000Z",
      surface: "hermes"
    });
    const solo = listItem();

    const groups = groupScratchpadListItems([canonical, duplicate, solo]);
    const canonicalGroup = groups.find((group) => group.canonical.id === canonical.id);
    const soloGroup = groups.find((group) => group.canonical.id === solo.id);

    expect(canonicalGroup?.canonical).toMatchObject({
      occurrenceCount: 5,
      labels: ["reliability", "ux"],
      reporterActorIds: ["agent-one", "agent-two"],
      reporterSurfaces: ["codex", "hermes"],
      firstSeenAt: "2026-07-19T10:00:00.000Z",
      lastSeenAt: "2026-07-23T10:00:00.000Z"
    });
    expect(canonicalGroup?.duplicates).toEqual([duplicate]);
    expect(soloGroup?.canonical).toBe(solo);
    expect(soloGroup?.duplicates).toEqual([]);
  });
});

describe("scratchpad DAO", () => {
  const original: Record<string, string | undefined> = {};
  let dir: string | undefined;

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    dir = mkdtempSync(join(tmpdir(), "serai-web-scratchpad-"));
    process.env.SERAI_STORE_PATH = join(dir, "store.jsonl");
    resetDbClientForTesting();
  });

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  it("returns canonical triage stats with every kind counted distinctly", async () => {
    await seedNote({ kind: "friction", body: "approval gate is slow" });
    await seedNote({ kind: "improvement", status: "resolved", body: "batch approvals" });
    await seedNote({ kind: "bug", body: "stale memory recall" });

    const dashboard = await getScratchpadDashboard({ ...SCOPE, status: "all" });
    expect(dashboard.notes).toHaveLength(3);
    expect(dashboard.stats).toMatchObject({
      total: 3,
      open: 2,
      occurrences: 3,
      byKind: { friction: 1, bug: 1, improvement: 1, idea: 0, praise: 0 }
    });
  });

  it("defaults to active findings and keeps resolved history explicitly readable", async () => {
    await seedNote({ body: "still open" });
    await seedNote({ body: "under triage", status: "triaged" });
    await seedNote({ body: "already resolved", status: "resolved" });
    await seedNote({ body: "not planned", status: "wontfix" });
    const active = await getScratchpadDashboard(SCOPE);
    expect(active.notes.map((n) => n.status).sort()).toEqual(["open", "triaged"]);
    expect(active.stats).toMatchObject({ total: 2, occurrences: 2 });
    expect((await getScratchpadDashboard({ ...SCOPE, status: "all" })).notes).toHaveLength(4);
    expect((await getScratchpadDashboard({ ...SCOPE, status: "resolved" })).notes.map((n) => n.status)).toEqual(["resolved"]);
  });

  it("filters notes by kind", async () => {
    await seedNote({ kind: "friction", body: "friction note" });
    await seedNote({ kind: "improvement", body: "improvement note" });

    const dashboard = await getScratchpadDashboard({ ...SCOPE, kind: "improvement" });
    expect(dashboard.notes.map((note) => note.title)).toEqual(["improvement note"]);
  });

  it("filters notes by surface", async () => {
    await seedNote({ surface: "codex", body: "from codex" });
    await seedNote({ actorId: "agent_hermes", surface: "hermes", body: "from hermes" });

    const dashboard = await getScratchpadDashboard({ ...SCOPE, surface: "hermes" });
    expect(dashboard.notes.map((note) => note.surface)).toEqual(["hermes"]);
  });

  it("plumbs face, label, severity, recurrence, date, and canonical filters into the DTO query", async () => {
    await seedNote({
      kind: "bug",
      area: "tool:hub.invoke",
      severity: "medium",
      labels: ["reliability", "tooling"],
      occurrenceCount: 4,
      updatedAt: "2026-07-23T12:00:00.000Z",
      body: "recurrent tool issue"
    });
    await seedNote({
      kind: "bug",
      severity: "medium",
      labels: ["reliability"],
      occurrenceCount: 4,
      updatedAt: "2026-07-23T12:00:00.000Z",
      body: "ordinary scratchpad issue"
    });

    const dashboard = await getScratchpadDashboard({
      ...SCOPE,
      face: "tool-issue",
      labels: ["reliability", "tooling"],
      severity: "medium",
      minOccurrenceCount: 3,
      updatedSince: "2026-07-22T00:00:00.000Z",
      canonicalOnly: true
    });

    expect(dashboard.notes).toHaveLength(1);
    expect(dashboard.notes[0]).toMatchObject({
      face: "tool-issue",
      labels: ["reliability", "tooling"],
      occurrenceCount: 4
    });
  });

  it("projects canonical groups without dropping duplicate rows", async () => {
    const canonical = await seedNote({
      labels: ["reliability"],
      occurrenceCount: 2,
      reporterActorIds: ["agent-one"],
      firstSeenAt: "2026-07-21T10:00:00.000Z",
      lastSeenAt: "2026-07-22T10:00:00.000Z",
      body: "canonical"
    });
    await seedNote({
      actorId: "agent-two",
      surface: "hermes",
      labels: ["ux"],
      occurrenceCount: 3,
      reporterActorIds: ["agent-two"],
      reporterSurfaces: ["hermes"],
      duplicateOfId: canonical.id,
      firstSeenAt: "2026-07-19T10:00:00.000Z",
      lastSeenAt: "2026-07-23T10:00:00.000Z",
      body: "duplicate"
    });
    await seedNote({ body: "solo" });

    const dashboard = await getScratchpadDashboard(SCOPE);
    const group = dashboard.groups.find((candidate) => candidate.canonical.id === canonical.id);

    expect(dashboard.notes).toHaveLength(3);
    expect(dashboard.groups).toHaveLength(2);
    expect(dashboard.stats).toMatchObject({ total: 2, occurrences: 6 });
    expect(group?.canonical).toMatchObject({
      occurrenceCount: 5,
      labels: ["reliability", "ux"],
      firstSeenAt: "2026-07-19T10:00:00.000Z",
      lastSeenAt: "2026-07-23T10:00:00.000Z"
    });
    expect(group?.duplicates).toHaveLength(1);
  });

  it("propagates scope failures instead of manufacturing empty scratchpad stats", () => {
    const source = readFileSync(new URL("../lib/dao/scratchpad.ts", import.meta.url), "utf8");
    expect(source).toContain("const scope = await requireWebScope(db, input)");
    expect(source).not.toContain('if ("error" in scope)');
    expect(source).not.toContain("stats: { total: 0");
  });
});


describe("scratchpad web status guards", () => {
  // These two guards must not converge: a write route reusing the list guard would
  // let an unpersistable "active"/"all" reach resolveScratchpadNote.
  it.each(["open", "triaged", "resolved", "wontfix"])("accepts the persistable note status %s on both guards", (value) => {
    expect(isScratchpadStatus(value)).toBe(true);
    expect(isScratchpadListStatus(value)).toBe(true);
  });

  it.each(["active", "all"])("admits the read projection %s only on the list guard", (value) => {
    expect(isScratchpadStatus(value)).toBe(false);
    expect(isScratchpadListStatus(value)).toBe(true);
  });

  it.each([["a receipt status", "executed"], ["empty", ""], ["null", null], ["a number", 42], ["undefined", undefined]])(
    "rejects %s on both guards",
    (_label, value) => {
      expect(isScratchpadStatus(value)).toBe(false);
      expect(isScratchpadListStatus(value)).toBe(false);
    }
  );
});
