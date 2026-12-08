// Pure, DOM-free helper for the non-coder task composer (Gap 1 intake valve). It maps a
// /api/graph/mutations response (the nested { source, result, snapshot } envelope from the DAO)
// onto a user-facing notice. Kept separate from the React component so the load-bearing logic —
// the 200/400/401/403/409/default branches and the nested-shape read — is unit-tested without a DOM.
//
// The composer NEVER claims a view auto-refreshed: the default Activity (Live) tab is raw-fetch,
// not react-query, so on success it only reports the PENDING task lands in Activity → History and
// runs once an agent claims it (tasks targeting a governed tool wait for approval first).

export interface ComposerNotice {
  tone: "pending" | "error";
  message: string;
  taskId?: string;
  receiptId?: string;
}

export function composerNoticeFromResponse(status: number, body: unknown): ComposerNotice {
  const b = (body ?? {}) as Record<string, unknown>;

  if (status === 200 && b.result) {
    const r = b.result as {
      applied: boolean;
      idempotent?: boolean;
      resourceId?: string;
      receipt?: { id?: string };
      decisionReason?: string;
    };
    if (r.applied) {
      return {
        tone: "pending",
        message: r.idempotent
          ? "This task was already enqueued — no duplicate was created."
          : "Task enqueued (PENDING). It shows in Activity → History and runs once an agent claims it; tasks targeting a governed tool wait for approval first.",
        taskId: r.resourceId,
        receiptId: r.receipt?.id
      };
    }
    // Applied === false: the mutation recorded a receipt but governed state is held (e.g. a
    // denied/needs-approval decision). Surface the reason, still a non-error "pending" tone.
    return {
      tone: "pending",
      message: r.decisionReason
        ? `Held before it can run: ${r.decisionReason}`
        : "Held for approval before it can be claimed.",
      receiptId: r.receipt?.id
    };
  }

  if (status === 401) {
    return { tone: "error", message: "Your session expired — sign in again to enqueue a task." };
  }
  if (status === 403) {
    return {
      tone: "error",
      message: String(b.error ?? "You need a write-capable seat (editor or above) to enqueue tasks.")
    };
  }
  if (status === 409) {
    return { tone: "error", message: "This view is out of date — refresh and try again." };
  }
  if (status === 400) {
    return { tone: "error", message: String(b.error ?? "Could not enqueue the task — check the brief and try again.") };
  }
  return { tone: "error", message: String(b.error ?? "Could not enqueue the task.") };
}
