import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { recordSeatProfileEvent, recordSeatProfileEventOnStore } from "../src/crew.js";
import { createDemoDataset } from "../src/fixtures.js";
import { loadAgentHandoff, openAgentHandoff, openAgentHandoffOnStore } from "../src/handoff.js";
import { sha256 } from "../src/receipt.js";
import { InMemoryHubStore } from "../src/store.js";
import type { HubActor, HubDataset, SeatProfile } from "../src/types.js";

const WS = "ws_demo";
const OTHER_WS = "ws_wave8_other";
const PROJECT = "proj_serai";
const OTHER_PROJECT = "proj_avenoxos";
const ACTOR = "agent_codex";
const FOREIGN_PROFILE = "seat_wave8_foreign";
const FOREIGN_OWNER = "user_wave8_foreign";
const FOREIGN_ACTOR = "agent_wave8_foreign";
const SERAI_PROFILE = "seat_wave8_proj_serai";
const AVENOXOS_PROFILE = "seat_wave8_proj_avenoxos";
const NOW = "2026-10-04T03:00:00.000Z";

const SEAT_REFUSAL = "Seat profile is not available in this workspace and project scope.";
const TARGET_REFUSAL = "Handoff target is not an agent identity of this workspace.";

function must<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`fixture is missing ${what}`);
  return value;
}

/** Demo dataset plus a second workspace holding its own seat profile and agent identity. */
function twoWorkspaceDataset(): HubDataset {
  const dataset = createDemoDataset();
  const workspace = must(dataset.workspaces.find((item) => item.id === WS), "the demo workspace");
  const seat = must(dataset.seatProfiles.find((item) => item.workspaceId === WS && item.scope === "global"), "a global demo seat profile");
  const actor = must(dataset.actors.find((item) => item.id === ACTOR), "the demo codex actor");
  const member = must(dataset.members.find((item) => item.id === seat.memberId), "the demo seat's member");

  dataset.workspaces.push({ ...workspace, id: OTHER_WS, ownerId: FOREIGN_OWNER });
  dataset.members.push({ ...member, id: "member_wave8_foreign", workspaceId: OTHER_WS, userId: FOREIGN_OWNER });
  const foreignActor: HubActor = { ...actor, id: FOREIGN_ACTOR, workspaceId: OTHER_WS, projectId: undefined, ownerId: FOREIGN_OWNER };
  dataset.actors.push(foreignActor);
  const foreignSeat: SeatProfile = {
    ...seat,
    id: FOREIGN_PROFILE,
    workspaceId: OTHER_WS,
    scope: "global",
    projectId: undefined,
    memberId: "member_wave8_foreign",
    ownerId: FOREIGN_OWNER
  };
  dataset.seatProfiles.push(
    foreignSeat,
    { ...seat, id: SERAI_PROFILE, scope: "project", projectId: PROJECT },
    { ...seat, id: AVENOXOS_PROFILE, scope: "project", projectId: OTHER_PROJECT }
  );
  return dataset;
}

function eventInput(dataset: HubDataset, profileId: string, projectId?: string) {
  return {
    dataset,
    workspaceId: WS,
    projectId,
    actorId: ACTOR,
    profileId,
    eventType: "human-note" as const,
    summary: "wave 8 cross-workspace reference probe",
    sourceReceiptIds: ["receipt_context"]
  };
}

function thrownMessage(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("expected the call to be refused, but it returned");
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("recordSeatProfileEvent — profile reference scope", () => {
  it.each([
    ["absent", "seat_wave8_not_in_snapshot"],
    ["foreign", FOREIGN_PROFILE],
    ["other project", AVENOXOS_PROFILE]
  ])("store point-read refuses an %s profile with the same static message", async (_label, profileId) => {
    const store = new InMemoryHubStore(twoWorkspaceDataset());
    await expect(recordSeatProfileEventOnStore(store, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      profileId,
      eventType: "human-note",
      summary: "point read"
    })).rejects.toThrow(new RegExp(`^${SEAT_REFUSAL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
  });
  it("refuses a profile that belongs to another workspace", () => {
    const dataset = twoWorkspaceDataset();
    expect(() => recordSeatProfileEvent(eventInput(dataset, FOREIGN_PROFILE))).toThrow(SEAT_REFUSAL);
    expect(() => recordSeatProfileEvent(eventInput(dataset, FOREIGN_PROFILE, PROJECT))).toThrow(SEAT_REFUSAL);
  });

  it("writes no event row and no receipt when the store refuses a foreign profile", () => {
    const store = new InMemoryHubStore(twoWorkspaceDataset());
    const before = store.snapshot();
    const eventsBefore = before.seatProfileEvents.length;
    const receiptsBefore = before.receipts.length;

    expect(() => store.recordSeatProfileEvent(eventInput(store.snapshot(), FOREIGN_PROFILE))).toThrow(SEAT_REFUSAL);

    const after = store.snapshot();
    expect(after.seatProfileEvents).toHaveLength(eventsBefore);
    expect(after.receipts).toHaveLength(receiptsBefore);
    expect(after.seatProfileEvents.some((event) => event.profileId === FOREIGN_PROFILE)).toBe(false);
    expect(JSON.stringify(after.seatProfileEvents)).not.toContain(FOREIGN_OWNER);
  });

  it.each([
    ["another project's profile under a project call", AVENOXOS_PROFILE, PROJECT],
    ["a project profile under a workspace-wide call", SERAI_PROFILE, undefined]
  ])("refuses %s", (_label, profileId, projectId) => {
    const dataset = twoWorkspaceDataset();
    expect(() => recordSeatProfileEvent(eventInput(dataset, profileId, projectId))).toThrow(SEAT_REFUSAL);
  });

  it("answers a foreign profile and an out-of-scope profile with one sentence that names no id", () => {
    const dataset = twoWorkspaceDataset();
    const foreign = thrownMessage(() => recordSeatProfileEvent(eventInput(dataset, FOREIGN_PROFILE, PROJECT)));
    const outOfScope = thrownMessage(() => recordSeatProfileEvent(eventInput(dataset, AVENOXOS_PROFILE, PROJECT)));

    expect(foreign).toBe(SEAT_REFUSAL);
    expect(outOfScope).toBe(foreign);
    for (const leaked of [FOREIGN_PROFILE, FOREIGN_OWNER, OTHER_WS, AVENOXOS_PROFILE, OTHER_PROJECT, "member_wave8_foreign"]) {
      expect(foreign).not.toContain(leaked);
    }
  });

  it("still checks the caller's permission before it looks at the profile", () => {
    const dataset = twoWorkspaceDataset();
    expect(() =>
      recordSeatProfileEvent({ ...eventInput(dataset, FOREIGN_PROFILE, PROJECT), actorId: "agent_readonly" })
    ).toThrow(/Recording seat profile events requires a write-capable agent identity/);
  });

  it.each([
    ["a global profile under a workspace-wide call", "seat_avenox", undefined, "global"],
    ["a global profile under a project call", "seat_avenox", PROJECT, "project"],
    ["a project profile under its own project", SERAI_PROFILE, PROJECT, "project"]
  ])("keeps the result for %s", (_label, profileId, projectId, scope) => {
    const dataset = twoWorkspaceDataset();
    const { event, receipt } = recordSeatProfileEvent(eventInput(dataset, profileId, projectId));

    expect(event).toEqual({
      id: event.id,
      workspaceId: WS,
      scope,
      ...(projectId ? { projectId } : {}),
      ownerId: "user_avenox",
      profileId,
      actorId: ACTOR,
      eventType: "human-note",
      summary: "wave 8 cross-workspace reference probe",
      body: undefined,
      sourceReceiptIds: ["receipt_context"],
      createdAt: NOW
    });
    expect(receipt.workspaceId).toBe(WS);
    expect(receipt.projectId).toBe(projectId);
    expect(receipt.toolName).toBe("hub_record_seat_profile_event");
    expect(receipt.riskLevel).toBe("write");
    expect(receipt.status).toBe("planned");
    expect(receipt.outputHash).toBe(sha256(event));
    expect(receipt.inputHash).toBe(
      sha256({ profileId, eventType: "human-note", summary: "wave 8 cross-workspace reference probe", sourceReceiptIds: ["receipt_context"] })
    );
  });

  it("keeps writing an id the snapshot does not hold, owned by the caller and never by a foreign row", () => {
    // Seat profiles are a windowed read on the Supabase backend: absent from the snapshot is not
    // proof the profile does not exist, and the function cannot tell the two snapshots apart.
    const dataset = twoWorkspaceDataset();
    const { event } = recordSeatProfileEvent(eventInput(dataset, "seat_wave8_not_in_snapshot", PROJECT));

    expect(event.profileId).toBe("seat_wave8_not_in_snapshot");
    expect(event.workspaceId).toBe(WS);
    expect(event.ownerId).toBe(ACTOR);
  });
});

describe("openAgentHandoff — target actor reference", () => {
  function openInput(dataset: HubDataset, targetActorId?: string) {
    return {
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      sourceActorId: "agent_hermes",
      targetActorId,
      task: "wave 8 handoff target probe"
    };
  }

  it.each([
    ["absent", "agent_wave8_not_in_snapshot"],
    ["foreign", FOREIGN_ACTOR]
  ])("store point-read refuses an %s target with the same static message", async (_label, targetActorId) => {
    const store = new InMemoryHubStore(twoWorkspaceDataset());
    await expect(openAgentHandoffOnStore(store, {
      workspaceId: WS,
      projectId: PROJECT,
      sourceActorId: "agent_hermes",
      targetActorId,
      task: "point read"
    })).rejects.toThrow(new RegExp(`^${TARGET_REFUSAL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
  });

  it("refuses a target that is an agent identity of another workspace", () => {
    const dataset = twoWorkspaceDataset();
    const message = thrownMessage(() => openAgentHandoff(openInput(dataset, FOREIGN_ACTOR)));

    expect(message).toBe(TARGET_REFUSAL);
    for (const leaked of [FOREIGN_ACTOR, FOREIGN_OWNER, OTHER_WS]) {
      expect(message).not.toContain(leaked);
    }
  });

  it("refuses the foreign target whatever project the call is scoped to", () => {
    const dataset = twoWorkspaceDataset();
    expect(() => openAgentHandoff({ ...openInput(dataset, FOREIGN_ACTOR), projectId: undefined })).toThrow(TARGET_REFUSAL);
  });

  it("opens no handoff and appends no receipt through the store-backed path a caller uses", () => {
    const store = new InMemoryHubStore(twoWorkspaceDataset());
    const before = store.snapshot();
    const handoffsBefore = before.handoffs.length;
    const receiptsBefore = before.receipts.length;

    expect(() => {
      const result = openAgentHandoff(openInput(store.snapshot(), FOREIGN_ACTOR));
      store.appendHandoff(result.handoff);
      store.appendReceipt(result.receipt);
    }).toThrow(TARGET_REFUSAL);

    const after = store.snapshot();
    expect(after.handoffs).toHaveLength(handoffsBefore);
    expect(after.receipts).toHaveLength(receiptsBefore);
    expect(after.handoffs.some((handoff) => handoff.targetActorId === FOREIGN_ACTOR)).toBe(false);
  });

  it("keeps the result for a same-workspace target", () => {
    const dataset = twoWorkspaceDataset();
    const { handoff, receipt } = openAgentHandoff(openInput(dataset, ACTOR));

    expect(handoff.workspaceId).toBe(WS);
    expect(handoff.projectId).toBe(PROJECT);
    expect(handoff.scope).toBe("project");
    expect(handoff.sourceActorId).toBe("agent_hermes");
    expect(handoff.targetActorId).toBe(ACTOR);
    expect(handoff.ownerId).toBe("user_avenox");
    expect(handoff.status).toBe("open");
    expect(handoff.createdAt).toBe(NOW);
    expect(receipt.toolName).toBe("hub_open_handoff");
    expect(receipt.status).toBe("executed");
    expect(receipt.outputHash).toBe(sha256(handoff));
  });

  it("keeps the result when no target is supplied", () => {
    const dataset = twoWorkspaceDataset();
    const { handoff, receipt } = openAgentHandoff(openInput(dataset));

    expect(handoff.targetActorId).toBeUndefined();
    expect(handoff.status).toBe("open");
    expect(receipt.status).toBe("executed");
  });

  it("keeps opening a handoff to an id the snapshot does not hold", () => {
    // Agent identities are a windowed read on the Supabase backend, so an absent id is not
    // refused here; only a row the snapshot holds under another workspace is.
    const dataset = twoWorkspaceDataset();
    const { handoff } = openAgentHandoff(openInput(dataset, "agent_wave8_not_in_snapshot"));

    expect(handoff.targetActorId).toBe("agent_wave8_not_in_snapshot");
    expect(handoff.status).toBe("open");
  });
});

describe("openAgentHandoff — caller authorization before target reads", () => {
  const refusal = "Opening handoffs requires a write-capable agent identity.";
  const callers = ["unknown", "inactive", "foreign", "viewer", "operator"] as const;

  function callerDataset(caller: typeof callers[number] | "editor" | "admin") {
    const dataset = twoWorkspaceDataset();
    if (caller === "unknown") return { dataset, sourceActorId: "agent_missing_caller" };
    if (caller === "foreign") return { dataset, sourceActorId: FOREIGN_ACTOR };
    const actor = must(dataset.actors.find((item) => item.id === ACTOR), "codex actor");
    const member = must(dataset.members.find((item) => item.workspaceId === WS), "demo member");
    const sourceActorId = "agent_handoff_caller";
    dataset.actors.push({ ...actor, id: sourceActorId, ownerId: "user_handoff_caller" });
    dataset.members.push({
      ...member,
      id: "member_handoff_caller",
      userId: "user_handoff_caller",
      role: caller === "inactive" ? "editor" : caller,
      status: caller === "inactive" ? "disabled" : "active"
    });
    return { dataset, sourceActorId };
  }

  it.each(callers.flatMap((caller) => [
    { caller, target: "existing", targetActorId: ACTOR },
    { caller, target: "absent", targetActorId: "agent_missing_target" }
  ]))("refuses $caller callers with $target targets without reading or persisting", async ({ caller, targetActorId }) => {
    const { dataset, sourceActorId } = callerDataset(caller);
    const store = new InMemoryHubStore(dataset);
    const before = store.snapshot();
    const readAgentIdentity = vi.fn(store.readAgentIdentity.bind(store));
    const coordinatorStore = {
      snapshot: store.snapshot.bind(store),
      readAgentIdentity,
      appendHandoff: store.appendHandoff.bind(store),
      appendRetrievalReceipt: store.appendRetrievalReceipt.bind(store),
      appendReceipt: store.appendReceipt.bind(store)
    };

    await expect(openAgentHandoffOnStore(coordinatorStore, {
      workspaceId: WS, projectId: PROJECT, sourceActorId, targetActorId, task: "refused caller"
    })).rejects.toThrow(new Error(refusal));
    expect(readAgentIdentity).not.toHaveBeenCalled();
    expect(store.snapshot()).toEqual(before);
  });

  it.each(callers)("also refuses %s callers before the pure path's target check", (caller) => {
    const { dataset, sourceActorId } = callerDataset(caller);
    for (const targetActorId of [ACTOR, "agent_missing_target", FOREIGN_ACTOR, undefined]) {
      expect(() => openAgentHandoff({
        dataset, workspaceId: WS, projectId: PROJECT, sourceActorId, targetActorId, task: "refused caller"
      })).toThrow(new Error(refusal));
    }
  });

  it.each(["editor", "admin"] as const)("allows %s callers to create a handoff with a write receipt", async (caller) => {
    const { dataset, sourceActorId } = callerDataset(caller);
    const store = new InMemoryHubStore(dataset);
    const result = await openAgentHandoffOnStore(store, {
      workspaceId: WS, projectId: PROJECT, sourceActorId, targetActorId: ACTOR, task: "authorized handoff"
    });
    expect(result.handoff).toMatchObject({ sourceActorId, targetActorId: ACTOR, status: "open" });
    expect(result.receipt).toMatchObject({ riskLevel: "write", status: "executed" });
  });

  it("classifies handoff creation as a governed write", () => {
    const dataset = createDemoDataset();
    expect(dataset.tools.find((tool) => tool.name === "hub.open_handoff"))
      .toMatchObject({ riskLevel: "write", requiresApproval: true });
  });
});

// DO-3249/DO-3250: the store coordinators decide a reference from a keyed, workspace-scoped point
// read, never from the windowed snapshot. A row the window dropped is still accepted, an absent or
// foreign id gets one static refusal, and a refusal or a read failure writes nothing.
describe("store coordinators — keyed reference reads", () => {
  /** A store whose snapshot lost one row (the Supabase window) while its keyed read still has it. */
  function windowedStore(drop: { profileId?: string; actorId?: string }, failRead = false) {
    const store = new InMemoryHubStore(twoWorkspaceDataset());
    const durable = store.snapshot();
    const windowed = {
      ...durable,
      seatProfiles: durable.seatProfiles.filter((item) => item.id !== drop.profileId),
      actors: durable.actors.filter((item) => item.id !== drop.actorId)
    };
    const fail = async (): Promise<never> => {
      throw new Error("backend detail 00000000-0000-4000-8000-00000000beef");
    };
    return {
      store,
      coordinatorStore: {
        snapshot: () => windowed,
        readSeatProfile: failRead ? fail : store.readSeatProfile.bind(store),
        readAgentIdentity: failRead ? fail : store.readAgentIdentity.bind(store),
        recordSeatProfileEvent: store.recordSeatProfileEvent.bind(store),
        appendHandoff: store.appendHandoff.bind(store),
        appendRetrievalReceipt: store.appendRetrievalReceipt.bind(store),
        appendReceipt: store.appendReceipt.bind(store)
      }
    };
  }

  function counts(store: InMemoryHubStore) {
    const snapshot = store.snapshot();
    return {
      events: snapshot.seatProfileEvents.length,
      handoffs: snapshot.handoffs.length,
      receipts: snapshot.receipts.length,
      retrievalReceipts: snapshot.retrievalReceipts.length
    };
  }

  it("records an event on an in-scope profile the snapshot window dropped", async () => {
    const { store, coordinatorStore } = windowedStore({ profileId: SERAI_PROFILE });
    const before = counts(store);

    const result = await recordSeatProfileEventOnStore(coordinatorStore, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      profileId: SERAI_PROFILE,
      eventType: "human-note",
      summary: "windowed-out profile"
    });

    expect(result.event).toMatchObject({ profileId: SERAI_PROFILE, workspaceId: WS });
    expect(counts(store)).toMatchObject({ events: before.events + 1, receipts: before.receipts + 1 });
  });

  it.each([
    ["absent", "seat_wave8_not_in_snapshot"],
    ["foreign", FOREIGN_PROFILE]
  ])("writes no event and no receipt for an %s profile", async (_label, profileId) => {
    const { store, coordinatorStore } = windowedStore({});
    const before = counts(store);

    await expect(recordSeatProfileEventOnStore(coordinatorStore, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      profileId,
      eventType: "human-note",
      summary: "refused"
    })).rejects.toThrow(/^Seat profile is not available in this workspace and project scope\.$/);
    expect(counts(store)).toEqual(before);
  });

  it("refuses a seat-profile event with a static message when the keyed read fails", async () => {
    const { store, coordinatorStore } = windowedStore({}, true);
    const before = counts(store);

    await expect(recordSeatProfileEventOnStore(coordinatorStore, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      profileId: SERAI_PROFILE,
      eventType: "human-note",
      summary: "read failure"
    })).rejects.toThrow(/^Seat profile authorization is unavailable\.$/);
    expect(counts(store)).toEqual(before);
  });

  it("still refuses a caller without write permission before reading the profile", async () => {
    const { store, coordinatorStore } = windowedStore({});
    const readSeatProfile = vi.fn(coordinatorStore.readSeatProfile);

    await expect(recordSeatProfileEventOnStore({ ...coordinatorStore, readSeatProfile }, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: FOREIGN_ACTOR,
      profileId: SERAI_PROFILE,
      eventType: "human-note",
      summary: "no permission"
    })).rejects.toThrow(/requires a write-capable agent identity/);
    expect(readSeatProfile).not.toHaveBeenCalled();
    expect(store.snapshot().seatProfileEvents.some((event) => event.summary === "no permission")).toBe(false);
  });

  it("opens a handoff to a same-workspace target the snapshot window dropped and persists all three rows", async () => {
    const { store, coordinatorStore } = windowedStore({ actorId: ACTOR });
    const before = counts(store);

    const result = await openAgentHandoffOnStore(coordinatorStore, {
      workspaceId: WS,
      projectId: PROJECT,
      sourceActorId: "agent_hermes",
      targetActorId: ACTOR,
      task: "windowed-out target"
    });

    expect(result.handoff).toMatchObject({ targetActorId: ACTOR, workspaceId: WS });
    expect(counts(store)).toMatchObject({
      handoffs: before.handoffs + 1,
      receipts: before.receipts + 1,
      retrievalReceipts: before.retrievalReceipts + 1
    });
    expect(store.snapshot().retrievalReceipts.some((item) => item.id === result.retrievalReceipt.id)).toBe(true);
  });

  it.each([
    ["absent", "agent_wave8_not_in_snapshot"],
    ["foreign", FOREIGN_ACTOR]
  ])("opens no handoff and appends no receipt for an %s target", async (_label, targetActorId) => {
    const { store, coordinatorStore } = windowedStore({});
    const before = counts(store);

    await expect(openAgentHandoffOnStore(coordinatorStore, {
      workspaceId: WS,
      projectId: PROJECT,
      sourceActorId: "agent_hermes",
      targetActorId,
      task: "refused"
    })).rejects.toThrow(/^Handoff target is not an agent identity of this workspace\.$/);
    expect(counts(store)).toEqual(before);
  });

  it("refuses a targeted handoff with a static message when the keyed read fails", async () => {
    const { store, coordinatorStore } = windowedStore({}, true);
    const before = counts(store);

    await expect(openAgentHandoffOnStore(coordinatorStore, {
      workspaceId: WS,
      projectId: PROJECT,
      sourceActorId: "agent_hermes",
      targetActorId: ACTOR,
      task: "read failure"
    })).rejects.toThrow(/^Handoff target authorization is unavailable\.$/);
    expect(counts(store)).toEqual(before);
  });

  it("opens an untargeted handoff without any identity read", async () => {
    const { store, coordinatorStore } = windowedStore({}, true);
    const before = counts(store);

    await openAgentHandoffOnStore(coordinatorStore, {
      workspaceId: WS,
      projectId: PROJECT,
      sourceActorId: "agent_hermes",
      task: "surface inbox"
    });

    expect(counts(store).handoffs).toBe(before.handoffs + 1);
  });
});

describe("loadAgentHandoff — unknown handoff receipt", () => {
  function loadInput(dataset: HubDataset, handoffId: string) {
    return { dataset, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex" as const, handoffId };
  }

  it("hashes only the handoff id and the surface into the blocked receipt", () => {
    const dataset = twoWorkspaceDataset();
    const result = loadAgentHandoff(loadInput(dataset, "handoff_wave8_missing"));

    expect(result.blocked).toBe(true);
    expect(result.handoff).toBeUndefined();
    expect(result.reason).toBe("Unknown handoff: handoff_wave8_missing");
    expect(result.receipt.status).toBe("blocked");
    expect(result.receipt.inputHash).toBe(sha256({ handoffId: "handoff_wave8_missing", surface: "codex" }));
  });

  it("gives the same receipt input whatever else the snapshot holds", () => {
    const first = loadAgentHandoff(loadInput(twoWorkspaceDataset(), "handoff_wave8_missing"));
    const grown = twoWorkspaceDataset();
    grown.handoffs.push(openAgentHandoff({ dataset: grown, workspaceId: WS, projectId: PROJECT, sourceActorId: "agent_hermes", task: "unrelated" }).handoff);
    const second = loadAgentHandoff(loadInput(grown, "handoff_wave8_missing"));

    expect(second.receipt.inputHash).toBe(first.receipt.inputHash);
  });

  it("answers a handoff of another workspace exactly like an id that does not exist", () => {
    const dataset = twoWorkspaceDataset();
    const foreign = openAgentHandoff({ dataset, workspaceId: OTHER_WS, sourceActorId: FOREIGN_ACTOR, task: "foreign secret task" }).handoff;
    dataset.handoffs.push(foreign);

    const result = loadAgentHandoff(loadInput(dataset, foreign.id));

    expect(result.blocked).toBe(true);
    expect(result.handoff).toBeUndefined();
    expect(result.reason).toBe(`Unknown handoff: ${foreign.id}`);
    expect(result.receipt.workspaceId).toBe(WS);
    expect(result.receipt.inputHash).toBe(sha256({ handoffId: foreign.id, surface: "codex" }));
    expect(JSON.stringify(result)).not.toContain("foreign secret task");
    expect(JSON.stringify(result)).not.toContain(OTHER_WS);
  });
});

describe("loadAgentHandoff — expired handoff receipt (w9-core-scope-leftovers)", () => {
  const OPENED = "2026-10-04T01:00:00.000Z";

  function loadInput(dataset: HubDataset, handoffId: string, surface: "codex" | "claude-code" = "codex") {
    return { dataset, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface, handoffId };
  }

  /** A dataset holding one handoff that expired an hour before NOW, plus that handoff. */
  function datasetWithExpiredHandoff(id = "handoff_w9_expired") {
    const dataset = twoWorkspaceDataset();
    vi.setSystemTime(new Date(OPENED));
    const handoff = {
      ...openAgentHandoff({ dataset, workspaceId: WS, projectId: PROJECT, sourceActorId: "agent_hermes", task: "w9 expired probe", ttlMinutes: 60 }).handoff,
      id
    };
    vi.setSystemTime(new Date(NOW));
    dataset.handoffs.push(handoff);
    return { dataset, handoff };
  }

  it("hashes only the handoff id and the surface into the blocked receipt", () => {
    const { dataset, handoff } = datasetWithExpiredHandoff();

    const result = loadAgentHandoff(loadInput(dataset, handoff.id));

    expect(result.receipt.inputHash).toBe(sha256({ handoffId: handoff.id, surface: "codex" }));
  });

  it("gives the same receipt input when the snapshot differs only by an unrelated row", () => {
    const first = datasetWithExpiredHandoff();
    const second = datasetWithExpiredHandoff();
    second.dataset.memories.push({ ...must(second.dataset.memories[0], "a demo memory"), id: "memory_w9_unrelated_row" });

    const a = loadAgentHandoff(loadInput(first.dataset, first.handoff.id));
    const b = loadAgentHandoff(loadInput(second.dataset, second.handoff.id));

    expect(b.receipt.inputHash).toBe(a.receipt.inputHash);
  });

  it("still tells two handoff ids and two surfaces apart", () => {
    const one = datasetWithExpiredHandoff("handoff_w9_expired_one");
    const two = datasetWithExpiredHandoff("handoff_w9_expired_two");

    const base = loadAgentHandoff(loadInput(one.dataset, one.handoff.id)).receipt.inputHash;
    const otherId = loadAgentHandoff(loadInput(two.dataset, two.handoff.id)).receipt.inputHash;
    const otherSurface = loadAgentHandoff(loadInput(one.dataset, one.handoff.id, "claude-code")).receipt.inputHash;

    expect(new Set([base, otherId, otherSurface]).size).toBe(3);
  });

  it("keeps the expired answer: blocked, the reason, the expired envelope and its output hash", () => {
    const { dataset, handoff } = datasetWithExpiredHandoff();

    const result = loadAgentHandoff(loadInput(dataset, handoff.id));

    expect(result.blocked).toBe(true);
    expect(result.reason).toBe("Handoff has expired.");
    expect(result.handoff).toEqual({ ...handoff, status: "expired" });
    expect(result.receipt).toMatchObject({ toolName: "hub_load_handoff", status: "blocked", riskLevel: "read", workspaceId: WS, projectId: PROJECT, actorId: ACTOR });
    expect(result.receipt.outputHash).toBe(sha256({ ...handoff, status: "expired" }));
  });
});
