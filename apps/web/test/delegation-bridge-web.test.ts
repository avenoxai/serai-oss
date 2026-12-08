// Domain persistence fixture: isolate the web configuration wall; production
// anonymous JSONL refusal is exercised without mocks in execution-trust.test.ts.
vi.mock("../lib/data-source-coherence", async () => {
  const actual = await vi.importActual<typeof import("../lib/data-source-coherence")>("../lib/data-source-coherence");
  return { ...actual, assertCoherentDataSource: (source: Parameters<typeof actual.assertCoherentDataSource>[0]) =>
    actual.assertCoherentDataSource(source, { env: { ...process.env, SERAI_STORE_PATH: undefined } }) };
});

import React from "react";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToString } from "react-dom/server";
import type { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, JsonlHubStore, sha256 } from "@serai/core";
import { POST as answerQuestion } from "../app/api/delegation-messages/[id]/answer/route";
import { PanelDelegationQuestionsView, submitDelegationAnswer } from "../components/panels/panel-delegation-questions";
import { getDelegationQuestionInbox, type DelegationQuestionRow } from "../lib/dao/delegation-messages";
import { runEventLabel, runEventNeedsAttention } from "../lib/run-event-display";
import { resetDbClientForTesting } from "../lib/db";

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO",
  "SERAI_STORE_PATH"
];

function jsonReq(messageId: string, body: unknown): NextRequest {
  return new Request(`http://test.local/api/delegation-messages/${messageId}/answer`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  }) as NextRequest;
}

// Seed the shared JSONL journal the web runtime store replays: a delegation from
// agent_claude_code to agent_codex plus the delegate's pending question.
function seedQuestion(storePath: string, ask?: { ttlMinutes?: number }) {
  const store = new JsonlHubStore(createDemoDataset(), storePath);
  const delegated = store.delegateTask({
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_claude_code",
    surface: "claude-code",
    instructions: "web bridge probe",
    assignedActorId: "agent_codex",
    assignedSurface: "codex"
  });
  const asked = store.askDelegationQuestion({
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    taskId: delegated.task.id,
    body: "Which merge strategy should the port use?",
    options: ["rebase", "squash"],
    proposedDefault: "rebase",
    ttlMinutes: ask?.ttlMinutes ?? 60
  });
  return { store, message: asked.message, taskId: delegated.task.id, messageId: asked.message.id };
}

describe("apps/web delegation bridge", () => {
  const original: Record<string, string | undefined> = {};

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-10T12:00:00.000Z"));
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    resetDbClientForTesting();
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  it("web answer resolves the question, never trusts client decidedBy, and persists across refresh", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-web-bridge-answer-"));
    try {
      process.env.SERAI_STORE_PATH = join(tempDir, "events.jsonl");
      const { messageId } = seedQuestion(process.env.SERAI_STORE_PATH);

      const inboxBefore = await getDelegationQuestionInbox({ projectId: "proj_serai" });
      expect(inboxBefore.rows.map((row) => row.id)).toContain(messageId);
      expect(inboxBefore.pendingCount).toBe(1);

      const response = await answerQuestion(
        jsonReq(messageId, {
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_claude_code",
          answer: "rebase — keep linear history",
          decidedBy: "user_spoofed",
          ownerOverride: true
        }),
        { params: Promise.resolve({ id: messageId }) }
      );
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.message.status).toBe("answered");
      expect(body.message.answer).toBe("rebase — keep linear history");
      // The verified owner of the acting seat, not the client's spoofed decidedBy.
      expect(body.message.resolvedByUserId).toBe("user_avenox");
      expect(body.message.resolvedSurface).toBe("web");
      expect(body.receipt.metadata?.ownerOverride).toBe(true);

      const inboxAfter = await getDelegationQuestionInbox({ projectId: "proj_serai" });
      expect(inboxAfter.rows).toHaveLength(0);
      expect(inboxAfter.pendingCount).toBe(0);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("reports the exact pending total beyond the former 100-message fetch ceiling", async () => {
    const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "serai-web-bridge-count-")));
    try {
      process.env.SERAI_STORE_PATH = join(tempDir, "events.jsonl");
      const { store, taskId } = seedQuestion(process.env.SERAI_STORE_PATH);
      for (let index = 1; index < 101; index += 1) {
        store.askDelegationQuestion({
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          surface: "codex",
          taskId,
          body: `Pending question ${index}`,
          proposedDefault: "continue",
          ttlMinutes: 60
        });
      }

      const inbox = await getDelegationQuestionInbox({ projectId: "proj_serai", limit: 8 });

      expect(inbox.rows).toHaveLength(8);
      expect(inbox.pendingCount).toBe(101);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("separation of duties blocks a same-owner answer without ownerOverride (400)", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-web-bridge-sod-"));
    try {
      process.env.SERAI_STORE_PATH = join(tempDir, "events.jsonl");
      const { messageId } = seedQuestion(process.env.SERAI_STORE_PATH);

      const response = await answerQuestion(
        jsonReq(messageId, {
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_claude_code",
          answer: "rebase"
        }),
        { params: Promise.resolve({ id: messageId }) }
      );
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(String(body.error)).toMatch(/Separation of duties/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it.each(["same-owner", "unresolved-owner"] as const)(
    "the dashboard requires a separate explicit override for a %s answer",
    async (ownership) => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-web-bridge-consent-"));
      try {
        process.env.SERAI_STORE_PATH = join(tempDir, "events.jsonl");
        const { store, message, messageId } = seedQuestion(process.env.SERAI_STORE_PATH);
        if (ownership === "unresolved-owner") {
          // Legacy messages can outlive their author identity.
          store.appendDelegationMessage({ ...message, authorActorId: undefined, authorUserId: undefined });
        }
        const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => answerQuestion(
          jsonReq(messageId, JSON.parse(String(init?.body))),
          { params: Promise.resolve({ id: messageId }) }
        ));
        const input = { messageId, workspaceId: "ws_demo", projectId: "proj_serai", answer: "squash" };
        const blocked = await submitDelegationAnswer(input, fetchImpl);
        expect(blocked).toMatchObject({
          ok: false,
          overrideCause: ownership === "same-owner" ? "owned-actor" : "unresolvable-actor"
        });
        // A refused ordinary answer must not silently retry, resolve, or mint a success receipt.
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        const refused = new JsonlHubStore(createDemoDataset(), process.env.SERAI_STORE_PATH).snapshot();
        expect(refused.delegationMessages.find((item) => item.id === messageId)?.status).toBe("pending");
        expect(refused.receipts.filter((item) => item.toolName === "hub_answer_delegation")).toEqual([]);

        const reason = "I am the solo operator and accept responsibility for this answer.";
        const confirmed = await submitDelegationAnswer({ ...input, ownerOverride: true, reason }, fetchImpl);
        expect(confirmed).toEqual({ ok: true });
        const persisted = new JsonlHubStore(createDemoDataset(), process.env.SERAI_STORE_PATH).snapshot();
        const resolved = persisted.delegationMessages.find((item) => item.id === messageId);
        expect(resolved).toMatchObject({
          status: "answered",
          answer: "squash",
          resolvedByActorId: "agent_codex",
          resolvedByUserId: "user_avenox",
          resolvedSurface: "web"
        });
        const receipt = persisted.receipts.find((item) => item.id === resolved?.resolutionReceiptId);
        expect(receipt?.metadata?.ownerOverride).toBe(true);
        // The existing receipt contract binds the note into inputHash, not a plaintext note field.
        expect(receipt?.inputHash).toBe(sha256({
          messageId, taskId: message.taskId, runId: message.runId, answerHash: sha256("squash"), reason
        }));
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }
  );

  it("allows an independent editor answer without falsely attributing an owner override", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-web-bridge-independent-"));
    try {
      process.env.SERAI_STORE_PATH = join(tempDir, "events.jsonl");
      const { store, messageId } = seedQuestion(process.env.SERAI_STORE_PATH);
      const actor = store.snapshot().actors.find((item) => item.id === "agent_codex")!;
      store.appendActor({ ...actor, id: "agent_independent", ownerId: "user_ayse" });
      const response = await answerQuestion(
        jsonReq(messageId, {
          workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_independent", answer: "rebase"
        }),
        { params: Promise.resolve({ id: messageId }) }
      );
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.message).toMatchObject({ status: "answered", resolvedByUserId: "user_ayse" });
      expect(body.separationOfDuties).toMatchObject({ selfAnswer: false, overridden: false });
      expect(body.receipt.metadata?.ownerOverride).toBeUndefined();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("a read-only seat cannot answer (write privilege enforced in core)", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-web-bridge-viewer-"));
    try {
      process.env.SERAI_STORE_PATH = join(tempDir, "events.jsonl");
      const { messageId } = seedQuestion(process.env.SERAI_STORE_PATH);

      const response = await answerQuestion(
        jsonReq(messageId, {
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_readonly",
          answer: "rebase",
          ownerOverride: true
        }),
        { params: Promise.resolve({ id: messageId }) }
      );
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(String(body.error)).toMatch(/write privilege/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects an empty answer and a double answer loudly", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-web-bridge-double-"));
    try {
      process.env.SERAI_STORE_PATH = join(tempDir, "events.jsonl");
      const { messageId } = seedQuestion(process.env.SERAI_STORE_PATH);

      const empty = await answerQuestion(
        jsonReq(messageId, { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_claude_code", answer: "  ", ownerOverride: true }),
        { params: Promise.resolve({ id: messageId }) }
      );
      expect(empty.status).toBe(400);
      expect(String((await empty.json()).error)).toMatch(/answer text is required/);

      const first = await answerQuestion(
        jsonReq(messageId, { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_claude_code", answer: "rebase", ownerOverride: true }),
        { params: Promise.resolve({ id: messageId }) }
      );
      expect(first.status).toBe(200);

      const second = await answerQuestion(
        jsonReq(messageId, { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_claude_code", answer: "squash", ownerOverride: true }),
        { params: Promise.resolve({ id: messageId }) }
      );
      expect(second.status).toBe(400);
      expect(String((await second.json()).error)).toMatch(/already answered/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // JSON null is valid JSON, so it passes the bounded reader. Reading it as an empty body must
  // reach the answer check: the catch answers any Error with 400 and its message, so a field read
  // on null used to hand the client the raw TypeError text instead.
  it.each([
    ["a null", null],
    ["an array", ["rebase"]],
    ["a string", "rebase"],
    ["a number", 7]
  ])("answers %s body with the answer message and leaves the question open", async (_label, value) => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-web-bridge-body-"));
    try {
      process.env.SERAI_STORE_PATH = join(tempDir, "events.jsonl");
      const { messageId } = seedQuestion(process.env.SERAI_STORE_PATH);

      const refused = await answerQuestion(jsonReq(messageId, value), { params: Promise.resolve({ id: messageId }) });
      const body = await refused.json();
      expect(JSON.stringify(body)).not.toContain("Cannot read properties");
      expect({ status: refused.status, body }).toEqual({ status: 400, body: { error: "answer text is required." } });

      const answered = await answerQuestion(
        jsonReq(messageId, { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_claude_code", answer: "rebase", ownerOverride: true }),
        { params: Promise.resolve({ id: messageId }) }
      );
      expect(answered.status).toBe(200);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("the inbox panel view renders the question, option chips, and pending footer", () => {
    const row: DelegationQuestionRow = {
      id: "msg_view",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      taskId: "task_view",
      runId: "run_view",
      body: "Ship behind a feature flag?",
      options: ["flag", "hard-cut"],
      proposedDefault: "flag",
      expiresAt: "2026-06-10T13:00:00.000Z",
      authorActorId: "agent_codex",
      authorSurface: "codex",
      askedMinAgo: 3
    };
    const html = renderToString(
      React.createElement(PanelDelegationQuestionsView, {
        rows: [row],
        pendingCount: 1,
        states: {},
        drafts: {},
        onDraft: () => undefined,
        onAnswer: () => undefined
      })
    );
    expect(html).toContain("Delegate Questions");
    expect(html).toContain("Ship behind a feature flag?");
    expect(html).toContain("flag (default)");
    expect(html).toContain("hard-cut");
    expect(html.replace(/<!-- -->/g, "")).toContain("1 delegate question waiting");

    const emptyHtml = renderToString(
      React.createElement(PanelDelegationQuestionsView, {
        rows: [],
        pendingCount: 0,
        states: {},
        drafts: {},
        onDraft: () => undefined,
        onAnswer: () => undefined
      })
    );
    expect(emptyHtml).toContain("No open questions");
    expect(emptyHtml.replace(/<!-- -->/g, "")).toContain("0 delegate questions waiting");
  });

  it("distinguishes future question defaults from already-defaulted questions", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-10T12:00:00.000Z"));
    try {
      const baseRow: DelegationQuestionRow = {
        id: "msg_future",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        taskId: "task_view",
        runId: "run_view",
        body: "Use the safe default?",
        options: ["safe", "risky"],
        proposedDefault: "safe",
        authorActorId: "agent_codex",
        authorSurface: "codex",
        askedMinAgo: 3
      };
      const html = renderToString(
        React.createElement(PanelDelegationQuestionsView, {
          rows: [
            { ...baseRow, id: "msg_future", expiresAt: "2026-06-10T12:30:00.000Z" },
            { ...baseRow, id: "msg_past", expiresAt: "2026-06-10T11:55:00.000Z" }
          ],
          pendingCount: 2,
          states: {},
          drafts: {},
          onDraft: () => undefined,
          onAnswer: () => undefined
        })
      );
      const visibleText = html.replace(/<!-- -->/g, "");

      expect(visibleText).toContain("defaults in 30m");
      expect(visibleText).toContain("defaulted");
      expect(html).toContain('title="2026-06-10T12:30:00.000Z"');
      expect(html).toContain('title="2026-06-10T11:55:00.000Z"');
    } finally {
      vi.useRealTimers();
    }
  });

  it("run-event display labels every dialogue kind and falls back to the raw string", () => {
    expect(runEventLabel("DelegationQuestionAsked")).toBe("Delegate asked a question");
    expect(runEventLabel("DelegationQuestionAnswered")).toBe("Question answered");
    expect(runEventLabel("DelegationGuidanceIssued")).toBe("Guidance issued");
    expect(runEventLabel("DelegationGuidanceAcknowledged")).toBe("Guidance acknowledged");
    expect(runEventLabel("DelegationProgressNoted")).toBe("Progress noted");
    expect(runEventLabel("SomeFutureKind")).toBe("SomeFutureKind");
    expect(runEventNeedsAttention("DelegationQuestionAsked")).toBe(true);
    expect(runEventNeedsAttention("ApprovalRequired")).toBe(true);
    expect(runEventNeedsAttention("DelegationProgressNoted")).toBe(false);
  });
});

describe("POST /api/delegation-messages/[id]/answer with a non-string body scope", () => {
  const original: Record<string, string | undefined> = {};
  let tempDir: string;
  const answer = (messageId: string, scope: Record<string, unknown>) =>
    answerQuestion(
      jsonReq(messageId, { actorId: "agent_claude_code", answer: "rebase", ownerOverride: true, ...scope }),
      { params: Promise.resolve({ id: messageId }) }
    );
  const statusOf = (messageId: string) =>
    new JsonlHubStore(createDemoDataset(), process.env.SERAI_STORE_PATH!)
      .snapshot()
      .delegationMessages.find((item) => item.id === messageId)?.status;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-10T12:00:00.000Z"));
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    tempDir = mkdtempSync(join(tmpdir(), "serai-web-bridge-scope-"));
    process.env.SERAI_STORE_PATH = join(tempDir, "events.jsonl");
    resetDbClientForTesting();
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(tempDir, { recursive: true, force: true });
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  // Read as absent, these values let the DAO resolve the default workspace and project, where
  // the question was asked: the answer would be recorded (200, answered).
  it.each([
    [{ workspaceId: 7, projectId: "proj_serai" }, "Workspace scope must be a string."],
    [{ workspaceId: { id: "ws_demo" }, projectId: "proj_serai" }, "Workspace scope must be a string."],
    [{ workspaceId: "ws_demo", projectId: ["proj_serai"] }, "Project scope must be a string."]
  ] as const)("refuses %j with 400 and leaves the question pending", async (scope, error) => {
    const { messageId } = seedQuestion(process.env.SERAI_STORE_PATH!);

    const response = await answer(messageId, scope);

    expect({ status: response.status, body: await response.json() }).toEqual({ status: 400, body: { error } });
    expect(statusOf(messageId)).toBe("pending");
  });

  it("still reads a null workspaceId as absent and answers in the default workspace", async () => {
    const { messageId } = seedQuestion(process.env.SERAI_STORE_PATH!);

    const response = await answer(messageId, { workspaceId: null, projectId: "proj_serai" });

    expect(response.status).toBe(200);
    expect(statusOf(messageId)).toBe("answered");
  });
});
