"use client";

import { useState } from "react";
import { Send } from "lucide-react";
import { composerNoticeFromResponse, type ComposerNotice } from "./task-composer-notice";

// Non-coder intake valve (Gap 1, ORG_MIND_STRATEGY §3). A self-contained POST form — mirrors
// gate-editor.tsx — that lets a write-capable web human ORIGINATE governed work. It sends a
// free-form brief through the SAME /api/graph/mutations envelope every other web write rides, as
// an `enqueue_task` mutation. The hub only enqueues a PENDING task + serves context; no model runs
// here. The verified session envelope authorizes the write, while the body actorId explicitly
// identifies its originator; the route requires both scoped authorization and an explicit actor.
// Only a genuinely bound seat may originate — the owner-id fallback stays fail-closed.
export type TaskComposerProps = {
  workspaceId: string;
  projectId: string;
  actorId: string;
  ownedSeatId: string | null;
  onEnqueued?: (taskId: string) => void;
};

export function buildTaskComposerMutationBody(
  props: Pick<TaskComposerProps, "workspaceId" | "projectId" | "actorId" | "ownedSeatId">,
  brief: string
) {
  if (!props.ownedSeatId) return null;
  return {
    workspaceId: props.workspaceId,
    projectId: props.projectId,
    actorId: props.actorId,
    mutationType: "enqueue_task" as const,
    params: { brief: brief.trim() }
  };
}

export function TaskComposer(props: TaskComposerProps) {
  const [brief, setBrief] = useState("");
  const [notice, setNotice] = useState<ComposerNotice | null>(null);
  const [working, setWorking] = useState(false);
  const canOriginate = Boolean(props.ownedSeatId);

  const submit = async () => {
    const trimmed = brief.trim();
    const mutationBody = buildTaskComposerMutationBody(props, trimmed);
    if (!trimmed || working || !mutationBody) return;
    setWorking(true);
    setNotice(null);
    try {
      const res = await fetch("/api/graph/mutations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(mutationBody)
      });
      const body = (await res.json().catch(() => ({}))) as unknown;
      const result = composerNoticeFromResponse(res.status, body);
      setNotice(result);
      if (result.taskId) {
        // Keep any next-task draft written while this request was in flight.
        setBrief((current) => current === brief ? "" : current);
        props.onEnqueued?.(result.taskId);
      }
    } catch (error) {
      setNotice({ tone: "error", message: error instanceof Error ? error.message : "Could not enqueue the task." });
    } finally {
      setWorking(false);
    }
  };

  return (
    <div className="space-y-2 rounded-lg border border-border bg-muted/20 p-3">
      <label htmlFor="task-composer-brief" className="flex items-center gap-1.5 text-sm font-medium text-foreground">
        <Send className="h-3.5 w-3.5" /> Originate a task
      </label>
      <p className="text-xs text-muted-foreground">
        Describe the work in plain language. The hub enqueues a governed, PENDING task — a connected
        agent claims and runs it. Nothing executes until then; governed tools wait for approval first.
      </p>
      {!canOriginate && (
        <p id="task-composer-seat-required" className="text-xs text-amber-700" role="status">
          Connect an agent seat to originate tasks.
        </p>
      )}
      <textarea
        id="task-composer-brief"
        aria-describedby={!canOriginate ? "task-composer-seat-required" : undefined}
        disabled={!canOriginate}
        value={brief}
        onChange={(e) => {
          setBrief(e.target.value);
          if (notice) setNotice(null);
        }}
        rows={3}
        placeholder="e.g. Draft and schedule the Q3 launch thread, then summarize the replies."
        className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm"
      />
      <div className="flex items-center justify-between gap-3">
        <button
          type="button"
          disabled={!canOriginate || working || !brief.trim()}
          onClick={() => void submit()}
          className="rounded-md border border-border bg-foreground px-3 py-1.5 text-xs font-medium text-background hover:opacity-90 disabled:opacity-50"
        >
          {working ? "Enqueuing…" : "Enqueue task"}
        </button>
        {notice && (
          <p
            className={notice.tone === "error" ? "text-[11px] text-red-600" : "text-[11px] text-emerald-600"}
            role={notice.tone === "error" ? "alert" : "status"}
          >
            {notice.message}
          </p>
        )}
      </div>
    </div>
  );
}
