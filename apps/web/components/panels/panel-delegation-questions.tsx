"use client";

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AgentIcon } from "@/components/ui-bits/agent-icon";
import { showErrorToast, showSuccessToast } from "@/components/ui-bits/lazy-toast";
import type { DelegationQuestionRow } from "@/lib/dao/delegation-messages";
import { relativeMinAgo } from "@/lib/format";
import { APP_BASE } from "@/lib/nav";
import { invalidateDelegationQuestionDashboards } from "./dashboard-invalidations";
import { PanelFrame } from "./panel-frame";

// The delegation question inbox (ADR delegation-bridge.v1): pending mid-flight
// questions from delegate agents, answerable inline. Sibling of the approval
// queue, but answering is operational unblocking (editor+), not governance.

type QuestionState = "pending" | "answered" | "failed";

type OwnerOverrideCause = "owned-actor" | "unresolvable-actor";
type PendingOwnerOverride = {
  messageId: string;
  answer: string;
  cause: OwnerOverrideCause;
  reason: string;
};

export async function submitDelegationAnswer(
  input: {
    messageId: string;
    workspaceId: string;
    projectId?: string;
    answer: string;
    ownerOverride?: boolean;
    reason?: string;
  },
  fetchImpl: typeof globalThis.fetch = globalThis.fetch
): Promise<{ ok: true } | { ok: false; error: string; overrideCause?: OwnerOverrideCause }> {
  try {
    const response = await fetchImpl(`/api/delegation-messages/${encodeURIComponent(input.messageId)}/answer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspaceId: input.workspaceId,
        projectId: input.projectId ?? null,
        answer: input.answer,
        ...(input.ownerOverride === true ? { ownerOverride: true } : {}),
        reason: input.reason?.trim() || (input.ownerOverride === true
          ? "Explicit owner override confirmed from the dashboard inbox."
          : "Answered from the dashboard inbox.")
      })
    });
    const body: unknown = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = body && typeof body === "object" && "error" in body ? body.error : undefined;
      const error = String(detail ?? response.statusText ?? "Delegation answer failed.");
      const overrideCause = input.ownerOverride !== true && /^Separation of duties:/i.test(error.trim())
        ? /cannot be resolved|cannot be confirmed as independent/i.test(error)
          ? "unresolvable-actor" as const
          : "owned-actor" as const
        : undefined;
      return { ok: false, error, overrideCause };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error && error.message ? error.message : "Could not reach the hub." };
  }
}

function expiryState(expiresAt?: string, nowMs = Date.now()): { label: string; expired: boolean } | undefined {
  if (!expiresAt) return undefined;
  const expiresMs = Date.parse(expiresAt);
  if (Number.isNaN(expiresMs)) return undefined;
  if (expiresMs <= nowMs) return { label: "defaulted", expired: true };

  const minutes = Math.max(1, Math.ceil((expiresMs - nowMs) / 60_000));
  if (minutes < 60) return { label: `defaults in ${minutes}m`, expired: false };

  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return { label: `defaults in ${hours}h${remainingMinutes ? ` ${remainingMinutes}m` : ""}`, expired: false };
}

export function PanelDelegationQuestionsView({
  rows,
  pendingCount,
  error,
  states,
  busyId,
  drafts,
  onDraft,
  onAnswer,
  ownerOverride,
  onOverrideReason,
  onConfirmOwnerOverride,
  onCancelOwnerOverride
}: {
  rows: DelegationQuestionRow[];
  pendingCount: number;
  error?: string;
  states: Record<string, QuestionState>;
  busyId?: string;
  drafts: Record<string, string>;
  onDraft: (id: string, value: string) => void;
  onAnswer: (row: DelegationQuestionRow, answer: string) => void;
  ownerOverride?: PendingOwnerOverride;
  onOverrideReason?: (reason: string) => void;
  onConfirmOwnerOverride?: (row: DelegationQuestionRow) => void;
  onCancelOwnerOverride?: () => void;
}) {
  return (
    <PanelFrame
      index={3}
      title="Delegate Questions"
      viewAllHref={`${APP_BASE}/activity`}
      footer={
        <span className="flex items-center gap-1.5">
          <span
            className={error ? "h-1.5 w-1.5 rounded-full bg-rose-500" : pendingCount > 0 ? "h-1.5 w-1.5 rounded-full bg-amber-500" : "h-1.5 w-1.5 rounded-full bg-emerald-500"}
          />
          {error ? "Pending count unavailable" : `${pendingCount} delegate question${pendingCount === 1 ? "" : "s"} waiting`}
        </span>
      }
    >
      {error ? (
        <div className="space-y-1 px-1 py-3 text-xs text-rose-700 dark:text-rose-300" role="alert">
          <p className="font-medium">Delegate questions unavailable. Pending work may still exist.</p>
          <p className="text-muted-foreground">{error}</p>
        </div>
      ) : rows.length === 0 ? (
        <p className="px-1 py-3 text-xs text-muted-foreground">
          No open questions. Delegates blocked on a decision raise them here mid-run.
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {rows.map((row) => {
            const state = states[row.id] ?? "pending";
            const draft = drafts[row.id] ?? "";
            const answered = state === "answered";
            const expiry = expiryState(row.expiresAt);
            const override = ownerOverride?.messageId === row.id ? ownerOverride : undefined;
            return (
              <li key={row.id} className="py-3">
                <div className="flex items-start gap-2">
                  <AgentIcon surface={row.authorSurface ?? "codex"} size="sm" />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-foreground">{row.body}</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      asked {relativeMinAgo(row.askedMinAgo)}
                      {expiry ? (
                        <>
                          {" · "}
                          <span
                            title={row.expiresAt}
                            className={
                              expiry.expired
                                ? "rounded border border-border bg-muted px-1.5 py-0.5 font-medium text-foreground"
                                : "font-medium text-amber-600 dark:text-amber-400"
                            }
                          >
                            {expiry.label}
                          </span>
                        </>
                      ) : null}
                    </p>
                  </div>
                </div>
                {answered ? (
                  <p className="mt-2 text-xs text-emerald-600 dark:text-emerald-400">Answered.</p>
                ) : override ? (
                  <div className="mt-2 space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-xs dark:border-amber-900/60 dark:bg-amber-950/30">
                    <p role="alert">
                      {override.cause === "unresolvable-actor"
                        ? "The asking actor cannot be resolved, so an independent answer cannot be confirmed."
                        : "You own the agent that asked this question."}
                      {" "}Answering anyway records an explicit owner override on the receipt under your verified identity.
                    </p>
                    <p className="break-words">Answer: {override.answer}</p>
                    <p>Declining leaves the question pending for another editor or its TTL default; it does not send an answer.</p>
                    <label className="block space-y-1">
                      <span>Override note (optional)</span>
                      <Input
                        value={override.reason}
                        onChange={(event) => onOverrideReason?.(event.target.value)}
                        placeholder="Explain why you are answering your delegate"
                        disabled={Boolean(busyId)}
                        className="h-7 text-xs"
                      />
                    </label>
                    <div className="flex items-center gap-2">
                      <Button size="sm" variant="outline" disabled={Boolean(busyId)} onClick={onCancelOwnerOverride}>
                        Decline override
                      </Button>
                      <Button size="sm" disabled={Boolean(busyId)} onClick={() => onConfirmOwnerOverride?.(row)}>
                        {busyId === row.id ? "Sending" : "Answer with owner override"}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <>
                    {row.options.length > 0 ? (
                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        {row.options.map((option) => (
                          <Button
                            key={option}
                            size="sm"
                            variant={option === row.proposedDefault ? "secondary" : "outline"}
                            disabled={Boolean(busyId)}
                            onClick={() => onAnswer(row, option)}
                            className="h-7 text-xs"
                          >
                            {option === row.proposedDefault ? `${option} (default)` : option}
                          </Button>
                        ))}
                      </div>
                    ) : null}
                    <div className="mt-2 flex items-center gap-2">
                      <Input
                        value={draft}
                        onChange={(event) => onDraft(row.id, event.target.value)}
                        placeholder={row.proposedDefault ? `Default: ${row.proposedDefault}` : "Type an answer"}
                        disabled={Boolean(busyId)}
                        className="h-7 text-xs"
                      />
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={Boolean(busyId) || !draft.trim()}
                        onClick={() => onAnswer(row, draft)}
                        className="h-7 text-xs"
                      >
                        {busyId === row.id ? "Sending" : "Answer"}
                      </Button>
                    </div>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </PanelFrame>
  );
}

export function PanelDelegationQuestions({
  rows,
  pendingCount,
  error
}: {
  rows: DelegationQuestionRow[];
  pendingCount: number;
  error?: string;
}) {
  const scope = useHubScope();
  const queryClient = useQueryClient();
  const [states, setStates] = useState<Record<string, QuestionState>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | undefined>();

  const [ownerOverride, setOwnerOverride] = useState<PendingOwnerOverride | undefined>();

  const handleAnswer = async (row: DelegationQuestionRow, answer: string, override = false) => {
    if (!answer.trim() || busyId) return;
    setBusyId(row.id);
    if (!override) setOwnerOverride(undefined);
    const result = await submitDelegationAnswer({
      messageId: row.id,
      workspaceId: row.workspaceId,
      projectId: row.projectId,
      answer,
      ...(override ? { ownerOverride: true, reason: ownerOverride?.reason } : {})
    });
    setBusyId(undefined);
    if (!result.ok) {
      setStates((prev) => ({ ...prev, [row.id]: "failed" }));
      if (result.overrideCause) {
        setOwnerOverride({ messageId: row.id, answer, cause: result.overrideCause, reason: "" });
        return;
      }
      void showErrorToast("Answer failed", { description: result.error });
      return;
    }
    setOwnerOverride(undefined);
    setStates((prev) => ({ ...prev, [row.id]: "answered" }));
    void showSuccessToast("Answered", { description: answer });
    const dashboardScope = {
      workspaceId: scope.workspaceId ?? row.workspaceId,
      projectId: scope.projectId ?? row.projectId ?? null
    };
    void invalidateDelegationQuestionDashboards(queryClient, dashboardScope);
  };

  const answeredHere = rows.filter((row) => states[row.id] === "answered").length;

  return (
    <PanelDelegationQuestionsView
      rows={rows}
      pendingCount={Math.max(0, pendingCount - answeredHere)}
      error={error}
      states={states}
      busyId={busyId}
      drafts={drafts}
      onDraft={(id, value) => setDrafts((prev) => ({ ...prev, [id]: value }))}
      onAnswer={(row, answer) => void handleAnswer(row, answer)}
      ownerOverride={ownerOverride}
      onOverrideReason={(reason) => setOwnerOverride((prev) => prev ? { ...prev, reason } : undefined)}
      onConfirmOwnerOverride={(row) => {
        if (ownerOverride?.messageId === row.id) void handleAnswer(row, ownerOverride.answer, true);
      }}
      onCancelOwnerOverride={() => setOwnerOverride(undefined)}
    />
  );
}
