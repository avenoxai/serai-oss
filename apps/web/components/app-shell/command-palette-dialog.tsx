"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { FileText } from "lucide-react";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator
} from "@/components/ui/command";
import { AgentIcon } from "@/components/ui-bits/agent-icon";
import { APP_BASE, navAreas } from "@/lib/nav";
import { shouldRunDocSearch } from "@/lib/command-search";
import { useIntentPrefetch } from "./use-intent-prefetch";

type PaletteAgent = {
  agentId: string;
  displayName: string;
  surface: string;
};

type PaletteDocHit = { documentId: string; title: string; path: string };

const DOC_SEARCH_DEBOUNCE_MS = 200;
const AGENT_LOAD_IDLE_DELAY_MS = 300;

// Audience-gated document search for the global palette. Scope is resolved server-side (session /
// demo default), so no scope params are needed here. Returns [] on any error — the palette degrades
// to commands + agents.
async function searchDocuments(query: string, signal: AbortSignal): Promise<PaletteDocHit[]> {
  try {
    const response = await fetch(`/api/documents/search?q=${encodeURIComponent(query)}`, { signal });
    if (!response.ok) return [];
    const body = (await response.json()) as { hits?: PaletteDocHit[] };
    return Array.isArray(body.hits) ? body.hits : [];
  } catch {
    return [];
  }
}

async function loadAgents(): Promise<PaletteAgent[]> {
  try {
    const response = await fetch("/api/agents", { cache: "no-store" });
    if (!response.ok) return [];
    const body = (await response.json()) as { data?: { agents?: PaletteAgent[] } };
    return Array.isArray(body.data?.agents) ? body.data.agents : [];
  } catch {
    return [];
  }
}

export function CommandPaletteDialog({
  open,
  onOpenChange
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  // Highlighting/hovering a result warms its route + dashboard data, so pressing Enter lands on a
  // cache hit instead of the cold skeleton-then-fetch the palette used to always pay.
  const prefetch = useIntentPrefetch();
  const [agents, setAgents] = useState<PaletteAgent[]>([]);
  const [agentsLoaded, setAgentsLoaded] = useState(false);
  const [query, setQuery] = useState("");
  const [docSearch, setDocSearch] = useState<{ query: string; hits: PaletteDocHit[] } | null>(null);
  // Completed hits belong to the query that produced them. Hide them during the
  // next query's debounce/fetch, including the render before effect cleanup runs.
  const docHits = open && docSearch?.query === query.trim() ? docSearch.hits : [];

  useEffect(() => {
    if (!open || agentsLoaded) return;
    let cancelled = false;
    const handle = window.setTimeout(() => {
      loadAgents().then((rows) => {
        if (cancelled) return;
        setAgents(rows);
        setAgentsLoaded(true);
      });
    }, AGENT_LOAD_IDLE_DELAY_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
  }, [agentsLoaded, open]);

  // Reset the query/hits whenever the palette closes so a reopen starts clean.
  useEffect(() => {
    if (!open) {
      setQuery("");
      setDocSearch(null);
    }
  }, [open]);

  // Debounced document search so the palette can jump to a specific note (not just nav routes).
  useEffect(() => {
    const trimmed = query.trim();
    if (!shouldRunDocSearch(query, open)) {
      // Below the min length cmdk's local filter still shows nav/agent results; only the
      // remote doc-body search is gated so a 1-char query doesn't fire a request per keystroke.
      setDocSearch(null);
      return;
    }
    setDocSearch((current) => current?.query === trimmed ? current : null);
    const controller = new AbortController();
    const handle = setTimeout(() => {
      void searchDocuments(trimmed, controller.signal).then((hits) => {
        if (!controller.signal.aborted) setDocSearch({ query: trimmed, hits });
      });
    }, DOC_SEARCH_DEBOUNCE_MS);
    return () => {
      controller.abort();
      clearTimeout(handle);
    };
  }, [open, query]);

  const run = (action: () => void) => {
    onOpenChange(false);
    action();
  };

  return (
    <CommandDialog open={open} onOpenChange={onOpenChange}>
      <CommandInput value={query} onValueChange={setQuery} placeholder="Search commands, agents, documents..." />
      <CommandList>
        <CommandEmpty>No results found.</CommandEmpty>
        {docHits.length > 0 ? (
          <>
            <CommandGroup heading="Documents">
              {docHits.map((hit) => (
                <CommandItem
                  key={hit.documentId}
                  // The value embeds the live query so cmdk's own filter always keeps a server-matched
                  // hit (body-search hits may not contain the query in their title/path).
                  value={`document ${hit.title} ${hit.path} ${query}`}
                  onSelect={() => run(() => router.push(`${APP_BASE}/documents?path=${encodeURIComponent(hit.path)}`))}
                  onMouseEnter={() => prefetch(`${APP_BASE}/documents`)}
                  onFocus={() => prefetch(`${APP_BASE}/documents`)}
                >
                  <FileText className="mr-2 h-4 w-4" />
                  <div className="flex min-w-0 flex-col">
                    <span className="truncate">{hit.title}</span>
                    <span className="truncate text-xs text-muted-foreground">{hit.path}</span>
                  </div>
                </CommandItem>
              ))}
            </CommandGroup>
            <CommandSeparator />
          </>
        ) : null}
        {navAreas.map((area) => {
          const AreaIcon = area.icon;
          return (
            <CommandGroup key={area.id} heading={area.label}>
              <CommandItem
                value={`${area.label} overview ${area.tagline}`}
                onSelect={() => run(() => router.push(area.href))}
                onMouseEnter={() => prefetch(area.href)}
                onFocus={() => prefetch(area.href)}
              >
                <AreaIcon className="mr-2 h-4 w-4" />
                Overview
                <span className="ml-auto truncate pl-3 text-xs text-muted-foreground">
                  {area.tagline}
                </span>
              </CommandItem>
              {area.children.map((item) => {
                const Icon = item.icon;
                return (
                  <CommandItem
                    key={item.href}
                    value={`${area.label} ${item.label} ${item.description ?? ""}`}
                    onSelect={() => run(() => router.push(item.href))}
                    onMouseEnter={() => prefetch(item.href)}
                    onFocus={() => prefetch(item.href)}
                  >
                    <Icon className="mr-2 h-4 w-4" />
                    {item.label}
                    {item.description ? (
                      <span className="ml-auto truncate pl-3 text-xs text-muted-foreground">
                        {item.description}
                      </span>
                    ) : null}
                  </CommandItem>
                );
              })}
            </CommandGroup>
          );
        })}
        {agents.length > 0 ? (
          <>
            <CommandSeparator />
            <CommandGroup heading="Connected agents">
              {agents.map((agent) => (
                <CommandItem
                  key={agent.agentId}
                  value={`agent ${agent.displayName} ${agent.surface}`}
                  onSelect={() => run(() => router.push(`${APP_BASE}/agents`))}
                >
                  <AgentIcon surface={agent.surface} size="sm" className="mr-2" />
                  {agent.displayName}
                  <span className="ml-auto text-xs text-muted-foreground">{agent.surface}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          </>
        ) : null}
      </CommandList>
    </CommandDialog>
  );
}
