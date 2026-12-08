import { authenticateMcpRequest } from "../auth.js";
import {
  CAPABILITY_CARDS,
  buildCoachSuggestions,
  coachSignalClassFromSuggestionKey,
  computeDomainUsage
} from "@serai/core";
import { z } from "zod";
import {
  authInputSchema,
  jsonResponse,
  registerTool,
} from "../server-context.js";

/**
 * coach domain tools. Serai Coach surfaces deterministic, advisory suggestions
 * (verdict stays null — the hub proposes, the agent decides) and records the
 * durable dismissal/suppression that stops a rejected suggestion from recurring.
 * Lazily registered via hub_load_tools("coach") — not a bootstrap tool.
 */
export function registerCoachTools(): void {


registerTool(
  "hub_coach_cards",
  "List authored Serai Coach capability cards (slug/title/oneLiner/domains/depth only; no full bodies).",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    authenticateMcpRequest(input);
    return jsonResponse({
      cards: CAPABILITY_CARDS.map((card) => ({
        slug: card.slug,
        title: card.title,
        oneLiner: card.oneLiner,
        domains: card.domains,
        depth: card.depth
      }))
    });
  }
);


registerTool(
  "hub_coach_suggestions",
  "List Serai Coach suggestions for a workspace/project — advisory teachable moments (repeated workflows worth forging, an unused safety checkpoint) the agent can act on. verdict is always null.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    seatId: z.string().optional(),
    promptTokens: z.array(z.string()).optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const actorId = auth.actorId;
    const dataset = handlerContext.store.snapshot();
    const scopedReceipts = dataset.receipts.filter((receipt) =>
      receipt.workspaceId === auth.workspaceId &&
      (!input.projectId || !receipt.projectId || receipt.projectId === input.projectId)
    );
    const suggestions = buildCoachSuggestions({
      dataset,
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      seatId: input.seatId ?? actorId,
      laneRole: process.env.SERAI_LANE_ROLE,
      promptTokens: input.promptTokens,
      domainUsage: computeDomainUsage(scopedReceipts)
    });
    return jsonResponse({ suggestions });
  }
);


registerTool(
  "hub_coach_dismiss",
  "Dismiss (or snooze/accept) a Serai Coach suggestion. Records a durable suppression so the same suggestionKey is never re-surfaced. Pass ttlExpiresAt as an ISO-8601 timestamp with a zone and status 'snoozed' for a temporary dismissal.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    seatId: z.string().optional(),
    suggestionKey: z.string(),
    signalClass: z.enum([
      "skill-forge-cluster",
      "checkpoint-unused",
      "skill-match",
      "capability-unused",
      "capability-moment"
    ]).optional(),
    status: z.enum(["dismissed", "accepted", "snoozed"]).optional(),
    reasonCode: z.string().optional(),
    ttlExpiresAt: z.string().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const actorId = auth.actorId;
    if (!actorId) {
      throw new Error("hub_coach_dismiss requires actorId or a hub token bound to an actor.");
    }
    const signalClass = input.signalClass ?? coachSignalClassFromSuggestionKey(input.suggestionKey);
    const result = handlerContext.store.createCoachSuppression({
      dataset: handlerContext.store.snapshot(),
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId,
      seatId: input.seatId ?? actorId,
      suggestionKey: input.suggestionKey,
      signalClass,
      status: input.status,
      reasonCode: input.reasonCode,
      ttlExpiresAt: input.ttlExpiresAt
    });
    return jsonResponse(result);
  }
);

}
