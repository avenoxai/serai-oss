import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import "../src/policy-cedar.js"; // registers the default Cedar policy engine (side effect)
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import { resolveResourceViewerByOwner } from "../src/sharing.js";
import type { HubActor } from "../src/types.js";

const WORKSPACE = "ws_demo";
const PROJECT = "proj_serai";
// agent_codex is owned by user_avenox, who holds the workspace owner seat.
const OWNER_ACTOR = "agent_codex";
const INTERN_USER = "00000000-0000-4000-8000-00000000aa01";
const INTERN_ACTOR = "00000000-0000-4000-8000-00000000aa02";
const INTERN_EMAIL = "intern@example.invalid";

// The end-to-end "company brain" loop this hub exists for: a workspace owner invites a
// teammate by email, the pending seat is activated against the teammate's real user id
// (the live path runs the same activate semantics via claim_pending_workspace_invites /
// reconcile_my_pending_invites at signup/login), the teammate's own agent connects, and
// from that seat the shared knowledge arrives through the context frame while
// seat-private knowledge stays private until the owner promotes it.
describe("multi-user company-brain loop (invite -> activate -> connect -> share -> frame)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-11T09:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function internAgent(): HubActor {
    // Mirrors hub connect + claim_agent: a distinct agent identity owned by the new human.
    return {
      id: INTERN_ACTOR,
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      ownerId: INTERN_USER,
      surface: "claude-code",
      label: "Intern Agent",
      runtimeFamily: "generic-agent",
      connectionMode: "cli",
      capabilities: ["context-read", "tool-routing", "receipt-write"],
      displayName: "Intern Agent"
    } as HubActor;
  }

  it("walks the full loop: pending seat -> active seat -> private isolation -> promoted visibility", () => {
    const store = new InMemoryHubStore(createDemoDataset());

    // 1. Owner invites the intern by email: a pending seat with an audit receipt.
    const invited = store.inviteWorkspaceMember({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: OWNER_ACTOR,
      role: "viewer",
      invitedBy: "user_avenox",
      inviteEmail: INTERN_EMAIL
    });
    expect(invited.member.status).toBe("invited");
    expect(invited.member.userId).toBeUndefined();
    expect(invited.receipt.toolName).toBe("hub_invite_member");

    // Pending seat = no web access: the auth wall resolves no role for the intern yet.
    expect(
      resolveResourceViewerByOwner(store.snapshot(), WORKSPACE, INTERN_USER, { projectId: PROJECT }).role
    ).toBeUndefined();

    // 2. The seat is activated against the intern's real user id — the same semantics
    // the invite-email reconciliation runs at signup/login on the live hub.
    const activated = store.activateWorkspaceMember({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: OWNER_ACTOR,
      memberId: invited.member.id,
      userId: INTERN_USER
    });
    expect(activated.member.status).toBe("active");
    expect(activated.member.userId).toBe(INTERN_USER);
    expect(activated.receipt.toolName).toBe("hub_activate_member");

    // Web parity: after activation the auth wall resolves the invited role.
    expect(
      resolveResourceViewerByOwner(store.snapshot(), WORKSPACE, INTERN_USER, { projectId: PROJECT }).role
    ).toBe("viewer");

    // 3. The intern's own agent connects (distinct identity, owned by the intern).
    store.snapshot().actors.push(internAgent());

    // 4. The owner's agent writes knowledge: two memories and a document. New resources
    // default to the creating seat's audience (seat-private without a position).
    const sharedMemory = store.recordMemory({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: OWNER_ACTOR,
      namespace: "project.fact",
      subject: "Deploy lane",
      content: "Deploys go through scripts/deploy.sh with --force-recreate."
    });
    const privateMemory = store.recordMemory({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: OWNER_ACTOR,
      namespace: "project.fact",
      subject: "Owner scratchpad",
      content: "Half-formed pricing thoughts, not ready for the team."
    });
    const sharedDocument = store.upsertDocument({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: OWNER_ACTOR,
      title: "Onboarding Runbook",
      sourceUri: "serai://docs/onboarding-runbook",
      content: "# Onboarding\nEverything an intern needs on day one."
    });

    // 5. Seat isolation: the intern's frame carries none of it; the owner's carries all.
    const internBefore = store.getContext({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: INTERN_ACTOR,
      surface: "claude-code"
    });
    expect(internBefore.memories.map((item) => item.id)).not.toContain(sharedMemory.memory.id);
    expect(internBefore.memories.map((item) => item.id)).not.toContain(privateMemory.memory.id);
    expect(internBefore.documents.map((item) => item.id)).not.toContain(sharedDocument.document.id);

    const ownerFrame = store.getContext({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: OWNER_ACTOR,
      surface: "codex"
    });
    expect(ownerFrame.memories.map((item) => item.id)).toContain(sharedMemory.memory.id);
    expect(ownerFrame.memories.map((item) => item.id)).toContain(privateMemory.memory.id);
    expect(ownerFrame.documents.map((item) => item.id)).toContain(sharedDocument.document.id);

    // 6. The owner promotes the team-facing knowledge to workspace-shared (owner seat
    // promotes without an approval gate; the marking applies immediately).
    const memoryPromotion = store.promoteResource({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: OWNER_ACTOR,
      resourceKind: "memory",
      resourceId: sharedMemory.memory.id,
      toAudience: "workspace-shared"
    });
    expect(memoryPromotion.promotion.status).toBe("applied");
    expect(memoryPromotion.marking?.audience).toBe("workspace-shared");

    const documentPromotion = store.promoteResource({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: OWNER_ACTOR,
      resourceKind: "document",
      resourceId: sharedDocument.document.id,
      toAudience: "workspace-shared"
    });
    expect(documentPromotion.promotion.status).toBe("applied");

    // 7. The intern's frame now carries the promoted knowledge — and still not the
    // owner's private memory. This is the asymmetry the product sells: the intern
    // inherits the top performer's curated context, not their scratchpad.
    const internAfter = store.getContext({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: INTERN_ACTOR,
      surface: "claude-code"
    });
    expect(internAfter.memories.map((item) => item.id)).toContain(sharedMemory.memory.id);
    expect(internAfter.documents.map((item) => item.id)).toContain(sharedDocument.document.id);
    expect(internAfter.memories.map((item) => item.id)).not.toContain(privateMemory.memory.id);
  });

  it("keeps promotion authority off the intern seat (viewer cannot widen the audience)", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const invited = store.inviteWorkspaceMember({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: OWNER_ACTOR,
      role: "viewer",
      invitedBy: "user_avenox",
      inviteEmail: INTERN_EMAIL
    });
    store.activateWorkspaceMember({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: OWNER_ACTOR,
      memberId: invited.member.id,
      userId: INTERN_USER
    });
    store.snapshot().actors.push(internAgent());

    const memory = store.recordMemory({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: OWNER_ACTOR,
      namespace: "project.fact",
      subject: "Team secret sauce",
      content: "The conversion levers we never publish."
    });

    // A viewer seat promoting someone else's seat-private resource is blocked and the
    // attempt lands in the audit trail (no throw — the rejection is itself a receipt).
    const attempt = store.promoteResource({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: INTERN_ACTOR,
      resourceKind: "memory",
      resourceId: memory.memory.id,
      toAudience: "workspace-shared"
    });
    expect(attempt.promotion.status).toBe("rejected");
    expect(attempt.promotion.policyDecision).toBe("block");
    expect(attempt.marking).toBeUndefined();
    expect(attempt.receipt.status).toBe("blocked");

    // And the failed attempt did not widen anything.
    const internFrame = store.getContext({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: INTERN_ACTOR,
      surface: "claude-code"
    });
    expect(internFrame.memories.map((item) => item.id)).not.toContain(memory.memory.id);
  });

  it("activating a seat for a user that already holds one fails loudly (one seat per human)", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const invited = store.inviteWorkspaceMember({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: OWNER_ACTOR,
      role: "viewer",
      invitedBy: "user_avenox",
      inviteEmail: INTERN_EMAIL
    });

    // user_reader already holds the active viewer seat in the demo workspace, so binding
    // a second seat to the same human must throw — the SQL reconciliation skips these
    // rows with the same invariant (its not-exists guard on workspace_id + user_id).
    expect(() =>
      store.activateWorkspaceMember({
        workspaceId: WORKSPACE,
        projectId: PROJECT,
        actorId: OWNER_ACTOR,
        memberId: invited.member.id,
        userId: "user_reader"
      })
    ).toThrow(/already uses userId/);
  });
});
