import { authenticateMcpRequest } from "../auth.js";
import { isWorklogEntryKind, listWorklogEntries } from "@serai/core";
import { z } from "zod";
import {
  agentSurfaceSchema,
  authInputSchema,
  jsonResponse,
  registerTool,
} from "../server-context.js";

const refsSchema = z.object({
  receiptIds: z.array(z.string()).optional(),
  commits: z.array(z.string()).optional(),
  docs: z.array(z.string()).optional(),
  tasks: z.array(z.string()).optional(),
  links: z.array(z.string()).optional()
}).optional();

export function registerWorklogTools(): void {
  registerTool(
    "hub_append_worklog",
    "Append a durable worklog entry for a decision, milestone, or direction change. Receipt-backed and append-only; use it for handoff-critical context.",
    {
      workspaceId: z.string().optional(),
      projectId: z.string().optional(),
      actorId: z.string().optional(),
      surface: agentSurfaceSchema.default("mcp"),
      kind: z.enum(["decision", "milestone", "direction"]),
      title: z.string().min(1),
      summary: z.string().min(1),
      refs: refsSchema,
      global: z.boolean().optional(),
      recordedAt: z.string().optional(),
      sessionId: z.string().optional(),
      ...authInputSchema
    },
    async (input, handlerContext) => {
      const auth = authenticateMcpRequest(input);
      const actorId = auth.actorId;
      if (!actorId) {
        throw new Error("hub_append_worklog requires actorId or a hub token bound to an actor.");
      }
      const result = handlerContext.store.createWorklogEntry({
        dataset: handlerContext.store.snapshot(),
        workspaceId: auth.workspaceId,
        projectId: input.global ? undefined : input.projectId,
        actorId,
        surface: input.surface,
        sessionId: input.sessionId,
        kind: input.kind,
        title: input.title,
        summary: input.summary,
        refs: input.refs,
        recordedAt: input.recordedAt
      });
      return jsonResponse({ entry: result.record, receipt: result.receipt });
    }
  );

  registerTool(
    "hub_get_worklog",
    "Read recent worklog entries for the current workspace/project scope, newest-first. Project scope includes workspace-global entries. since accepts an ISO-8601 timestamp with a zone, or a YYYY-MM-DD date read as UTC midnight; a time without a zone is refused.",
    {
      workspaceId: z.string().optional(),
      projectId: z.string().optional(),
      actorId: z.string().optional(),
      kind: z.enum(["decision", "milestone", "direction"]).optional(),
      since: z.string().optional(),
      limit: z.number().int().positive().max(500).optional(),
      global: z.boolean().optional(),
      ...authInputSchema
    },
    async (input, handlerContext) => {
      const auth = authenticateMcpRequest(input);
      if (input.kind !== undefined && !isWorklogEntryKind(input.kind)) {
        throw new Error("Worklog kind must be one of: decision, milestone, direction.");
      }
      const worklog = listWorklogEntries(handlerContext.store.snapshot(), {
        workspaceId: auth.workspaceId,
        projectId: input.global ? undefined : input.projectId,
        kind: input.kind,
        since: input.since,
        limit: input.limit
      });
      return jsonResponse({ worklog });
    }
  );
}
