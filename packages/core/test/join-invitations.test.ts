import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterEach, describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import {
  generateAgentToken,
  generateClaimCode,
  hashClaimCode,
  hashSecret,
  previewClaimCode,
  previewToken
} from "../src/agent-enrollment.js";
import {
  generateJoinInvitationCode,
  hashJoinInvitationCode,
  JoinInvitationError
} from "../src/join-invitations.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import { SupabaseHubStore } from "../src/supabase-store.js";

const NOW = "2026-07-16T10:00:00.000Z";
const OWNER_ACTOR = "agent_codex";
const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";

const cleanup: Array<() => void> = [];

function hasDisposableSupabaseEnv(): boolean {
  const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return false;
  return url.includes("127.0.0.1")
    || url.includes("localhost")
    || process.env.SERAI_ALLOW_SHARED_SUPABASE_SMOKE === "1";
}

const describeSupabase = hasDisposableSupabaseEnv() ? describe : describe.skip;

function liveClient(): SupabaseClient {
  const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Supabase integration test env disappeared.");
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

async function expectOk(label: string, result: PromiseLike<{ error: { message: string } | null }>): Promise<void> {
  const { error } = await result;
  if (error) throw new Error(`${label}: ${error.message}`);
}

function rpcRow(data: unknown): Record<string, unknown> {
  const value = Array.isArray(data) ? data[0] : data;
  if (!value || typeof value !== "object") throw new Error("RPC returned no row");
  return value as Record<string, unknown>;
}

afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()?.();
});

async function expectExactlyOneConsume(
  left: { consumeJoinInvitation: InMemoryHubStore["consumeJoinInvitation"] },
  right: { consumeJoinInvitation: InMemoryHubStore["consumeJoinInvitation"] },
  code: string
): Promise<void> {
  const results = await Promise.allSettled([
    left.consumeJoinInvitation({ code, claimedByActorId: "agent_claude_code", now: NOW }),
    right.consumeJoinInvitation({ code, claimedByActorId: "agent_hermes", now: NOW })
  ]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  const rejected = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
  expect(rejected?.reason).toBeInstanceOf(JoinInvitationError);
  expect((rejected?.reason as JoinInvitationError).code).toBe("invitation_claimed");
  expect((rejected?.reason as Error).message).toBe("This join invitation has already been claimed.");
}

describe("JoinInvitation core contract", () => {
  it("mints an explicitly-scoped, hashed bearer code and never stores plaintext", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const invitation = await store.mintJoinInvitation({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      seatRole: "operator",
      surface: "codex",
      actorId: OWNER_ACTOR,
      now: NOW,
      ttlMinutes: 30
    });

    expect(invitation).toMatchObject({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      seatRole: "operator",
      surface: "codex",
      status: "pending",
      expiresAt: "2026-07-16T10:30:00.000Z"
    });
    expect(invitation.code).toMatch(/^SERAI-JOIN-(?:[23456789A-HJKMNP-TV-Z]{4}-){6}[23456789A-HJKMNP-TV-Z]{2}$/);
    expect(store.snapshot().joinInvitations[0]).toMatchObject({
      codeHash: hashJoinInvitationCode(invitation.code),
      codePreview: `…${invitation.code.replaceAll("-", "").slice(-4)}`
    });
    expect(JSON.stringify(store.snapshot())).not.toContain(invitation.code);

    await expect(store.mintJoinInvitation({
      workspaceId: "",
      actorId: OWNER_ACTOR
    })).rejects.toMatchObject({ code: "invitation_invalid_scope" });
    await expect(store.mintJoinInvitation({
      workspaceId: WORKSPACE_ID,
      actorId: "agent_reader"
    })).rejects.toMatchObject({ code: "invitation_forbidden" });
  });

  it("returns typed expired, revoked, and claimed lifecycle errors", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const expired = await store.mintJoinInvitation({
      workspaceId: WORKSPACE_ID,
      actorId: OWNER_ACTOR,
      now: NOW,
      ttlMinutes: 1
    });
    await expect(store.consumeJoinInvitation({
      code: expired.code,
      claimedByActorId: "agent_hermes",
      now: "2026-07-16T10:01:00.000Z"
    })).rejects.toMatchObject({ code: "invitation_expired", message: "This join invitation has expired." });

    const revoked = await store.mintJoinInvitation({ workspaceId: WORKSPACE_ID, actorId: OWNER_ACTOR, now: NOW });
    await store.revokeJoinInvitation({
      invitationId: revoked.id,
      workspaceId: WORKSPACE_ID,
      actorId: OWNER_ACTOR,
      now: NOW
    });
    await expect(store.consumeJoinInvitation({ code: revoked.code, claimedByActorId: "agent_hermes", now: NOW }))
      .rejects.toMatchObject({ code: "invitation_revoked", message: "This join invitation has been revoked." });

    const claimed = await store.mintJoinInvitation({ workspaceId: WORKSPACE_ID, actorId: OWNER_ACTOR, now: NOW });
    await store.consumeJoinInvitation({ code: claimed.code, claimedByActorId: "agent_hermes", now: NOW });
    await expect(store.consumeJoinInvitation({ code: claimed.code, claimedByActorId: "agent_claude_code", now: NOW }))
      .rejects.toMatchObject({ code: "invitation_claimed", message: "This join invitation has already been claimed." });
  });

  it("atomically activates an existing pending email seat while consuming", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset, { clone: false });
    const invitation = await store.mintJoinInvitation({
      workspaceId: WORKSPACE_ID,
      actorId: OWNER_ACTOR,
      seatRole: "operator",
      inviteEmail: "New.Agent@example.com",
      now: NOW
    });
    const pendingId = dataset.joinInvitations[0]?.pendingMemberId;
    expect(dataset.members.find((member) => member.id === pendingId)).toMatchObject({
      inviteEmail: "new.agent@example.com",
      status: "invited",
      role: "operator"
    });

    await store.consumeJoinInvitation({
      code: invitation.code,
      claimedByActorId: "agent_hermes",
      claimantUserId: "user_new_agent",
      claimantEmail: "new.agent@example.com",
      now: NOW
    });
    expect(dataset.members.find((member) => member.id === pendingId)).toMatchObject({
      userId: "user_new_agent",
      status: "active"
    });
  });
});

describe("JoinInvitation consume atomicity", () => {
  it("allows exactly one concurrent in-memory consume", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const invitation = await store.mintJoinInvitation({ workspaceId: WORKSPACE_ID, actorId: OWNER_ACTOR, now: NOW });
    await expectExactlyOneConsume(store, store, invitation.code);
  });

  it("allows exactly one concurrent JSONL consume across store instances", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-join-jsonl-"));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const path = join(directory, "hub.jsonl");
    const left = new JsonlHubStore(createDemoDataset(), path);
    const right = new JsonlHubStore(createDemoDataset(), path);
    const invitation = await left.mintJoinInvitation({ workspaceId: WORKSPACE_ID, actorId: OWNER_ACTOR, now: NOW });
    await expectExactlyOneConsume(left, right, invitation.code);
  });

  it("allows exactly one concurrent SQLite consume across store instances", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-join-sqlite-"));
    const path = join(directory, "hub.sqlite");
    const left = new SqliteHubStore(createDemoDataset(), path);
    const right = new SqliteHubStore(createDemoDataset(), path);
    cleanup.push(() => {
      left.close();
      right.close();
      rmSync(directory, { recursive: true, force: true });
    });
    const invitation = await left.mintJoinInvitation({ workspaceId: WORKSPACE_ID, actorId: OWNER_ACTOR, now: NOW });
    await expectExactlyOneConsume(left, right, invitation.code);
  });

  it("allows exactly one concurrent Supabase consume through the row-lock RPC", async () => {
    const code = generateJoinInvitationCode();
    let claimed = false;
    const rpc = async (name: string, args: Record<string, unknown>) => {
      expect(name).toBe("consume_join_invitation");
      expect(args.p_code_hash).toBe(hashJoinInvitationCode(code));
      if (claimed) return { data: [{ outcome: "already_claimed" }], error: null };
      claimed = true;
      return {
        data: [{
          outcome: "claimed",
          invitation: {
            id: "inv_supabase",
            workspace_id: WORKSPACE_ID,
            project_id: PROJECT_ID,
            seat_role: "viewer",
            status: "claimed",
            expires_at: "2026-07-17T10:00:00.000Z",
            created_by_actor_id: OWNER_ACTOR,
            claimed_by_actor_id: args.p_claimed_by_actor_id,
            claimed_at: NOW,
            code_hash: args.p_code_hash,
            code_preview: "…TEST",
            created_at: NOW
          }
        }],
        error: null
      };
    };
    const client = { rpc } as unknown as SupabaseClient;
    const options = {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    };
    const left = new SupabaseHubStore(createDemoDataset(), options);
    const right = new SupabaseHubStore(createDemoDataset(), options);
    await expectExactlyOneConsume(left, right, code);
  });
});

describeSupabase("invitee-owned invitation claim live-Postgres security invariants", () => {
  it("binds ownership to the verified claimant and preserves the P0 workspace boundary on both paths", async () => {
    const client = liveClient();
    const suffix = randomUUID().slice(0, 8);
    const userIds: string[] = [];
    const workspaceIds: string[] = [];
    const provisionalWorkspaceIds: string[] = [];

    const createUser = async (label: string, confirmed = true): Promise<{ id: string; email: string }> => {
      const email = `join-${label}-${suffix}@example.test`;
      const { data, error } = await client.auth.admin.createUser({
        email,
        password: "FAKE_TEST_PASSWORD_1234567890!",
        email_confirm: confirmed,
        user_metadata: { test: "invitee-owned-join" }
      });
      if (error || !data.user?.id) throw new Error(`create auth user ${label}: ${error?.message ?? "missing id"}`);
      userIds.push(data.user.id);
      return { id: data.user.id, email };
    };

    const createWorkspace = async (ownerId: string, label: string) => {
      const workspaceId = randomUUID();
      const projectId = randomUUID();
      await expectOk(`insert ${label} workspace`, client.from("workspaces").insert({
        id: workspaceId,
        owner_id: ownerId,
        slug: `join-${label}-${suffix}`,
        name: `Join ${label} ${suffix}`
      }));
      workspaceIds.push(workspaceId);
      await expectOk(`insert ${label} project`, client.from("projects").insert({
        id: projectId,
        workspace_id: workspaceId,
        owner_id: ownerId,
        slug: "default",
        name: "Default Project"
      }));
      return { workspaceId, projectId };
    };

    const createActor = async (ownerId: string, workspaceId: string, projectId: string, label: string) => {
      const actorId = randomUUID();
      await expectOk(`insert ${label} actor`, client.from("agent_identities").insert({
        id: actorId,
        workspace_id: workspaceId,
        project_id: projectId,
        owner_id: ownerId,
        scope: "project",
        surface: "codex",
        label: `join-${label}-${suffix}`,
        runtime_family: "coding-agent",
        connection_mode: "cli",
        display_name: `Join ${label}`,
        metadata: { test: "invitee-owned-join" }
      }));
      return actorId;
    };

    const enroll = async (label: string) => {
      const token = generateAgentToken();
      const claimCode = generateClaimCode();
      const result = await client.rpc("enroll_agent", {
        p_surface: "codex",
        p_label: `join-${label}-${suffix}`,
        p_display_name: `Join ${label}`,
        p_runtime_family: "coding-agent",
        p_connection_mode: "cli",
        p_token_hash: hashSecret(token),
        p_token_preview: previewToken(token),
        p_claim_code_hash: hashClaimCode(claimCode),
        p_claim_code_preview: previewClaimCode(claimCode),
        p_claim_ttl_minutes: 60,
        p_metadata: { test: "invitee-owned-join" }
      });
      if (result.error) throw new Error(`enroll ${label}: ${result.error.message}`);
      const row = rpcRow(result.data);
      provisionalWorkspaceIds.push(String(row.provisional_workspace_id));
      return { claimCode, agentId: String(row.agent_id) };
    };

    const mint = async (input: {
      actorId: string;
      workspaceId: string;
      projectId: string;
      inviteEmail?: string;
      label: string;
    }) => {
      const code = generateJoinInvitationCode();
      const result = await client.rpc("mint_join_invitation", {
        p_workspace_id: input.workspaceId,
        p_project_id: input.projectId,
        p_seat_role: "operator",
        p_position_id: null,
        p_surface: "codex",
        p_created_by_actor_id: input.actorId,
        p_code_hash: hashJoinInvitationCode(code),
        p_code_preview: `…${input.label}`.slice(-12),
        p_ttl_minutes: 60,
        p_invite_email: input.inviteEmail ?? null
      });
      if (result.error) throw new Error(`mint ${input.label}: ${result.error.message}`);
      const row = rpcRow(result.data);
      expect(row.outcome).toBe("minted");
      const invitation = row.invitation as { id: string };
      return { code, id: invitation.id };
    };

    try {
      const inviter = await createUser("inviter");
      const invitee = await createUser("invitee");
      const mismatch = await createUser("mismatch");
      const unverified = await createUser("unverified", false);
      const foreignOwner = await createUser("foreign-owner");
      const target = await createWorkspace(inviter.id, "target");
      const foreign = await createWorkspace(foreignOwner.id, "foreign");
      const inviterActor = await createActor(inviter.id, target.workspaceId, target.projectId, "inviter");

      // (a) No caller-selected owner exists: a different verified user is
      // rejected, while the matching claimant becomes both enrollment.claimed_by
      // and agent_identities.owner_id.
      const ownedEnrollment = await enroll("owned");
      const ownedInvitation = await mint({
        actorId: inviterActor,
        workspaceId: target.workspaceId,
        projectId: target.projectId,
        inviteEmail: invitee.email,
        label: "owned"
      });
      const wrongOwnerAttempt = await client.rpc("claim_agent_with_invitation_as_invitee", {
        p_agent_claim_code_hash: hashClaimCode(ownedEnrollment.claimCode),
        p_invitation_code_hash: hashJoinInvitationCode(ownedInvitation.code),
        p_claimant_user_id: mismatch.id,
        p_claimant_email: invitee.email
      });
      if (wrongOwnerAttempt.error) throw new Error(`wrong-owner RPC: ${wrongOwnerAttempt.error.message}`);
      expect(rpcRow(wrongOwnerAttempt.data).outcome).toBe("email_mismatch");

      const ownedClaim = await client.rpc("claim_agent_with_invitation_as_invitee", {
        p_agent_claim_code_hash: hashClaimCode(ownedEnrollment.claimCode),
        p_invitation_code_hash: hashJoinInvitationCode(ownedInvitation.code),
        p_claimant_user_id: invitee.id,
        p_claimant_email: invitee.email.toUpperCase()
      });
      if (ownedClaim.error) throw new Error(`invitee claim RPC: ${ownedClaim.error.message}`);
      expect(rpcRow(ownedClaim.data).outcome).toBe("claimed");
      const ownedActor = await client.from("agent_identities")
        .select("owner_id, workspace_id")
        .eq("id", ownedEnrollment.agentId)
        .single();
      if (ownedActor.error) throw new Error(`owned actor lookup: ${ownedActor.error.message}`);
      expect(ownedActor.data).toEqual({ owner_id: invitee.id, workspace_id: target.workspaceId });

      // (b) Both an unverified matching auth user and a verified mismatched user
      // are rejected without burning the enrollment or invitation.
      const unverifiedEnrollment = await enroll("unverified");
      const unverifiedInvitation = await mint({
        actorId: inviterActor,
        workspaceId: target.workspaceId,
        projectId: target.projectId,
        inviteEmail: unverified.email,
        label: "unverified"
      });
      const unverifiedClaim = await client.rpc("claim_agent_with_invitation_as_invitee", {
        p_agent_claim_code_hash: hashClaimCode(unverifiedEnrollment.claimCode),
        p_invitation_code_hash: hashJoinInvitationCode(unverifiedInvitation.code),
        p_claimant_user_id: unverified.id,
        p_claimant_email: unverified.email
      });
      if (unverifiedClaim.error) throw new Error(`unverified RPC: ${unverifiedClaim.error.message}`);
      expect(rpcRow(unverifiedClaim.data).outcome).toBe("email_mismatch");

      const mismatchedClaim = await client.rpc("claim_agent_with_invitation_as_invitee", {
        p_agent_claim_code_hash: hashClaimCode(unverifiedEnrollment.claimCode),
        p_invitation_code_hash: hashJoinInvitationCode(unverifiedInvitation.code),
        p_claimant_user_id: mismatch.id,
        p_claimant_email: mismatch.email
      });
      if (mismatchedClaim.error) throw new Error(`mismatched RPC: ${mismatchedClaim.error.message}`);
      expect(rpcRow(mismatchedClaim.data).outcome).toBe("email_mismatch");

      // (c) The unchanged inviter-owned bearer function still refuses a
      // browserless attempt against an email-bound invitation.
      const browserlessEnrollment = await enroll("browserless");
      const browserlessInvitation = await mint({
        actorId: inviterActor,
        workspaceId: target.workspaceId,
        projectId: target.projectId,
        inviteEmail: invitee.email,
        label: "browserless"
      });
      const browserless = await client.rpc("claim_agent_with_invitation", {
        p_agent_claim_code_hash: hashClaimCode(browserlessEnrollment.claimCode),
        p_invitation_code_hash: hashJoinInvitationCode(browserlessInvitation.code),
        p_claimant_user_id: null,
        p_claimant_email: null
      });
      if (browserless.error) throw new Error(`browserless bearer RPC: ${browserless.error.message}`);
      expect(rpcRow(browserless.data).outcome).toBe("email_mismatch");

      // (d) Adversarially point invitations at a foreign-workspace membership.
      // Both the new invitee path and the old bearer path must leave it intact;
      // this is the 20260716150000 co-tenancy regression backstop.
      const foreignMemberId = randomUUID();
      await expectOk("insert foreign member", client.from("workspace_members").insert({
        id: foreignMemberId,
        workspace_id: foreign.workspaceId,
        user_id: mismatch.id,
        role: "viewer",
        status: "active",
        invited_by: foreignOwner.id
      }));

      const foreignInviteeEnrollment = await enroll("foreign-invitee");
      const foreignInviteeInvitation = await mint({
        actorId: inviterActor,
        workspaceId: target.workspaceId,
        projectId: target.projectId,
        inviteEmail: invitee.email,
        label: "foreign-i"
      });
      await expectOk("poison invitee pending member", client.from("join_invitations")
        .update({ pending_member_id: foreignMemberId, seat_role: "owner" })
        .eq("id", foreignInviteeInvitation.id));
      const foreignInviteeClaim = await client.rpc("claim_agent_with_invitation_as_invitee", {
        p_agent_claim_code_hash: hashClaimCode(foreignInviteeEnrollment.claimCode),
        p_invitation_code_hash: hashJoinInvitationCode(foreignInviteeInvitation.code),
        p_claimant_user_id: invitee.id,
        p_claimant_email: invitee.email
      });
      if (foreignInviteeClaim.error) throw new Error(`foreign invitee RPC: ${foreignInviteeClaim.error.message}`);
      expect(rpcRow(foreignInviteeClaim.data).outcome).toBe("claimed");

      const foreignBearerEnrollment = await enroll("foreign-bearer");
      const foreignBearerInvitation = await mint({
        actorId: inviterActor,
        workspaceId: target.workspaceId,
        projectId: target.projectId,
        label: "foreign-b"
      });
      await expectOk("poison bearer pending member", client.from("join_invitations")
        .update({ pending_member_id: foreignMemberId, seat_role: "owner" })
        .eq("id", foreignBearerInvitation.id));
      const foreignBearerClaim = await client.rpc("claim_agent_with_invitation", {
        p_agent_claim_code_hash: hashClaimCode(foreignBearerEnrollment.claimCode),
        p_invitation_code_hash: hashJoinInvitationCode(foreignBearerInvitation.code),
        p_claimant_user_id: invitee.id,
        p_claimant_email: invitee.email
      });
      if (foreignBearerClaim.error) throw new Error(`foreign bearer RPC: ${foreignBearerClaim.error.message}`);
      expect(rpcRow(foreignBearerClaim.data).outcome).toBe("claimed");

      const foreignMember = await client.from("workspace_members")
        .select("workspace_id, user_id, role, status")
        .eq("id", foreignMemberId)
        .single();
      if (foreignMember.error) throw new Error(`foreign member lookup: ${foreignMember.error.message}`);
      expect(foreignMember.data).toEqual({
        workspace_id: foreign.workspaceId,
        user_id: mismatch.id,
        role: "viewer",
        status: "active"
      });
    } finally {
      for (const workspaceId of [...new Set([...provisionalWorkspaceIds, ...workspaceIds])]) {
        await client.from("workspaces").delete().eq("id", workspaceId);
      }
      for (const userId of userIds) await client.auth.admin.deleteUser(userId);
    }
  }, 90_000);
});

describe("JoinInvitation migration contract", () => {
  it("pins tenant RLS, service-role-only RPCs, row locking, and atomic agent claim", () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
    const sql = readFileSync(
      resolve(repoRoot, "supabase/migrations/20260716140000_join_invitations.sql"),
      "utf8"
    ).toLowerCase();
    expect(sql).toContain("create table if not exists public.join_invitations");
    expect(sql).toContain("alter table public.join_invitations enable row level security");
    expect(sql).toContain("for update");
    expect(sql).toContain("create or replace function public.claim_agent_with_invitation");
    expect(sql).toContain("from public.claim_agent(");
    expect(sql).toContain("from public.consume_join_invitation(");
    expect(sql).toContain("revoke execute on function public.consume_join_invitation");
    expect(sql).toContain("from public, anon, authenticated");
    expect(sql).toContain("to service_role");
  });
});
