// Domain persistence fixture: isolate the web configuration wall (same shape as
// delegation-bridge-web.test.ts) so the real answer route can run against a JSONL journal.
vi.mock("../lib/data-source-coherence", async () => {
  const actual = await vi.importActual<typeof import("../lib/data-source-coherence")>("../lib/data-source-coherence");
  return { ...actual, assertCoherentDataSource: (source: Parameters<typeof actual.assertCoherentDataSource>[0]) =>
    actual.assertCoherentDataSource(source, { env: { ...process.env, SERAI_STORE_PATH: undefined } }) };
});

import type { ReactElement } from "react";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, JsonlHubStore, sha256 } from "@serai/core";
import { POST as answerQuestion } from "../app/api/delegation-messages/[id]/answer/route";
import {
  PanelDelegationQuestions,
  PanelDelegationQuestionsView,
  submitDelegationAnswer
} from "../components/panels/panel-delegation-questions";
import type { DelegationQuestionRow } from "../lib/dao/delegation-messages";
import { resetDbClientForTesting } from "../lib/db";

// Stateful coverage for the inbox owner component: its callbacks run against in-test state
// slots (hook call order), so the consent lifecycle is exercised without a browser. The hook
// harness and several cases are adapted from the superseded local card
// B-C3-INBOX-EXPLICIT-OVERRIDE (night-1002/cc-c3-delegation-inbox).
const hooks = vi.hoisted(() => ({
  cursor: 0,
  slots: [] as unknown[],
  invalidateQueries: vi.fn(),
  errorToast: vi.fn(),
  successToast: vi.fn()
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      const index = hooks.cursor++;
      if (!(index in hooks.slots)) hooks.slots[index] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      return [hooks.slots[index], (next: unknown) => {
        hooks.slots[index] = typeof next === "function" ? (next as (prev: unknown) => unknown)(hooks.slots[index]) : next;
      }];
    }
  };
});
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: hooks.invalidateQueries }) }));
vi.mock("../components/app-shell/hub-scope-context", () => ({
  useHubScope: () => ({ workspaceId: "ws_demo", projectId: "proj_serai" })
}));
vi.mock("../components/ui-bits/lazy-toast", () => ({
  showErrorToast: hooks.errorToast,
  showSuccessToast: hooks.successToast
}));

type ViewProps = Parameters<typeof PanelDelegationQuestionsView>[0];

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO",
  "SERAI_STORE_PATH"
];
const SOD_OWNED =
  "Separation of duties: user user_x owns the actor that asked question q and cannot answer it. A distinct seat must answer, pass ownerOverride to record an explicit owner override, or let the question expire to its proposed default.";
const SOD_UNRESOLVED =
  "Separation of duties: the actor that asked question q cannot be resolved, so the answer cannot be confirmed as independent. A distinct seat must answer, or pass ownerOverride to record an explicit owner override.";

function rowFor(id: string): DelegationQuestionRow {
  return {
    id, workspaceId: "ws_demo", projectId: "proj_serai", taskId: `task_${id}`, runId: `run_${id}`,
    body: "Which merge strategy should the port use?", options: ["rebase", "squash"],
    authorActorId: "agent_codex", authorSurface: "codex", askedMinAgo: 1
  };
}

// One render of the owner component = one pass over the state slots, like a React re-render.
function render(rows: DelegationQuestionRow[]): ViewProps {
  hooks.cursor = 0;
  return (PanelDelegationQuestions({ rows, pendingCount: rows.length }) as ReactElement<ViewProps>).props;
}

function jsonResponse(body: unknown = {}, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function sentBodies(fetchImpl: ReturnType<typeof vi.fn>): Record<string, unknown>[] {
  return fetchImpl.mock.calls.map((call) => JSON.parse(String((call[1] as RequestInit | undefined)?.body)) as Record<string, unknown>);
}

async function settled(rows: DelegationQuestionRow[]): Promise<ViewProps> {
  await vi.waitFor(() => expect(render(rows).busyId).toBeUndefined());
  return render(rows);
}

beforeEach(() => {
  hooks.cursor = 0;
  hooks.slots = [];
  vi.clearAllMocks();
});
afterEach(() => vi.unstubAllGlobals());

describe("submitDelegationAnswer request shape", () => {
  it.each([undefined, false, "true", 1, {}])("omits ownerOverride unless it is exactly true (%j)", async (ownerOverride) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse());
    await submitDelegationAnswer(
      { messageId: "question/a b", workspaceId: "ws_demo", answer: "safe", ownerOverride: ownerOverride as boolean | undefined },
      fetchImpl
    );
    expect(fetchImpl.mock.calls[0]?.[0]).toBe("/api/delegation-messages/question%2Fa%20b/answer");
    expect(sentBodies(fetchImpl)[0]).toEqual({
      workspaceId: "ws_demo", projectId: null, answer: "safe", reason: "Answered from the dashboard inbox."
    });
  });

  it("sends ownerOverride and a distinct default reason only for an explicit override", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse());
    await submitDelegationAnswer({ messageId: "q", workspaceId: "ws_demo", answer: "safe", ownerOverride: true, reason: "   " }, fetchImpl);
    expect(sentBodies(fetchImpl)[0]).toMatchObject({
      ownerOverride: true,
      reason: "Explicit owner override confirmed from the dashboard inbox."
    });
  });

  it.each([
    ["a same-owner refusal", SOD_OWNED, "owned-actor"],
    ["an unresolved-asker refusal", SOD_UNRESOLVED, "unresolvable-actor"],
    ["an expiry", "Question q expired.", undefined],
    ["a privilege refusal", "Answering a delegation question requires an editor seat.", undefined],
    ["a message that only quotes the phrase", "Rejected: Separation of duties: is mentioned mid-sentence.", undefined],
    ["an empty error", "", undefined]
  ])("offers an override only for a core separation-of-duties refusal (%s)", async (_label, error, expected) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ error }, 400));
    const result = await submitDelegationAnswer({ messageId: "q", workspaceId: "ws_demo", answer: "safe" }, fetchImpl);
    expect(result.ok).toBe(false);
    expect((result as { overrideCause?: string }).overrideCause).toBe(expected);
  });

  it("never re-offers an override for a request that already carried one", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ error: SOD_OWNED }, 400));
    const result = await submitDelegationAnswer({ messageId: "q", workspaceId: "ws_demo", answer: "safe", ownerOverride: true }, fetchImpl);
    expect(result).toEqual({ ok: false, error: SOD_OWNED, overrideCause: undefined });
  });

  it("reports a network failure without offering an override", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error("offline"));
    await expect(submitDelegationAnswer({ messageId: "q", workspaceId: "ws_demo", answer: "safe" }, fetchImpl))
      .resolves.toEqual({ ok: false, error: "offline" });
  });
});

describe("delegation inbox owner-override lifecycle (stubbed hub)", () => {
  const first = rowFor("question_first");
  const second = rowFor("question_second");
  const rows = [first, second];

  it("refuses silently-overridden answers: the ordinary request carries no override and only an offer results", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ error: SOD_OWNED }, 400));
    vi.stubGlobal("fetch", fetchImpl);
    render(rows).onAnswer(first, "squash");
    const view = await settled(rows);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sentBodies(fetchImpl)[0]).not.toHaveProperty("ownerOverride");
    expect(view.states[first.id]).toBe("failed");
    expect(view.ownerOverride).toEqual({ messageId: first.id, answer: "squash", cause: "owned-actor", reason: "" });
    expect(hooks.successToast).not.toHaveBeenCalled();
    expect(hooks.invalidateQueries).not.toHaveBeenCalled();
  });

  it("declining the offer sends nothing and withdraws it", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ error: SOD_OWNED }, 400));
    vi.stubGlobal("fetch", fetchImpl);
    render(rows).onAnswer(first, "squash");
    (await settled(rows)).onCancelOwnerOverride?.();
    const view = render(rows);
    expect(view.ownerOverride).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    // With the offer withdrawn a stale confirm click has nothing to confirm.
    view.onConfirmOwnerOverride?.(first);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("confirms exactly the offered answer for the offered question, with the operator's note", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: SOD_OWNED }, 400))
      .mockResolvedValueOnce(jsonResponse());
    vi.stubGlobal("fetch", fetchImpl);
    render(rows).onAnswer(first, "squash");
    (await settled(rows)).onOverrideReason?.("solo operator, accepted");
    // A draft typed elsewhere must not replace the answer the consent was shown for.
    render(rows).onDraft(first.id, "something else entirely");
    render(rows).onConfirmOwnerOverride?.(first);
    const view = await settled(rows);
    expect(fetchImpl.mock.calls[1]?.[0]).toBe(`/api/delegation-messages/${first.id}/answer`);
    expect(sentBodies(fetchImpl)[1]).toEqual({
      workspaceId: "ws_demo", projectId: "proj_serai", answer: "squash",
      ownerOverride: true, reason: "solo operator, accepted"
    });
    expect(view.states[first.id]).toBe("answered");
    expect(view.ownerOverride).toBeUndefined();
    expect(view.pendingCount).toBe(1);
  });

  it("ignores a confirm aimed at a question other than the one the offer was made for", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ error: SOD_OWNED }, 400));
    vi.stubGlobal("fetch", fetchImpl);
    render(rows).onAnswer(first, "squash");
    (await settled(rows)).onConfirmOwnerOverride?.(second);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(render(rows).busyId).toBeUndefined();
    expect(render(rows).ownerOverride?.messageId).toBe(first.id);
  });

  it("does not carry a given consent to the next question", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: SOD_OWNED }, 400))
      .mockResolvedValueOnce(jsonResponse())
      .mockResolvedValueOnce(jsonResponse({ error: SOD_UNRESOLVED }, 400));
    vi.stubGlobal("fetch", fetchImpl);
    render(rows).onAnswer(first, "squash");
    (await settled(rows)).onConfirmOwnerOverride?.(first);
    (await settled(rows)).onAnswer(second, "rebase");
    const view = await settled(rows);
    expect(sentBodies(fetchImpl).map((body) => body.ownerOverride)).toEqual([undefined, true, undefined]);
    expect(sentBodies(fetchImpl)[2]?.reason).toBe("Answered from the dashboard inbox.");
    expect(view.states).toEqual({ [first.id]: "answered", [second.id]: "failed" });
    expect(view.ownerOverride).toEqual({ messageId: second.id, answer: "rebase", cause: "unresolvable-actor", reason: "" });
  });

  it("withdraws a pending offer when a different ordinary answer is submitted", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: SOD_OWNED }, 400))
      .mockResolvedValueOnce(jsonResponse({ error: "Question question_second expired." }, 400));
    vi.stubGlobal("fetch", fetchImpl);
    render(rows).onAnswer(first, "squash");
    (await settled(rows)).onAnswer(second, "rebase");
    const view = await settled(rows);
    expect(view.ownerOverride).toBeUndefined();
    expect(sentBodies(fetchImpl)[1]).not.toHaveProperty("ownerOverride");
    view.onConfirmOwnerOverride?.(first);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(hooks.errorToast).toHaveBeenCalledWith("Answer failed", { description: "Question question_second expired." });
  });

  it("keeps the offer after a failed confirm and resolves nothing", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: SOD_OWNED }, 400))
      .mockResolvedValueOnce(jsonResponse({ error: "Question question_first expired." }, 400));
    vi.stubGlobal("fetch", fetchImpl);
    render(rows).onAnswer(first, "squash");
    (await settled(rows)).onConfirmOwnerOverride?.(first);
    const view = await settled(rows);
    expect(view.states[first.id]).toBe("failed");
    expect(view.ownerOverride).toMatchObject({ messageId: first.id, answer: "squash" });
    expect(view.pendingCount).toBe(2);
    expect(hooks.errorToast).toHaveBeenCalledWith("Answer failed", { description: "Question question_first expired." });
    expect(hooks.successToast).not.toHaveBeenCalled();
  });

  it("drops a second answer and a confirm while a request is in flight", async () => {
    let release!: (value: Response) => void;
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    vi.stubGlobal("fetch", fetchImpl);
    render(rows).onAnswer(first, "squash");
    const busy = render(rows);
    expect(busy.busyId).toBe(first.id);
    busy.onAnswer(second, "rebase");
    busy.onAnswer(first, "rebase");
    busy.onConfirmOwnerOverride?.(first);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    release(jsonResponse());
    expect((await settled(rows)).states).toEqual({ [first.id]: "answered" });
  });

  it("ignores a blank answer without sending or disturbing a pending offer", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ error: SOD_OWNED }, 400));
    vi.stubGlobal("fetch", fetchImpl);
    render(rows).onAnswer(first, "squash");
    (await settled(rows)).onAnswer(second, "   ");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(render(rows).ownerOverride?.messageId).toBe(first.id);
  });
});

describe("delegation inbox owner-override lifecycle (real answer route + journal)", () => {
  const original: Record<string, string | undefined> = {};
  let tempDir: string;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-10T12:00:00.000Z"));
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    tempDir = mkdtempSync(join(tmpdir(), "serai-web-override-lifecycle-"));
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

  function seedQuestion(options: { unresolvedAsker?: boolean } = {}) {
    const store = new JsonlHubStore(createDemoDataset(), process.env.SERAI_STORE_PATH!);
    const delegated = store.delegateTask({
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_claude_code", surface: "claude-code",
      instructions: "override lifecycle probe", assignedActorId: "agent_codex", assignedSurface: "codex"
    });
    const asked = store.askDelegationQuestion({
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
      taskId: delegated.task.id, body: "Which merge strategy should the port use?",
      options: ["rebase", "squash"], proposedDefault: "rebase", ttlMinutes: 60
    });
    if (options.unresolvedAsker) {
      store.appendDelegationMessage({ ...asked.message, authorActorId: undefined, authorUserId: undefined });
    }
    return asked.message;
  }

  function journal() {
    return new JsonlHubStore(createDemoDataset(), process.env.SERAI_STORE_PATH!).snapshot();
  }

  // The component's fetch reaches the real route handler, so core's gate decides every request.
  function routeFetch() {
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      const id = decodeURIComponent(String(url).replace(/^\/api\/delegation-messages\//, "").replace(/\/answer$/, ""));
      return answerQuestion(
        new Request(`http://test.local/api/delegation-messages/${id}/answer`, {
          method: "POST", headers: { "content-type": "application/json" }, body: String(init?.body)
        }) as NextRequest,
        { params: Promise.resolve({ id }) }
      );
    });
    vi.stubGlobal("fetch", fetchImpl);
    return fetchImpl;
  }

  it("records the override on the confirmed question's receipt only, and asks again for the next question", async () => {
    const owned = seedQuestion();
    const unresolved = seedQuestion({ unresolvedAsker: true });
    const fetchImpl = routeFetch();
    const first = rowFor(owned.id);
    const second = rowFor(unresolved.id);
    const rows = [first, second];
    const answerReceipts = () => journal().receipts.filter((item) => item.toolName === "hub_answer_delegation");

    // 1. Ordinary answer to the operator's own delegate: refused, nothing resolved, nothing audited as answered.
    render(rows).onAnswer(first, "squash");
    const offered = await settled(rows);
    expect(offered.ownerOverride).toMatchObject({ messageId: owned.id, answer: "squash", cause: "owned-actor" });
    expect(journal().delegationMessages.find((item) => item.id === owned.id)?.status).toBe("pending");
    expect(answerReceipts()).toEqual([]);

    // 2. Explicit confirmation with a note: resolved, and the override lives on the resolution receipt.
    const reason = "Solo operator; accepting responsibility for this answer.";
    offered.onOverrideReason?.(reason);
    render(rows).onConfirmOwnerOverride?.(first);
    expect((await settled(rows)).states[owned.id]).toBe("answered");
    const resolved = journal().delegationMessages.find((item) => item.id === owned.id);
    expect(resolved).toMatchObject({ status: "answered", answer: "squash", resolvedByUserId: "user_avenox", resolvedSurface: "web" });
    const receipt = journal().receipts.find((item) => item.id === resolved?.resolutionReceiptId);
    expect(receipt?.toolName).toBe("hub_answer_delegation");
    expect(receipt?.metadata?.ownerOverride).toBe(true);
    expect(receipt?.inputHash).toBe(sha256({
      messageId: owned.id, taskId: owned.taskId, runId: owned.runId, answerHash: sha256("squash"), reason
    }));
    expect(answerReceipts()).toHaveLength(1);

    // 3. The consent just given does not travel: the next question is refused again on its own terms.
    render(rows).onAnswer(second, "rebase");
    const reoffered = await settled(rows);
    expect(sentBodies(fetchImpl).map((body) => body.ownerOverride)).toEqual([undefined, true, undefined]);
    expect(reoffered.ownerOverride).toMatchObject({ messageId: unresolved.id, answer: "rebase", cause: "unresolvable-actor", reason: "" });
    expect(journal().delegationMessages.find((item) => item.id === unresolved.id)?.status).toBe("pending");
    expect(answerReceipts()).toHaveLength(1);

    // 4. Declining leaves the second question pending and writes nothing.
    reoffered.onCancelOwnerOverride?.();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(journal().delegationMessages.find((item) => item.id === unresolved.id)?.status).toBe("pending");
    expect(answerReceipts()).toHaveLength(1);
  });

  it("cannot be confirmed twice: a replayed confirm is refused by core and adds no second receipt", async () => {
    const owned = seedQuestion();
    const fetchImpl = routeFetch();
    const row = rowFor(owned.id);
    render([row]).onAnswer(row, "squash");
    const offered = await settled([row]);
    offered.onConfirmOwnerOverride?.(row);
    await settled([row]);
    // `offered` is a stale render: its closure still holds the offer, as a double click would.
    offered.onConfirmOwnerOverride?.(row);
    await settled([row]);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    const receipts = journal().receipts.filter((item) => item.toolName === "hub_answer_delegation" && item.metadata?.ownerOverride === true);
    expect(receipts).toHaveLength(1);
    expect(journal().delegationMessages.find((item) => item.id === owned.id)).toMatchObject({ status: "answered", answer: "squash" });
  });
});
