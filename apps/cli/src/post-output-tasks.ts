/**
 * Work a command chose to run AFTER its output is printed, never before: today only the Jev shadow
 * draw beside `hub receipts`, whose vendor wait must not sit on the listing's critical path.
 * `Hub.finally` drains the queue once the command has printed; a failing task is swallowed, because
 * post-output work can never change what was printed or the exit status. Nothing here persists: a
 * process that dies before draining simply never ran the task.
 */
const pending: Array<() => Promise<void>> = [];

export function deferUntilAfterOutput(task: () => Promise<void>): void {
  pending.push(task);
}

export async function drainPostOutputTasks(): Promise<void> {
  while (pending.length > 0) {
    const task = pending.shift()!;
    try {
      await task();
    } catch {
      // Post-output work is best effort by construction; see the module comment.
    }
  }
}

/** Drop queued work without running it (a command that failed never earned its follow-up). */
export function discardPostOutputTasks(): void {
  pending.length = 0;
}
