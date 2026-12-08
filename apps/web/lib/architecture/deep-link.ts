// Deep links for serai.run/architecture: `?node=<id>` opens a piece, `?flow=<id>` loads a spine
// flow, `?lang=tr|en` picks the language. Unknown ids are ignored — a stale or hand-typed link
// degrades to the plain map, never to an error or an empty panel.

import { findFlow } from "./flows";
import { parseLocale } from "./locale";
import type { ArchitectureMap, Locale } from "./types";

export interface ArchDeepLink {
  locale?: Locale;
  nodeId?: string;
  flowId?: string;
}

function toParams(search: string | URLSearchParams): URLSearchParams {
  return typeof search === "string" ? new URLSearchParams(search) : search;
}

export function parseDeepLink(
  search: string | URLSearchParams,
  map: Pick<ArchitectureMap, "nodes" | "flows">
): ArchDeepLink {
  const params = toParams(search);
  const link: ArchDeepLink = {};
  const locale = parseLocale(params.get("lang"));
  if (locale) link.locale = locale;
  const nodeParam = params.get("node")?.trim();
  if (nodeParam && map.nodes.some((node) => node.id === nodeParam)) link.nodeId = nodeParam;
  const flow = findFlow(map.flows, params.get("flow"));
  if (flow) link.flowId = flow.id;
  return link;
}

/**
 * Apply a patch to the current query string, keeping every unrelated parameter. `null` removes a
 * key, `undefined` leaves it untouched. Returns `""` or a string starting with `?`.
 */
export function patchSearch(
  current: string,
  patch: { lang?: Locale | null; node?: string | null; flow?: string | null }
): string {
  const params = new URLSearchParams(current);
  for (const key of ["lang", "node", "flow"] as const) {
    const value = patch[key];
    if (value === undefined) continue;
    if (value === null || value === "") params.delete(key);
    else params.set(key, value);
  }
  const serialized = params.toString();
  return serialized ? `?${serialized}` : "";
}
