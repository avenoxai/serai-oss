import { describe, expect, it } from "vitest";

// Functional handler tests for the delegation bridge MCP tools (ADR
// delegation-bridge.v1): pull each deferred handler out of the toolLoader and
// invoke it against the demo runtime store — the same wiring `hub_load_tools`
// materializes for a live MCP client. Demo mode must be set BEFORE the
// server-context import constructs the runtime store.
process.env.SERAI_RUNTIME_MODE = "demo";
process.env.SERAI_STORE_PATH = "";
process.env.SUPABASE_URL = "";
process.env.NEXT_PUBLIC_SUPABASE_URL = "";
process.env.SUPABASE_SERVICE_ROLE_KEY = "";
process.env.SERAI_HUB_TOKEN_SECRET = "";
process.env.SUPABASE_JWT_SECRET = "";

const { toolLoader, getRuntimeStore } = await import("../src/server-context.js");
const runtimeStore = getRuntimeStore();
const { registerWorkflowsTools } = await import("../src/tools/workflows.js");
registerWorkflowsTools();

const DIALOGUE_TOOLS = [
  "hub_ask_delegation_question",
  "hub_check_delegation_answer",
  "hub_answer_delegation_question",
  "hub_advise_delegation",
  "hub_acknowledge_delegation_guidance",
  "hub_note_delegation_progress",
  "hub_list_delegation_messages",
  "hub_build_delegation_brief"
] as const;

async function invoke(name: (typeof DIALOGUE_TOOLS)[number], input: Record<string, unknown>): Promise<any> {
  const entry = toolLoader.getEntry(name);
  expect(entry, `tool ${name} is not registered with the loader`).toBeDefined();
  const response = await entry!.handler(input);
  return JSON.parse(response.content[0].text);
}

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" };

async function invokeApproved(name: (typeof DIALOGUE_TOOLS)[number], input: Record<string, unknown>, reason: string): Promise<any> {
  const gated = await invoke(name, input);
  expect(gated.decision, JSON.stringify({ name, reason: gated.reason })).toBe("needs_approval");
  expect(gated.approval?.id).toBeDefined();
  runtimeStore.decideApproval({
    ...SCOPE,
    actorId: typeof input.actorId === "string" ? input.actorId : "agent_codex",
    approvalId: gated.approval.id,
    decision: "approved",
    decidedBy: "user_avenox",
    reason,
    ownerOverride: true
  });
  const executed = await invoke(name, { ...input, approvalId: gated.approval.id });
  expect(executed.decision, JSON.stringify({ name, reason: executed.reason })).toBe("executed");
  return executed;
}

async function invokeApprovedFailure(
  name: (typeof DIALOGUE_TOOLS)[number],
  input: Record<string, unknown>,
  reason: string,
  failure: RegExp
): Promise<any> {
  const gated = await invoke(name, input);
  expect(gated.decision, JSON.stringify({ name, reason: gated.reason })).toBe("needs_approval");
  expect(gated.approval?.id).toBeDefined();
  runtimeStore.decideApproval({
    ...SCOPE,
    actorId: typeof input.actorId === "string" ? input.actorId : "agent_codex",
    approvalId: gated.approval.id,
    decision: "approved",
    decidedBy: "user_avenox",
    reason,
    ownerOverride: true
  });
  const executed = await invoke(name, { ...input, approvalId: gated.approval.id });
  expect(executed.decision).toBe("failed");
  expect(executed.reason).toMatch(failure);
  return executed;
}

// Each call mints a DISTINCT task. delegateTask auto-derives an idempotency key from the content,
// so a fixed-content delegate() would dedup every test onto ONE shared task — and once any test
// checks that task in (hub_note_delegation_progress fires the waiting_agent→running gate), a later
// test re-delegating the same content gets the now-`running` task back, which drops out of the
// default `waiting_agent` inbox. A unique idempotencyKey per call keeps each test isolated.
let delegateSeq = 0;
function delegate(instructions = "MCP dialogue probe", now?: string): { taskId: string; runId: string } {
  delegateSeq += 1;
  const result = runtimeStore.delegateTask({
    ...SCOPE,
    actorId: "agent_claude_code",
    surface: "claude-code",
    instructions,
    assignedActorId: "agent_codex",
    assignedSurface: "codex",
    laneClaims: ["apps/mcp-server/**"],
    idempotencyKey: `mcp-dialogue-probe-${delegateSeq}`,
    now
  });
  return { taskId: result.task.id, runId: result.run.id };
}

describe("delegation bridge MCP tools", () => {
  it("shows the caller's empty fan-out declaration without leaking another actor's hidden run", async () => {
    const ownGroup = "mcp-empty-own-fanout";
    const privateGroup = "mcp-empty-private-fanout";
    for (const [actorId, fanOutGroupId] of [["agent_codex", ownGroup], ["agent_claude_code", privateGroup]] as const) {
      runtimeStore.startRun({ ...SCOPE, actorId, surface: "codex", title: fanOutGroupId,
        safeSummary: { fanOutGroupId, joinPolicy: "all", fanOutJoinPolicies: { [fanOutGroupId]: "all" } } });
    }
    const entry = toolLoader.getEntry("hub_fleet_lane_status")!;
    const text = (await entry.handler({ ...SCOPE, actorId: "agent_codex" })).content[0].text;
    const result = JSON.parse(text);
    expect(result.groups).toEqual(expect.arrayContaining([expect.objectContaining({ fanOutGroupId: ownGroup, laneCount: 0, status: "live" })]));
    expect(text).not.toContain(privateGroup);
    for (const outsider of [{ actorId: "agent_that_does_not_exist" }, {}]) {
      const outsiderText = (await entry.handler({ ...SCOPE, ...outsider })).content[0].text;
      expect(outsiderText).not.toContain(privateGroup);
      expect(outsiderText).not.toContain(ownGroup);
    }
  });

  it("registers all 8 dialogue tools as deferred members of the workflows domain", () => {
    const names = toolLoader.domainNames("workflows");
    for (const tool of DIALOGUE_TOOLS) {
      expect(names, `${tool} missing from the workflows domain`).toContain(tool);
    }
  });

  it("describes the solo-operator ownerOverride behavior the core actually enforces", () => {
    const entry = toolLoader.getEntry("hub_answer_delegation_question");
    expect(entry?.description).toContain("same-owner answer requires ownerOverride");
    expect(entry?.description).toContain("Shared actor identity in a solo-operator fleet");
    expect(entry?.description).not.toContain("can never ownerOverride");
  });

  it("ask → check → answer round-trips through the handlers", async () => {
    const { taskId } = delegate();

    const asked = await invokeApproved("hub_ask_delegation_question", {
      ...SCOPE,
      actorId: "agent_codex",
      surface: "codex",
      taskId,
      question: "feature flag or hard cut?",
      options: ["flag", "hard-cut"],
      proposedDefault: "flag",
      blocking: true,
      ttlMinutes: 30
    }, "approve delegation question ask");
    expect(asked.message.kind).toBe("question");
    expect(asked.message.status).toBe("pending");
    expect(asked.message.blocking).toBe(true);
    expect(asked.receipt.toolName).toBe("hub_invoke_tool");
    expect(asked.runEvent.eventType).toBe("DelegationQuestionAsked");

    const checked = await invoke("hub_check_delegation_answer", { ...SCOPE, actorId: "agent_codex", messageId: asked.message.id });
    expect(checked.message.status).toBe("pending");

    // Same-owner answer (both demo agents belong to user_avenox): SoD throws…
    await invokeApprovedFailure(
      "hub_answer_delegation_question",
      {
        ...SCOPE,
        actorId: "agent_claude_code",
        surface: "claude-code",
        messageId: asked.message.id,
        answer: "flag"
      },
      "approve expected SoD failure",
      /Separation of duties/
    );

    // …and ownerOverride records the solo-owner escape hatch.
    const answered = await invokeApproved("hub_answer_delegation_question", {
      ...SCOPE,
      actorId: "agent_claude_code",
      surface: "claude-code",
      messageId: asked.message.id,
      answer: "flag — ship dark first",
      ownerOverride: true
    }, "approve delegation answer");
    expect(answered.message.status).toBe("answered");
    expect(answered.separationOfDuties.overridden).toBe(true);

    const settled = await invoke("hub_check_delegation_answer", { ...SCOPE, actorId: "agent_codex", messageId: asked.message.id });
    expect(settled.message.status).toBe("answered");
    expect(settled.message.answer).toBe("flag — ship dark first");
  });

  it("advise → list → acknowledge routes the guidance lifecycle", async () => {
    const { taskId } = delegate();

    const advised = await invokeApproved("hub_advise_delegation", {
      ...SCOPE,
      actorId: "agent_claude_code",
      surface: "claude-code",
      taskId,
      guidance: "Stay inside the MCP package."
    }, "approve delegation guidance");
    expect(advised.message.kind).toBe("guidance");
    expect(advised.receipt.toolName).toBe("hub_invoke_tool");

    const listed = await invoke("hub_list_delegation_messages", { ...SCOPE, actorId: "agent_claude_code", taskId, kind: "guidance" });
    expect(listed.messages.map((message: { id: string }) => message.id)).toContain(advised.message.id);

    // Only the assigned delegate may acknowledge.
    await invokeApprovedFailure(
      "hub_acknowledge_delegation_guidance",
      {
        ...SCOPE,
        actorId: "agent_claude_code",
        surface: "claude-code",
        messageId: advised.message.id
      },
      "approve expected guidance ack failure",
      /assigned to agent_codex/
    );

    const acked = await invokeApproved("hub_acknowledge_delegation_guidance", {
      ...SCOPE,
      actorId: "agent_codex",
      surface: "codex",
      messageId: advised.message.id,
      note: "ack — scoping to apps/mcp-server"
    }, "approve delegation guidance ack");
    expect(acked.message.status).toBe("acknowledged");
    expect(acked.message.metadata?.ackNote).toBe("ack — scoping to apps/mcp-server");
  });

  it("note posts a run event only and brief renders the protocol text", async () => {
    const { taskId, runId } = delegate();

    const messagesBefore = runtimeStore.snapshot().delegationMessages.length;
    const noted = await invokeApproved("hub_note_delegation_progress", {
      ...SCOPE,
      actorId: "agent_codex",
      surface: "codex",
      taskId,
      note: "halfway through the port"
    }, "approve delegation progress note");
    expect(noted.runEvent.eventType).toBe("DelegationProgressNoted");
    expect(noted.runEvent.runId).toBe(runId);
    expect(runtimeStore.snapshot().delegationMessages).toHaveLength(messagesBefore);

    const brief = await invoke("hub_build_delegation_brief", { ...SCOPE, actorId: "agent_claude_code", taskId, defaultTtlMinutes: 10 });
    expect(brief.taskId).toBe(taskId);
    expect(brief.brief).toContain(`hub task ask --taskId ${taskId}`);
    expect(brief.brief).toContain("--ttlMinutes 10");
    expect(brief.brief).toContain("apps/mcp-server/**");

    await expect(invoke("hub_build_delegation_brief", { ...SCOPE, actorId: "agent_claude_code", taskId: "task_missing" }))
      .rejects.toThrow(/Workflow task task_missing not found in scope/);
  });

  describe("delegation read authorization (T1-8)", () => {
    // agent_readonly is owned by user_reader (a viewer member): same workspace, but
    // neither the task creator, the assigned delegate, nor an owner/admin seat.
    const STRANGER = "agent_readonly";

    it("denies a same-workspace stranger the task, brief, and answer reads", async () => {
      const { taskId } = delegate();
      const asked = await invokeApproved("hub_ask_delegation_question", {
        ...SCOPE,
        actorId: "agent_codex",
        surface: "codex",
        taskId,
        question: "private dialogue?",
        proposedDefault: "yes"
      }, "approve private delegation question");

      await expect(
        invoke("hub_check_delegation_answer", { ...SCOPE, actorId: STRANGER, messageId: asked.message.id })
      ).rejects.toThrow(/may not read delegation state/);
      await expect(
        invoke("hub_build_delegation_brief", { ...SCOPE, actorId: STRANGER, taskId })
      ).rejects.toThrow(/may not read delegation state/);
    });

    it("silently filters a stranger's delegation message list instead of leaking dialogue", async () => {
      const { taskId } = delegate();
      await invokeApproved("hub_advise_delegation", {
        ...SCOPE,
        actorId: "agent_claude_code",
        surface: "claude-code",
        taskId,
        guidance: "participants only"
      }, "approve participant guidance");

      const listed = await invoke("hub_list_delegation_messages", { ...SCOPE, actorId: STRANGER, taskId });
      expect(listed.messages).toEqual([]);

      const participant = await invoke("hub_list_delegation_messages", { ...SCOPE, actorId: "agent_codex", taskId });
      expect(participant.messages.length).toBeGreaterThan(0);
    });

    it("scopes the task inbox to the caller and gates cross-actor inbox reads on owner/admin", async () => {
      delegate();
      const tasksEntry = toolLoader.getEntry("hub_list_workflow_tasks");
      expect(tasksEntry).toBeDefined();

      // Default inbox = the authenticated actor; no assignedActorId needed.
      const own = JSON.parse((await tasksEntry!.handler({ ...SCOPE, actorId: "agent_codex" })).content[0].text);
      expect(own.tasks.every((task: { assignedActorId?: string }) => task.assignedActorId === "agent_codex")).toBe(true);

      // A viewer-owned seat cannot read another actor's inbox…
      await expect(
        tasksEntry!.handler({ ...SCOPE, actorId: STRANGER, assignedActorId: "agent_codex" })
      ).rejects.toThrow(/may not list another actor's task inbox/);

      // …but an owner-owned seat can (explicit owner/admin inspection).
      const inspected = JSON.parse(
        (await tasksEntry!.handler({ ...SCOPE, actorId: "agent_claude_code", assignedActorId: "agent_codex" })).content[0].text
      );
      expect(inspected.tasks.length).toBeGreaterThan(0);
    });

    it("filters the schedule list's task rows by the same readership as the task reads", async () => {
      const { taskId } = delegate();
      const entry = toolLoader.getEntry("hub_list_workflow_schedules");
      expect(entry).toBeDefined();
      const listedTaskIds = async (actorId: string) => {
        const body = JSON.parse((await entry!.handler({ ...SCOPE, actorId, limit: 1000 })).content[0].text) as {
          tasks: Array<{ id: string }>;
        };
        return body.tasks.map((task) => task.id);
      };

      expect(await listedTaskIds(STRANGER)).not.toContain(taskId);
      expect(await listedTaskIds("agent_codex")).toContain(taskId);
      expect(await listedTaskIds("agent_claude_code")).toContain(taskId);
    });

    it("gives a caller outside the readership no row, no content and no count of the task", async () => {
      const marker = "readership-probe-7f3a-private-instructions";
      const { taskId } = delegate(marker);
      const entry = toolLoader.getEntry("hub_list_workflow_schedules");
      expect(entry).toBeDefined();
      const list = async (input: Record<string, unknown>) => {
        const text = (await entry!.handler({ ...SCOPE, limit: 100_000, ...input })).content[0].text as string;
        return { text, body: JSON.parse(text) as { tasks: Array<{ id: string; actorId: string; assignedActorId?: string }> } & Record<string, unknown> };
      };

      const owner = await list({ actorId: "agent_claude_code" });
      expect(owner.text).toContain(marker);
      const ownerIds = new Set(owner.body.tasks.map((task) => task.id));

      const outsiders: Array<{ actorId?: string }> = [{ actorId: STRANGER }, { actorId: "agent_that_does_not_exist" }, {}];
      for (const outsider of outsiders) {
        const listed = await list(outsider);
        const label = JSON.stringify(outsider);
        // Nothing of the row: not its id, not its text, in any field of the payload.
        expect(listed.text, label).not.toContain(taskId);
        expect(listed.text, label).not.toContain(marker);
        // No total, matched or omitted counter that would differ by one for the hidden row.
        expect(Object.keys(listed.body).sort(), label).toEqual(["schedules", "tasks"]);
        // The filter only removes: every row left is one the unfiltered owner view also has, and
        // each is the caller's own by the creator/delegate rule.
        for (const task of listed.body.tasks) {
          expect(ownerIds.has(task.id), label).toBe(true);
          expect([task.actorId, task.assignedActorId], label).toContain(STRANGER);
        }
        // An unknown or unidentified caller is nobody's creator or delegate: it gets no task at all.
        if (outsider.actorId !== STRANGER) expect(listed.body.tasks, label).toEqual([]);
        // The schedules half of the response is not narrowed by this filter.
        expect(listed.body.schedules, label).toEqual(owner.body.schedules);
      }

      // A page limit is applied after the filter, so a hidden row cannot shorten the caller's page.
      const strangerAll = (await list({ actorId: STRANGER })).body.tasks.length;
      const strangerPage = (await list({ actorId: STRANGER, limit: 1 })).body.tasks.length;
      expect(strangerPage).toBe(Math.min(1, strangerAll));
    });

    it("never carries a schedule's run claim token in the schedule list, whoever asks", async () => {
      const now = "2026-05-25T09:00:00.000Z";
      const claim = "claim-probe-9d42-listing-must-not-carry-this";
      const { planWorkflowScheduleRun } = await import("@serai/core");
      const schedule = runtimeStore.createWorkflowSchedule({
        ...SCOPE, actorId: "agent_codex", surface: "codex", name: "MCP claimed listing probe",
        targetKind: "tool", targetToolName: "hub.get_context", paramValues: { branch: "main" }, toolInput: { query: "probe" },
        intervalMinutes: 60, nextRunAt: now, now
      }).schedule;
      // A due run takes its claim by writing the planned row; until the run is materialized the row
      // holds a live token.
      const plan = planWorkflowScheduleRun(runtimeStore.snapshot(), {
        ...SCOPE, actorId: "agent_codex", surface: "codex", scheduleId: schedule.id, now
      }, claim);
      if (plan.kind !== "claim") throw new Error(`expected a claim plan, got ${plan.kind}`);
      runtimeStore.appendWorkflowSchedule(plan.claimedSchedule);
      try {
        expect(runtimeStore.snapshot().workflowSchedules.find((item) => item.id === schedule.id)?.claimToken).toBe(claim);
        const entry = toolLoader.getEntry("hub_list_workflow_schedules");
        expect(entry).toBeDefined();

        const callers: Array<Record<string, unknown>> = [
          { actorId: "agent_codex" },
          { actorId: "agent_claude_code" },
          { actorId: STRANGER },
          { actorId: "agent_that_does_not_exist" },
          {},
          { actorId: "agent_codex", status: "active" }
        ];
        for (const caller of callers) {
          const label = JSON.stringify(caller);
          const text = (await entry!.handler({ ...SCOPE, limit: 100_000, ...caller })).content[0].text as string;
          const body = JSON.parse(text) as { schedules: Array<Record<string, unknown>> };
          const listed = body.schedules.find((item) => item.id === schedule.id);
          expect(listed, label).toBeDefined();
          for (const row of body.schedules) expect(Object.keys(row), label).not.toContain("claimToken");
          expect(text, label).not.toContain(claim);
          // The rest of the claim state and the two payload fields read as before.
          expect(listed, label).toMatchObject({
            claimedByActorId: "agent_codex",
            claimLeaseExpiresAt: "2026-05-25T09:15:00.000Z",
            claimDueAt: now,
            paramValues: { branch: "main" },
            toolInput: { query: "probe" }
          });
        }
        // Reading the list does not release or rewrite the stored claim.
        expect(runtimeStore.snapshot().workflowSchedules.find((item) => item.id === schedule.id)?.claimToken).toBe(claim);
      } finally {
        // The runtime store is shared by this file: retire the probe row and its claim.
        const { claimToken: _claimToken, claimLeaseExpiresAt: _lease, claimedByActorId: _holder, claimDueAt: _due, ...rest } = plan.claimedSchedule;
        runtimeStore.appendWorkflowSchedule({ ...rest, status: "archived" });
      }
    });

    it("treats a negative schedule-list limit as an empty page, never a tail slice", async () => {
      delegate("negative-limit-first");
      delegate("negative-limit-second");
      const entry = toolLoader.getEntry("hub_list_workflow_schedules");
      expect(entry).toBeDefined();
      const taskCount = async (limit: number) =>
        (JSON.parse((await entry!.handler({ ...SCOPE, actorId: "agent_claude_code", limit })).content[0].text) as { tasks: unknown[] })
          .tasks.length;

      expect(await taskCount(1000)).toBeGreaterThanOrEqual(2);
      expect(await taskCount(-1)).toBe(0);
      expect(await taskCount(-1000)).toBe(0);
      expect(await taskCount(1)).toBe(1);
    });

    it("floors a fractional schedule-list limit and answers zero with an empty page on both halves", async () => {
      delegate("fractional-limit-first");
      delegate("fractional-limit-second");
      const entry = toolLoader.getEntry("hub_list_workflow_schedules");
      expect(entry).toBeDefined();
      const page = async (limit?: number) =>
        JSON.parse((await entry!.handler({ ...SCOPE, actorId: "agent_claude_code", ...(limit === undefined ? {} : { limit }) })).content[0].text) as {
          tasks: unknown[];
          schedules: unknown[];
        };

      expect((await page(1.9)).tasks).toHaveLength(1);
      expect((await page(0.5)).tasks).toHaveLength(0);
      expect((await page(0)).tasks).toHaveLength(0);
      // The schedules half was already clamped by the store; both halves now answer a negative alike.
      expect(await page(-3)).toEqual({ schedules: [], tasks: [] });
      // An omitted limit keeps the declared default page of 20.
      expect((await page()).tasks.length).toBeGreaterThanOrEqual(2);
      expect((await page()).tasks.length).toBeLessThanOrEqual(20);
    });

    // G161: the tool returned full WorkflowTask rows (description, safeInput, safeResult,
    // metadata) with no server-side narrowing, so a busy inbox got host-truncated.
    describe("compact projection and server-side filters (G161)", () => {
      async function listTasks(input: Record<string, unknown>): Promise<any> {
        const entry = toolLoader.getEntry("hub_list_workflow_tasks");
        expect(entry).toBeDefined();
        return JSON.parse((await entry!.handler({ ...SCOPE, actorId: "agent_codex", ...input })).content[0].text);
      }

      it("returns a compact projection by default and the full row behind full:true", async () => {
        const { taskId } = delegate();

        const compact = await listTasks({});
        expect(compact.projection).toBe("compact");
        const compactRow = compact.tasks.find((task: { id: string }) => task.id === taskId);
        expect(compactRow).toBeDefined();
        expect(Object.keys(compactRow).sort()).toEqual(
          ["assignedActorId", "id", "kind", "recovery", "runId", "status", "title", "updatedAt"]
        );
        expect(compactRow.recovery).toMatchObject({ taskStatus: "waiting_agent", lease: { state: "unclaimed", owned: false, recoveryAction: "claim", claimAtomicity: "process-local" } });
        expect(compactRow).not.toHaveProperty("safeInput");
        expect(compactRow).not.toHaveProperty("safeResult");
        expect(compactRow).not.toHaveProperty("description");
        expect(compactRow).not.toHaveProperty("metadata");

        const full = await listTasks({ full: true });
        const fullRow = full.tasks.find((task: { id: string }) => task.id === taskId);
        expect(full.projection).toBe("full");
        expect(fullRow).toHaveProperty("safeInput");
        expect(fullRow.sourceReceiptIds).toBeDefined();
      });

      it("narrows by text against title and description", async () => {
        const { taskId } = delegate();
        const titled = (await listTasks({ full: true })).tasks.find((task: { id: string }) => task.id === taskId);

        // The needle lives in the description, not the title — the filter must span both,
        // otherwise it cannot find a task by what the lane was actually asked to do.
        expect(titled.title.toLowerCase()).not.toContain("dialogue probe");
        expect(titled.description.toLowerCase()).toContain("dialogue probe");
        const hit = await listTasks({ text: "dialogue probe" });
        expect(hit.tasks.map((task: { id: string }) => task.id)).toContain(taskId);

        // And a title-side needle still matches.
        const byTitle = await listTasks({ text: "delegated task" });
        expect(byTitle.tasks.map((task: { id: string }) => task.id)).toContain(taskId);

        const miss = await listTasks({ text: "no-such-needle-zzz" });
        expect(miss.tasks).toEqual([]);
        expect(miss.matched).toBe(0);
      });

      it("narrows by source (task kind)", async () => {
        const { taskId } = delegate();

        const delegated = await listTasks({ source: ["delegation"] });
        expect(delegated.tasks.map((task: { id: string }) => task.id)).toContain(taskId);
        expect(delegated.tasks.every((task: { kind: string }) => task.kind === "delegation")).toBe(true);

        const scheduled = await listTasks({ source: ["scheduled-run"] });
        expect(scheduled.tasks.map((task: { id: string }) => task.id)).not.toContain(taskId);
      });

      it("narrows by updatedSince and rejects a malformed timestamp", async () => {
        const { taskId } = delegate();

        const recent = await listTasks({ updatedSince: "2000-01-01T00:00:00.000Z" });
        expect(recent.tasks.map((task: { id: string }) => task.id)).toContain(taskId);

        const future = await listTasks({ updatedSince: "2999-01-01T00:00:00.000Z" });
        expect(future.tasks).toEqual([]);

        const entry = toolLoader.getEntry("hub_list_workflow_tasks");
        await expect(entry!.handler({ ...SCOPE, actorId: "agent_codex", updatedSince: "yesterday" }))
          .rejects.toThrow(/updatedSince must be an ISO-8601 timestamp/);
      });

      it.each([
        ["a month name", "Dec 2099"],
        ["a date without a time", "2026-10-01"],
        ["a time without a zone", "2026-10-01T00:00:00"],
        ["a space for the T", "2026-10-01 00:00:00Z"],
        ["an impossible calendar date", "2026-02-30T00:00:00Z"],
        ["an empty value", ""]
      ])("refuses updatedSince given as %s, with the value named", async (_label, updatedSince) => {
        delegate();
        const entry = toolLoader.getEntry("hub_list_workflow_tasks");
        const quoted = JSON.stringify(updatedSince).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        await expect(entry!.handler({ ...SCOPE, actorId: "agent_codex", updatedSince })).rejects.toThrow(
          new RegExp(`^hub_list_workflow_tasks updatedSince must be an ISO-8601 timestamp with a zone; got ${quoted}\\.$`)
        );
      });

      it.each([
        ["Z", "2000-01-01T00:00:00Z", "2999-01-01T00:00:00Z"],
        ["a fraction and Z", "2000-01-01T00:00:00.000Z", "2999-01-01T00:00:00.000Z"],
        ["an offset", "2000-01-01T03:00:00+03:00", "2999-01-01T00:00:00-05:00"]
      ])("accepts updatedSince written with %s", async (_label, past, future) => {
        const { taskId } = delegate();
        // The suite shares one store, so ask for a page wide enough to hold every earlier test's task.
        const since = await listTasks({ updatedSince: past, limit: 1000 });
        expect(since.tasks.map((task: { id: string }) => task.id)).toContain(taskId);
        expect(since.omitted).toBe(0);
        const none = await listTasks({ updatedSince: future, limit: 1000 });
        expect(none.tasks).toEqual([]);
        expect(none.matched).toBe(0);
      });

      it("applies the limit AFTER filtering and reports what it omitted", async () => {
        delegate();
        delegate();

        const page = await listTasks({ limit: 1 });
        expect(page.tasks).toHaveLength(1);
        expect(page.matched).toBeGreaterThan(1);
        expect(page.omitted).toBe(page.matched - 1);
      });

      it("finds a late match after more than 50 earlier nonmatches and reports honest counts", async () => {
        for (let index = 0; index < 55; index += 1) {
          delegate(`early unrelated inbox row ${index}`, `2026-01-01T00:00:${String(index).padStart(2, "0")}.000Z`);
        }
        const late = delegate("late authoritative filter needle", "2026-01-02T00:00:00.000Z");

        const page = await listTasks({ text: "late authoritative filter needle", limit: 1 });
        expect(page.tasks.map((task: { id: string }) => task.id)).toEqual([late.taskId]);
        expect(page.matched).toBe(1);
        expect(page.omitted).toBe(0);
      });
    });
  });
});

describe("scoped question pack surface contract (CLI/MCP parity)", () => {
  it("carries every original message ID and honest coverage after participant filtering", async () => {
    const { taskId } = delegate("Question pack surface fixture");
    runtimeStore.snapshot().workflowTasks.find((task) => task.id === taskId)!.version = 1;
    const decisionRoot = { ...SCOPE, kind: "workflow-task", id: taskId, version: 1 };
    const ids: string[] = [];
    for (const key of ["pack_a", "pack_b"]) {
      const asked = await invokeApproved("hub_ask_delegation_question", { ...SCOPE, actorId: "agent_codex", surface: "codex",
        taskId, question: "Choose channel", options: ["stable", "beta"], proposedDefault: "stable", metadata: { decisionRoot }, idempotencyKey: `${taskId}:${key}` }, "approve scoped pack question");
      ids.push(asked.message.id);
    }
    ids.sort();
    const listed = await invoke("hub_list_delegation_messages", { ...SCOPE, actorId: "agent_codex", taskId });
    expect(listed.messages.map((message: any) => message.id).sort()).toEqual(ids);
    expect(listed.questionPacks).toMatchObject([{ messageIds: ids, unresolvedMessageIds: ids, coverage: { messages: "unknown", dependencies: "unknown" } }]);
    const stranger = await invoke("hub_list_delegation_messages", { ...SCOPE, actorId: "agent_readonly", taskId });
    expect(stranger.questionPacks).toEqual([]);
    const fleetEntry = toolLoader.getEntry("hub_fleet_lane_status")!;
    const fleet = JSON.parse((await fleetEntry.handler({ ...SCOPE, actorId: "agent_codex", taskId })).content[0].text);
    const group = fleet.groups.find((group: any) => group.lanes.some((lane: any) => lane.taskId === taskId));
    expect(group.questionPacks[0].messageIds).toEqual(ids);
  });
  it("validates roots inside the governed ask path before writing", async () => {
    const { taskId } = delegate("Invalid root fixture");
    await invokeApprovedFailure("hub_ask_delegation_question", { ...SCOPE, actorId: "agent_codex", surface: "codex", taskId,
      question: "Choose channel", metadata: { decisionRoot: { ...SCOPE, kind: "workflow-task", id: "invisible", version: 1 } } },
      "exercise root validation", /decisionRoot/);
    expect(runtimeStore.snapshot().delegationMessages.filter((message) => message.taskId === taskId)).toEqual([]);
  });
});

// N1-FU1: the workflow tools that write a task's safeInput / safeResult name the strings the
// stored-envelope size cap cut, as one top-level `truncation` field on the executed result.
describe("stored envelope truncation report on workflow MCP tools (N1-FU1)", () => {
  const CAP = 800;
  const CONTENT_MARKER = "QZX-CUT-CONTENT";
  const longText = (length: number) => CONTENT_MARKER.repeat(Math.ceil(length / CONTENT_MARKER.length)).slice(0, length);
  let seq = 0;
  const uniqueKey = (label: string) => `n1-fu1-mcp-${label}-${++seq}`;

  type WorkflowTool = "hub_delegate_task" | "hub_delegate_batch" | "hub_complete_workflow_task";

  async function invokeRaw(name: WorkflowTool, input: Record<string, unknown>): Promise<{ text: string; payload: any }> {
    const entry = toolLoader.getEntry(name);
    expect(entry, `tool ${name} is not registered with the loader`).toBeDefined();
    const response = await entry!.handler(input);
    return { text: response.content[0].text, payload: JSON.parse(response.content[0].text) };
  }

  // Runs the tool to an executed decision, approving the gate when the demo policy asks for one.
  async function execute(name: WorkflowTool, input: Record<string, unknown>): Promise<{ text: string; payload: any; gated?: any }> {
    const first = await invokeRaw(name, input);
    if (first.payload.decision !== "needs_approval") {
      expect(first.payload.decision, JSON.stringify({ name, reason: first.payload.reason })).toBe("executed");
      return first;
    }
    runtimeStore.decideApproval({
      ...SCOPE,
      actorId: String(input.actorId),
      approvalId: first.payload.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "approve truncation report probe",
      ownerOverride: true
    });
    const executed = await invokeRaw(name, { ...input, approvalId: first.payload.approval.id });
    expect(executed.payload.decision, JSON.stringify({ name, reason: executed.payload.reason })).toBe("executed");
    return { ...executed, gated: first.payload };
  }

  const delegateInput = (extra: Record<string, unknown>) => ({
    ...SCOPE,
    actorId: "agent_claude_code",
    surface: "claude-code",
    instructions: "Summarize the attached report.",
    assignedActorId: "agent_codex",
    assignedSurface: "codex",
    ...extra
  });

  it("hub_delegate_batch carries a declared verification contract through the governed native handler", async () => {
    const { payload } = await execute("hub_delegate_batch", {
      ...SCOPE, actorId: "agent_claude_code", surface: "claude-code", idempotencyKey: uniqueKey("verified-all"),
      joinPolicy: "all", requireFleetVerification: true, items: [{ instructions: "Verified MCP group" }]
    });
    expect(payload.parentRun.safeSummary).toMatchObject({
      fanOutJoinPolicies: { [payload.fanOutGroupId]: "all" },
      fanOutVerificationRequired: { [payload.fanOutGroupId]: true }
    });
    const receipt = runtimeStore.snapshot().receipts.find((row) => row.toolName === "hub_delegate_batch" && row.metadata?.fanOutGroupId === payload.fanOutGroupId);
    expect(receipt?.metadata?.requireFleetVerification).toBe(true);
  });

  it("hub_delegate_task names the cut context path and lengths, never the content", async () => {
    const { payload } = await execute("hub_delegate_task", delegateInput({
      idempotencyKey: uniqueKey("delegate"),
      context: { report: longText(4_000), ticket: "short" }
    }));

    expect(payload.truncation).toEqual({
      safeInput: [{ path: "context.report", originalLength: 4_000, keptLength: CAP }]
    });
    expect(JSON.stringify(payload.truncation)).not.toContain(CONTENT_MARKER);
    // The delegate copy is whole; only the stored safe copy was cut.
    expect(payload.delegation.instructions).toBe("Summarize the attached report.");
  });

  // N1-FU1c: the governed layer answers a same-key repeat with its replay envelope (`replayed: true`,
  // an output hash, no task). The tool finds the task that key created in the snapshot it already
  // holds and repeats the report; the envelope itself is otherwise unchanged.
  it("an idempotent MCP replay repeats the truncation report of the first call", async () => {
    const input = delegateInput({ idempotencyKey: uniqueKey("replay"), context: { report: longText(4_000) } });
    const first = await execute("hub_delegate_task", input);
    const replay = await execute("hub_delegate_task", input);

    expect(first.payload.truncation).toEqual({ safeInput: [{ path: "context.report", originalLength: 4_000, keptLength: CAP }] });
    expect(replay.payload.replayed).toBe(true);
    expect(replay.payload.task).toBeUndefined();
    expect(replay.payload.truncation).toEqual(first.payload.truncation);
    expect(JSON.stringify(replay.payload.truncation)).not.toContain(CONTENT_MARKER);
    expect(Object.keys(replay.payload).sort()).toEqual([
      "decision", "enrichment", "inputHash", "inspection", "outputHash", "reason", "receipt", "receiptId", "replayed", "truncation"
    ]);
    expect(runtimeStore.snapshot().workflowTasks.filter((task) => task.id === first.payload.task.id)).toHaveLength(1);
  });

  it("an under-cap replay returns the bare replay envelope", async () => {
    const input = delegateInput({ idempotencyKey: uniqueKey("replay-clean"), context: { report: longText(CAP) } });
    await execute("hub_delegate_task", input);
    const replay = await execute("hub_delegate_task", input);

    expect(replay.payload.replayed).toBe(true);
    expect(replay.text).not.toContain('"truncation"');
    expect(Object.keys(replay.payload).sort()).toEqual([
      "decision", "enrichment", "inputHash", "inspection", "outputHash", "reason", "receipt", "receiptId", "replayed"
    ]);
  });

  it("a replayed hub_delegate_batch repeats the per-child report", async () => {
    const item = (context: Record<string, unknown>) => ({
      instructions: "Replayed batch lane.",
      assignedActorId: "agent_codex",
      assignedSurface: "codex",
      context
    });
    const input = {
      ...SCOPE,
      actorId: "agent_claude_code",
      surface: "claude-code",
      idempotencyKey: uniqueKey("batch-replay"),
      items: [item({ report: longText(4_000), lane: 0 }), item({ report: "short", lane: 1 }), item({ notes: longText(1_000), lane: 2 })]
    };
    const first = await execute("hub_delegate_batch", input);
    const replay = await execute("hub_delegate_batch", input);

    expect(first.payload.truncation.items.map((entry: any) => entry.index)).toEqual([0, 2]);
    expect(replay.payload.replayed).toBe(true);
    expect(replay.payload.items).toBeUndefined();
    expect(replay.payload.truncation).toEqual(first.payload.truncation);
    expect(JSON.stringify(replay.payload.truncation)).not.toContain(CONTENT_MARKER);
  });

  it("a replayed hub_complete_workflow_task repeats the result report", async () => {
    const delegated = await execute("hub_delegate_task", delegateInput({ idempotencyKey: uniqueKey("complete-replay-task") }));
    const input = {
      ...SCOPE,
      actorId: "agent_codex",
      taskId: delegated.payload.task.id,
      idempotencyKey: uniqueKey("complete-replay"),
      safeResult: { summary: longText(1_500) }
    };
    const first = await execute("hub_complete_workflow_task", input);
    const replay = await execute("hub_complete_workflow_task", input);

    expect(first.payload.truncation).toEqual({ safeResult: [{ path: "summary", originalLength: 1_500, keptLength: CAP }] });
    expect(replay.payload.replayed).toBe(true);
    expect(replay.payload.task).toBeUndefined();
    expect(replay.payload.truncation).toEqual(first.payload.truncation);
    expect(JSON.stringify(replay.payload.truncation)).not.toContain(CONTENT_MARKER);
  });

  // A caller key reused after its task ended names two tasks (generations). The replay then says
  // nothing instead of guessing which one the replayed receipt wrote.
  it("a replay whose key names more than one task carries no report", async () => {
    const key = uniqueKey("replay-two-generations");
    const input = delegateInput({ idempotencyKey: key, context: { report: longText(4_000) } });
    const first = await execute("hub_delegate_task", input);
    runtimeStore.cancelWorkflowTask({ ...SCOPE, actorId: "agent_claude_code", taskId: first.payload.task.id, reason: "free the key" });
    const second = runtimeStore.delegateTask({
      ...SCOPE,
      actorId: "agent_claude_code",
      surface: "claude-code",
      instructions: "Summarize the attached report.",
      assignedActorId: "agent_codex",
      assignedSurface: "codex",
      idempotencyKey: key,
      context: { report: "short" }
    });
    expect(second.task.id).not.toBe(first.payload.task.id);

    const replay = await execute("hub_delegate_task", input);

    expect(replay.payload.replayed).toBe(true);
    expect("truncation" in replay.payload).toBe(false);
  });

  it("hub_delegate_task adds no key, and rewrites nothing, when no string is over the cap", async () => {
    const { text, payload } = await execute("hub_delegate_task", delegateInput({
      idempotencyKey: uniqueKey("under-cap"),
      context: { report: longText(CAP) }
    }));

    expect("truncation" in payload).toBe(false);
    expect(payload.task.safeInput).not.toHaveProperty("truncatedFields");
    // The base shape: the governed delegate result, nothing else.
    expect(Object.keys(payload).sort()).toEqual([
      "decision", "delegation", "enrichment", "inputHash", "inspection", "reason", "receipt", "receiptId", "run", "task"
    ]);
    expect(text).not.toContain('"truncation"');
  });

  it("a needs_approval result carries no report: nothing was written yet", async () => {
    const result = await execute("hub_delegate_task", delegateInput({
      idempotencyKey: uniqueKey("gated"),
      requiresApproval: true,
      context: { report: longText(4_000) }
    }));

    if (result.gated) expect("truncation" in result.gated).toBe(false);
    expect(result.payload.truncation).toEqual({ safeInput: [{ path: "context.report", originalLength: 4_000, keptLength: CAP }] });
  });

  it("hub_delegate_batch aggregates the cut fields per child index", async () => {
    const item = (context: Record<string, unknown>) => ({
      instructions: "Batch lane.",
      assignedActorId: "agent_codex",
      assignedSurface: "codex",
      context
    });
    const { payload } = await execute("hub_delegate_batch", {
      ...SCOPE,
      actorId: "agent_claude_code",
      surface: "claude-code",
      idempotencyKey: uniqueKey("batch"),
      items: [
        item({ report: longText(4_000), lane: 0 }),
        item({ report: "short", lane: 1 }),
        item({ notes: longText(1_000), lane: 2 })
      ]
    });

    expect(payload.items).toHaveLength(3);
    expect(payload.truncation).toEqual({
      items: [
        { index: 0, taskId: payload.items[0].task.id, safeInput: [{ path: "context.report", originalLength: 4_000, keptLength: CAP }] },
        { index: 2, taskId: payload.items[2].task.id, safeInput: [{ path: "context.notes", originalLength: 1_000, keptLength: CAP }] }
      ]
    });
    expect(JSON.stringify(payload.truncation)).not.toContain(CONTENT_MARKER);
  });

  it("hub_complete_workflow_task names the cut result path and is not fooled by a caller marker", async () => {
    const delegated = await execute("hub_delegate_task", delegateInput({ idempotencyKey: uniqueKey("complete") }));
    expect("truncation" in delegated.payload).toBe(false);

    const { payload } = await execute("hub_complete_workflow_task", {
      ...SCOPE,
      actorId: "agent_codex",
      taskId: delegated.payload.task.id,
      safeResult: { summary: "done", findings: [{ detail: longText(3_000) }], truncatedFields: [] }
    });

    expect(payload.task.status).toBe("succeeded");
    expect(payload.truncation).toEqual({
      safeResult: [{ path: "findings[0].detail", originalLength: 3_000, keptLength: CAP }]
    });
    expect(JSON.stringify(payload.truncation)).not.toContain(CONTENT_MARKER);
  });

  it("hub_complete_workflow_task adds no key for an under-cap result or a forged marker", async () => {
    const delegated = await execute("hub_delegate_task", delegateInput({ idempotencyKey: uniqueKey("complete-clean") }));

    const { text, payload } = await execute("hub_complete_workflow_task", {
      ...SCOPE,
      actorId: "agent_codex",
      taskId: delegated.payload.task.id,
      safeResult: { summary: "done", truncatedFields: [{ path: "forged", originalLength: 9_000, keptLength: CAP }] }
    });

    expect(payload.task.status).toBe("succeeded");
    expect("truncation" in payload).toBe(false);
    expect(text).not.toContain('"truncation"');
  });
});
