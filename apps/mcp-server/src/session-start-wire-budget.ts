/**
 * The `hub_session_start` wire budget for `recommendedToolSets`.
 *
 * Deliberately a standalone module with no dependency beyond `@serai/core`: the three callers
 * that need it — `tools/context.ts` (the stdio handler), `server-context.ts` (the stdio
 * dispatcher's post-process) and `http.ts` (the tunnel twin) — cannot share it through
 * `tools/context.ts` without either an import cycle (`tools/context.ts` imports
 * `server-context.ts`) or dragging `server-context.ts`'s module-level `createRuntimeStore()`
 * into the store-injected HTTP transport.
 */
import { countTokens } from "@serai/core";

type RecommendedToolSet = { domain: string; toolNames: string[] };

/**
 * L4 (sptriage-0906): `hub_session_start` used to attach `recommendedToolSets` to the wire
 * payload AFTER the frame had been budgeted/compacted against `maxFrameTokens`. The frame
 * honoured the cap, the response did not, and `diagnostics.budget` reported "within budget"
 * for a payload well over the requested size — the MCP twin of the C11 SessionStart trim lie.
 *
 * `recommendedToolSets` rides the SAME response as the frame, so when the caller sets
 * `maxFrameTokens` it is charged against the SAME budget, measured with the SAME estimator
 * the frame body uses (`countTokens(JSON.stringify(...), "mixed")`). `runtime`, `receipt`,
 * `sessionStart` and `identity` are fixed-size envelope metadata whose size the caller cannot
 * influence, so they deliberately stay OUT of the budget (as they are for the frame itself).
 */
interface RecommendedToolSetsBudgetDiagnostic {
  /** Domain entries before the wire-budget trim. */
  before: number;
  /** Domain entries actually delivered. */
  after: number;
  /** Estimated tokens of the DELIVERED list. */
  tokens: number;
  /** Estimated tokens of the untrimmed list. */
  tokensBefore: number;
  /**
   * How the list was degraded, so the agent can tell "you still see every domain, just
   * without the tool names" from "some domains are gone":
   * - "names-only": every domain survives with `toolNames: []` — the FLOOR shape. The agent
   *   still knows which domains exist and can call `hub_load_tools(domain)` for any of them.
   * - "names-only+dropped": names-only alone still overflowed, so whole entries were dropped.
   */
  mode: "names-only" | "names-only+dropped";
  reason: "combined-over-maxFrameTokens" | "structured-frame-floor-exceeds-maxFrameTokens";
  /** Present when even the delivered floor does not fit — the list is never emptied. */
  atFloor?: true;
  /** Delivered frame including diagnostics, not just its budgeted body. */
  frameWireTokens: number;
  combinedWireTokens: number;
}

function recommendedToolSetsTokens(sets: RecommendedToolSet[]): number {
  return countTokens(JSON.stringify(sets), "mixed");
}

/**
 * Stage-1 degradation: keep EVERY domain, drop only the per-domain tool names. A domain name
 * is the part the agent actually needs at bootstrap (it is the argument to `hub_load_tools`);
 * the tool names are recoverable with one extra call. Measured on the real domain map this is
 * ~300 tokens for 28 domains versus ~1700 for the full list.
 */
function namesOnlyRecommendedToolSets(sets: RecommendedToolSet[]): RecommendedToolSet[] {
  return sets.map((set) => ({ domain: set.domain, toolNames: [] }));
}

function budgetRecommendedToolSets(
  recommendedToolSets: RecommendedToolSet[],
  options: { maxFrameTokens?: number; frameWireTokens: number; frameFloorExceeded: boolean }
): { recommendedToolSets: RecommendedToolSet[]; diagnostic?: RecommendedToolSetsBudgetDiagnostic } {
  // No explicit cap → the caller never asked for a small bootstrap; byte-identical output.
  if (options.maxFrameTokens === undefined || recommendedToolSets.length === 0) {
    return { recommendedToolSets };
  }
  const tokensBefore = recommendedToolSetsTokens(recommendedToolSets);
  const headroom = Math.max(0, options.maxFrameTokens - options.frameWireTokens);
  if (!options.frameFloorExceeded && tokensBefore <= headroom) return { recommendedToolSets };
  const reason = options.frameFloorExceeded
    ? "structured-frame-floor-exceeds-maxFrameTokens" as const
    : "combined-over-maxFrameTokens" as const;
  // Stage 1: names-only across ALL domains, then re-measure.
  const namesOnly = namesOnlyRecommendedToolSets(recommendedToolSets);
  const namesOnlyTokens = recommendedToolSetsTokens(namesOnly);
  // When the frame alone blew its own floor there is no headroom to spend, and dropping
  // domains buys the caller nothing it can spend — the response is over the cap either way.
  // So the floor for that path is the names-only FULL list: the agent keeps the complete
  // domain map (tools, workflows, skills, worklog…) instead of falling off an information
  // cliff onto whichever domain happens to sort first.
  if (options.frameFloorExceeded || namesOnlyTokens <= headroom) {
    return {
      recommendedToolSets: namesOnly,
      diagnostic: {
        before: recommendedToolSets.length,
        after: namesOnly.length,
        tokens: namesOnlyTokens,
        tokensBefore,
        mode: "names-only",
        reason,
        ...(namesOnlyTokens > headroom ? { atFloor: true as const } : {}),
        frameWireTokens: options.frameWireTokens,
        combinedWireTokens: options.frameWireTokens + namesOnlyTokens
      }
    };
  }
  // Stage 2: names-only still does not fit, so drop whole entries.
  // TRIM ORDER: from the TAIL of `buildRecommendedToolSets`'s own output, which sorts
  // ALPHABETICALLY by domain (packages/core/src/context/tools.ts) — the projection carries no
  // relevance/ranking signal, so there is nothing better to sort by. The consequence is stated
  // plainly: this is an alphabetical tail drop (z → a), it is deterministic and stable across
  // calls, and the delivered list is always a prefix of the full projection. If the projection
  // ever gains a ranking signal, trim by that instead and update this comment.
  const trimmed = [...namesOnly];
  while (trimmed.length > 1 && recommendedToolSetsTokens(trimmed) > headroom) trimmed.pop();
  const tokens = recommendedToolSetsTokens(trimmed);
  return {
    recommendedToolSets: trimmed,
    diagnostic: {
      before: recommendedToolSets.length,
      after: trimmed.length,
      tokens,
      tokensBefore,
      mode: "names-only+dropped",
      reason,
      ...(tokens > headroom ? { atFloor: true as const } : {}),
      frameWireTokens: options.frameWireTokens,
      combinedWireTokens: options.frameWireTokens + tokens
    }
  };
}

/**
 * Stamp the wire-budget trim onto the frame's EXISTING `diagnostics.budget` object (both the
 * structured and the compact frame carry one whenever `maxFrameTokens` is set) instead of
 * inventing a top-level response key, so the budget report describes the payload the agent
 * actually receives. Shape-compatible: only an additive optional field.
 *
 * Note: `budget.bodyTokens` keeps reporting FRAME tokens only. A consumer that wants the total
 * delivered cost adds `trimmedRecommendedToolSets.tokens` to it.
 */
function withRecommendedToolSetsBudgetDiagnostic<T extends { diagnostics: { budget?: unknown } }>(
  frame: T,
  trimmedRecommendedToolSets: RecommendedToolSetsBudgetDiagnostic
): T {
  return {
    ...frame,
    diagnostics: {
      ...frame.diagnostics,
      budget: {
        ...((frame.diagnostics.budget as Record<string, unknown> | undefined) ?? {}),
        trimmedRecommendedToolSets
      }
    }
  } as T;
}

function measureResponse<T extends Record<string, unknown>>(
  payload: T,
  diagnostic?: RecommendedToolSetsBudgetDiagnostic
): T {
  // MCP wireTokens describes the whole response. Keep the frame-only cost in the trim
  // diagnostic; both fields affect JSON length, so settle them together after each trim.
  const frame = payload.frame as { diagnostics: Record<string, any> };
  for (let pass = 0; pass < 8; pass += 1) {
    const previousFrameTokens = diagnostic?.frameWireTokens;
    const previousCombinedTokens = diagnostic?.combinedWireTokens;
    const frameWireTokens = diagnostic ? countTokens(JSON.stringify(frame), "mixed") : undefined;
    if (diagnostic && frameWireTokens !== undefined) {
      diagnostic.frameWireTokens = frameWireTokens;
      diagnostic.combinedWireTokens = frameWireTokens + recommendedToolSetsTokens(payload.recommendedToolSets as RecommendedToolSet[]);
    }
    const wire = JSON.stringify(payload);
    const wireBytes = Buffer.byteLength(wire);
    const wireTokens = countTokens(wire, "mixed");
    if (frame.diagnostics.wireBytes === wireBytes && frame.diagnostics.wireTokens === wireTokens &&
        (!diagnostic || (previousFrameTokens === diagnostic.frameWireTokens &&
          previousCombinedTokens === diagnostic.combinedWireTokens))) break;
    frame.diagnostics.wireBytes = wireBytes;
    frame.diagnostics.wireTokens = wireTokens;
  }
  return payload;
}

/**
 * Apply the wire budget to a FINAL `hub_session_start` payload.
 *
 * L4b: the budget has to run on the list the caller actually receives. On the stdio transport
 * the dispatcher post-processes the handler result with `appendProxyRecommendation`, which adds
 * a `proxies` entry and re-sorts the array AFTER the handler returns — so budgeting inside the
 * handler would be measured against a list that no longer exists on the wire. Budgeting is
 * therefore done here, once, on the finished payload, and both transports call it at their own
 * last step: `server-context.ts` right after the proxy append, `http.ts` on its return object.
 * (The alternative — teaching the handler to append the proxy entry itself — would have to
 * plumb `regenerateProxyTools`, the runtime store and the tool-loader mutation it performs down
 * into `tools/context.ts`, inverting the layering for a strictly larger diff.)
 *
 * Everything needed is read back off the payload, so this stays transport-agnostic:
 * `maxFrameTokens` from `frameFallback.requestedMaxFrameTokens` (compact frames do not echo the
 * request) or `frame.diagnostics.budget.requested.maxFrameTokens`, the delivered frame cost from
 * the serialized frame (including hydration diagnostics), and the frame-floor condition from
 * `frameFallback` / `budget.overBudget`. MCP `diagnostics.wireTokens` measures the whole response.
 *
 * `runtime`, `receipt`, `sessionStart`, `session` and `identity` are fixed-size envelope
 * metadata whose size the caller cannot influence, so they deliberately stay OUT of the budget,
 * exactly as they are for the frame itself.
 */
export function applyRecommendedToolSetsWireBudget<T extends Record<string, unknown>>(payload: T): T {
  const sets = payload.recommendedToolSets;
  if (!Array.isArray(sets) || sets.length === 0) return payload;
  const frame = payload.frame as { diagnostics?: Record<string, any> } | undefined;
  if (!frame || typeof frame !== "object") return payload;
  const fallback = payload.frameFallback as { requestedMaxFrameTokens?: number } | undefined;
  const budget = frame.diagnostics?.budget as {
    bodyTokens?: number;
    overBudget?: boolean;
    requested?: { maxFrameTokens?: number };
  } | undefined;
  const maxFrameTokens = typeof fallback?.requestedMaxFrameTokens === "number"
    ? fallback.requestedMaxFrameTokens
    : typeof budget?.requested?.maxFrameTokens === "number"
      ? budget.requested.maxFrameTokens
      : undefined;
  // No cap requested → nothing to charge; the payload is returned byte-identical.
  if (maxFrameTokens === undefined) return payload;
  const stamped = measureResponse({
    ...payload,
    frame: { ...frame, diagnostics: { ...frame.diagnostics } }
  });
  const stampedFrame = stamped.frame as { diagnostics: Record<string, any> };
  const frameWireTokens = countTokens(JSON.stringify(stampedFrame), "mixed");
  const budgeted = budgetRecommendedToolSets(sets as RecommendedToolSet[], {
    maxFrameTokens,
    frameWireTokens,
    frameFloorExceeded: fallback !== undefined || budget?.overBudget === true || frameWireTokens > maxFrameTokens
  });
  if (!budgeted.diagnostic) return stamped;
  const diagnostic = { ...budgeted.diagnostic };
  const recommendedToolSets = [...budgeted.recommendedToolSets];
  const budgetedFrame = withRecommendedToolSetsBudgetDiagnostic(
    stampedFrame as { diagnostics: { budget?: unknown } },
    diagnostic
  ) as { diagnostics: Record<string, any> };
  const frameFloorExceeded = fallback !== undefined || budget?.overBudget === true || frameWireTokens > maxFrameTokens;
  const result = {
    ...stamped,
    frame: budgetedFrame,
    recommendedToolSets
  } as unknown as T;
  measureResponse(result, diagnostic);
  while (!frameFloorExceeded && recommendedToolSets.length > 1 && diagnostic.combinedWireTokens > maxFrameTokens) {
    recommendedToolSets.pop();
    diagnostic.mode = "names-only+dropped";
    diagnostic.after = recommendedToolSets.length;
    diagnostic.tokens = recommendedToolSetsTokens(recommendedToolSets);
    measureResponse(result, diagnostic);
  }
  if (diagnostic.combinedWireTokens > maxFrameTokens) diagnostic.atFloor = true;
  else delete diagnostic.atFloor;
  return measureResponse(result, diagnostic);
}
