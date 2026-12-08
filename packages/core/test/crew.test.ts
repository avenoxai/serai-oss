import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import {
  bindAgentToSeat,
  buildContextStack,
  contextStackResolutionOrder,
  createSeatProfile,
  describeRegistrationForReceipt,
  findActiveRegistrationForActor,
  listAgentRegistrationsForScope,
  listSeatProfileEventsForProfile,
  listSeatProfilesForScope,
  recordSeatProfileEvent,
  renderSeatProfileInjection,
  resolveSeatProfileContext,
  revokeAgentRegistration,
  seatProfileEventTypes,
  seatProfileInjectionModes,
  seatProfileStatuses,
  seatProfileVisibilities
} from "../src/crew.js";
import { resolveSoulContext } from "../src/soul.js";
import { InMemoryHubStore } from "../src/store.js";
import { invokeToolThroughHub } from "../src/tool-router.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe("seat profile enums", () => {
  it("exposes statuses", () => {
    expect(seatProfileStatuses).toEqual(["draft", "active", "archived"]);
  });
  it("exposes visibilities", () => {
    expect(seatProfileVisibilities).toEqual(["private", "workspace", "project"]);
  });
  it("exposes injection modes", () => {
    expect(seatProfileInjectionModes).toEqual(["off", "session-start", "compaction", "always"]);
  });
  it("exposes event types including binding-changed", () => {
    expect(seatProfileEventTypes).toContain("binding-changed");
    expect(seatProfileEventTypes).toContain("agent-reflection");
    expect(seatProfileEventTypes).toContain("imported");
  });
  it("declares the canonical context-stack resolution order", () => {
    expect(contextStackResolutionOrder).toEqual([
      "workspace",
      "project",
      "seat-profile",
      "soul",
      "surface",
      "task"
    ]);
  });
});

describe("listSeatProfilesForScope", () => {
  it("returns project-scoped profiles before workspace-global ones within scope", () => {
    const dataset = createDemoDataset();
    const profiles = listSeatProfilesForScope(dataset, "ws_demo", "proj_serai");
    const order = profiles.map((p) => p.id);
    expect(order.indexOf("seat_ayse")).toBeLessThan(order.indexOf("seat_avenox"));
    expect(profiles).toHaveLength(2);
  });

  it("excludes project-scoped profiles when querying global scope", () => {
    const dataset = createDemoDataset();
    const profiles = listSeatProfilesForScope(dataset, "ws_demo");
    expect(profiles.map((p) => p.id)).toEqual(["seat_avenox"]);
  });

  it("returns no profiles for an unrelated workspace", () => {
    const dataset = createDemoDataset();
    expect(listSeatProfilesForScope(dataset, "ws_other")).toEqual([]);
  });
});

describe("findActiveRegistrationForActor", () => {
  it("matches a session-scoped registration when sessionId is supplied", () => {
    const dataset = createDemoDataset();
    const reg = findActiveRegistrationForActor(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_skeleton"
    });
    expect(reg?.id).toBe("reg_codex_for_avenox");
  });

  it("falls back to the most-recent session-less registration when no session match exists", () => {
    const dataset = createDemoDataset();
    const reg = findActiveRegistrationForActor(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code"
    });
    expect(reg?.id).toBe("reg_claude_for_ayse");
  });

  it("excludes expired registrations", () => {
    const dataset = createDemoDataset();
    const reg = dataset.agentRegistrations.find((r) => r.id === "reg_codex_for_avenox");
    if (reg) reg.expiresAt = "2020-01-01T00:00:00.000Z";
    const result = findActiveRegistrationForActor(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_skeleton"
    });
    expect(result).toBeUndefined();
  });

  it("returns undefined when status is not active", () => {
    const dataset = createDemoDataset();
    const reg = dataset.agentRegistrations.find((r) => r.id === "reg_codex_for_avenox");
    if (reg) reg.status = "revoked";
    const result = findActiveRegistrationForActor(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex"
    });
    expect(result).toBeUndefined();
  });

  it("excludes project-scoped registrations when resolving global scope", () => {
    const dataset = createDemoDataset();
    const result = findActiveRegistrationForActor(dataset, {
      workspaceId: "ws_demo",
      actorId: "agent_claude_code"
    });
    expect(result).toBeUndefined();
  });
});

describe("findActiveRegistrationForActor — expiry and scope are fail-closed", () => {
  const NOW = "2026-05-19T12:00:00.000Z";
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const lookup = (dataset: ReturnType<typeof createDemoDataset>, overrides: { workspaceId?: string; projectId?: string } = {}) =>
    findActiveRegistrationForActor(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_skeleton",
      ...overrides
    });

  it.each([
    ["exactly the current instant", NOW],
    ["one millisecond ago", "2026-05-19T11:59:59.999Z"],
    ["an unparseable string", "not-a-date"],
    ["an impossible zone offset", "2026-05-20T12:00:00+99:99"],
    ["an empty string", ""]
  ])("never returns a registration whose stored expiry is %s", (_label, expiresAt) => {
    const dataset = createDemoDataset();
    const reg = dataset.agentRegistrations.find((item) => item.id === "reg_codex_for_avenox")!;
    reg.expiresAt = expiresAt;
    expect(lookup(dataset)).toBeUndefined();
  });

  it("returns a registration until its expiry and never from that instant on", () => {
    const dataset = createDemoDataset();
    const reg = dataset.agentRegistrations.find((item) => item.id === "reg_codex_for_avenox")!;
    reg.expiresAt = "2026-05-19T12:00:00.001Z";
    expect(lookup(dataset)?.id).toBe(reg.id);
    vi.setSystemTime(new Date("2026-05-19T12:00:00.001Z"));
    expect(lookup(dataset)).toBeUndefined();
    vi.setSystemTime(new Date("2027-01-01T00:00:00.000Z"));
    expect(lookup(dataset)).toBeUndefined();
  });

  it("keeps a registration without an expiry active", () => {
    const dataset = createDemoDataset();
    const reg = dataset.agentRegistrations.find((item) => item.id === "reg_codex_for_avenox")!;
    reg.expiresAt = undefined;
    expect(lookup(dataset)?.id).toBe(reg.id);
    // Hydrated rows can carry null for an absent column.
    (reg as { expiresAt?: string | null }).expiresAt = null;
    expect(lookup(dataset)?.id).toBe(reg.id);
  });

  it("never returns a registration held in another workspace or a sibling project", () => {
    const dataset = createDemoDataset();
    const reg = dataset.agentRegistrations.find((item) => item.id === "reg_codex_for_avenox")!;
    expect(reg.scope).toBe("project");
    expect(lookup(dataset)?.id).toBe(reg.id);
    expect(lookup(dataset, { workspaceId: "ws_other" })).toBeUndefined();
    expect(lookup(dataset, { projectId: "proj_avenoxos" })).toBeUndefined();
    expect(lookup(dataset, { projectId: undefined })).toBeUndefined();
  });
});

describe("resolveSeatProfileContext", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-19T12:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns the bound profile when an active registration exists for the actor + session", () => {
    const dataset = createDemoDataset();
    const operator = resolveSeatProfileContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_skeleton",
      surface: "codex"
    });
    expect(operator.profile?.id).toBe("seat_avenox");
    expect(operator.registration?.id).toBe("reg_codex_for_avenox");
    expect(operator.injection.enabled).toBe(true);
    expect(operator.injection.mode).toBe("session-start");
    expect(operator.policy.separateFromSoul).toBe(true);
    expect(operator.policy.optional).toBe(true);
  });

  it("falls back to an ownerId-matched profile only in solo workspaces", () => {
    const dataset = createDemoDataset();
    dataset.agentRegistrations.splice(0, dataset.agentRegistrations.length);
    for (const member of dataset.members) {
      if (member.userId !== "user_avenox") member.status = "disabled";
    }
    const operator = resolveSeatProfileContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    });
    expect(operator.profile?.id).toBe("seat_avenox");
    expect(operator.registration).toBeUndefined();
  });

  it("requires explicit registration for ownerId fallback in multi-member workspaces", () => {
    const dataset = createDemoDataset();
    dataset.agentRegistrations.splice(0, dataset.agentRegistrations.length);
    const operator = resolveSeatProfileContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    });
    expect(operator.profile).toBeUndefined();
    expect(operator.injection.enabled).toBe(false);
  });

  it("returns no profile when no registration exists and the actor's owner has no seat profile in scope", () => {
    const dataset = createDemoDataset();
    dataset.agentRegistrations.splice(0, dataset.agentRegistrations.length);
    const operator = resolveSeatProfileContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_readonly",
      surface: "cli"
    });
    expect(operator.profile).toBeUndefined();
    expect(operator.injection.enabled).toBe(false);
  });

  it("disables injection when lifecycle does not match the profile mode", () => {
    const dataset = createDemoDataset();
    const operator = resolveSeatProfileContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_skeleton",
      surface: "codex",
      lifecycle: "compaction"
    });
    expect(operator.profile?.id).toBe("seat_avenox");
    expect(operator.injection.enabled).toBe(false);
  });

  it("respects appliesToSurfaces when checking injection", () => {
    const dataset = createDemoDataset();
    const operator = resolveSeatProfileContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code",
      surface: "hermes"
    });
    expect(operator.injection.enabled).toBe(false);
  });

  it("does not leak project-scoped bindings into global crew context", () => {
    const dataset = createDemoDataset();
    const operator = resolveSeatProfileContext(dataset, {
      workspaceId: "ws_demo",
      actorId: "agent_claude_code",
      surface: "claude-code"
    });
    expect(operator.registration).toBeUndefined();
    expect(operator.profile).toBeUndefined();
  });
});

describe("renderSeatProfileInjection", () => {
  it("renders the operator block when injection is enabled", () => {
    const dataset = createDemoDataset();
    const operator = resolveSeatProfileContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_skeleton",
      surface: "codex"
    });
    const rendered = renderSeatProfileInjection(operator);
    expect(rendered).toMatch(/# Crew: Avenox/);
    expect(rendered).toContain("Boundaries:");
    expect(rendered).toContain("Tone tags:");
    expect(rendered).toContain("never override");
  });

  it("returns the policy instruction only when injection is disabled", () => {
    const dataset = createDemoDataset();
    const operator = resolveSeatProfileContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_readonly",
      surface: "cli"
    });
    const rendered = renderSeatProfileInjection(operator);
    expect(rendered).not.toMatch(/^# Crew:/m);
  });
});

describe("createSeatProfile", () => {
  it("creates a write-risk planned receipt and inherits ownerId from the workspace member", () => {
    const dataset = createDemoDataset();
    const { profile, receipt } = createSeatProfile({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      memberId: "member_ayse",
      preferredName: "Ayşe",
      handle: "ayse-extra",
      briefing: "Test briefing",
      status: "draft",
      visibility: "project",
      injectionMode: "session-start"
    });
    expect(profile.id).toMatch(UUID_PATTERN);
    expect(profile.scope).toBe("project");
    expect(profile.ownerId).toBe("user_ayse");
    expect(profile.memberId).toBe("member_ayse");
    expect(receipt.toolName).toBe("hub_create_seat_profile");
    expect(receipt.riskLevel).toBe("write");
    expect(receipt.status).toBe("planned");
  });

  it("rejects unknown workspace members", () => {
    const dataset = createDemoDataset();
    expect(() =>
      createSeatProfile({
        dataset,
        workspaceId: "ws_demo",
        actorId: "agent_codex",
        memberId: "member_missing",
        preferredName: "Ghost"
      })
    ).toThrow(/Unknown workspace member/);
  });

  it("blocks read-only actors from creating seat profiles", () => {
    const dataset = createDemoDataset();
    expect(() =>
      createSeatProfile({
        dataset,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_readonly",
        memberId: "member_ayse",
        preferredName: "Viewer Created Seat"
      })
    ).toThrow(/Creating seat profiles requires a write-capable agent identity/);
  });
});

describe("recordSeatProfileEvent", () => {
  it("creates a write-risk receipt and resolves ownerId from the profile", () => {
    const dataset = createDemoDataset();
    const { event, receipt } = recordSeatProfileEvent({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      profileId: "seat_avenox",
      eventType: "human-note",
      summary: "Reminder: leave in-flight work untouched.",
      sourceReceiptIds: ["receipt_context"]
    });
    expect(event.id).toMatch(UUID_PATTERN);
    expect(event.ownerId).toBe("user_avenox");
    expect(event.eventType).toBe("human-note");
    expect(event.sourceReceiptIds).toEqual(["receipt_context"]);
    expect(receipt.toolName).toBe("hub_record_seat_profile_event");
    expect(receipt.riskLevel).toBe("write");
  });

  it("blocks read-only actors from recording seat profile events", () => {
    const dataset = createDemoDataset();
    expect(() =>
      recordSeatProfileEvent({
        dataset,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_readonly",
        profileId: "seat_avenox",
        eventType: "human-note",
        summary: "viewer should not mutate crew history"
      })
    ).toThrow(/Recording seat profile events requires a write-capable agent identity/);
  });
});

describe("bindAgentToSeat", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-19T12:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("creates an active registration with a write-risk planned receipt", () => {
    const dataset = createDemoDataset();
    const { registration, receipt } = bindAgentToSeat({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_hermes",
      seatProfileId: "seat_avenox",
      boundBy: "user_avenox"
    });
    expect(registration.id).toMatch(UUID_PATTERN);
    expect(registration.status).toBe("active");
    expect(registration.actorId).toBe("agent_hermes");
    expect(registration.seatProfileId).toBe("seat_avenox");
    expect(registration.ownerId).toBe("user_avenox");
    expect(receipt.toolName).toBe("hub_bind_agent_to_seat");
    expect(receipt.riskLevel).toBe("write");
    expect(receipt.status).toBe("planned");
  });

  it("rejects an unparseable expiresAt instead of binding a registration that never expires", () => {
    const dataset = createDemoDataset();
    expect(() =>
      bindAgentToSeat({
        dataset,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_hermes",
        seatProfileId: "seat_avenox",
        boundBy: "user_avenox",
        expiresAt: "not-a-date"
      })
    ).toThrow(/expiresAt must be an ISO-8601 timestamp/);
    expect(dataset.agentRegistrations.some((reg) => reg.expiresAt === "not-a-date")).toBe(false);
  });

  it.each([
    ["equal to", "2026-05-19T12:00:00.000Z"],
    ["before", "2026-05-19T11:59:59.999Z"]
  ])("rejects an expiry %s the binding time without persisting output", (_relation, expiresAt) => {
    const dataset = createDemoDataset();
    const registrationsBefore = dataset.agentRegistrations.length;
    const receiptsBefore = dataset.receipts.length;

    expect(() =>
      bindAgentToSeat({
        dataset,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_hermes",
        seatProfileId: "seat_avenox",
        boundBy: "user_avenox",
        expiresAt
      })
    ).toThrow(/expiresAt must be later than its binding time/);
    expect(dataset.agentRegistrations).toHaveLength(registrationsBefore);
    expect(dataset.receipts).toHaveLength(receiptsBefore);
  });

  it.each([
    ["the same instant written with a zone offset", "2026-05-19T14:00:00.000+02:00"],
    ["a sub-millisecond instant that floors to the binding time", "2026-05-19T12:00:00.000999Z"],
    ["a far past instant", "1970-01-01T00:00:00Z"]
  ])("rejects an expiry that is %s", (_label, expiresAt) => {
    const dataset = createDemoDataset();
    expect(() =>
      bindAgentToSeat({
        dataset,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_hermes",
        seatProfileId: "seat_avenox",
        boundBy: "user_avenox",
        expiresAt
      })
    ).toThrow(/expiresAt must be later than its binding time/);
  });

  it.each([
    ["an empty string", ""],
    ["null", null],
    ["a zone-less timestamp", "2027-01-01T00:00:00"],
    ["an impossible calendar date", "2027-02-30T00:00:00Z"],
    ["a number", 4102444800000]
  ])("refuses %s as an expiry rather than binding without one", (_label, expiresAt) => {
    const dataset = createDemoDataset();
    expect(() =>
      bindAgentToSeat({
        dataset,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_hermes",
        seatProfileId: "seat_avenox",
        boundBy: "user_avenox",
        expiresAt: expiresAt as unknown as string
      })
    ).toThrow(/expiresAt must be an ISO-8601 timestamp/);
  });

  it("binds a future expiry that authorizes until that instant and not after", () => {
    const dataset = createDemoDataset();
    const { registration } = bindAgentToSeat({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_hermes",
      seatProfileId: "seat_avenox",
      boundBy: "user_avenox",
      expiresAt: "2026-05-19T12:00:00.001Z"
    });
    expect(registration.boundAt).toBe("2026-05-19T12:00:00.000Z");
    dataset.agentRegistrations.push(registration);
    const lookup = () => findActiveRegistrationForActor(dataset, { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_hermes" });
    expect(lookup()?.id).toBe(registration.id);
    vi.setSystemTime(new Date("2026-05-19T12:00:00.001Z"));
    expect(lookup()).toBeUndefined();
  });

  it("rejects unknown actors", () => {
    const dataset = createDemoDataset();
    expect(() =>
      bindAgentToSeat({
        dataset,
        workspaceId: "ws_demo",
        actorId: "agent_ghost",
        seatProfileId: "seat_avenox",
        boundBy: "user_avenox"
      })
    ).toThrow(/Unknown actor/);
  });

  it("rejects unknown seat profiles", () => {
    const dataset = createDemoDataset();
    expect(() =>
      bindAgentToSeat({
        dataset,
        workspaceId: "ws_demo",
        actorId: "agent_codex",
        seatProfileId: "seat_ghost",
        boundBy: "user_avenox"
      })
    ).toThrow(/Unknown seat profile/);
  });

  it("rejects cross-project bindings when the seat profile is project-scoped to a different project", () => {
    const dataset = createDemoDataset();
    expect(() =>
      bindAgentToSeat({
        dataset,
        workspaceId: "ws_demo",
        projectId: "proj_avenoxos",
        actorId: "agent_codex",
        seatProfileId: "seat_ayse",
        boundBy: "user_avenox"
      })
    ).toThrow(/project scope/);
  });

  it("rejects global bindings to project-scoped seat profiles", () => {
    const dataset = createDemoDataset();
    expect(() =>
      bindAgentToSeat({
        dataset,
        workspaceId: "ws_demo",
        actorId: "agent_codex",
        seatProfileId: "seat_ayse",
        boundBy: "user_avenox"
      })
    ).toThrow(/project scope/);
  });

  it("blocks duplicate active registrations for the same actor and session", () => {
    const dataset = createDemoDataset();
    expect(() =>
      bindAgentToSeat({
        dataset,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        seatProfileId: "seat_avenox",
        boundBy: "user_avenox",
        sessionId: "session_skeleton"
      })
    ).toThrow(/Active agent registration already exists/);
  });

  it("allows rebinding the same actor and session after the previous registration expired", () => {
    const dataset = createDemoDataset();
    const existing = dataset.agentRegistrations.find((registration) => registration.id === "reg_codex_for_avenox");
    expect(existing).toBeDefined();
    existing!.expiresAt = "2026-05-18T12:00:00.000Z";

    const { registration } = bindAgentToSeat({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      seatProfileId: "seat_avenox",
      boundBy: "user_avenox",
      sessionId: "session_skeleton"
    });

    expect(registration.actorId).toBe("agent_codex");
    expect(registration.sessionId).toBe("session_skeleton");
    expect(registration.projectId).toBe("proj_serai");
  });

  it("allows the same actor and session to be bound independently in a different project scope", () => {
    const dataset = createDemoDataset();

    const { registration } = bindAgentToSeat({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_avenoxos",
      actorId: "agent_codex",
      seatProfileId: "seat_avenox",
      boundBy: "user_avenox",
      sessionId: "session_skeleton"
    });

    expect(registration.actorId).toBe("agent_codex");
    expect(registration.sessionId).toBe("session_skeleton");
    expect(registration.projectId).toBe("proj_avenoxos");
  });

  it("blocks read-only actors from binding agents to seats", () => {
    const dataset = createDemoDataset();
    expect(() =>
      bindAgentToSeat({
        dataset,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_readonly",
        seatProfileId: "seat_avenox",
        boundBy: "user_avenox"
      })
    ).toThrow(/Binding agents to seats requires a write-capable agent identity/);
  });
});

describe("revokeAgentRegistration", () => {
  it("marks a registration revoked with a receipt", () => {
    const dataset = createDemoDataset();
    const { registration, receipt } = revokeAgentRegistration({
      dataset,
      workspaceId: "ws_demo",
      registrationId: "reg_codex_for_avenox",
      actorId: "agent_codex",
      revokedBy: "user_avenox",
      reason: "Session closed."
    });
    expect(registration.status).toBe("revoked");
    expect(registration.revokedBy).toBe("user_avenox");
    expect(registration.revokedAt).toBeDefined();
    expect(receipt.toolName).toBe("hub_revoke_agent_registration");
  });

  it("rejects unknown registrations", () => {
    const dataset = createDemoDataset();
    expect(() =>
      revokeAgentRegistration({
        dataset,
        workspaceId: "ws_demo",
        registrationId: "reg_ghost",
        actorId: "agent_codex",
        revokedBy: "user_avenox"
      })
    ).toThrow(/Unknown agent registration/);
  });

  it("blocks read-only actors from revoking registrations", () => {
    const dataset = createDemoDataset();
    expect(() =>
      revokeAgentRegistration({
        dataset,
        workspaceId: "ws_demo",
        registrationId: "reg_claude_for_ayse",
        actorId: "agent_readonly",
        revokedBy: "user_reader"
      })
    ).toThrow(/Revoking agent registrations requires a write-capable agent identity/);
  });
});

describe("listAgentRegistrationsForScope", () => {
  it("defaults to active-only registrations", () => {
    const dataset = createDemoDataset();
    const result = listAgentRegistrationsForScope(dataset, "ws_demo", "proj_serai");
    expect(result.every((r) => r.status === "active")).toBe(true);
    expect(result.map((r) => r.id).sort()).toEqual(["reg_claude_for_ayse", "reg_codex_for_avenox"]);
  });

  it("returns all registrations when status='all'", () => {
    const dataset = createDemoDataset();
    dataset.agentRegistrations[0]!.status = "revoked";
    const result = listAgentRegistrationsForScope(dataset, "ws_demo", "proj_serai", "all");
    expect(result).toHaveLength(2);
  });
});

describe("listSeatProfileEventsForProfile", () => {
  it("returns events in newest-first order, scoped to the profile", () => {
    const dataset = createDemoDataset();
    const events = listSeatProfileEventsForProfile(dataset, "seat_avenox");
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => e.profileId === "seat_avenox")).toBe(true);
    const timestamps = events.map((e) => Date.parse(e.createdAt));
    const sorted = [...timestamps].sort((a, b) => b - a);
    expect(timestamps).toEqual(sorted);
  });

  it.each([0, -1, Number.NaN, 1.5])("rejects an invalid event limit (%s)", (limit) => {
    const dataset = createDemoDataset();
    const profileId = dataset.seatProfileEvents[0]!.profileId;
    expect(dataset.seatProfileEvents.filter((event) => event.profileId === profileId)).toHaveLength(2);

    expect(() => listSeatProfileEventsForProfile(dataset, profileId, limit))
      .toThrow("Seat profile event limit must be a finite positive integer.");
  });
});

describe("buildContextStack", () => {
  it("returns layers in canonical order with workspace + project + surface + task enabled", () => {
    const dataset = createDemoDataset();
    const operator = resolveSeatProfileContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_skeleton",
      surface: "codex"
    });
    const soul = resolveSoulContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      surface: "codex"
    });
    const stack = buildContextStack({
      workspace: dataset.workspaces[0],
      project: dataset.projects[0],
      actor: dataset.actors[0],
      surface: "codex",
      task: "Wire crew end-to-end",
      operator,
      soul
    });
    expect(stack.layers.map((l) => l.kind)).toEqual([
      "workspace",
      "project",
      "seat-profile",
      "soul",
      "surface",
      "task"
    ]);
    expect(stack.layers.find((l) => l.kind === "workspace")?.enabled).toBe(true);
    expect(stack.layers.find((l) => l.kind === "task")?.enabled).toBe(true);
    expect(stack.summary).toMatch(/workspace/);
    expect(stack.summary).toMatch(/seat-profile/);
    expect(stack.resolutionOrder).toEqual(contextStackResolutionOrder);
  });

  it("marks the seat layer disabled when no operator binding is present", () => {
    const dataset = createDemoDataset();
    dataset.agentRegistrations.splice(0, dataset.agentRegistrations.length);
    dataset.seatProfiles.splice(0, dataset.seatProfiles.length);
    const operator = resolveSeatProfileContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_skeleton",
      surface: "codex"
    });
    const soul = resolveSoulContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      surface: "codex"
    });
    const stack = buildContextStack({
      workspace: dataset.workspaces[0],
      project: dataset.projects[0],
      actor: dataset.actors[0],
      surface: "codex",
      task: undefined,
      operator,
      soul
    });
    expect(stack.layers.find((l) => l.kind === "seat-profile")?.enabled).toBe(false);
    expect(stack.layers.find((l) => l.kind === "task")?.enabled).toBe(false);
  });
});

describe("describeRegistrationForReceipt", () => {
  it("formats a human-readable audit line when all parts are present", () => {
    const dataset = createDemoDataset();
    const reg = dataset.agentRegistrations[0];
    const profile = dataset.seatProfiles.find((p) => p.id === "seat_avenox");
    const actor = dataset.actors.find((a) => a.id === "agent_codex");
    const line = describeRegistrationForReceipt(reg, profile, actor);
    expect(line).toContain("operating for Avenox");
    expect(line).toContain(reg!.id);
    expect(line).toContain(profile!.id);
  });

  it("returns 'no active registration' when any input is missing", () => {
    expect(describeRegistrationForReceipt(undefined, undefined, undefined)).toBe("no active registration");
  });
});

// The governed native tools must not demand an authorizer the hub derives itself: the catalog
// entry advertises boundBy / revokedBy as optional and the native handler forwards them only as
// a confirmation for core's resolveCrewAuthorizer.
describe("governed crew authorizer (hub.bind_agent_to_seat / hub.revoke_agent_registration)", () => {
  const invocation = {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex" as const
  };

  function actingMember(store: InMemoryHubStore): string {
    const actor = store.snapshot().actors.find((item) => item.workspaceId === invocation.workspaceId && item.id === invocation.actorId);
    if (!actor) throw new Error("demo dataset is missing the acting actor");
    return actor.ownerId;
  }

  function foreignMember(store: InMemoryHubStore): string {
    const own = actingMember(store);
    const other = store.snapshot().members.find(
      (member) => member.workspaceId === invocation.workspaceId && member.status === "active" && member.userId !== own
    );
    if (!other?.userId) throw new Error("demo dataset has no second active member");
    return other.userId;
  }

  async function approveAndInvoke(store: InMemoryHubStore, toolName: string, toolInput: Record<string, unknown>, sessionId: string) {
    const gated = await invokeToolThroughHub({ store, ...invocation, sessionId, toolName, toolInput });
    if (gated.decision !== "needs_approval" || !gated.approval) return gated;
    store.decideApproval({
      ...invocation,
      sessionId,
      approvalId: gated.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "approve governed crew authorizer test",
      ownerOverride: true
    });
    return invokeToolThroughHub({ store, ...invocation, sessionId, toolName, toolInput, approvalId: gated.approval.id });
  }

  it.each(["hub.bind_agent_to_seat", "hub.revoke_agent_registration"])("advertises the authorizer of %s as optional in the catalog", (toolName) => {
    const tool = createDemoDataset().tools.find((entry) => entry.name === toolName);
    const field = toolName === "hub.bind_agent_to_seat" ? "boundBy" : "revokedBy";
    expect(tool?.inputSchema[field]).toBe("string?");
  });

  it("binds without boundBy and stores the acting member as the authorizer", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const sessionId = "session_w8_core_bind";
    const result = await approveAndInvoke(store, "hub.bind_agent_to_seat", { seatProfileId: "seat_ayse", sessionId }, sessionId);

    expect(result.decision).toBe("executed");
    const output = result.output as { registration: { id: string; boundBy: string } };
    expect(output.registration.boundBy).toBe(actingMember(store));
    expect(store.snapshot().agentRegistrations.find((reg) => reg.id === output.registration.id)?.boundBy).toBe(actingMember(store));
  });

  it("refuses a governed bind whose boundBy names another member and writes no registration", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const sessionId = "session_w8_core_bind_foreign";
    const before = store.snapshot().agentRegistrations.length;
    const result = await approveAndInvoke(
      store,
      "hub.bind_agent_to_seat",
      { seatProfileId: "seat_ayse", sessionId, boundBy: foreignMember(store) },
      sessionId
    );

    expect(result.decision).not.toBe("executed");
    expect(JSON.stringify(result)).toMatch(/does not accept a caller-supplied authorizer \(--boundBy \/ boundBy\)/);
    expect(store.snapshot().agentRegistrations).toHaveLength(before);
  });

  it.each([
    ["an empty string", ""],
    ["a value Date.parse accepts", "Dec 2099"],
    ["a date with no time", "2099-01-01"],
    ["a time with no zone", "2099-01-01T00:00:00"]
  ] as const)("refuses a governed bind whose expiresAt is %s and writes no registration", async (_label, expiresAt) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const sessionId = "session_expiry_refused";
    const before = store.snapshot().agentRegistrations.map((reg) => reg.id);
    const result = await approveAndInvoke(store, "hub.bind_agent_to_seat", { seatProfileId: "seat_ayse", sessionId, expiresAt }, sessionId);

    expect(result.decision).not.toBe("executed");
    expect(JSON.stringify(result)).toMatch(/Agent registration expiresAt must be an ISO-8601 timestamp with a zone/);
    expect(store.snapshot().agentRegistrations.map((reg) => reg.id)).toEqual(before);
  });

  it.each([
    ["Z", "2099-01-01T00:00:00.000Z"],
    ["a numeric offset", "2099-01-01T03:00:00+03:00"]
  ] as const)("binds through the governed tool with an expiresAt in %s and stores it as sent", async (_label, expiresAt) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const sessionId = "session_expiry_kept";
    const result = await approveAndInvoke(store, "hub.bind_agent_to_seat", { seatProfileId: "seat_ayse", sessionId, expiresAt }, sessionId);

    expect(result.decision).toBe("executed");
    const output = result.output as { registration: { id: string } };
    expect(store.snapshot().agentRegistrations.find((reg) => reg.id === output.registration.id)?.expiresAt).toBe(expiresAt);
  });

  it("revokes without revokedBy and stores the acting member as the revoker", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const registration = store.snapshot().agentRegistrations.find(
      (reg) => reg.workspaceId === invocation.workspaceId && reg.status === "active"
    );
    if (!registration) throw new Error("demo dataset has no active registration");
    const result = await approveAndInvoke(
      store,
      "hub.revoke_agent_registration",
      { registrationId: registration.id, reason: "derived revoker" },
      "session_w8_core_revoke"
    );

    expect(result.decision).toBe("executed");
    const stored = store.snapshot().agentRegistrations.find((reg) => reg.id === registration.id);
    expect(stored?.status).toBe("revoked");
    expect(stored?.revokedBy).toBe(actingMember(store));
  });

  it("refuses a governed revoke whose revokedBy names another member and leaves the registration active", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const registration = store.snapshot().agentRegistrations.find(
      (reg) => reg.workspaceId === invocation.workspaceId && reg.status === "active"
    );
    if (!registration) throw new Error("demo dataset has no active registration");
    const result = await approveAndInvoke(
      store,
      "hub.revoke_agent_registration",
      { registrationId: registration.id, revokedBy: foreignMember(store), reason: "foreign revoker" },
      "session_w8_core_revoke_foreign"
    );

    expect(result.decision).not.toBe("executed");
    expect(JSON.stringify(result)).toMatch(/does not accept a caller-supplied authorizer/);
    const stored = store.snapshot().agentRegistrations.find((reg) => reg.id === registration.id);
    expect(stored?.status).toBe("active");
    expect(stored?.revokedBy).toBeUndefined();
  });
});
