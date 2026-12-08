import {
  hydrationSectionsForHookEvent,
  type HookEventName,
  type HubStoreHydrationFacetName
} from "@serai/core/hook";

/**
 * Facet diet for harness hook hydration. PreToolUse fires for EVERY governed
 * tool call, so its hydrate must not pay for store facets its classifier
 * provably never reads — `knowledge` (documents, chunks, memories, facts: all
 * paged to exhaustion) and `execution` (run events, war-room window) dominate
 * refresh latency and grow with the workspace, while the decision path only
 * consumes:
 *
 * - kernel:        workspaces/projects/actors/members/sessions — actor
 *                  single-match (P0.R1) + access checks.
 * - capabilities:  tool catalog, MCP/integration bindings, trust presets —
 *                  tool resolution + user-bound trust rules.
 * - governance:    approvals, receipts (the repetition inspector AND the
 *                  receipt hash chain in appendReceipt read these), policy
 *                  decision events, markings/share grants/crew members,
 *                  owner elevation grants.
 * - host:          harness profiles (enforcement posture) + hook events.
 *
 * SessionStart still compiles the full context bundle. UserPromptSubmit is a
 * cheap staleness check plus right-time skill hints: it needs the bound session,
 * pending gates/questions, hook-event state hashes, active execution state, and
 * knowledge rows for skills/goal skillBoosts.
 */
const PRE_TOOL_CALL_SECTIONS: readonly HubStoreHydrationFacetName[] = ["kernel", "capabilities", "governance", "host"];

/**
 * PostToolUse records against the receipt chain but makes no policy or approval decision, so it
 * names the parts of the broad `governance` alias it reads instead of the alias:
 *
 * - receipts:          appendReceipt chains previousReceiptHash; failure-precedent recall.
 * - policy:            a failed call's precedent recall reads tool-enrichment feedback.
 * - resourceAudience:  resolving the called tool (a catalog tool, or a direct connector call
 *                      re-classified for bypass) checks share grants and crew membership.
 *
 * What it leaves out is tuning (the hosted store answers the active override with a keyed read),
 * approvals and encryption. The branch read trace in hook-core.test.ts pins both halves: no
 * PostToolUse branch reads the dropped facets, and the kept ones are really read.
 */
const POST_TOOL_CALL_SECTIONS: readonly HubStoreHydrationFacetName[] = ["kernel", "capabilities", "receipts", "policy", "resourceAudience", "host"];

/**
 * Subagent lifecycle events read only the harness profile and persist a
 * hash-chained receipt + hook event; kernel stays for actor resolution.
 */
const SUBAGENT_SECTIONS: readonly HubStoreHydrationFacetName[] = ["kernel", "governance", "host"];
const USER_PROMPT_SECTIONS: readonly HubStoreHydrationFacetName[] = ["kernel", "governance", "knowledge", "execution", "host"];

/**
 * Store facets a harness hook event needs hydrated before its decision path
 * runs. `undefined` means a remaining event reads broadly enough — or is a
 * hub-owned audit event rather than a hot harness decision — so scoping would
 * risk a wrong decision. Stop/PreCompact reuse core's lean closeout diet.
 */
export function harnessRefreshSections(eventName: HookEventName): HubStoreHydrationFacetName[] | undefined {
  switch (eventName) {
    case "PreToolUse":
    case "PermissionRequest":
      return [...PRE_TOOL_CALL_SECTIONS];
    case "PostToolUse":
      return [...POST_TOOL_CALL_SECTIONS];
    case "UserPromptSubmit":
      return [...USER_PROMPT_SECTIONS];
    case "SubagentStart":
    case "SubagentStop":
      return [...SUBAGENT_SECTIONS];
    case "Stop":
    case "SessionStart":
    case "PostCompact":
    case "PreCompact": {
      const sections = hydrationSectionsForHookEvent(eventName);
      return sections ? [...sections] : undefined;
    }
    default:
      return undefined;
  }
}
