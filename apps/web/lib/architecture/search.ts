// Map search: fold text so a visitor finds a piece however they type it, in either language. Case, accents and the
// Turkish dotted/dotless i all collapse — `İzin`, `izin`, `IZIN` and `ızın` meet on the same key,
// and `onay` finds `Onay`, `ONAY` or `önay`. Lower-casing uses the active locale's rules first
// (`I → ı` in Turkish, `I → i` in English) and then folds the remaining marks, so the result is
// the same set of matches in either language.

import { pickLocalized } from "./locale";
import type { ArchNode, Locale } from "./types";

const COMBINING_MARKS = /[̀-ͯ]/g;

/** Fold text into a search key: locale-aware lower case, stripped diacritics, `ı → i`. */
export function foldForSearch(text: string, locale: Locale): string {
  return text
    .toLocaleLowerCase(locale === "tr" ? "tr" : "en")
    .normalize("NFD")
    .replace(COMBINING_MARKS, "")
    .replace(/ı/g, "i")
    .replace(/\s+/g, " ")
    .trim();
}

/** Split a query into folded tokens; empty when the query is blank. */
export function searchTokens(query: string, locale: Locale): string[] {
  return foldForSearch(query, locale).split(" ").filter(Boolean);
}

/** The searchable text of a node in one locale: label, purpose and "what it does" bullets. */
export function nodeSearchText(node: ArchNode, locale: Locale): string {
  return [node.label, node.purpose, ...node.does].map((value) => pickLocalized(value, locale)).join(" • ");
}

const OTHER_LOCALE: Record<Locale, Locale> = { en: "tr", tr: "en" };

export interface NodeSearchResult {
  /** Every matching node id, in either language. */
  matches: Set<string>;
  /**
   * The same ids, best first: nodes matching in the active language, then nodes matching only
   * in the other one; within each group, in `visualOrder` (the order the page shows them).
   */
  ranked: string[];
}

/**
 * Search the map in BOTH languages so a visitor finds a piece whatever language they type in
 * ("receipt" finds Makbuzlar on the Turkish page, "makbuz" works on the English one). A node
 * matches when every token appears in its text in one language (tokens are not mixed across
 * languages). Returns `null` for a blank query: no search is running, so nothing should dim.
 */
export function searchNodes(
  nodes: readonly ArchNode[],
  query: string,
  locale: Locale,
  visualOrder: readonly string[] = nodes.map((node) => node.id)
): NodeSearchResult | null {
  const tokens = searchTokens(query, locale);
  if (tokens.length === 0) return null;
  const other = OTHER_LOCALE[locale];
  const position = new Map(visualOrder.map((id, at) => [id, at]));
  const hits: Array<{ id: string; tier: number; at: number }> = [];
  nodes.forEach((node, index) => {
    const matchesIn = (lang: Locale) => {
      const haystack = foldForSearch(nodeSearchText(node, lang), lang);
      return tokens.every((token) => haystack.includes(token));
    };
    const tier = matchesIn(locale) ? 0 : matchesIn(other) ? 1 : -1;
    if (tier >= 0) hits.push({ id: node.id, tier, at: position.get(node.id) ?? visualOrder.length + index });
  });
  hits.sort((a, b) => a.tier - b.tier || a.at - b.at);
  const ranked = [...new Set(hits.map((hit) => hit.id))];
  return { matches: new Set(ranked), ranked };
}

/** Ids of the nodes matching `query` in either language, or `null` for a blank query. */
export function matchNodes(nodes: readonly ArchNode[], query: string, locale: Locale): Set<string> | null {
  return searchNodes(nodes, query, locale)?.matches ?? null;
}
