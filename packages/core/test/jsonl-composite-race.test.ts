import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { JsonlHubStore } from "../src/store.js";

// The on-disk JSONL log is an append-only stream of { type, record?, ... } events. StoreEvent
// is a private type in the store module; the tests only need the discriminant + record shape.
type PersistedEvent = { type: string; record?: Record<string, unknown> };

// Finding T1-11: JSONL inherits its read-modify-write COMPOSITE mutators
// (answerDelegationQuestion, expireDelegationQuestionWithDefault, completeWorkflowTask,
// cancelWorkflowTask, joinFanout, acknowledgeDelegationGuidance) from InMemoryHubStore.
// Each composite starts with store.snapshot() — which in the in-memory base just returns
// this.dataset with NO catch-up from disk. The individual appendX() calls underneath do
// re-acquire the file lock and catch up, but the *pending/terminal-status decision* was
// already made against a stale snapshot. So two local processes over the same JSONL file can
// both read "pending", both pass the first-resolution-wins guard, and both persist a
// conflicting resolution (double-answer / double-complete / double-join).
//
// The fix overrides these composites in JsonlHubStore to wrap super.X() in this.mutate(...),
// which holds the lock and runs catchUpFromDisk() *before* the snapshot read — so the stale
// process observes the peer's resolution and the existing guard throws loudly.

const NOW = "2026-06-10T12:00:00.000Z";
const WS = "ws_demo";
const PROJECT = "proj_serai";
const SCOPE = { workspaceId: WS, projectId: PROJECT };
const ORCHESTRATOR = "agent_claude_code";
const DELEGATE = "agent_codex";
const CROSS_OWNER_ANSWERER = "agent_echo";

function withEchoActor(store: JsonlHubStore): void {
  // The orchestrator + delegate are both owned by user_avenox in the demo seats, so a
  // cross-owner answer needs agent_echo (user_ayse, editor) to clear separation-of-duties.
  store.snapshot().actors.push({
    id: CROSS_OWNER_ANSWERER,
    workspaceId: WS,
    projectId: PROJECT,
    ownerId: "user_ayse",
    surface: "cli",
    label: "Echo",
    runtimeFamily: "generic-agent",
    connectionMode: "cli",
    capabilities: ["context-read", "receipt-write"],
    displayName: "Echo"
  } as never);
}

function delegate(store: JsonlHubStore) {
  return store.delegateTask({
    ...SCOPE,
    actorId: ORCHESTRATOR,
    surface: "claude-code",
    instructions: "Port the retry helper into the new queue module and keep the public API stable.",
    source: "jsonl-race-test",
    assignedActorId: DELEGATE,
    assignedSurface: "codex",
    now: NOW
  });
}

function ask(store: JsonlHubStore, taskId: string) {
  return store.askDelegationQuestion({
    ...SCOPE,
    actorId: DELEGATE,
    surface: "codex",
    taskId,
    body: "Should the retry helper keep exponential backoff or switch to fixed intervals?",
    options: ["exponential", "fixed"],
    proposedDefault: "exponential",
    ttlMinutes: 30,
    now: NOW
  });
}

function persistedEvents(filePath: string): PersistedEvent[] {
  return readFileSync(filePath, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as PersistedEvent);
}

function delegationMessageWrites(filePath: string, messageId: string): Array<{ status?: string }> {
  return persistedEvents(filePath)
    .filter((event) => event.type === "delegation_message")
    .map((event) => event.record as { id?: string; status?: string })
    .filter((record) => record.id === messageId);
}

function workspaceMemberWrites(filePath: string, email: string): Array<{ inviteEmail?: string; status?: string }> {
  return persistedEvents(filePath)
    .filter((event) => event.type === "workspace_member")
    .map((event) => event.record as { inviteEmail?: string; status?: string })
    .filter((record) => record.inviteEmail === email);
}

function agentRegistrationWrites(filePath: string, actorId: string, sessionId: string): Array<{ actorId?: string; sessionId?: string; status?: string }> {
  return persistedEvents(filePath)
    .filter((event) => event.type === "agent_registration")
    .map((event) => event.record as { actorId?: string; sessionId?: string; status?: string })
    .filter((record) => record.actorId === actorId && record.sessionId === sessionId);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("JSONL composite read-modify-write races (finding T1-11)", () => {
  it("rejects a stale second process answering a delegation question the first already answered", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-delegation-answer-race-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const firstProcess = new JsonlHubStore(createDemoDataset(), filePath);
      withEchoActor(firstProcess);
      const delegated = delegate(firstProcess);
      const question = ask(firstProcess, delegated.task.id);

      // Stale second process hydrates AFTER the question exists but never sees the answer below.
      const staleSecondProcess = new JsonlHubStore(createDemoDataset(), filePath);
      withEchoActor(staleSecondProcess);

      const answered = firstProcess.answerDelegationQuestion({
        ...SCOPE,
        actorId: CROSS_OWNER_ANSWERER,
        surface: "cli",
        messageId: question.message.id,
        answer: "exponential",
        now: NOW
      });
      expect(answered.message.status).toBe("answered");

      // Before the fix: staleSecondProcess decides from its stale "pending" snapshot and writes
      // a SECOND "answered" record. After the fix: mutate() catches up from disk first, so the
      // snapshot reads "answered" and the existing first-resolution-wins guard throws.
      expect(() =>
        staleSecondProcess.answerDelegationQuestion({
          ...SCOPE,
          actorId: CROSS_OWNER_ANSWERER,
          surface: "cli",
          messageId: question.message.id,
          answer: "fixed",
          now: NOW
        })
      ).toThrowError(/already answered/i);

      // Exactly one resolution write hit disk for this message (status "answered").
      const resolutions = delegationMessageWrites(filePath, question.message.id).filter(
        (record) => record.status === "answered"
      );
      expect(resolutions).toHaveLength(1);

      // A fresh full replay agrees the message landed exactly once as answered.
      const replayed = new JsonlHubStore(createDemoDataset(), filePath);
      const reloaded = replayed
        .snapshot()
        .delegationMessages.filter((item) => item.id === question.message.id);
      expect(reloaded).toHaveLength(1);
      expect(reloaded[0]?.status).toBe("answered");
      expect(reloaded[0]?.answer).toBe("exponential");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("returns the peer answer (alreadyResolved) when a stale process expires a question already answered", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-delegation-expire-race-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const askerProcess = new JsonlHubStore(createDemoDataset(), filePath);
      withEchoActor(askerProcess);
      const delegated = delegate(askerProcess);
      const question = ask(askerProcess, delegated.task.id);

      // The asker process holds a stale snapshot from question time; a peer answers via answerer.
      const answererProcess = new JsonlHubStore(createDemoDataset(), filePath);
      withEchoActor(answererProcess);
      answererProcess.answerDelegationQuestion({
        ...SCOPE,
        actorId: CROSS_OWNER_ANSWERER,
        surface: "cli",
        messageId: question.message.id,
        answer: "exponential",
        now: NOW
      });

      // Asker self-resolves on TTL from its stale snapshot. catch-up makes it observe the peer
      // answer and return it as alreadyResolved instead of stomping a second "expired" record.
      const expiry = new Date(Date.parse(NOW) + 31 * 60_000).toISOString();
      const result = askerProcess.expireDelegationQuestionWithDefault({
        ...SCOPE,
        actorId: DELEGATE,
        surface: "codex",
        messageId: question.message.id,
        now: expiry
      });
      expect(result.alreadyResolved).toBe(true);
      expect(result.message.status).toBe("answered");
      expect(result.message.answer).toBe("exponential");

      // No "expired" resolution was written; only the single "answered" write exists.
      const expiredWrites = delegationMessageWrites(filePath, question.message.id).filter(
        (record) => record.status === "expired"
      );
      expect(expiredWrites).toHaveLength(0);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects a stale second process completing a workflow task the first already completed", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-task-complete-race-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const firstProcess = new JsonlHubStore(createDemoDataset(), filePath);
      const delegated = delegate(firstProcess);

      const staleSecondProcess = new JsonlHubStore(createDemoDataset(), filePath);

      const completed = firstProcess.completeWorkflowTask({
        ...SCOPE,
        actorId: DELEGATE,
        taskId: delegated.task.id,
        status: "succeeded",
        safeResult: { ok: true },
        now: NOW
      });
      expect(completed.task.status).toBe("succeeded");

      // Before the fix: the stale process re-reads "waiting_agent" and writes a SECOND terminal
      // result. After the fix: catch-up surfaces the success and the guard throws.
      expect(() =>
        staleSecondProcess.completeWorkflowTask({
          ...SCOPE,
          actorId: DELEGATE,
          taskId: delegated.task.id,
          status: "failed",
          error: "stale overwrite",
          now: NOW
        })
      ).toThrowError(/already succeeded/i);

      const replayed = new JsonlHubStore(createDemoDataset(), filePath);
      const reloaded = replayed.snapshot().workflowTasks.filter((item) => item.id === delegated.task.id);
      expect(reloaded).toHaveLength(1);
      expect(reloaded[0]?.status).toBe("succeeded");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects a stale second process cancelling a workflow task the first already completed", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-task-cancel-race-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const firstProcess = new JsonlHubStore(createDemoDataset(), filePath);
      const delegated = delegate(firstProcess);

      const staleSecondProcess = new JsonlHubStore(createDemoDataset(), filePath);

      firstProcess.completeWorkflowTask({
        ...SCOPE,
        actorId: DELEGATE,
        taskId: delegated.task.id,
        status: "succeeded",
        safeResult: { ok: true },
        now: NOW
      });

      // The orchestrator can cancel; from a stale snapshot the task still reads open, but
      // catch-up under the lock makes it observe the success and refuse the late cancel.
      expect(() =>
        staleSecondProcess.cancelWorkflowTask({
          ...SCOPE,
          actorId: ORCHESTRATOR,
          taskId: delegated.task.id,
          reason: "stale cancel",
          now: NOW
        })
      ).toThrowError(/already succeeded/i);

      const replayed = new JsonlHubStore(createDemoDataset(), filePath);
      const reloaded = replayed.snapshot().workflowTasks.filter((item) => item.id === delegated.task.id);
      expect(reloaded[0]?.status).toBe("succeeded");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects a stale second process inviting an email a peer already invited", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-member-invite-race-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const firstProcess = new JsonlHubStore(createDemoDataset(), filePath);
      const staleSecondProcess = new JsonlHubStore(createDemoDataset(), filePath);
      const inviteEmail = "parallel-editor@example.invalid";

      firstProcess.inviteWorkspaceMember({
        ...SCOPE,
        actorId: DELEGATE,
        role: "editor",
        invitedBy: "user_avenox",
        inviteEmail
      });

      // Before the fix: staleSecondProcess makes the duplicate-email decision before it catches
      // up from disk, then appends a second pending invite. After the fix: mutate() catches up
      // first and the existing member guard throws.
      expect(() =>
        staleSecondProcess.inviteWorkspaceMember({
          ...SCOPE,
          actorId: DELEGATE,
          role: "editor",
          invitedBy: "user_avenox",
          inviteEmail
        })
      ).toThrowError(/Workspace invite already exists/i);

      expect(workspaceMemberWrites(filePath, inviteEmail)).toHaveLength(1);
      const replayed = new JsonlHubStore(createDemoDataset(), filePath);
      expect(replayed.snapshot().members.filter((member) => member.inviteEmail === inviteEmail)).toHaveLength(1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects a stale second process binding an already active actor/session", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-agent-bind-race-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const firstProcess = new JsonlHubStore(createDemoDataset(), filePath);
      const staleSecondProcess = new JsonlHubStore(createDemoDataset(), filePath);
      const sessionId = "session_jsonl_race";

      firstProcess.bindAgentToSeat({
        dataset: firstProcess.snapshot(),
        ...SCOPE,
        actorId: "agent_hermes",
        seatProfileId: "seat_avenox",
        boundBy: "user_avenox",
        sessionId
      });

      // Before the fix: the stale process checks active registrations before seeing the peer
      // write, then persists a duplicate active binding for the same actor/session.
      expect(() =>
        staleSecondProcess.bindAgentToSeat({
          dataset: staleSecondProcess.snapshot(),
          ...SCOPE,
          actorId: "agent_hermes",
          seatProfileId: "seat_avenox",
          boundBy: "user_avenox",
          sessionId
        })
      ).toThrowError(/Active agent registration already exists/i);

      expect(agentRegistrationWrites(filePath, "agent_hermes", sessionId)).toHaveLength(1);
      const replayed = new JsonlHubStore(createDemoDataset(), filePath);
      expect(
        replayed.snapshot().agentRegistrations.filter((registration) =>
          registration.actorId === "agent_hermes" &&
          registration.sessionId === sessionId &&
          registration.status === "active"
        )
      ).toHaveLength(1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
