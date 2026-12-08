export interface TaskBriefTimeoutPayload {
  error: {
    code: "task_brief_timeout";
    message: string;
    taskId: string;
    timeoutMs: number;
  };
  taskId: string;
  brief: string;
}

export async function boundedTaskBrief<T>(input: {
  taskId: string;
  timeoutMs: number;
  render: () => Promise<T> | T;
  fallback?: () => Promise<Partial<TaskBriefTimeoutPayload>> | Partial<TaskBriefTimeoutPayload>;
}): Promise<T | TaskBriefTimeoutPayload> {
  if (!Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0) {
    throw new Error("task brief --briefTimeoutMs must be a positive number of milliseconds.");
  }

  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(input.render),
      new Promise<TaskBriefTimeoutPayload>((resolve) => {
        timeout = setTimeout(async () => {
          const fallback = (await input.fallback?.()) ?? {};
          resolve({
            taskId: input.taskId,
            brief: `# Delegation Brief\n\nTask: ${input.taskId}\n\nFull brief unavailable: rendering exceeded ${input.timeoutMs}ms.`,
            ...fallback,
            error: {
              code: "task_brief_timeout",
              message: `task brief ${input.taskId} exceeded ${input.timeoutMs}ms.`,
              taskId: input.taskId,
              timeoutMs: input.timeoutMs
            }
          });
        }, input.timeoutMs);
      })
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}
