import { authenticateMcpRequest } from "../auth.js";
import { computeGovernanceRoi, computeHubHealth, parseIsoInstant, scopeReceipts } from "@serai/core";
import { z } from "zod";
import {
  authInputSchema,
  jsonResponse,
  registerTool,
} from "../server-context.js";

/** health domain tools — read-only computed projections across existing hub streams. */
export function registerHealthTools(): void {

registerTool(
  "hub_count_hook_events",
  "Count scoped hook events and tool-call receipts in an inclusive time window without returning metadata rows. Read-only.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    since: z.string(),
    until: z.string().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const until = input.until ?? new Date().toISOString();
    const sinceInstant = parseIsoInstant(input.since);
    const untilInstant = parseIsoInstant(until);
    if (sinceInstant === null) throw new Error("since must be a strict ISO-8601 timestamp.");
    if (untilInstant === null) throw new Error("until must be a strict ISO-8601 timestamp.");
    if (sinceInstant.epochNanos > untilInstant.epochNanos) {
      throw new Error("since must be at or before until.");
    }
    const counts = await handlerContext.store.countLedgerWindow({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      since: input.since,
      until
    });
    for (const value of Object.values(counts)) {
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new Error("Hook-event count storage returned an invalid count.");
      }
    }
    return jsonResponse({
      scope: { workspaceId: auth.workspaceId, ...(input.projectId ? { projectId: input.projectId } : {}) },
      window: { since: input.since, until },
      counts
    });
  }
);


registerTool(
  "hub_health",
  "Return computed-on-read hub health axes for the authenticated workspace/project scope. Read-only; no bench artifact adjacency.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    return jsonResponse(computeHubHealth(handlerContext.store.snapshot(), {
      workspaceId: auth.workspaceId,
      projectId: input.projectId
    }));
  }
);

registerTool(
  "hub_get_governance_roi",
  "Return the receipt-native governance ROI projection for the authenticated workspace/project scope. Read-only; never runs a model or mutates state.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const receipts = scopeReceipts(handlerContext.store.snapshot().receipts, {
      workspaceId: auth.workspaceId,
      projectId: input.projectId
    });
    return jsonResponse({
      command: "roi",
      scope: { workspaceId: auth.workspaceId, projectId: input.projectId },
      ...computeGovernanceRoi(receipts)
    });
  }
);


}
