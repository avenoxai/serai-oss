import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskComposer, type TaskComposerProps } from "../app/app/activity/task-composer";

// Exercise the real TSX handlers with state slots, as in delegation-answer-override.test.ts.
// Only React state and transport are faked; the response mapper and mutation builder are real.
const hooks = vi.hoisted(() => ({ cursor: 0, slots: [] as unknown[] }));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      const index = hooks.cursor++;
      if (!(index in hooks.slots)) hooks.slots[index] = initial;
      return [hooks.slots[index], (next: unknown) => {
        hooks.slots[index] = typeof next === "function"
          ? (next as (current: unknown) => unknown)(hooks.slots[index]) : next;
      }];
    }
  };
});

type ControlProps = {
  children?: ReactNode;
  value?: string;
  disabled?: boolean;
  onChange?: (event: { target: { value: string } }) => void;
  onClick?: () => void;
};
function find(node: ReactNode, type: string): ReactElement<ControlProps> | undefined {
  if (!isValidElement<ControlProps>(node)) return undefined;
  if (node.type === type) return node;
  const children = Array.isArray(node.props.children) ? node.props.children : [node.props.children];
  for (const child of children) {
    const found = find(child, type);
    if (found) return found;
  }
}
const onEnqueued = vi.fn();
const props: TaskComposerProps = {
  workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
  ownedSeatId: "agent_codex", onEnqueued
};
function render() {
  hooks.cursor = 0;
  const tree = TaskComposer(props);
  return { textarea: find(tree, "textarea")!.props, button: find(tree, "button")!.props };
}
function type(value: string) {
  render().textarea.onChange!({ target: { value } });
}
function deferredFetch() {
  let resolve!: (response: Response) => void;
  let reject!: (error: Error) => void;
  const fetchMock = vi.fn<typeof fetch>(() => new Promise((yes, no) => { resolve = yes; reject = no; }));
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, resolve: (value: Response) => resolve(value), reject: (error: Error) => reject(error) };
}
function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
function success(idempotent = false) {
  return response({
    source: "demo",
    result: { applied: true, idempotent, resourceId: "task_submitted", receipt: { id: "rcpt_submitted" } },
    snapshot: {}
  });
}
async function settled() {
  await vi.waitFor(() => expect(render().button.children).toBe("Enqueue task"));
}
beforeEach(() => {
  hooks.cursor = 0;
  hooks.slots = [];
  vi.clearAllMocks();
});
afterEach(() => vi.unstubAllGlobals());

describe("TaskComposer draft lifecycle", () => {
  it.each(["Draft the next task", "  First task  "])("preserves newer text on success: %j", async (newer) => {
    const pending = deferredFetch();
    type("First task");
    render().button.onClick!();
    expect(render().textarea.disabled).toBe(false);
    expect(render().button.disabled).toBe(true);
    type(newer);
    // Even invoking the disabled button's current handler cannot enqueue again.
    render().button.onClick!();
    expect(pending.fetchMock).toHaveBeenCalledTimes(1);
    pending.resolve(success());
    await settled();
    expect(render().textarea.value).toBe(newer);
    expect(render().button.disabled).toBe(false);
    expect(onEnqueued).toHaveBeenCalledExactlyOnceWith("task_submitted");
  });

  it.each([false, true])("clears an unchanged submitted draft (idempotent=%s)", async (idempotent) => {
    const pending = deferredFetch();
    type("  First task  ");
    render().button.onClick!();
    expect(pending.fetchMock).toHaveBeenCalledWith("/api/graph/mutations", {
      method: "POST", headers: { "content-type": "application/json" }, credentials: "same-origin",
      body: JSON.stringify({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
        mutationType: "enqueue_task", params: { brief: "First task" } })
    });
    pending.resolve(success(idempotent));
    await settled();
    expect(render().textarea.value).toBe("");
    expect(render().button.disabled).toBe(true);
    expect(onEnqueued).toHaveBeenCalledExactlyOnceWith("task_submitted");
  });

  it.each(["", "Second task", "First task"])("uses the current text after clearing and retyping: %j", async (current) => {
    const pending = deferredFetch();
    type("First task");
    render().button.onClick!();
    type("");
    type(current);
    pending.resolve(success());
    await settled();
    // Identical text is the submitted draft; only a different draft needs preserving.
    expect(render().textarea.value).toBe(current === "First task" ? "" : current);
    expect(onEnqueued).toHaveBeenCalledExactlyOnceWith("task_submitted");
  });

  it.each([
    ["http failure", { error: "Denied" }, 403],
    ["held", { result: { applied: false, decisionReason: "Needs approval" } }, 200],
    ["missing result", {}, 200],
    ["missing task id", { result: { applied: true } }, 200]
  ])("preserves the draft for %s", async (_label, body, status) => {
    const pending = deferredFetch();
    type("First task");
    render().button.onClick!();
    type("Next task");
    pending.resolve(response(body, status));
    await settled();
    expect(render().textarea.value).toBe("Next task");
    expect(onEnqueued).not.toHaveBeenCalled();
  });

  it("preserves the submitted text when the network fails", async () => {
    const pending = deferredFetch();
    type("First task");
    render().button.onClick!();
    pending.reject(new Error("offline"));
    await settled();
    expect(render().textarea.value).toBe("First task");
    expect(render().button.disabled).toBe(false);
    expect(onEnqueued).not.toHaveBeenCalled();
  });
});
