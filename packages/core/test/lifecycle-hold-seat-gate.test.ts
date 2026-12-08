import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApprovalPlan } from "../src/approvals.js";
import {
  activeLifecycleHolds,
  createLifecycleHold,
  releaseLifecycleHold,
  type LifecycleReceiptStore
} from "../src/data-lifecycle/plan.js";
import { createDemoDataset } from "../src/fixtures.js";
import { applyJanitorPlanOnStore, planJanitorOnStore } from "../src/janitor.js";
import { InMemoryHubStore } from "../src/store.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { HubActor, HubDataset, SeatRole, UUID, WorkspaceMember } from "../src/types.js";

// B-LIFECYCLE-HOLD-SEAT (security, P1). A lifecycle hold is the safety brake on destructive
// lifecycle work: a matching hold blocks janitor plan candidates, cache artifacts and cold-tier
// partition drops. Before the gate, createLifecycleHold and releaseLifecycleHold checked no seat,
// so a viewer could release an owner's hold and the next editor or scheduled janitor apply would
// delete what the hold protected. The rule reuses the write bar the janitor apply gate
// (assertJanitorApplySeat) and approval expiry (resolveApprovalExpiryAuthority) apply:
//
//   - creating a hold, or releasing one's own: a write-privileged seat (owner, admin, or editor);
//   - releasing a hold another member created: an owner or admin seat.
//
// "Own" means a hold created by an agent of the same workspace member (seats belong to members;
// an agent inherits its owning member's seat), so an editor may release a hold another of their
// own agents took.

const NOW = "2026-07-11T12:00:00.000Z";
const LATER = "2026-07-11T13:00:00.000Z";
const WORKSPACE = "ws_demo";
const PROJECT = "proj_serai";
const FOREIGN_WORKSPACE = "ws_hold_seat_foreign";
const SCOPE = { workspaceId: WORKSPACE, projectId: PROJECT } as const;

const ACTORS = {
  owner: "agent_codex",
  admin: "agent_hold_admin",
  editor: "agent_hold_editor",
  editorSecondAgent: "agent_hold_editor_second",
  otherEditor: "agent_hold_other_editor",
  operator: "agent_hold_operator",
  viewer: "agent_readonly",
  disabledEditor: "agent_hold_disabled_editor",
  seatless: "agent_hold_none",
  foreign: "agent_hold_foreign_owner"
} as const;

type SeatCase = keyof typeof ACTORS;

function seatMessage(action: "creation" | "release", got: string): string {
  return `Lifecycle hold ${action} requires a write-privileged seat (owner, admin, or editor); got ${got}. ` +
    "Read-only seats may read lifecycle holds but cannot create or release them.";
}

function othersHoldMessage(holdId: string, got: string): string {
  return `Lifecycle hold ${holdId} was created by another member; only an owner or admin may release it (got ${got}).`;
}

function exactly(message: string): RegExp {
  return new RegExp(`^${message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
}

const REFUSED: ReadonlyArray<[SeatCase, string]> = [
  ["viewer", "viewer"],
  ["operator", "operator"],
  ["disabledEditor", "no active role"],
  ["seatless", "no active role"],
  ["foreign", "no active role"]
];

const WRITING: ReadonlyArray<[SeatCase, SeatRole]> = [
  ["owner", "owner"],
  ["admin", "admin"],
  ["editor", "editor"]
];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => vi.useRealTimers());

function member(id: string, userId: string, role: SeatRole, status: WorkspaceMember["status"] = "active", workspaceId = WORKSPACE): WorkspaceMember {
  return { id, workspaceId, userId, role, status, invitedBy: "user_avenox", createdAt: "2026-05-17T12:00:00.000Z" };
}

function actor(dataset: HubDataset, id: string, ownerId: string, workspaceId = WORKSPACE): HubActor {
  const template = dataset.actors.find((candidate) => candidate.id === "agent_readonly")!;
  return { ...structuredClone(template), id, ownerId, workspaceId, projectId: workspaceId === WORKSPACE ? PROJECT : undefined, label: id, displayName: id };
}

/**
 * Demo dataset plus one actor per seat case: an admin, an operator and a second editor member;
 * two agents of the demo editor (user_ayse); an editor whose membership is disabled; an agent whose
 * owning user has no membership; and the owner of a DIFFERENT workspace.
 */
function seatedDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.workspaces.push({ ...structuredClone(dataset.workspaces[0]!), id: FOREIGN_WORKSPACE, ownerId: "user_hold_foreign", slug: "hold-seat-foreign", name: "Foreign" });
  dataset.members.push(
    member("member_hold_admin", "user_hold_admin", "admin"),
    member("member_hold_other_editor", "user_hold_other_editor", "editor"),
    member("member_hold_operator", "user_hold_operator", "operator"),
    member("member_hold_disabled", "user_hold_disabled", "editor", "disabled"),
    member("member_hold_foreign", "user_hold_foreign", "owner", "active", FOREIGN_WORKSPACE)
  );
  dataset.actors.push(
    actor(dataset, ACTORS.admin, "user_hold_admin"),
    actor(dataset, ACTORS.editor, "user_ayse"),
    actor(dataset, ACTORS.editorSecondAgent, "user_ayse"),
    actor(dataset, ACTORS.otherEditor, "user_hold_other_editor"),
    actor(dataset, ACTORS.operator, "user_hold_operator"),
    actor(dataset, ACTORS.disabledEditor, "user_hold_disabled"),
    actor(dataset, ACTORS.seatless, "user_hold_nobody"),
    actor(dataset, ACTORS.foreign, "user_hold_foreign", FOREIGN_WORKSPACE)
  );
  return dataset;
}

function holdAs(store: LifecycleReceiptStore, actorId: string, overrides: { candidateId?: string; registryId?: string } = {}) {
  return createLifecycleHold(store, {
    ...SCOPE,
    registryId: overrides.registryId ?? "table:approval_requests",
    candidateId: overrides.candidateId,
    reason: `Preservation hold taken by ${actorId}`,
    createdBy: actorId,
    createdAt: NOW
  });
}

function releaseAs(store: LifecycleReceiptStore, actorId: string, holdId: UUID) {
  return releaseLifecycleHold(store, {
    ...SCOPE,
    actorId,
    holdId,
    reason: `Released by ${actorId}`,
    releasedAt: LATER
  });
}

function holdReceipts(store: LifecycleReceiptStore) {
  return store.snapshot().receipts.filter((receipt) => receipt.toolName.startsWith("hub_lifecycle_hold_"));
}

function activeHoldIds(store: LifecycleReceiptStore): string[] {
  return activeLifecycleHolds(store.snapshot(), SCOPE, LATER).map((hold) => hold.id);
}

describe("createLifecycleHold seat gate", () => {
  it.each(REFUSED)("refuses a %s seat without writing a hold or a receipt", (seat, got) => {
    const store = new InMemoryHubStore(seatedDataset());
    const before = structuredClone(store.snapshot());

    expect(() => holdAs(store, ACTORS[seat])).toThrowError(exactly(seatMessage("creation", got)));

    expect(store.snapshot()).toEqual(before);
    expect(holdReceipts(store)).toEqual([]);
    expect(activeHoldIds(store)).toEqual([]);
  });

  it.each(WRITING)("lets a %s seat create a hold", (seat) => {
    const store = new InMemoryHubStore(seatedDataset());

    const { hold, receipt } = holdAs(store, ACTORS[seat]);

    expect(hold).toMatchObject({ ...SCOPE, createdBy: ACTORS[seat], registryId: "table:approval_requests" });
    expect(receipt).toMatchObject({ toolName: "hub_lifecycle_hold_create", status: "executed", actorId: ACTORS[seat] });
    expect(activeHoldIds(store)).toEqual([hold.id]);
  });

  it("checks the seat before validating the hold input", () => {
    const store = new InMemoryHubStore(seatedDataset());

    expect(() => createLifecycleHold(store, {
      ...SCOPE,
      reason: " ",
      createdBy: ACTORS.viewer,
      createdAt: "not-a-timestamp"
    })).toThrowError(exactly(seatMessage("creation", "viewer")));
    // The same malformed input from a writing seat reaches validation.
    expect(() => createLifecycleHold(store, {
      ...SCOPE,
      reason: " ",
      createdBy: ACTORS.editor,
      createdAt: "not-a-timestamp"
    })).toThrowError(/^Lifecycle hold requires registryId, candidateId, or artifactPattern\.$/);
    expect(holdReceipts(store)).toEqual([]);
  });

  it("does not read a resource-level write grant as a seat", () => {
    // The demo viewer holds a write grant on one skill. It is a resource override, not a seat.
    const dataset = seatedDataset();
    expect(dataset.resourcePermissions.some((grant) => grant.userId === "user_reader" && grant.permission === "write"))
      .toBe(true);
    const store = new InMemoryHubStore(dataset);

    expect(() => holdAs(store, ACTORS.viewer)).toThrowError(exactly(seatMessage("creation", "viewer")));
  });

  it("judges the seat in the hold's workspace, not the actor's home workspace", () => {
    const store = new InMemoryHubStore(seatedDataset());
    // The foreign owner may hold its own workspace ...
    const own = createLifecycleHold(store, {
      workspaceId: FOREIGN_WORKSPACE,
      registryId: "table:approval_requests",
      reason: "Foreign tenant preservation",
      createdBy: ACTORS.foreign,
      createdAt: NOW
    });
    expect(own.hold.workspaceId).toBe(FOREIGN_WORKSPACE);
    // ... but not ws_demo, and the demo owner has no seat in the foreign workspace.
    expect(() => holdAs(store, ACTORS.foreign)).toThrowError(exactly(seatMessage("creation", "no active role")));
    expect(() => createLifecycleHold(store, {
      workspaceId: FOREIGN_WORKSPACE,
      registryId: "table:approval_requests",
      reason: "Cross-tenant hold attempt",
      createdBy: ACTORS.owner,
      createdAt: NOW
    })).toThrowError(exactly(seatMessage("creation", "no active role")));
  });

  it("refuses an unknown workspace even for the demo owner", () => {
    const store = new InMemoryHubStore(seatedDataset());
    expect(() => createLifecycleHold(store, {
      workspaceId: "ws_missing",
      registryId: "table:approval_requests",
      reason: "Hold in a workspace that does not exist",
      createdBy: ACTORS.owner,
      createdAt: NOW
    })).toThrowError(exactly(seatMessage("creation", "no active role")));
    expect(holdReceipts(store)).toEqual([]);
  });
});

describe("releaseLifecycleHold seat gate", () => {
  it.each(REFUSED)("refuses a %s seat releasing the owner's hold, leaving it active", (seat, got) => {
    const store = new InMemoryHubStore(seatedDataset());
    const { hold } = holdAs(store, ACTORS.owner);
    const before = structuredClone(store.snapshot());

    expect(() => releaseAs(store, ACTORS[seat], hold.id)).toThrowError(exactly(seatMessage("release", got)));

    expect(store.snapshot()).toEqual(before);
    expect(activeHoldIds(store)).toEqual([hold.id]);
    expect(holdReceipts(store).map((receipt) => receipt.toolName)).toEqual(["hub_lifecycle_hold_create"]);
  });

  it.each(REFUSED)("refuses a %s seat before the hold lookup, so a missing hold reads the same", (seat, got) => {
    const store = new InMemoryHubStore(seatedDataset());
    const { hold } = holdAs(store, ACTORS.owner);

    const existing = (() => {
      try {
        releaseAs(store, ACTORS[seat], hold.id);
      } catch (error) {
        return (error as Error).message;
      }
      return "released";
    })();
    const missing = (() => {
      try {
        releaseAs(store, ACTORS[seat], hold.id.replace(/.$/, (last) => (last === "0" ? "1" : "0")));
      } catch (error) {
        return (error as Error).message;
      }
      return "released";
    })();

    expect(existing).toBe(seatMessage("release", got));
    expect(missing).toBe(existing);
  });

  it("refuses the read-only seat even for its own former hold after a demotion", () => {
    const dataset = seatedDataset();
    const store = new InMemoryHubStore(dataset);
    const { hold } = holdAs(store, ACTORS.editor);
    // user_ayse is demoted to viewer after taking the hold. The seat is judged at release time.
    store.snapshot().members.find((candidate) => candidate.workspaceId === WORKSPACE && candidate.userId === "user_ayse")!.role = "viewer";

    expect(() => releaseAs(store, ACTORS.editor, hold.id)).toThrowError(exactly(seatMessage("release", "viewer")));
    expect(activeHoldIds(store)).toEqual([hold.id]);
  });

  it.each([
    ["owner", ACTORS.owner],
    ["another editor", ACTORS.otherEditor],
    ["the admin", ACTORS.admin]
  ])("refuses an editor releasing a hold %s created", (_label, creator) => {
    const store = new InMemoryHubStore(seatedDataset());
    const { hold } = holdAs(store, creator);
    const before = structuredClone(store.snapshot());

    expect(() => releaseAs(store, ACTORS.editor, hold.id)).toThrowError(exactly(othersHoldMessage(hold.id, "editor")));

    expect(store.snapshot()).toEqual(before);
    expect(activeHoldIds(store)).toEqual([hold.id]);
  });

  it("lets an editor release its own hold", () => {
    const store = new InMemoryHubStore(seatedDataset());
    const { hold } = holdAs(store, ACTORS.editor);

    const receipt = releaseAs(store, ACTORS.editor, hold.id);

    expect(receipt).toMatchObject({ toolName: "hub_lifecycle_hold_release", status: "executed", actorId: ACTORS.editor });
    expect(activeHoldIds(store)).toEqual([]);
  });

  it("treats a hold taken by another agent of the same member as the editor's own", () => {
    const store = new InMemoryHubStore(seatedDataset());
    const { hold } = holdAs(store, ACTORS.editorSecondAgent);

    releaseAs(store, ACTORS.editor, hold.id);

    expect(activeHoldIds(store)).toEqual([]);
  });

  it("fails closed when the hold's creator agent is no longer in the workspace", () => {
    const dataset = seatedDataset();
    const store = new InMemoryHubStore(dataset);
    const { hold } = holdAs(store, ACTORS.editorSecondAgent);
    // The creating agent is gone, so ownership cannot be proven: only owner/admin may release.
    const actors = store.snapshot().actors;
    actors.splice(actors.findIndex((candidate) => candidate.id === ACTORS.editorSecondAgent), 1);

    expect(() => releaseAs(store, ACTORS.editor, hold.id)).toThrowError(exactly(othersHoldMessage(hold.id, "editor")));
    expect(activeHoldIds(store)).toEqual([hold.id]);

    releaseAs(store, ACTORS.admin, hold.id);
    expect(activeHoldIds(store)).toEqual([]);
  });

  it.each([
    ["owner", ACTORS.owner, ACTORS.editor],
    ["admin", ACTORS.admin, ACTORS.owner],
    ["admin", ACTORS.admin, ACTORS.otherEditor],
    ["owner", ACTORS.owner, ACTORS.admin]
  ])("lets the %s release another member's hold", (_role, releaser, creator) => {
    const store = new InMemoryHubStore(seatedDataset());
    const { hold } = holdAs(store, creator);

    const receipt = releaseAs(store, releaser, hold.id);

    expect(receipt).toMatchObject({ toolName: "hub_lifecycle_hold_release", status: "executed", actorId: releaser });
    expect(activeHoldIds(store)).toEqual([]);
  });

  it("keeps the scoped lookup: a writing seat still cannot release a hold outside its scope", () => {
    const store = new InMemoryHubStore(seatedDataset());
    const { hold } = holdAs(store, ACTORS.owner);

    expect(() => releaseLifecycleHold(store, {
      workspaceId: WORKSPACE,
      projectId: "proj_other",
      actorId: ACTORS.owner,
      holdId: hold.id,
      reason: "wrong project scope",
      releasedAt: LATER
    })).toThrowError(exactly(`Active lifecycle hold ${hold.id} was not found in scope.`));
    expect(activeHoldIds(store)).toEqual([hold.id]);
  });
});

describe("a refused release keeps protecting the held candidate", () => {
  /** One expired approval whose expiry the janitor would apply, held by the owner. */
  function heldApprovalFixture() {
    const dataset = seatedDataset();
    // Keep the demo approval out of the sweep so the held approval is the only candidate.
    dataset.approvals.find((candidate) => candidate.id === "approval_github_push")!.expiresAt = "2026-12-31T00:00:00.000Z";
    vi.setSystemTime(new Date("2026-07-10T10:00:00.000Z"));
    const approval = createApprovalPlan({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: ACTORS.owner,
      toolName: "github.delete_branch",
      reason: "Hold seat-gate fixture: an approval whose TTL has elapsed.",
      riskLevel: "destructive",
      input: { branch: "hold-seat-gate-fixture" },
      ttlMinutes: 60
    }).approval;
    dataset.approvals.push(approval);
    vi.setSystemTime(new Date(NOW));
    const store = new InMemoryHubStore(dataset);
    const { hold } = holdAs(store, ACTORS.owner, { candidateId: approval.id });
    return { store, approvalId: approval.id, holdId: hold.id };
  }

  it("blocks the editor's apply after a viewer's and an operator's release attempts", async () => {
    const { store, approvalId, holdId } = heldApprovalFixture();
    for (const seat of ["viewer", "operator"] as const) {
      expect(() => releaseLifecycleHold(store, {
        ...SCOPE,
        actorId: ACTORS[seat],
        holdId,
        reason: "unblock the janitor",
        releasedAt: NOW
      })).toThrowError(exactly(seatMessage("release", seat)));
    }

    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      actorId: ACTORS.editor,
      surface: "cli",
      now: NOW,
      idempotencyKey: "hold-seat-gate-apply"
    });
    const { execution } = await applyJanitorPlanOnStore(store, {
      ...SCOPE,
      actorId: ACTORS.editor,
      surface: "cli",
      planId: plan.id,
      planHash: plan.hash,
      now: NOW
    });

    expect(execution.items.find((item) => item.registryId === "table:approval_requests"))
      .toMatchObject({ deleted: 0, blocked: 1, failed: 0 });
    expect(store.snapshot().approvals.find((candidate) => candidate.id === approvalId)?.status).toBe("pending");
  });
});

describe("Supabase backend", () => {
  function offlineSupabaseStore(dataset: HubDataset) {
    const calls: string[] = [];
    function builder(table: string): Record<string, unknown> {
      const base: Record<string, unknown> = {
        then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve({ data: [], error: null }).then(onFulfilled, onRejected)
      };
      const proxy: Record<string, unknown> = new Proxy(base, {
        get(target, prop, receiver) {
          if (prop in target) return Reflect.get(target, prop, receiver);
          return () => proxy;
        }
      });
      calls.push(`from:${table}`);
      return proxy;
    }
    const store = new SupabaseHubStore(dataset, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: ["sk", "FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx"].join("-"),
      client: {
        from: (table: string) => builder(table),
        rpc: (name: string, args?: { p_tool_name?: string }) => {
          calls.push(args?.p_tool_name ? `rpc:${name}:${args.p_tool_name}` : `rpc:${name}`);
          return Promise.resolve({ data: null, error: null });
        }
      } as unknown as SupabaseClient
    });
    return { store, calls };
  }

  it.each(REFUSED)("refuses a %s seat's hold creation before any Supabase write", async (seat, got) => {
    const { store, calls } = offlineSupabaseStore(seatedDataset());
    const before = structuredClone(store.snapshot());

    expect(() => holdAs(store, ACTORS[seat])).toThrowError(exactly(seatMessage("creation", got)));
    await store.flush();

    expect(calls).toEqual([]);
    expect(store.snapshot()).toEqual(before);
  });

  it.each(REFUSED)("refuses a %s seat's release of the owner's hold before any Supabase write", async (seat, got) => {
    const seeded = new InMemoryHubStore(seatedDataset());
    const { hold } = holdAs(seeded, ACTORS.owner);
    const { store, calls } = offlineSupabaseStore(structuredClone(seeded.snapshot()));
    const before = structuredClone(store.snapshot());

    expect(() => releaseAs(store, ACTORS[seat], hold.id)).toThrowError(exactly(seatMessage("release", got)));
    await store.flush();

    expect(calls).toEqual([]);
    expect(store.snapshot()).toEqual(before);
    expect(activeHoldIds(store)).toEqual([hold.id]);
  });

  it("refuses an editor's release of the owner's hold before any Supabase write", async () => {
    const seeded = new InMemoryHubStore(seatedDataset());
    const { hold } = holdAs(seeded, ACTORS.owner);
    const { store, calls } = offlineSupabaseStore(structuredClone(seeded.snapshot()));

    expect(() => releaseAs(store, ACTORS.editor, hold.id)).toThrowError(exactly(othersHoldMessage(hold.id, "editor")));
    await store.flush();

    expect(calls).toEqual([]);
    expect(activeHoldIds(store)).toEqual([hold.id]);
  });

  it("lets writing seats create and release holds through to the backend", async () => {
    const { store, calls } = offlineSupabaseStore(seatedDataset());

    const { hold } = holdAs(store, ACTORS.editor);
    expect(activeHoldIds(store)).toEqual([hold.id]);
    const ownerHold = holdAs(store, ACTORS.owner).hold;
    releaseAs(store, ACTORS.editor, hold.id);
    releaseAs(store, ACTORS.admin, ownerHold.id);
    // The offline client acknowledges nothing, so the durable append cannot confirm; what matters
    // here is that each write reached the backend at all.
    await store.flush().catch(() => undefined);

    expect(activeHoldIds(store)).toEqual([]);
    const appends = calls.filter((call) => call.includes(":hub_lifecycle_hold_"));
    expect(appends.filter((call) => call.endsWith(":hub_lifecycle_hold_create"))).toHaveLength(2);
    expect(appends.filter((call) => call.endsWith(":hub_lifecycle_hold_release"))).toHaveLength(2);
  });
});
