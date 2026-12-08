import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createApprovalPlan,
  createDemoDataset,
  SKILL_BODY_ROLLBACK_TOOL,
  InMemoryHubStore,
  saveSkillBody,
  type ImportSurface
} from "@serai/core";
import { cliProblemFromPayload } from "../src/cli-problem.js";
import { handleSkillsCommand, type SkillsCommandInput } from "../src/handlers/skills.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const ORIGINAL = "---\nname: rollback fixture\ndescription: Original body.\n---\n\n# Original";
const REPAIRED = "---\nname: rollback fixture\ndescription: Repaired body.\n---\n\n# Repaired";

function command(
  store: InMemoryHubStore,
  flags: Record<string, unknown>,
  flushRuntimeStore: () => Promise<void> = async () => undefined,
  scope: { workspaceId: string; projectId?: string } = { workspaceId: WS, projectId: PROJECT }
): SkillsCommandInput {
  return {
    command: "skill:rollback",
    flags,
    runtimeStore: store,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId: ACTOR,
    argv: ["skill", "rollback", "--skillId", String(flags.skillId)],
    requireActorForCommand: (actorId) => actorId,
    assertImportSurface: (value) => value as ImportSurface,
    persistSkillForgeEvaluation: (result) => result,
    flushRuntimeStore
  };
}

async function storeWithRepair(): Promise<{ store: InMemoryHubStore; skillId: string }> {
  const store = new InMemoryHubStore(createDemoDataset());
  const first = await saveSkillBody({
    store, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex",
    slug: "rollback-fixture", body: ORIGINAL, triggerReason: "Original trigger.", now: new Date().toISOString()
  });
  vi.setSystemTime(new Date(Date.now() + 60_000));
  const second = await saveSkillBody({
    store, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex",
    slug: "rollback-fixture", body: REPAIRED, triggerReason: "Repair trigger.", now: new Date().toISOString()
  });
  expect(first.saved).toBe(true);
  expect(second.saved).toBe(true);
  return { store, skillId: second.skillId! };
}

describe("hub skill rollback", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-23T06:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("plans from recorded skill writes and exposes the approval-bound plan hash", async () => {
    const { store, skillId } = await storeWithRepair();
    const result = await handleSkillsCommand(command(store, { skillId })) as {
      planned: boolean; planHash: string; plan: { toolName: string; requiresApproval: boolean };
    };

    expect(result).toMatchObject({
      planned: true,
      plan: { toolName: "hub_rollback_skill_body", requiresApproval: true }
    });
    expect(result.planHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("requests a scoped, expiring approval bound to the exact plan and flushes it", async () => {
    const { store, skillId } = await storeWithRepair();
    let flushes = 0;
    const result = await handleSkillsCommand(command(store, {
      skillId, requestApproval: true, ttlMinutes: "15", reason: "Undo the reviewed repair."
    }, async () => { flushes += 1; })) as {
      planHash: string;
      approval: { workspaceId: string; projectId?: string; actorId: string; inputHash?: string; expiresAt?: string; status: string };
    };

    expect(result.approval).toMatchObject({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, inputHash: result.planHash, status: "pending"
    });
    expect(result.approval.expiresAt).toBe("2026-09-23T06:16:00.000Z");
    expect(flushes).toBe(1);
  });

  it("applies once with a requested-and-decided approval, refuses the replay, and refuses an expired request", async () => {
    const { store, skillId } = await storeWithRepair();
    const requested = await handleSkillsCommand(command(store, { skillId, requestApproval: true, ttlMinutes: "15" })) as {
      approval: { id: string };
    };
    store.decideApproval({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, approvalId: requested.approval.id,
      decision: "approved", decidedBy: "user_avenox", ownerOverride: true
    });
    const applied = await handleSkillsCommand(command(store, { skillId, apply: true, approvalId: requested.approval.id })) as {
      rolledBack: boolean;
    };
    expect(applied.rolledBack).toBe(true);

    // The rollback is itself a recorded write, so a fresh plan exists; the consumed approval still cannot authorize it.
    const replay = await handleSkillsCommand(command(store, { skillId, apply: true, approvalId: requested.approval.id })) as {
      rolledBack: boolean; error?: { code: string };
    };
    expect(replay.rolledBack).toBe(false);
    expect(replay.error?.code).toBe("approval_invalid");

    const second = await handleSkillsCommand(command(store, { skillId, requestApproval: true, ttlMinutes: "15" })) as {
      approval: { id: string };
    };
    store.decideApproval({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, approvalId: second.approval.id,
      decision: "approved", decidedBy: "user_avenox", ownerOverride: true
    });
    vi.setSystemTime(new Date(Date.now() + 16 * 60_000));
    const expired = await handleSkillsCommand(command(store, { skillId, apply: true, approvalId: second.approval.id })) as {
      rolledBack: boolean; error?: { code: string };
    };
    expect(expired.rolledBack).toBe(false);
    expect(expired.error?.code).toBe("approval_invalid");
  });

  it.each(["", "zero", "0", "-1", "Infinity"])("refuses malformed approval TTL %j without writing", async (ttlMinutes) => {
    const { store, skillId } = await storeWithRepair();
    const before = store.snapshot().approvals.length;
    await expect(handleSkillsCommand(command(store, { skillId, requestApproval: true, ttlMinutes })))
      .rejects.toThrow(/^skill rollback --ttlMinutes must be a positive finite number\.$/);
    expect(store.snapshot().approvals).toHaveLength(before);
  });

  it("refuses requesting and applying in one call before minting an approval", async () => {
    const { store, skillId } = await storeWithRepair();
    const before = store.snapshot().approvals.length;
    await expect(handleSkillsCommand(command(store, { skillId, requestApproval: true, apply: true })))
      .rejects.toThrow(/^skill rollback does not accept --requestApproval with --apply\.$/);
    expect(store.snapshot().approvals).toHaveLength(before);
  });

  it("refuses --apply without an approval and leaves the real skill row unchanged", async () => {
    const { store, skillId } = await storeWithRepair();
    const before = store.snapshot().skills.find((skill) => skill.id === skillId)?.draftContent;
    const result = await handleSkillsCommand(command(store, { skillId, apply: true })) as {
      rolledBack: boolean; error: { code: string };
    };

    expect(result).toMatchObject({ rolledBack: false, error: { code: "approval_invalid" } });
    expect(store.snapshot().skills.find((skill) => skill.id === skillId)?.draftContent).toBe(before);
  });

  it("applies the planned rollback behind a plan-bound approval, flushes, and refuses to reuse it", async () => {
    const { store, skillId } = await storeWithRepair();
    const planned = await handleSkillsCommand(command(store, { skillId })) as { planned: true; planHash: string };
    const approval = createApprovalPlan({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      toolName: SKILL_BODY_ROLLBACK_TOOL,
      reason: "Operator approved undoing the repair.",
      riskLevel: "write",
      inputHash: planned.planHash
    });
    approval.approval.status = "approved";
    const approvalId = store.appendApproval(approval.approval).id;
    let flushes = 0;
    const flush = async (): Promise<void> => {
      flushes += 1;
    };

    const applied = await handleSkillsCommand(command(store, { skillId, apply: true, approvalId }, flush)) as {
      rolledBack: boolean;
    };
    expect(applied.rolledBack).toBe(true);
    expect(flushes).toBe(1);
    expect(store.snapshot().skills.find((skill) => skill.id === skillId)?.draftContent).toBe(ORIGINAL);

    // One-shot: the consumed approval cannot drive a second rollback (the restore is now newest).
    const again = await handleSkillsCommand(command(store, { skillId, apply: true, approvalId }, flush)) as {
      rolledBack?: boolean;
    };
    expect(again.rolledBack).not.toBe(true);
    expect(flushes).toBe(1);
  });
});

/** An approved, one-shot approval minted the way an agent mints it: the plan is the bound input. */
function approveBoundTo(store: InMemoryHubStore, plan: unknown, ttlMinutes?: number): { id: string; inputHash?: string } {
  const requested = store.requestApproval({
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    toolName: SKILL_BODY_ROLLBACK_TOOL,
    reason: "Operator approved undoing the repair.",
    riskLevel: "write",
    input: plan,
    ...(ttlMinutes === undefined ? {} : { ttlMinutes })
  });
  const approval = store.snapshot().approvals.find((item) => item.id === requested.approval.id)!;
  approval.status = "approved";
  return approval;
}

function bodyOf(store: InMemoryHubStore, skillId: string): string | undefined {
  return store.snapshot().skills.find((skill) => skill.id === skillId)?.draftContent;
}

describe("hub skill rollback — authority, audit and exit status", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-23T06:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("binds an approval requested with the plan as its input to exactly the plan hash", async () => {
    const { store, skillId } = await storeWithRepair();
    const planned = await handleSkillsCommand(command(store, { skillId })) as { planHash: string; plan: unknown };
    expect(approveBoundTo(store, planned.plan).inputHash).toBe(planned.planHash);
  });

  it("refuses --now instead of letting the caller choose the clock that judges the approval and stamps the audit trail", async () => {
    const { store, skillId } = await storeWithRepair();
    const planned = await handleSkillsCommand(command(store, { skillId })) as { plan: unknown };
    const approvalId = approveBoundTo(store, planned.plan, 10).id;
    const backdated = "2020-01-01T00:00:00.000Z";
    let flushes = 0;
    const flush = async (): Promise<void> => {
      flushes += 1;
    };
    const consumption = (): unknown => {
      const approval = store.snapshot().approvals.find((item) => item.id === approvalId);
      return { consumedReceiptId: approval?.consumedReceiptId, consumedAt: approval?.consumedAt };
    };

    // A usable approval plus a caller-chosen clock: forwarded, it would backdate the consumption,
    // the restored revision and the executed receipt. Refused before anything is planned or written.
    await expect(handleSkillsCommand(command(store, { skillId, apply: true, approvalId, now: backdated }, flush)))
      .rejects.toThrow(/does not accept --now; approval expiry uses the authoritative current time/);
    await expect(handleSkillsCommand(command(store, { skillId, now: backdated })))
      .rejects.toThrow(/does not accept --now/);
    expect(bodyOf(store, skillId)).toBe(REPAIRED);
    expect(flushes).toBe(0);
    expect(consumption()).toEqual({ consumedReceiptId: undefined, consumedAt: undefined });

    // An hour later the ten-minute approval is expired on the real clock, and naming the request
    // time as --now must not get it past the validator either.
    const requestedAt = new Date().toISOString();
    vi.setSystemTime(new Date(Date.now() + 60 * 60_000));
    const receiptsBefore = store.snapshot().receipts.length;
    await expect(handleSkillsCommand(command(store, { skillId, apply: true, approvalId, now: requestedAt }, flush)))
      .rejects.toThrow(/does not accept --now/);
    const expired = await handleSkillsCommand(command(store, { skillId, apply: true, approvalId }, flush)) as {
      rolledBack: boolean; error: { code: string; message: string };
    };
    expect(expired).toMatchObject({ rolledBack: false, error: { code: "approval_invalid" } });
    expect(expired.error.message).not.toMatch(/could not be consumed/);
    // Refused by the validator: no attempt receipt was minted for a write that could never land.
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
    expect(bodyOf(store, skillId)).toBe(REPAIRED);
    expect(flushes).toBe(0);
    expect(consumption()).toEqual({ consumedReceiptId: undefined, consumedAt: undefined });
  });

  it.each([
    ["another workspace", { workspaceId: "ws_elsewhere", projectId: PROJECT }],
    ["another project", { workspaceId: WS, projectId: "proj_elsewhere" }]
  ])("cannot plan or apply a rollback of this skill from %s, even with its approved approval", async (_label, scope) => {
    const { store, skillId } = await storeWithRepair();
    const planned = await handleSkillsCommand(command(store, { skillId })) as { plan: unknown };
    const approvalId = approveBoundTo(store, planned.plan).id;
    const receiptsBefore = store.snapshot().receipts.length;

    for (const flags of [{ skillId }, { skillId, apply: true, approvalId }]) {
      let refusal: unknown;
      try {
        refusal = await handleSkillsCommand(command(store, flags, async () => undefined, scope));
      } catch (error) {
        // An unknown workspace or project is refused by scope resolution itself.
        refusal = { planned: false, error: { message: (error as Error).message } };
      }
      expect(refusal).toMatchObject({ planned: false });
      expect(cliProblemFromPayload(refusal) ?? (refusal as { error?: unknown }).error).toBeTruthy();
    }
    expect(bodyOf(store, skillId)).toBe(REPAIRED);
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
    expect(store.snapshot().approvals.find((item) => item.id === approvalId)?.consumedReceiptId).toBeUndefined();
  });

  it("writes the planned attempt receipt and the executed receipt, and consumes the approval with the attempt", async () => {
    const { store, skillId } = await storeWithRepair();
    const planned = await handleSkillsCommand(command(store, { skillId })) as { plan: unknown; planHash: string };
    const approvalId = approveBoundTo(store, planned.plan).id;

    const applied = await handleSkillsCommand(command(store, { skillId, apply: true, approvalId, reason: "bad repair" })) as {
      rolledBack: boolean;
    };
    expect(applied.rolledBack).toBe(true);

    const receipts = store.snapshot().receipts.filter(
      (receipt) => receipt.toolName === SKILL_BODY_ROLLBACK_TOOL && receipt.approvalId === approvalId
    );
    expect(receipts.map((receipt) => receipt.status)).toEqual(["planned", "executed"]);
    expect(receipts.every((receipt) => receipt.workspaceId === WS && receipt.actorId === ACTOR)).toBe(true);
    expect(receipts[1]!.metadata).toMatchObject({ planHash: planned.planHash, attemptReceiptId: receipts[0]!.id });
    expect(store.snapshot().approvals.find((item) => item.id === approvalId)?.consumedReceiptId).toBe(receipts[0]!.id);
  });

  it("returns every refusal as an error payload the dispatcher turns into a non-zero exit", async () => {
    const { store, skillId } = await storeWithRepair();
    const refusals = [
      await handleSkillsCommand(command(store, { skillId: "skill_does_not_exist" })),
      await handleSkillsCommand(command(store, { skillId, apply: true })),
      await handleSkillsCommand(command(store, { skillId, apply: true, approvalId: "approval_does_not_exist" }))
    ];
    expect(refusals.map((refusal) => cliProblemFromPayload(refusal)?.code)).toEqual([
      "unknown_skill",
      "approval_invalid",
      "approval_invalid"
    ]);
    expect(bodyOf(store, skillId)).toBe(REPAIRED);
  });
});
