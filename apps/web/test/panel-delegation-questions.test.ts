import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PanelDelegationQuestionsView } from "../components/panels/panel-delegation-questions";
import type { DelegationQuestionRow } from "../lib/dao/delegation-messages";

function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement(node)) {
    const props = node.props as { children?: ReactNode; footer?: ReactNode };
    return textOf([props.children, props.footer]);
  }
  return "";
}

function collectElements(node: ReactNode): ReactElement[] {
  const out: ReactElement[] = [];
  const visit = (current: ReactNode): void => {
    if (Array.isArray(current)) {
      current.forEach(visit);
      return;
    }
    if (!isValidElement(current)) return;
    out.push(current);
    visit((current.props as { children?: ReactNode }).children);
  };
  visit(node);
  return out;
}

function typeName(node: ReactElement): string | undefined {
  const type = node.type as { displayName?: string; name?: string } | string;
  return typeof type === "string" ? type : type.displayName ?? type.name;
}

const row: DelegationQuestionRow = {
  id: "msg_panel",
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  taskId: "task_panel",
  runId: "run_panel",
  body: "Which rollout path should the delegate take?",
  options: ["safe", "fast"],
  proposedDefault: "safe",
  expiresAt: "2026-06-10T12:30:00.000Z",
  authorActorId: "agent_codex",
  authorSurface: "codex",
  askedMinAgo: 4
};

function renderView(overrides: Partial<Parameters<typeof PanelDelegationQuestionsView>[0]> = {}) {
  return PanelDelegationQuestionsView({
    rows: [row],
    pendingCount: 1,
    states: {},
    busyId: undefined,
    drafts: {},
    onDraft: () => undefined,
    onAnswer: () => undefined,
    ...overrides
  });
}

describe("PanelDelegationQuestionsView", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-10T12:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("marks the proposed default option and answers with the selected option", () => {
    const onAnswer = vi.fn();
    const tree = collectElements(renderView({ onAnswer }));
    const buttons = tree.filter((node) => typeName(node) === "Button");
    const defaultButton = buttons.find((button) => textOf(button) === "safe (default)");

    expect(defaultButton).toBeDefined();
    expect(buttons.map(textOf)).toContain("fast");

    (defaultButton!.props as { onClick: () => void }).onClick();
    expect(onAnswer).toHaveBeenCalledWith(row, "safe");
  });

  it("renders the answered transition instead of answer controls", () => {
    const tree = renderView({ states: { [row.id]: "answered" } });
    const text = textOf(tree);
    const buttons = collectElements(tree).filter((node) => typeName(node) === "Button");

    expect(text).toContain("Answered.");
    expect(text).not.toContain("safe (default)");
    expect(buttons.map(textOf)).not.toContain("Answer");
  });

  it.each(["owned-actor", "unresolvable-actor"] as const)(
    "offers deliberate confirmation or refusal instead of ordinary answers for %s",
    (cause) => {
      const onAnswer = vi.fn();
      const onConfirmOwnerOverride = vi.fn();
      const onCancelOwnerOverride = vi.fn();
      const tree = renderView({
        ownerOverride: { messageId: row.id, answer: "fast", cause, reason: "" },
        onAnswer,
        onConfirmOwnerOverride,
        onCancelOwnerOverride
      });
      const text = textOf(tree);
      const buttons = collectElements(tree).filter((node) => typeName(node) === "Button");
      expect(text).toContain(cause === "owned-actor"
        ? "You own the agent"
        : "independent answer cannot be confirmed");
      expect(text).toContain("Answer: fast");
      expect(text).toContain("question pending");
      expect(buttons.map(textOf)).not.toContain("safe (default)");
      expect(buttons.map(textOf)).not.toContain("Answer");

      const decline = buttons.find((button) => textOf(button) === "Decline override")!;
      // This element comes from the view's Button; ReactElement erased its prop type.
      const declineProps = decline.props as { onClick: () => void };
      declineProps.onClick();
      expect(onCancelOwnerOverride).toHaveBeenCalledOnce();
      expect(onAnswer).not.toHaveBeenCalled();
      expect(onConfirmOwnerOverride).not.toHaveBeenCalled();

      const confirm = buttons.find((button) => textOf(button) === "Answer with owner override")!;
      // The explicit-confirm button is deliberately separate from ordinary answer controls.
      const confirmProps = confirm.props as { onClick: () => void };
      confirmProps.onClick();
      expect(onConfirmOwnerOverride).toHaveBeenCalledWith(row);
      expect(onAnswer).not.toHaveBeenCalled();
    }
  );

  it("does not offer an owner override before an ordinary answer is refused", () => {
    const buttons = collectElements(renderView()).filter((node) => typeName(node) === "Button");
    expect(buttons.map(textOf)).toContain("Answer");
    expect(buttons.map(textOf)).not.toContain("Answer with owner override");
  });

  it("renders the empty state when there are no pending questions", () => {
    const tree = renderView({ rows: [], pendingCount: 0 });
    const text = textOf(tree);

    expect(text).toContain("No open questions");
    expect(text).toContain("0 delegate questions waiting");
  });
});
