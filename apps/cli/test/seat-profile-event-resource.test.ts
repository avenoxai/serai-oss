import { describe, expect, it } from "vitest";

import { createDemoDataset, InMemoryHubStore, invokeToolThroughHub } from "@serai/core";
import { handleCrewCommand } from "../src/handlers/crew.js";
import { runHub } from "./cli-subprocess-helpers.js";

// `hub seat-profile-event` without --resourceId used to append the event to the demo fixture
// profile `seat_avenox` on whatever workspace the caller was in. The verb now names the missing
// flag and writes nothing; it never falls back to a fixture id.
//
// The write itself is one governed `hub.record_seat_profile_event` call: the first run asks for
// approval and records nothing, the approved re-run records the event against the named profile.

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

function crewInput(flags: Record<string, unknown>, store = new InMemoryHubStore(createDemoDataset())) {
  return {
    store,
    input: { command: "seat-profile-event", flags, runtimeStore: store, workspaceId: WS, projectId: PROJECT, actorId: ACTOR }
  };
}

describe("seat-profile-event --resourceId", () => {
  it.each([
    ["no flag at all", { subject: "note without a target" }],
    ["an empty value", { resourceId: "", subject: "note without a target" }]
  ])("refuses %s, names the flag and records no event", (_label, flags) => {
    const { store, input } = crewInput(flags);
    const eventsBefore = store.snapshot().seatProfileEvents.length;
    const receiptsBefore = store.snapshot().receipts.length;

    expect(() => handleCrewCommand(input)).toThrow(/seat-profile-event requires --resourceId \(seat profile id\)\./);

    expect(store.snapshot().seatProfileEvents).toHaveLength(eventsBefore);
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
  });

  it("records the event against exactly the profile the caller names, once the governed call is approved", async () => {
    const dataset = createDemoDataset();
    const profiles = dataset.seatProfiles.filter((profile) => profile.workspaceId === WS);
    // Any profile other than the first: the old default always hit one fixed fixture row.
    const target = profiles[profiles.length - 1]!;
    const { store, input } = crewInput({ resourceId: target.id, subject: "targeted note" }, new InMemoryHubStore(dataset));
    const eventsBefore = store.snapshot().seatProfileEvents.length;
    let approvalId: string | undefined;
    const governedInput = {
      ...input,
      invokeGovernedCliTool: async (toolName: string, toolInput: Record<string, unknown>) =>
        await invokeToolThroughHub({ store, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex", toolName, toolInput, approvalId })
    };

    const requested = await handleCrewCommand(governedInput) as { decision: string; approval: { id: string; toolName: string } };
    expect(requested.decision).toBe("needs_approval");
    expect(requested.approval.toolName).toBe("hub.record_seat_profile_event");
    expect(store.snapshot().seatProfileEvents).toHaveLength(eventsBefore);

    store.decideApproval({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, approvalId: requested.approval.id,
      decision: "approved", decidedBy: "user_avenox", reason: "test approval", ownerOverride: true
    });
    approvalId = requested.approval.id;
    const executed = await handleCrewCommand(governedInput) as { decision: string; output: { event: { profileId: string; summary: string } } };

    expect(executed.decision).toBe("executed");
    expect(executed.output.event.profileId).toBe(target.id);
    expect(executed.output.event.summary).toBe("targeted note");
    const events = store.snapshot().seatProfileEvents;
    expect(events).toHaveLength(eventsBefore + 1);
    expect(events.filter((event) => event.summary === "targeted note").map((event) => event.profileId)).toEqual([target.id]);
  });

  it("exits non-zero from the real CLI and names the missing flag", async () => {
    const result = await runHub(["seat-profile-event", "--json", "--subject", "note without a target"]);

    expect(result.code).not.toBe(0);
    expect(`${result.stderr}\n${result.stdout}`).toMatch(/seat-profile-event requires --resourceId/);
  });
});
