import { afterEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { handleHandoffsCommand } from "../src/handlers/handoffs.js";
import { handleSharingCommand } from "../src/handlers/sharing.js";
import { commandHelpDetails } from "../src/cli-help.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const OWNER_ACTOR = "agent_codex";
const EDITOR_ACTOR = "agent_editor";
const READONLY_ACTOR = "agent_readonly";
const TARGET_ACTOR = "agent_claude_code";
const MEMORY_ID = "memory_surfaces";
const NOW = "2026-07-05T03:05:00.000Z";

function storeWithEditorActor(): InMemoryHubStore {
  const dataset = createDemoDataset();
  dataset.actors.push({
    id: EDITOR_ACTOR,
    workspaceId: WS,
    projectId: PROJECT,
    ownerId: "user_ayse",
    surface: "cli",
    label: "Editor Agent",
    runtimeFamily: "generic-agent",
    connectionMode: "cli",
    capabilities: ["context-read", "tool-routing", "receipt-write", "memory-write"],
    displayName: "Editor Agent"
  });
  return new InMemoryHubStore(dataset);
}

function runSharing(
  store: InMemoryHubStore,
  command: string,
  flags: Record<string, unknown> = {},
  actorId = OWNER_ACTOR
) {
  return handleSharingCommand({
    command,
    flags,
    runtimeStore: store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId
  });
}

function runHandoff(
  store: InMemoryHubStore,
  command: string,
  flags: Record<string, unknown> = {},
  actorId = OWNER_ACTOR
) {
  return handleHandoffsCommand({
    command,
    flags,
    runtimeStore: store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId
  });
}

describe("handleSharingCommand and handleHandoffsCommand", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([0, "0", -1, "NaN", "Infinity", "-Infinity"])(
    "rejects invalid grant TTL %s without persisting a grant or success receipt",
    (ttlMinutes) => {
      const store = storeWithEditorActor();
      const before = structuredClone(store.snapshot());
      expect(() => runSharing(store, "grant-share", {
        resourceKind: "memory",
        resourceId: MEMORY_ID,
        granteeWorkspace: "ws_partner",
        ttlMinutes
      })).toThrow(/positive, finite/);
      const after = store.snapshot();
      expect(after.resourceShareGrants).toEqual(before.resourceShareGrants);
      expect(after.receipts).toEqual(before.receipts);
    }
  );

  // Adversarial follow-ups to PR #273.
  it.each(["", "   ", "soon", "1,5", "-0", "-0.5", "1e999", "-1e999", "30m", "NaN ", null])(
    "rejects a malformed grant TTL %j without persisting a grant or success receipt",
    (ttlMinutes) => {
      const store = storeWithEditorActor();
      const before = structuredClone(store.snapshot());
      expect(() => runSharing(store, "grant-share", {
        resourceKind: "memory",
        resourceId: MEMORY_ID,
        granteeWorkspace: "ws_partner",
        ttlMinutes
      })).toThrow(/positive, finite/);
      const after = store.snapshot();
      expect(after.resourceShareGrants).toEqual(before.resourceShareGrants);
      expect(after.receipts).toEqual(before.receipts);
    }
  );

  it.each([
    [undefined, 7 * 24 * 60],
    ["0.5", 0.5],
    ["43200", 30 * 24 * 60],
    ["44640", 30 * 24 * 60]
  ] as const)("grants TTL %s with the documented default and maximum", (ttlMinutes, expectedMinutes) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const result = runSharing(storeWithEditorActor(), "grant-share", {
      resourceKind: "memory",
      resourceId: MEMORY_ID,
      granteeWorkspace: "ws_partner",
      ttlMinutes
    }) as { grant: { expiresAt: string } };
    expect(Date.parse(result.grant.expiresAt) - Date.now()).toBe(Number(expectedMinutes) * 60 * 1000);
  });

  it("promotes, approves, grants, and revokes a resource share", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const store = storeWithEditorActor();

    const requested = runSharing(store, "promote-resource", {
      resourceKind: "memory",
      resourceId: MEMORY_ID,
      toAudience: "workspace-shared"
    }, EDITOR_ACTOR) as {
      promotion: { id: string; status: string; policyDecision: string; reason?: string };
      receipt: { toolName: string };
    };
    expect(requested.promotion).toMatchObject({
      status: "pending",
      policyDecision: "needs_approval"
    });
    expect(requested.promotion.reason).toMatch(/requires approval/);
    expect(requested.receipt.toolName).toBe("hub_promote_resource");

    const approved = runSharing(store, "approve-promotion", {
      promotionId: requested.promotion.id,
      subject: "owner approval"
    }) as {
      promotion: { id: string; status: string; policyDecision: string };
      marking?: { audience: string };
      receipt: { toolName: string };
    };
    expect(approved.promotion).toMatchObject({
      id: requested.promotion.id,
      status: "applied",
      policyDecision: "allow"
    });
    expect(approved.marking?.audience).toBe("workspace-shared");
    expect(approved.receipt.toolName).toBe("hub_approve_resource_promotion");

    const granted = runSharing(store, "grant-share", {
      resourceKind: "memory",
      resourceId: MEMORY_ID,
      granteeWorkspace: "ws_partner",
      permission: "read",
      ttlMinutes: "30"
    }) as {
      grant: { id: string; status: string; resourceKind: string; permission: string; grantedAt?: string };
      receipt: { toolName: string };
    };
    expect(granted.grant).toMatchObject({
      status: "active",
      resourceKind: "memory",
      permission: "read",
      grantedAt: NOW
    });
    expect(granted.receipt.toolName).toBe("hub_grant_resource_share");

    const revoked = runSharing(store, "revoke-share", {
      grantId: granted.grant.id,
      subject: "cleanup"
    }) as {
      grant: { id: string; status: string; revokedAt?: string };
      receipt: { toolName: string };
    };
    expect(revoked.grant).toMatchObject({
      id: granted.grant.id,
      status: "revoked",
      revokedAt: NOW
    });
    expect(revoked.receipt.toolName).toBe("hub_revoke_resource_share");
  });

  it("returns an actionable blocked promotion for a read-only actor", async () => {
    const store = storeWithEditorActor();

    const blocked = runSharing(store, "promote-resource", {
      resourceKind: "memory",
      resourceId: MEMORY_ID,
      toAudience: "workspace-shared"
    }, READONLY_ACTOR) as {
      promotion: { status: string; policyDecision: string; reason?: string };
      receipt: { status: string; toolName: string };
    };

    expect(blocked.promotion).toMatchObject({
      status: "rejected",
      policyDecision: "block"
    });
    expect(blocked.promotion.reason).toMatch(/editor-or-higher seat role; got viewer/);
    expect(blocked.receipt).toMatchObject({
      status: "blocked",
      toolName: "hub_promote_resource"
    });
  });

  it("opens and loads an addressed handoff", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const store = storeWithEditorActor();

    const opened = await runHandoff(store, "handoff-open", {
      session: "sess_sharing_handler",
      targetActor: TARGET_ACTOR,
      targetSurface: "claude-code",
      task: "Take over focused handler testing",
      summary: "Continue the lane from a direct handler test.",
      fileRef: "apps/cli/test/sharing-handler.test.ts",
      content: "blocked-by:none"
    }) as {
      handoff: { id: string; status: string; targetActorId?: string; targetSurface?: string; metadata?: Record<string, unknown> };
      receipt: { toolName: string; sessionId?: string };
      retrievalReceipt: { id: string };
    };
    expect(opened.handoff).toMatchObject({
      status: "open",
      targetActorId: TARGET_ACTOR,
      targetSurface: "claude-code"
    });
    expect(opened.receipt).toMatchObject({
      toolName: "hub_open_handoff",
      sessionId: "sess_sharing_handler"
    });
    expect(opened.handoff.metadata?.retrievalReceiptId).toBe(opened.retrievalReceipt.id);

    const loaded = runHandoff(store, "handoff-load", {
      resourceId: opened.handoff.id,
      surface: "claude-code",
      session: "sess_sharing_handler"
    }, TARGET_ACTOR) as {
      handoff?: { id: string; status: string; loadedByActorId?: string };
      blocked?: true;
      receipt: { toolName: string; sessionId?: string };
    };
    expect(loaded.blocked).toBeUndefined();
    expect(loaded.handoff).toMatchObject({
      id: opened.handoff.id,
      status: "loaded",
      loadedByActorId: TARGET_ACTOR
    });
    expect(loaded.receipt).toMatchObject({
      toolName: "hub_load_handoff",
      sessionId: "sess_sharing_handler"
    });
  });

  it("does not list another actor's addressed handoff for an unrelated actor", async () => {
    const store = storeWithEditorActor();
    const opened = await runHandoff(store, "handoff-open", {
      targetActor: TARGET_ACTOR,
      targetSurface: "claude-code",
      task: "recipient filtering"
    }) as { handoff: { id: string } };

    const listed = runHandoff(store, "handoffs", { surface: "cli" }, EDITOR_ACTOR) as {
      handoffs: Array<{ id: string }>;
    };

    expect(listed.handoffs.map((handoff) => handoff.id)).not.toContain(opened.handoff.id);
  });

  it("lists a handoff for its source actor even when addressed elsewhere", async () => {
    const store = storeWithEditorActor();
    const opened = await runHandoff(store, "handoff-open", {
      targetActor: TARGET_ACTOR,
      targetSurface: "claude-code",
      task: "source visibility"
    }, EDITOR_ACTOR) as { handoff: { id: string } };

    const listed = runHandoff(store, "handoffs", { surface: "cli" }, EDITOR_ACTOR) as {
      handoffs: Array<{ id: string }>;
    };

    expect(listed.handoffs.map((handoff) => handoff.id)).toContain(opened.handoff.id);
  });

  it("lists handoffs without a surface flag", async () => {
    const store = storeWithEditorActor();
    const opened = await runHandoff(store, "handoff-open", {
      targetActor: EDITOR_ACTOR,
      targetSurface: "claude-code",
      task: "surface-optional listing"
    }) as { handoff: { id: string } };

    const listed = runHandoff(store, "handoffs", {}, EDITOR_ACTOR) as {
      handoffs: Array<{ id: string }>;
    };

    expect(listed.handoffs.map((handoff) => handoff.id)).toContain(opened.handoff.id);
  });

  describe("handoffs listing visibility across actors", () => {
    const ADMIN_ACTOR = "agent_admin";
    const listIds = (store: InMemoryHubStore, actorId: string, flags: Record<string, unknown> = { surface: "cli" }) =>
      (runHandoff(store, "handoffs", flags, actorId) as { handoffs: Array<{ id: string }> }).handoffs.map((item) => item.id);

    /** Editor -> viewer handoff: neither end is the workspace owner or an admin. */
    async function storeWithMemberToMemberHandoff() {
      const store = storeWithEditorActor();
      const dataset = store.snapshot();
      dataset.members.push({
        id: "member_admin_fixture",
        workspaceId: WS,
        userId: "user_admin_fixture",
        role: "admin",
        status: "active",
        createdAt: NOW
      });
      dataset.actors.push({
        ...dataset.actors.find((actor) => actor.id === EDITOR_ACTOR)!,
        id: ADMIN_ACTOR,
        ownerId: "user_admin_fixture",
        label: "Admin Agent",
        displayName: "Admin Agent"
      });
      const seeded = new InMemoryHubStore(dataset);
      const opened = await runHandoff(seeded, "handoff-open", {
        targetActor: READONLY_ACTOR,
        targetSurface: "claude-code",
        task: "member to member"
      }, EDITOR_ACTOR) as { handoff: { id: string } };
      return { store: seeded, handoffId: opened.handoff.id };
    }

    it.each([
      ["the workspace owner's agent", OWNER_ACTOR],
      ["an admin member's agent", ADMIN_ACTOR]
    ])("keeps a handoff between two other actors visible to %s", async (_label, actorId) => {
      const { store, handoffId } = await storeWithMemberToMemberHandoff();

      expect(listIds(store, actorId)).toContain(handoffId);
      // Oversight does not depend on the surface the overseer happens to be typing from.
      expect(listIds(store, actorId, { surface: "codex" })).toContain(handoffId);
    });

    it("shows the handoff to its sender and to its addressee on the addressed surface only", async () => {
      const { store, handoffId } = await storeWithMemberToMemberHandoff();

      expect(listIds(store, EDITOR_ACTOR)).toContain(handoffId);
      expect(listIds(store, READONLY_ACTOR, { surface: "claude-code" })).toContain(handoffId);
      // Same answer `handoff-load` gives: the envelope is not served on another surface.
      expect(listIds(store, READONLY_ACTOR, { surface: "codex" })).not.toContain(handoffId);
    });

    it("hides it from an unrelated non-privileged actor and from an actor with no member mapping", async () => {
      const store = storeWithEditorActor();
      const opened = await runHandoff(store, "handoff-open", {
        targetActor: TARGET_ACTOR,
        targetSurface: "claude-code",
        task: "owner to owner agent"
      }) as { handoff: { id: string } };

      for (const surface of ["cli", "claude-code"]) {
        expect(listIds(store, EDITOR_ACTOR, { surface })).not.toContain(opened.handoff.id);
        expect(listIds(store, READONLY_ACTOR, { surface })).not.toContain(opened.handoff.id);
        expect(listIds(store, "agent_not_in_workspace", { surface })).not.toContain(opened.handoff.id);
      }
    });

    it("lists a surface-addressed handoff with no target actor to any actor on that surface", async () => {
      const store = storeWithEditorActor();
      const opened = await runHandoff(store, "handoff-open", {
        targetSurface: "claude-code",
        task: "surface inbox"
      }) as { handoff: { id: string } };

      expect(listIds(store, EDITOR_ACTOR, { surface: "claude-code" })).toContain(opened.handoff.id);
      expect(listIds(store, EDITOR_ACTOR, { surface: "cli" })).not.toContain(opened.handoff.id);
    });

    it("does not let a disabled admin seat keep oversight", async () => {
      const { store, handoffId } = await storeWithMemberToMemberHandoff();
      const dataset = store.snapshot();
      dataset.members = dataset.members.map((member) => member.userId === "user_admin_fixture"
        ? { ...member, status: "disabled" as const }
        : member);

      expect(listIds(new InMemoryHubStore(dataset), ADMIN_ACTOR)).not.toContain(handoffId);
    });
  });

  // G145: --content is documented as carrying a handoff PACKAGE. It used to be comma-split
  // straight into `blockers`, so a JSON package was shredded into one blocker per comma and its
  // receiptIds/fileRefs came back empty for anyone following the documented form.
  describe("handoff-open --content package parsing", () => {
    type Opened = {
      handoff: {
        receiptIds: string[];
        memoryIds: string[];
        fileRefs: string[];
        pendingApprovalIds: string[];
        skillIds: string[];
        blockers: string[];
      };
    };

    async function open(store: InMemoryHubStore, flags: Record<string, unknown>): Promise<Opened["handoff"]> {
      return ((await runHandoff(store, "handoff-open", { task: "package parsing", ...flags })) as Opened).handoff;
    }

    it("maps a JSON package onto the envelope fields instead of shredding it into blockers", async () => {
      const handoff = await open(storeWithEditorActor(), {
        content: JSON.stringify({
          receiptIds: ["receipt_one", "receipt_two"],
          memoryIds: ["memory_surfaces"],
          fileRefs: ["apps/cli/src/handlers/handoffs.ts", "packages/core/src/handoff.ts"],
          pendingApprovalIds: ["approval_one"],
          skillIds: ["skill_one"],
          blockers: ["waiting on review"]
        })
      });

      expect(handoff.receiptIds).toEqual(["receipt_one", "receipt_two"]);
      expect(handoff.memoryIds).toEqual(["memory_surfaces"]);
      expect(handoff.fileRefs).toEqual(["apps/cli/src/handlers/handoffs.ts", "packages/core/src/handoff.ts"]);
      expect(handoff.pendingApprovalIds).toEqual(["approval_one"]);
      expect(handoff.skillIds).toEqual(["skill_one"]);
      expect(handoff.blockers).toEqual(["waiting on review"]);
    });

    it("unions package refs with the explicit flags, flag entries first and duplicates collapsed", async () => {
      const handoff = await open(storeWithEditorActor(), {
        sourceReceipt: "receipt_flag,receipt_shared",
        fileRef: "flag/path.ts",
        blockers: "flag blocker",
        content: JSON.stringify({
          receiptIds: ["receipt_shared", "receipt_package"],
          fileRefs: ["package/path.ts"],
          blockers: ["package blocker"]
        })
      });

      expect(handoff.receiptIds).toEqual(["receipt_flag", "receipt_shared", "receipt_package"]);
      expect(handoff.fileRefs).toEqual(["flag/path.ts", "package/path.ts"]);
      expect(handoff.blockers).toEqual(["flag blocker", "package blocker"]);
    });

    it("keeps the legacy CSV-into-blockers meaning for plain-text --content", async () => {
      const handoff = await open(storeWithEditorActor(), { content: "blocked-by:none, waiting on CI" });

      expect(handoff.blockers).toEqual(["blocked-by:none", "waiting on CI"]);
      expect(handoff.receiptIds).toEqual([]);
      expect(handoff.fileRefs).toEqual([]);
    });

    it("accepts a comma-separated string inside a package field", async () => {
      const handoff = await open(storeWithEditorActor(), {
        content: JSON.stringify({ fileRefs: "a.ts, b.ts", blockers: "" })
      });

      expect(handoff.fileRefs).toEqual(["a.ts", "b.ts"]);
      expect(handoff.blockers).toEqual([]);
    });

    it("ignores non-object JSON content and treats it as plain text", async () => {
      const handoff = await open(storeWithEditorActor(), { content: JSON.stringify(["one", "two"]) });

      expect(handoff.receiptIds).toEqual([]);
      expect(handoff.blockers.length).toBeGreaterThan(0);
    });

    it("opens cleanly with no content at all", async () => {
      const handoff = await open(storeWithEditorActor(), {});

      expect(handoff.blockers).toEqual([]);
      expect(handoff.receiptIds).toEqual([]);
      expect(handoff.fileRefs).toEqual([]);
    });
  });
});

describe("share flag membership", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // The MCP twins declare toAudience and permission as enums; the CLI cast any string.
  it("accepts the --toAudience shown in the promote-resource help example", () => {
    const example = commandHelpDetails["promote-resource"]?.examples?.[0] ?? "";
    const toAudience = /--toAudience (\S+)/.exec(example)?.[1];
    expect(toAudience).toBeDefined();
    const store = storeWithEditorActor();
    const result = runSharing(store, "promote-resource", {
      resourceKind: "memory",
      resourceId: MEMORY_ID,
      toAudience
    }) as { promotion: { toAudience: string } };
    expect(result.promotion.toAudience).toBe(toAudience);
  });

  it("refuses an unknown promote-resource --toAudience without a receipt or promotion", () => {
    const store = storeWithEditorActor();
    const before = structuredClone(store.snapshot());
    expect(() => runSharing(store, "promote-resource", {
      resourceKind: "memory",
      resourceId: MEMORY_ID,
      toAudience: "everyone"
    }, EDITOR_ACTOR)).toThrow('Unknown audience "everyone". Expected one of: seat-private, seat-crew, project-shared, workspace-shared');
    const after = store.snapshot();
    expect(after.receipts).toEqual(before.receipts);
    expect(after.resourcePromotions).toEqual(before.resourcePromotions);
  });

  it("refuses an unknown grant-share --permission without persisting a grant", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const store = storeWithEditorActor();
    const before = structuredClone(store.snapshot());
    expect(() => runSharing(store, "grant-share", {
      resourceKind: "memory",
      resourceId: MEMORY_ID,
      granteeWorkspace: "ws_partner",
      permission: "owner"
    })).toThrow('Unknown permission "owner". Expected one of: read, use, write, raw-io');
    const after = store.snapshot();
    expect(after.resourceShareGrants).toEqual(before.resourceShareGrants);
    expect(after.receipts).toEqual(before.receipts);
  });
});
