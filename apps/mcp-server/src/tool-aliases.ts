// Moved verbatim out of server-context.ts (A-MCP-SERVER-CONTEXT-LEAVES). server-context
// keeps the public registerToolAlias(alias, canonical, options) and supplies the
// registered-tool predicate (toolLoader entry or HUB_TOOL_DOMAIN_MAP) for the shadow guard.
// ---------------------------------------------------------------------------
// One-release tool aliases (DESIGN autoskill-0912 §10 A9).
//
// A renamed public MCP tool keeps its OLD name dispatchable for one release
// without paying for it twice. An alias:
//   • has NO loader entry, so it is absent from tools/list, from the published
//     schema, and from the description budget the rename is shrinking;
//   • is dispatchable by tools/call AND by hub_call (both enter
//     dispatchActiveToolCall, which resolves the alias first);
//   • resolves to its canonical BEFORE any domain/hydration/effect lookup, so
//     the alias needs no HUB_TOOL_DOMAIN_MAP entry of its own and the
//     map-covers-exactly-the-registered-tools invariant stays true;
//   • stamps `_deprecated` on every response so a caller that never reads a
//     changelog still learns the new name from its own output.
//
// Every package in this repo is version 0.0.0 and ships by commit, so there is
// no semver tag to name: the removal gate is the wave tag from the skill-system
// roadmap (DESIGN §11 consolidated roadmap) — the aliases come out when W3 lands.
export const DEPRECATED_TOOL_ALIAS_REMOVE_AFTER = "autoskill-w3";

export type DeprecatedToolAlias = {
  canonical: string;
  removeAfter: string;
  /** Fields the alias IMPOSES on the canonical (e.g. plan = sync with dryRun). */
  inputOverride?: Record<string, unknown>;
};

const deprecatedToolAliases = new Map<string, DeprecatedToolAlias>();

/**
 * Register an old tool name as a dispatch-only alias of a canonical tool.
 * `isRegisteredTool` is REQUIRED (no fail-open default): the shadow guard below
 * needs the live tool registry, which server-context owns.
 */
export function registerDeprecatedToolAlias(
  alias: string,
  canonical: string,
  options: { inputOverride?: Record<string, unknown>; removeAfter?: string },
  isRegisteredTool: (name: string) => boolean
): void {
  if (alias === canonical) throw new Error(`Tool alias ${alias} cannot target itself.`);
  // Alias resolution runs BEFORE every entry lookup, so an alias that shadows a real
  // tool would make that tool permanently unreachable under its own name.
  if (isRegisteredTool(alias)) {
    throw new Error(`Tool alias ${alias} shadows a registered tool; an alias must be a retired name.`);
  }
  deprecatedToolAliases.set(alias, {
    canonical,
    removeAfter: options.removeAfter ?? DEPRECATED_TOOL_ALIAS_REMOVE_AFTER,
    ...(options.inputOverride ? { inputOverride: options.inputOverride } : {})
  });
}

export function deprecatedToolAliasFor(name: string): DeprecatedToolAlias | undefined {
  return deprecatedToolAliases.get(name);
}

/** Registered alias names. Never published; used for reserved-name and doctor checks. */
export function deprecatedToolAliasNames(): string[] {
  return [...deprecatedToolAliases.keys()].sort();
}

/** The canonical target of a name, or the name itself when it is not an alias. */
export function canonicalToolName(name: string): string {
  return deprecatedToolAliases.get(name)?.canonical ?? name;
}

/**
 * Stamp the deprecation notice on a result reached through an alias. The notice
 * rides BOTH channels: a sibling field on the MCP result (for clients that read
 * structured fields) and, when the text body is a JSON object, inside that body
 * (the channel agents actually read). A non-JSON body keeps its exact bytes.
 */
export function withDeprecatedAliasNotice(result: unknown, alias: string, target: DeprecatedToolAlias): unknown {
  const notice = { alias, use: target.canonical, removeAfter: target.removeAfter };
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const record = result as Record<string, unknown>;
  let content = Array.isArray(record.content) ? record.content : undefined;
  const first = content?.[0] as { type?: string; text?: string } | undefined;
  if (content && first?.type === "text" && typeof first.text === "string") {
    try {
      const parsed = JSON.parse(first.text) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        content = [
          { ...first, text: JSON.stringify({ ...(parsed as Record<string, unknown>), _deprecated: notice }) },
          ...content.slice(1)
        ];
      }
    } catch {
      // Not a JSON body (bare text / pre-serialized report): leave the bytes alone.
    }
  }
  return { ...record, ...(content ? { content } : {}), _deprecated: notice };
}
