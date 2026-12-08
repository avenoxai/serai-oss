"use client";

import { useEffect, useMemo, useState } from "react";
import { Command as CommandPrimitive } from "cmdk";
import { FileText, Terminal } from "lucide-react";
import {
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut
} from "@/components/ui/command";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

// ---------------------------------------------------------------------------
// Plain prop shapes — defined locally so the component stays decoupled from the
// documents DAO. The integrator maps real data onto these shapes.
// ---------------------------------------------------------------------------

/** A document the quick-switcher can rank and jump to. */
export type PaletteDocument = {
  id: string;
  path: string;
  title: string;
  kind?: string;
  updatedAt?: string;
};

/** A runnable command surfaced in `>` command mode. */
export type PaletteCommand = {
  id: string;
  label: string;
  hint?: string;
  keywords?: string;
  run: () => void;
};

/** A body-search hit returned by the optional async fallback. */
export type PaletteSearchHit = {
  documentId: string;
  title: string;
  path: string;
};

// ---------------------------------------------------------------------------
// PURE LOGIC — total, deterministic, hook-free, unit-testable.
// ---------------------------------------------------------------------------

/**
 * Score a single haystack against a lowercased needle.
 * Higher is better. Returns -1 for no match so callers can drop it.
 *
 * Tiering (high → low):
 *   3 — prefix match (haystack starts with needle)
 *   2 — word-boundary match (needle starts at a non-alphanumeric boundary)
 *   1 — mid-substring match
 *  -1 — no match
 */
function scoreField(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  const hay = haystack.toLowerCase();
  const idx = hay.indexOf(needle);
  if (idx === -1) return -1;
  if (idx === 0) return 3;
  const prev = hay.charCodeAt(idx - 1);
  // word boundary === preceding char is not [a-z0-9]
  const isAlnum = (c: number) => (c >= 97 && c <= 122) || (c >= 48 && c <= 57);
  if (!isAlnum(prev)) return 2;
  return 1;
}

/**
 * Combined score for a document over its title + path. Title matches outrank
 * path matches at the same tier (title weighted higher). Returns -1 if neither
 * field matches the needle.
 */
function scoreDocument(doc: PaletteDocument, needle: string): number {
  const titleScore = scoreField(doc.title, needle);
  const pathScore = scoreField(doc.path, needle);
  if (titleScore === -1 && pathScore === -1) return -1;
  // Title weighted above path; both tiers preserved in the magnitude.
  const t = titleScore === -1 ? 0 : titleScore * 10;
  const p = pathScore === -1 ? 0 : pathScore;
  return t + p;
}

/**
 * Fuzzy/substring rank documents by a query over title + path
 * (case-insensitive). Prefix and word-boundary matches rank above mid-substring
 * matches. The result is ALWAYS a subset of `docs` (the gating guard) — no
 * document outside the passed array is ever produced.
 *
 * `leadIds` (pinned, then recently-opened) float to the TOP of the empty-query
 * quick-switcher, in the given order, before the remaining documents in input
 * order — mirroring Obsidian's quick-switcher leading with pinned/recent files.
 * Ids not present in `docs` are ignored (the subset guarantee holds). For a
 * non-empty query, ranking is by match quality only — leadIds do not apply.
 *
 * Total and deterministic: stable secondary ordering by original index keeps
 * equal-scoring documents in input order.
 */
export function rankDocuments(
  query: string,
  docs: Array<PaletteDocument>,
  limit = 50,
  leadIds: readonly string[] = []
): Array<PaletteDocument> {
  const cap = limit < 0 ? 0 : limit;
  const needle = query.trim().toLowerCase();

  if (needle.length === 0) {
    if (leadIds.length === 0) return docs.slice(0, cap);
    const byId = new Map(docs.map((doc) => [doc.id, doc] as const));
    const ordered: Array<PaletteDocument> = [];
    const used = new Set<string>();
    for (const id of leadIds) {
      const doc = byId.get(id);
      if (doc && !used.has(id)) {
        used.add(id);
        ordered.push(doc);
      }
    }
    for (const doc of docs) {
      if (!used.has(doc.id)) ordered.push(doc);
    }
    return ordered.slice(0, cap);
  }

  const scored: Array<{ doc: PaletteDocument; score: number; index: number }> = [];
  for (let i = 0; i < docs.length; i++) {
    const doc = docs[i]!;
    const score = scoreDocument(doc, needle);
    if (score > 0) scored.push({ doc, score, index: i });
  }

  scored.sort((a, b) => (b.score - a.score) || (a.index - b.index));

  return scored.slice(0, cap).map((entry) => entry.doc);
}

/**
 * Substring-filter commands by a query over label + keywords
 * (case-insensitive). An empty/whitespace query returns all commands in input
 * order. The result is always a subset of `commands`.
 *
 * Note: the leading `>` that switches the palette into command mode is the
 * COMPONENT's concern — call this with the residual text after the `>`.
 */
export function filterCommands<C extends { id: string; label: string; keywords?: string }>(
  query: string,
  commands: Array<C>
): Array<C> {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return commands.slice();
  return commands.filter((command) => {
    const hay = `${command.label} ${command.keywords ?? ""}`.toLowerCase();
    return hay.includes(needle);
  });
}

// ---------------------------------------------------------------------------
// COMPONENT — cmdk shell over the ranking helpers above. The offline callback
// harness also covers async search ownership; browser focus is a separate concern.
// ---------------------------------------------------------------------------

export type CommandPaletteProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  documents: Array<PaletteDocument>;
  onSelectDocument: (id: string) => void;
  commands: Array<PaletteCommand>;
  /** Optional debounced body-search fallback merged into quick-switcher results. */
  onSearch?: (query: string) => Promise<Array<PaletteSearchHit>>;
  /** Ordered ids (pinned, then recent) floated to the top of the empty-query quick-switcher. */
  leadIds?: readonly string[];
};

const COMMAND_PREFIX = ">";
const SEARCH_DEBOUNCE_MS = 200;

export function CommandPalette({
  open,
  onOpenChange,
  documents,
  onSelectDocument,
  commands,
  onSearch,
  leadIds = []
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [searchResult, setSearchResult] = useState<{
    query: string;
    search: NonNullable<CommandPaletteProps["onSearch"]>;
    hits: PaletteSearchHit[];
  } | null>(null);

  const isCommandMode = query.startsWith(COMMAND_PREFIX);
  // Residual text after the leading '>' drives command filtering.
  const commandQuery = isCommandMode ? query.slice(COMMAND_PREFIX.length) : "";
  // A completed response must still belong to both the query and its source.
  // Effect cleanup alone cannot remove already-rendered hits during a new search.
  const hits = open && !isCommandMode && searchResult?.query === query.trim() && searchResult.search === onSearch
    ? searchResult.hits
    : [];

  // Reset transient state whenever the dialog closes so a reopen starts clean.
  useEffect(() => {
    if (!open) {
      setQuery("");
      setSearchResult(null);
    }
  }, [open]);

  // Debounced body-search fallback. Skipped in command mode and when no query.
  useEffect(() => {
    if (!open || !onSearch || isCommandMode) {
      setSearchResult(null);
      return;
    }
    const trimmed = query.trim();
    if (trimmed.length === 0) {
      setSearchResult(null);
      return;
    }
    setSearchResult((current) => current?.query === trimmed && current.search === onSearch ? current : null);
    let cancelled = false;
    const handle = setTimeout(async () => {
      try {
        const results = await onSearch(trimmed);
        if (!cancelled) setSearchResult({ query: trimmed, search: onSearch, hits: results });
      } catch {
        if (!cancelled) setSearchResult(null);
      }
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(handle);
    };
  }, [open, query, isCommandMode, onSearch]);

  const ranked = useMemo(() => rankDocuments(query, documents, 50, leadIds), [query, documents, leadIds]);
  const filteredCommands = useMemo(
    () => filterCommands(commandQuery, commands),
    [commandQuery, commands]
  );

  // Merge ranked quick-switcher docs with async body-search hits, deduped by id.
  // Local ranked docs win; body-search hits only fill in ids not already present.
  const mergedDocs = useMemo(() => {
    const seen = new Set(ranked.map((doc) => doc.id));
    const extras: Array<PaletteDocument> = [];
    for (const hit of hits) {
      if (seen.has(hit.documentId)) continue;
      seen.add(hit.documentId);
      extras.push({ id: hit.documentId, title: hit.title, path: hit.path });
    }
    return [...ranked, ...extras];
  }, [ranked, hits]);

  const handleSelectDocument = (id: string) => {
    onSelectDocument(id);
    onOpenChange(false);
  };

  const handleRunCommand = (command: PaletteCommand) => {
    command.run();
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="overflow-hidden p-0">
        <DialogTitle className="sr-only">Command palette</DialogTitle>
        <DialogDescription className="sr-only">
          Jump to a document, or type &gt; to run a command.
        </DialogDescription>
        {/*
          cmdk's built-in filtering is disabled (shouldFilter={false}) — ranking
          and filtering is owned by rankDocuments/filterCommands above. Items use
          their id as the cmdk `value` purely for keyboard selection identity.
        */}
        <CommandPrimitive
          shouldFilter={false}
          className={cn(
            "flex h-full w-full flex-col overflow-hidden rounded-md bg-popover text-popover-foreground",
            "[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground [&_[cmdk-group]]:px-2 [&_[cmdk-input-wrapper]_svg]:h-5 [&_[cmdk-input-wrapper]_svg]:w-5 [&_[cmdk-input]]:h-12 [&_[cmdk-item]]:px-2 [&_[cmdk-item]]:py-3 [&_[cmdk-item]_svg]:h-5 [&_[cmdk-item]_svg]:w-5"
          )}
        >
          <CommandInput
            value={query}
            onValueChange={setQuery}
            placeholder={isCommandMode ? "Run a command…" : "Jump to a document, or type > for commands…"}
          />
          <CommandList>
            <CommandEmpty>{isCommandMode ? "No matching commands." : "No matching documents."}</CommandEmpty>

            {isCommandMode ? (
              <CommandGroup heading="Commands">
                {filteredCommands.map((command) => (
                  <CommandItem
                    key={command.id}
                    value={command.id}
                    onSelect={() => handleRunCommand(command)}
                  >
                    <Terminal className="text-muted-foreground" />
                    <span className="truncate">{command.label}</span>
                    {command.hint ? <CommandShortcut>{command.hint}</CommandShortcut> : null}
                  </CommandItem>
                ))}
              </CommandGroup>
            ) : (
              <CommandGroup heading="Documents">
                {mergedDocs.map((doc) => (
                  <CommandItem
                    key={doc.id}
                    value={doc.id}
                    onSelect={() => handleSelectDocument(doc.id)}
                  >
                    <FileText className="text-muted-foreground" />
                    <div className="flex min-w-0 flex-col">
                      <span className="truncate text-sm text-foreground">{doc.title}</span>
                      <span className="truncate font-mono text-[11px] text-muted-foreground">{doc.path}</span>
                    </div>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
          </CommandList>
        </CommandPrimitive>
      </DialogContent>
    </Dialog>
  );
}
