import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";
import { createDemoDataset, InMemoryHubStore, JsonlHubStore } from "@serai/core";
import { WebAuthError } from "../lib/actor-auth";

// The approval decision and delegation answer routes answer a thrown message verbatim. A runtime
// store load/flush failure is backend text and must be logged, not returned; a refusal the core
// store throws itself (separation of duties, not pending) is intended and must still be returned.
const mocks = vi.hoisted(() => ({
  loadRuntimeStore: vi.fn(),
  flushRuntimeStore: vi.fn()
}));

vi.mock("../lib/request-context", () => ({ getRequestDbClient: async () => ({ kind: "demo" }) }));
vi.mock("../lib/scope-resolver", () => ({
  requireWebScope: async () => ({ workspaceId: "ws_demo", projectId: "proj_serai" })
}));
vi.mock("../lib/actor-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/actor-auth")>()),
  authorizeWebViewer: async () => ({ viewer: { role: "owner" }, actorId: "agent_codex", ownerId: "user_avenox" })
}));
vi.mock("../lib/runtime-store", () => ({
  loadRuntimeStore: mocks.loadRuntimeStore,
  flushRuntimeStore: mocks.flushRuntimeStore,
  loadRuntimeStoreSnapshot: vi.fn()
}));

import { POST as decideApproval } from "../app/api/approvals/[id]/decision/route";
import { POST as answerQuestion } from "../app/api/delegation-messages/[id]/answer/route";

const RAW = 'permission denied for table "approval_requests" (SQLSTATE 42501)';
let questionId: string;

function post(url: string, body: unknown): NextRequest {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  }) as NextRequest;
}

const routes = [
  {
    name: "approval decision",
    call: (ownerOverride = true) =>
      decideApproval(post("http://localhost/api/approvals/approval_github_push/decision", { decision: "approve", ownerOverride }), {
        params: Promise.resolve({ id: "approval_github_push" })
      }),
    fixed: "Could not record the approval decision."
  },
  {
    name: "delegation answer",
    call: (ownerOverride = true) =>
      answerQuestion(post(`http://localhost/api/delegation-messages/${questionId}/answer`, { answer: "yes", ownerOverride }), {
        params: Promise.resolve({ id: questionId })
      }),
    fixed: "Could not record the answer."
  }
];

describe.each(routes)("$name store failures", ({ call, fixed }) => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-05-18T12:00:00.000Z"));
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_claude_code", surface: "claude-code",
      instructions: "Store failure fixture", assignedActorId: "agent_codex", assignedSurface: "codex"
    });
    questionId = store.askDelegationQuestion({
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
      taskId: delegated.task.id, body: "May this fixture proceed?", proposedDefault: "yes", ttlMinutes: 60
    }).message.id;
    mocks.loadRuntimeStore.mockResolvedValue(store);
    mocks.flushRuntimeStore.mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("does not return a store load failure", async () => {
    mocks.loadRuntimeStore.mockRejectedValue(new Error(RAW));
    const response = await call();
    const text = JSON.stringify(await response.json());
    expect(response.status).toBe(400);
    expect(text).toContain(fixed);
    expect(text).not.toContain("approval_requests");
    expect(console.error).toHaveBeenCalled();
  });

  it("does not return a store flush failure", async () => {
    mocks.flushRuntimeStore.mockRejectedValue(new Error(RAW));
    const response = await call();
    const text = JSON.stringify(await response.json());
    expect(response.status).toBe(400);
    expect(text).toContain(fixed);
    expect(text).not.toContain("approval_requests");
    expect(console.error).toHaveBeenCalled();
  });

  it("does not return a synchronous JSONL mutation failure after a successful load", async () => {
    const root = mkdtempSync(join(tmpdir(), "serai-decision-failure-"));
    try {
      // Seed a real durable store from the real question fixture, then make its parent
      // a regular file. Construction succeeds; the first mutation fails acquiring its lock.
      const seed = (await mocks.loadRuntimeStore()).snapshot();
      const parent = join(root, "journal-parent");
      writeFileSync(parent, "not a directory");
      const store = new JsonlHubStore(seed, join(parent, "journal.jsonl"));
      mocks.loadRuntimeStore.mockResolvedValue(store);
      const response = await call();
      const text = JSON.stringify(await response.json());
      expect(response.status).toBe(400);
      expect(text).toContain(fixed);
      expect(text).not.toContain(root);
      expect(text).not.toMatch(/EEXIST|ENOTDIR|journal-parent/);
      expect(console.error).toHaveBeenCalled();
      expect(mocks.flushRuntimeStore).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("still returns a refusal the core store throws", async () => {
    const response = await call(false);
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/^Separation of duties:/);
    expect(mocks.flushRuntimeStore).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it("preserves authentication status and text from the store boundary", async () => {
    mocks.loadRuntimeStore.mockRejectedValue(new WebAuthError(401, "Authentication required."));
    const response = await call();
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Authentication required." });
    expect(console.error).not.toHaveBeenCalled();
  });
});
