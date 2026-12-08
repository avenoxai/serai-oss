import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDemoDataset,
  createScratchpadNote,
  findCorrelationPartner,
  findSimilarOpenNotes,
  InMemoryHubStore,
  intakeObservation,
  listScratchpadListItems,
  listScratchpadNotes,
  projectScratchpadListItem,
  SCRATCHPAD_CORRELATION_LOOKUP_TIMEOUT_MS,
  scratchpadNoteFace,
  type ScratchpadIntakeContext,
  type ScratchpadNote
} from "../src/index.js";

const NOW = "2026-07-21T12:00:00.000Z";
const WS = "ws_demo";
const OTHER_WS = "ws_other";
const PROJECT = "proj_serai";
const OTHER_PROJECT = "proj_other";
const ACTOR = "agent_codex";
const OTHER_ACTOR = "agent_hermes";

function atOffset(milliseconds: number): string {
  return new Date(Date.parse(NOW) + milliseconds).toISOString();
}

function freshStore(): InMemoryHubStore {
  const dataset = createDemoDataset();
  dataset.scratchpadNotes = [];
  dataset.scratchpadNoteOccurrences = [];
  dataset.receipts = [];
  return new InMemoryHubStore(dataset);
}

function seedNote(
  store: InMemoryHubStore,
  overrides: Partial<ScratchpadNote> & { id: string }
): ScratchpadNote {
  const workspaceId = overrides.workspaceId ?? WS;
  const projectId = overrides.scope === "global" ? undefined : overrides.projectId ?? PROJECT;
  const createdAt = overrides.createdAt ?? overrides.updatedAt ?? NOW;
  const createdBy = overrides.createdBy ?? ACTOR;
  const surface = overrides.surface ?? (createdBy === OTHER_ACTOR ? "hermes" : "codex");
  const base = createScratchpadNote({
    dataset: store.snapshot(),
    workspaceId,
    projectId,
    actorId: createdBy,
    surface,
    kind: overrides.kind ?? "bug",
    area: overrides.area,
    severity: overrides.severity,
    status: overrides.status,
    title: overrides.title ?? `Note ${overrides.id}`,
    body: overrides.body ?? `Body ${overrides.id}`,
    now: createdAt
  }).record;
  const note: ScratchpadNote = {
    ...base,
    ...overrides,
    workspaceId,
    projectId,
    scope: projectId ? "project" : "global",
    createdAt,
    updatedAt: overrides.updatedAt ?? createdAt
  };
  store.appendScratchpadNote(note);
  return note;
}

function similar(store: InMemoryHubStore, overrides: Partial<Parameters<typeof findSimilarOpenNotes>[1]> = {}) {
  return findSimilarOpenNotes(store.snapshot(), {
    workspaceId: WS,
    projectId: PROJECT,
    kind: "bug",
    area: "scratchpad",
    now: new Date(),
    ...overrides
  });
}

function correlation(
  store: InMemoryHubStore,
  overrides: Partial<Parameters<typeof findCorrelationPartner>[1]> = {}
) {
  return findCorrelationPartner(store.snapshot(), {
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    toolName: "hub_call",
    now: new Date(),
    ...overrides
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => vi.useRealTimers());

describe("findSimilarOpenNotes", () => {
  it("isolates workspace, project, and global scopes", () => {
    const store = freshStore();
    const expected = seedNote(store, { id: "in-project", area: "scratchpad" });
    seedNote(store, { id: "other-workspace", workspaceId: OTHER_WS, area: "scratchpad" });
    seedNote(store, { id: "other-project", projectId: OTHER_PROJECT, area: "scratchpad" });
    const global = seedNote(store, { id: "global", scope: "global", area: "scratchpad" });

    expect(similar(store).map((note) => note.id)).toEqual([expected.id]);
    expect(similar(store, { projectId: undefined }).map((note) => note.id)).toEqual([global.id]);
  });

  it("requires the same kind and an exact normalized area", () => {
    const store = freshStore();
    const exact = seedNote(store, { id: "exact", area: " scratchpad " });
    seedNote(store, { id: "wrong-kind", kind: "friction", area: "scratchpad" });
    seedNote(store, { id: "wrong-area", area: "receipts" });

    expect(similar(store).map((note) => note.id)).toEqual([exact.id]);
  });

  it("matches a shared tool prefix segment but not a different tool", () => {
    const store = freshStore();
    const first = seedNote(store, { id: "github-auth", area: "tool:github:auth" });
    const second = seedNote(store, { id: "github-rate", area: "tool:github:rate-limit" });
    seedNote(store, { id: "slack", area: "tool:slack:auth" });

    expect(similar(store, { area: "tool:github:request" }).map((note) => note.id).sort()).toEqual(
      [first.id, second.id].sort()
    );
  });

  it("includes open and triaged notes but excludes resolved and wontfix notes", () => {
    const store = freshStore();
    const open = seedNote(store, { id: "open", area: "scratchpad", status: "open" });
    const triaged = seedNote(store, { id: "triaged", area: "scratchpad", status: "triaged" });
    seedNote(store, { id: "resolved", area: "scratchpad", status: "resolved" });
    seedNote(store, { id: "wontfix", area: "scratchpad", status: "wontfix" });

    expect(similar(store).map((note) => note.id).sort()).toEqual([open.id, triaged.id].sort());
  });

  it.each(["resolved", "wontfix"] as const)(
    "returns a manually reopened %s note to both open-note populations",
    (status) => {
      const store = freshStore();
      const note = seedNote(store, {
        id: `reopened-${status}`,
        area: "tool:hub_call",
        status
      });

      store.resolveScratchpadNote({
        dataset: store.snapshot(),
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        noteId: note.id,
        status: "open",
        reason: "reproduced after closure",
        now: NOW
      });

      expect(similar(store, { area: "tool:hub_call" }).map((candidate) => candidate.id))
        .toContain(note.id);
      expect(correlation(store)?.id).toBe(note.id);
    }
  );

  it("includes both 30-day boundaries and excludes either side of the valid window", () => {
    const store = freshStore();
    const exactlyOld = seedNote(store, {
      id: "exactly-old",
      area: "scratchpad",
      updatedAt: atOffset(-30 * 24 * 60 * 60 * 1_000)
    });
    const exactlyNow = seedNote(store, { id: "exactly-now", area: "scratchpad", updatedAt: NOW });
    seedNote(store, {
      id: "too-old",
      area: "scratchpad",
      updatedAt: atOffset(-(30 * 24 * 60 * 60 * 1_000 + 1_000))
    });
    seedNote(store, { id: "future", area: "scratchpad", updatedAt: atOffset(1_000) });

    expect(similar(store).map((note) => note.id).sort()).toEqual([exactlyOld.id, exactlyNow.id].sort());
  });

  it("excludes linked duplicates and the explicitly excluded canonical", () => {
    const store = freshStore();
    const kept = seedNote(store, { id: "kept", area: "scratchpad" });
    const excluded = seedNote(store, { id: "excluded", area: "scratchpad" });
    seedNote(store, { id: "duplicate", area: "scratchpad", duplicateOfId: kept.id });

    expect(similar(store, { excludeNoteId: excluded.id }).map((note) => note.id)).toEqual([kept.id]);
  });

  it("orders by occurrence count, last-seen time, and id for a total order", () => {
    const store = freshStore();
    seedNote(store, {
      id: "count-wins",
      area: "scratchpad",
      occurrenceCount: 4,
      lastSeenAt: atOffset(-60_000)
    });
    seedNote(store, {
      id: "recent-wins",
      area: "scratchpad",
      occurrenceCount: 3,
      lastSeenAt: NOW
    });
    seedNote(store, {
      id: "id-a",
      area: "scratchpad",
      occurrenceCount: 3,
      lastSeenAt: atOffset(-1_000)
    });
    seedNote(store, {
      id: "id-b",
      area: "scratchpad",
      occurrenceCount: 3,
      lastSeenAt: atOffset(-1_000)
    });

    expect(similar(store, { limit: 10 }).map((note) => note.id)).toEqual([
      "count-wins",
      "recent-wins",
      "id-a",
      "id-b"
    ]);
  });

  it("uses a default limit of three and hard-caps explicit limits at ten", () => {
    const store = freshStore();
    for (let index = 0; index < 12; index += 1) {
      seedNote(store, {
        id: `note-${String(index).padStart(2, "0")}`,
        area: "scratchpad",
        occurrenceCount: 20 - index
      });
    }

    expect(similar(store)).toHaveLength(3);
    expect(similar(store, { limit: 100 })).toHaveLength(10);
  });

  it("returns an empty result when no note qualifies", () => {
    expect(similar(freshStore())).toEqual([]);
  });
});

describe("findCorrelationPartner", () => {
  it("uses a targeted candidate set without requiring hydrated scratchpad history", () => {
    const store = freshStore();
    const partner = seedNote(store, { id: "partner", area: "tool:hub_call" });
    const emptySnapshot = { scratchpadNotes: [] };
    expect(findCorrelationPartner(emptySnapshot, {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, toolName: "hub_call", now: NOW
    })).toBeUndefined();
    expect(findCorrelationPartner({ scratchpadNotes: [partner] }, {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, toolName: "hub_call", now: NOW
    })?.id).toBe(partner.id);
  });

  it("finds the same actor and normalized tool at the inclusive ten-minute boundary", () => {
    const store = freshStore();
    const partner = seedNote(store, {
      id: "partner",
      area: "tool:hub_call",
      lastSeenAt: atOffset(-10 * 60 * 1_000),
      updatedAt: atOffset(-10 * 60 * 1_000)
    });

    expect(correlation(store)?.id).toBe(partner.id);
  });

  it("rejects 10 minutes plus one second, another actor, another tool, and a resolved note", () => {
    const store = freshStore();
    seedNote(store, {
      id: "too-old",
      area: "tool:hub_call",
      lastSeenAt: atOffset(-(10 * 60 * 1_000 + 1_000)),
      updatedAt: atOffset(-(10 * 60 * 1_000 + 1_000))
    });
    seedNote(store, { id: "other-actor", createdBy: OTHER_ACTOR, area: "tool:hub_call" });
    seedNote(store, { id: "other-tool", area: "tool:hub_search" });
    seedNote(store, { id: "resolved", area: "tool:hub_call", status: "resolved" });

    expect(correlation(store)).toBeUndefined();
  });

  it("stamps the one-directional partner link onto a newly persisted candidate", async () => {
    const store = freshStore();
    const context = (): ScratchpadIntakeContext => ({
      dataset: store.snapshot(),
      repository: store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      sessionId: "correlation-session"
    });
    vi.setSystemTime(new Date(atOffset(-5 * 60 * 1_000)));
    const first = await intakeObservation(
      context(),
      {
        body: "First tool symptom",
        title: "First tool symptom",
        area: "tool:hub_call",
        toolName: "hub_call"
      }
    );
    vi.setSystemTime(new Date(NOW));

    const second = await intakeObservation(
      context(),
      {
        body: "A distinct second tool symptom",
        title: "A distinct second tool symptom",
        area: "tool:hub_call",
        toolName: "hub_call"
      }
    );

    expect(second.outcome).toBe("created");
    expect(second.note.relatedNoteIds).toEqual([first.note.id]);
    expect(store.snapshot().scratchpadNotes.find((note) => note.id === second.note.id)?.relatedNoteIds)
      .toEqual([first.note.id]);
  });

  it("uses a scoped repository lookup when the write snapshot omits scratchpad history", async () => {
    const store = freshStore();
    const partner = seedNote(store, { id: "partner", area: "tool:hub_call" });
    const sparseSnapshot = { ...store.snapshot(), scratchpadNotes: [] };
    const findCorrelationPartnerId = vi.fn(async (query: Parameters<typeof findCorrelationPartner>[1]) => {
      expect(query).toMatchObject({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, toolName: "hub_call" });
      return partner.id;
    });
    const result = await intakeObservation({
      dataset: sparseSnapshot,
      repository: {
        intakeScratchpadNote: (request) => store.intakeScratchpadNote(request),
        appendReceipt: (receipt) => store.appendReceipt(receipt),
        findCorrelationPartnerId
      },
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex"
    }, { body: "New report", area: "tool:hub_call", toolName: "hub_call" });
    expect(findCorrelationPartnerId).toHaveBeenCalledOnce();
    expect(result.note.relatedNoteIds).toEqual([partner.id]);
  });
});

describe("intakeObservation treats the repository correlation lookup as best-effort", () => {
  type CorrelationLookup = NonNullable<ScratchpadIntakeContext["repository"]["findCorrelationPartnerId"]>;

  const observation = {
    body: "Feedback written while the correlation read is unhealthy",
    title: "Feedback written while the correlation read is unhealthy",
    area: "tool:hub_call",
    toolName: "hub_call"
  };

  function lookupContext(
    store: InMemoryHubStore,
    findCorrelationPartnerId: CorrelationLookup,
    dataset = store.snapshot()
  ): ScratchpadIntakeContext {
    return {
      dataset,
      repository: {
        intakeScratchpadNote: (request) => store.intakeScratchpadNote(request),
        appendReceipt: (receipt) => store.appendReceipt(receipt),
        findCorrelationPartnerId
      },
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex"
    };
  }

  function persisted(store: InMemoryHubStore, noteId: string): ScratchpadNote | undefined {
    return store.snapshot().scratchpadNotes.find((note) => note.id === noteId);
  }

  const failingLookups: Array<[string, CorrelationLookup]> = [
    ["throws synchronously", () => {
      throw new Error("scratchpad_notes select failed: connection reset");
    }],
    ["rejects", () => Promise.reject(
      new Error("scratchpad_notes select failed: TimeoutError: The operation was aborted due to timeout")
    )]
  ];

  it.each(failingLookups)(
    "keeps the snapshot correlation and still writes the note when the lookup %s",
    async (_label, lookup) => {
      const store = freshStore();
      const partner = seedNote(store, { id: "snapshot-partner", area: "tool:hub_call" });
      const findCorrelationPartnerId = vi.fn(lookup);

      const result = await intakeObservation(lookupContext(store, findCorrelationPartnerId), observation);

      expect(findCorrelationPartnerId).toHaveBeenCalledOnce();
      expect(result.outcome).toBe("created");
      expect(result.note.relatedNoteIds).toEqual([partner.id]);
      expect(persisted(store, result.note.id)?.relatedNoteIds).toEqual([partner.id]);
      expect(result.audit.status).toBe("recorded");
      expect(store.snapshot().receipts.map((receipt) => receipt.id)).toContain(result.receipt.id);
    }
  );

  it("writes an uncorrelated note on the kernel-only snapshot when the lookup fails", async () => {
    const store = freshStore();
    seedNote(store, { id: "unseen-partner", area: "tool:hub_call" });
    const kernelOnly = { ...store.snapshot(), scratchpadNotes: [] };

    const result = await intakeObservation(
      lookupContext(store, () => Promise.reject(new Error("scratchpad_notes select failed: 503")), kernelOnly),
      observation
    );

    expect(result.outcome).toBe("created");
    expect(result.note.relatedNoteIds).toEqual([]);
    expect(persisted(store, result.note.id)).toBeDefined();
  });

  it("stops waiting at the lookup deadline and writes with the snapshot correlation", async () => {
    const store = freshStore();
    const partner = seedNote(store, { id: "snapshot-partner", area: "tool:hub_call" });
    const findCorrelationPartnerId = vi.fn<CorrelationLookup>(() => new Promise(() => undefined));
    let done = false;

    const pending = intakeObservation(lookupContext(store, findCorrelationPartnerId), observation)
      .then((result) => {
        done = true;
        return result;
      });

    await vi.advanceTimersByTimeAsync(SCRATCHPAD_CORRELATION_LOOKUP_TIMEOUT_MS - 1);
    expect(done).toBe(false);
    expect(store.snapshot().scratchpadNotes.some((note) => note.title === observation.title)).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;

    expect(findCorrelationPartnerId).toHaveBeenCalledOnce();
    expect(result.outcome).toBe("created");
    expect(result.note.relatedNoteIds).toEqual([partner.id]);
    expect(persisted(store, result.note.id)?.relatedNoteIds).toEqual([partner.id]);
  });

  it.each(["resolves", "rejects"] as const)(
    "ignores a lookup that %s after the deadline",
    async (settlement) => {
      const store = freshStore();
      const partner = seedNote(store, { id: "snapshot-partner", area: "tool:hub_call" });
      const late = seedNote(store, { id: "late-answer", area: "tool:hub_search" });
      const lateMs = SCRATCHPAD_CORRELATION_LOOKUP_TIMEOUT_MS + 1_000;
      const lookup: CorrelationLookup = () => new Promise((resolve, reject) => {
        setTimeout(() => {
          if (settlement === "resolves") resolve(late.id);
          else reject(new Error("scratchpad_notes select failed: late"));
        }, lateMs);
      });

      const pending = intakeObservation(lookupContext(store, lookup), observation);
      await vi.advanceTimersByTimeAsync(SCRATCHPAD_CORRELATION_LOOKUP_TIMEOUT_MS);
      const result = await pending;
      // The late settlement fires here: a rejection must already be handled (vitest fails
      // the run on an unhandled rejection) and a late id must not rewrite the stored note.
      await vi.advanceTimersByTimeAsync(1_000);

      expect(result.note.relatedNoteIds).toEqual([partner.id]);
      expect(persisted(store, result.note.id)?.relatedNoteIds).toEqual([partner.id]);
    }
  );
});

describe("unified scratchpad list projection", () => {
  it("derives scratchpad and tool-issue faces from the row", () => {
    const store = freshStore();
    const scratchpad = seedNote(store, { id: "scratchpad", area: "context" });
    const toolIssue = seedNote(store, { id: "tool", area: "tool:hub_call" });

    expect(scratchpadNoteFace(scratchpad)).toBe("scratchpad");
    expect(scratchpadNoteFace(toolIssue)).toBe("tool-issue");
    expect(listScratchpadNotes(store.snapshot(), {
      workspaceId: WS,
      projectId: PROJECT,
      face: "tool-issue"
    }).map((note) => note.id)).toEqual([toolIssue.id]);
  });

  it("uses AND-containment for labels", () => {
    const store = freshStore();
    const labeled = seedNote(store, {
      id: "labeled",
      labels: ["performance", "reliability", "ux"]
    });

    expect(listScratchpadNotes(store.snapshot(), {
      workspaceId: WS,
      projectId: PROJECT,
      labels: ["reliability", "ux"]
    }).map((note) => note.id)).toEqual([labeled.id]);
    expect(listScratchpadNotes(store.snapshot(), {
      workspaceId: WS,
      projectId: PROJECT,
      labels: ["reliability", "ux", "security"]
    })).toEqual([]);
  });

  it("filters by severity, minimum occurrence count, and updated-since together", () => {
    const store = freshStore();
    const expected = seedNote(store, {
      id: "expected",
      severity: "high",
      occurrenceCount: 4,
      updatedAt: atOffset(-60_000)
    });
    seedNote(store, { id: "low", severity: "low", occurrenceCount: 4, updatedAt: atOffset(-60_000) });
    seedNote(store, { id: "rare", severity: "high", occurrenceCount: 2, updatedAt: atOffset(-60_000) });
    seedNote(store, { id: "stale", severity: "high", occurrenceCount: 4, updatedAt: atOffset(-120_000) });

    expect(listScratchpadNotes(store.snapshot(), {
      workspaceId: WS,
      projectId: PROJECT,
      severity: "high",
      minOccurrenceCount: 3,
      updatedSince: atOffset(-90_000)
    }).map((note) => note.id)).toEqual([expected.id]);
  });

  it("keeps linked duplicates by default and drops them only when canonicalOnly is true", () => {
    const store = freshStore();
    const canonical = seedNote(store, { id: "canonical" });
    const duplicate = seedNote(store, { id: "duplicate", duplicateOfId: canonical.id });
    const input = { workspaceId: WS, projectId: PROJECT };

    expect(listScratchpadNotes(store.snapshot(), input).map((note) => note.id).sort()).toEqual(
      [canonical.id, duplicate.id].sort()
    );
    expect(listScratchpadNotes(store.snapshot(), { ...input, canonicalOnly: true }).map((note) => note.id))
      .toEqual([canonical.id]);
  });

  it("fills every W0 projection field for a legacy row", () => {
    const store = freshStore();
    const legacy = seedNote(store, {
      id: "legacy",
      area: undefined,
      severity: undefined,
      createdAt: atOffset(-120_000),
      updatedAt: atOffset(-60_000)
    });
    delete legacy.labels;
    delete legacy.occurrenceCount;
    delete legacy.firstSeenAt;
    delete legacy.lastSeenAt;
    delete legacy.reporterActorIds;
    delete legacy.reporterSurfaces;
    delete legacy.duplicateOfId;
    delete legacy.relatedNoteIds;

    expect(projectScratchpadListItem(legacy)).toMatchObject({
      id: legacy.id,
      face: "scratchpad",
      labels: [],
      occurrenceCount: 1,
      firstSeenAt: legacy.createdAt,
      lastSeenAt: legacy.updatedAt,
      reporterActorIds: [legacy.createdBy],
      reporterSurfaces: [legacy.surface],
      relatedNoteIds: []
    });
    expect(listScratchpadListItems(store.snapshot(), {
      workspaceId: WS,
      projectId: PROJECT
    })[0]).toEqual(projectScratchpadListItem(legacy));
  });
});

describe("scratchpad exact effective timestamp ordering", () => {
  it("keeps explicitly unknown lastSeenAt below known evidence while absent lastSeenAt retains updatedAt fallback", () => {
    for (const reverse of [false, true]) {
      const store = freshStore();
      seedNote(store, { id: "a_unknown", area: "scratchpad", updatedAt: NOW, lastSeenAt: "invalid-date" });
      seedNote(store, { id: "z_known", area: "scratchpad", updatedAt: NOW, lastSeenAt: atOffset(-1000) });
      seedNote(store, { id: "m_absent", area: "scratchpad", updatedAt: NOW });
      seedNote(store, { id: "bad_updated", area: "scratchpad", createdAt: NOW, updatedAt: "invalid-date", lastSeenAt: NOW });
      const dataset = store.snapshot();
      if (reverse) dataset.scratchpadNotes.reverse();
      expect(findSimilarOpenNotes(dataset, { workspaceId: WS, projectId: PROJECT, kind: "bug", area: "scratchpad", now: NOW, limit: 10 }).map((v) => v.id))
        .toEqual(["m_absent", "z_known", "a_unknown"]);
    }
  });

  it("orders similar and correlation candidates by precise instants, retaining all scope and actor exclusions", () => {
    for (const reverse of [false, true]) {
      const store = freshStore();
      const earlier = "2026-07-21T12:00:00.000400Z";
      const later = "2026-07-21T14:00:00.000500+02:00";
      seedNote(store, { id: "a_old", area: "tool:hub_call", updatedAt: NOW, lastSeenAt: earlier });
      seedNote(store, { id: "z_new", area: "tool:hub_call", updatedAt: NOW, lastSeenAt: later });
      seedNote(store, { id: "foreign", area: "tool:hub_call", projectId: OTHER_PROJECT, updatedAt: NOW, lastSeenAt: later });
      seedNote(store, { id: "resolved", area: "tool:hub_call", status: "resolved", updatedAt: NOW, lastSeenAt: later });
      seedNote(store, { id: "wrong_actor", area: "tool:hub_call", createdBy: OTHER_ACTOR, updatedAt: NOW, lastSeenAt: later });
      const dataset = store.snapshot();
      if (reverse) dataset.scratchpadNotes.reverse();
      const now = "2026-07-21T12:00:00.001Z";
      expect(findSimilarOpenNotes(dataset, { workspaceId: WS, projectId: PROJECT, kind: "bug", area: "tool:hub_call", now, limit: 10 }).map((v) => v.id))
        .toEqual(["wrong_actor", "z_new", "a_old"]);
      expect(findCorrelationPartner(dataset, { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, toolName: "hub_call", now })?.id).toBe("z_new");
    }
  });

  it("uses binary ascending note IDs for equal precise instants in either input order", () => {
    for (const reverse of [false, true]) {
      const store = freshStore();
      seedNote(store, { id: "a_note", area: "tool:hub_call", updatedAt: NOW, lastSeenAt: "2026-07-21T12:00:00.000500Z" });
      seedNote(store, { id: "A_note", area: "tool:hub_call", updatedAt: NOW, lastSeenAt: "2026-07-21T14:00:00.000500+02:00" });
      const dataset = store.snapshot();
      if (reverse) dataset.scratchpadNotes.reverse();
      const now = "2026-07-21T12:00:00.001Z";
      expect(findSimilarOpenNotes(dataset, { workspaceId: WS, projectId: PROJECT, kind: "bug", area: "tool:hub_call", now }).map((v) => v.id)).toEqual(["A_note", "a_note"]);
      expect(findCorrelationPartner(dataset, { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, toolName: "hub_call", now })?.id).toBe("A_note");
    }
  });
});
