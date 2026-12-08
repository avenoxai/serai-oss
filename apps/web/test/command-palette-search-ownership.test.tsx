import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandPaletteDialog } from "../components/app-shell/command-palette-dialog";
import { CommandPalette, type PaletteSearchHit } from "../components/ui-bits/command-palette";
import { readFileSync } from "node:fs";

// Execute the real components with deterministic hooks and deferred read responses.
// This is an offline callback harness, not a browser/cmdk keyboard integration test.
const hooks = vi.hoisted(() => ({ cursor: 0, slots: [] as unknown[], effects: [] as (() => void)[],
  cleanups: [] as (() => void)[], dirty: false, push: vi.fn(), prefetch: vi.fn() }));
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  return { ...actual,
    useState: (initial: unknown) => {
      const index = hooks.cursor++;
      if (!(index in hooks.slots)) hooks.slots[index] = typeof initial === "function" ? initial() : initial;
      return [hooks.slots[index], (next: unknown) => {
        const value = typeof next === "function" ? next(hooks.slots[index]) : next;
        if (!Object.is(value, hooks.slots[index])) hooks.dirty = true;
        hooks.slots[index] = value;
      }];
    },
    useMemo: (factory: () => unknown) => factory(),
    useEffect: (effect: () => (() => void) | void, deps: unknown[]) => {
      const index = hooks.cursor++;
      const previous = hooks.slots[index] as unknown[] | undefined;
      if (!previous || deps.some((dep, i) => !Object.is(dep, previous[i]))) {
        hooks.slots[index] = deps;
        hooks.effects.push(() => { hooks.cleanups[index]?.(); hooks.cleanups[index] = effect() || (() => {}); });
      }
    }
  };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: hooks.push }) }));
vi.mock("@/components/app-shell/use-intent-prefetch", () => ({ useIntentPrefetch: () => hooks.prefetch }));
vi.mock("@/lib/nav", () => ({ APP_BASE: "", navAreas: [] }));
vi.mock("cmdk", () => ({ Command: "CommandPrimitive" }));
vi.mock("@/components/ui/command", () => Object.fromEntries([
  "CommandDialog", "CommandEmpty", "CommandGroup", "CommandInput", "CommandItem", "CommandList",
  "CommandSeparator", "CommandShortcut"
].map((name) => [name, name])));
vi.mock("@/components/ui/dialog", () => Object.fromEntries([
  "Dialog", "DialogContent", "DialogDescription", "DialogTitle"
].map((name) => [name, name])));

type NodeProps = { children?: ReactNode; value?: string; onValueChange?: (value: string) => void;
  onSelect?: () => void; onOpenChange?: (open: boolean) => void };
function collect(node: ReactNode, nodes: ReactElement<NodeProps>[] = []): ReactElement<NodeProps>[] {
  if (Array.isArray(node)) { node.forEach((child) => collect(child, nodes)); return nodes; }
  if (!isValidElement<NodeProps>(node)) return nodes;
  nodes.push(node); collect(node.props.children, nodes); return nodes;
}
type PendingSearch = { query: string; resolve: (hits: PaletteSearchHit[]) => void; reject: (error: Error) => void };
const requests: PendingSearch[] = [];
const hit = (documentId: string): PaletteSearchHit => ({ documentId, title: `Body result ${documentId}`, path: `notes/${documentId}.md` });
let kind: "global" | "documents";
let open: boolean;
const onOpenChange = vi.fn((next: boolean) => { open = next; });
const onSelectDocument = vi.fn();
const localDocuments = [{ id: "local", title: "Beta local match", path: "local.md" }];
function requestSearch(query: string) {
  return new Promise<PaletteSearchHit[]>((resolve, reject) => requests.push({ query, resolve, reject }));
}
let onSearch: typeof requestSearch;
function render(effects = true) {
  let tree: ReactNode;
  do {
    hooks.dirty = false; hooks.cursor = 0;
    tree = kind === "global" ? CommandPaletteDialog({ open, onOpenChange }) : CommandPalette({
      open, onOpenChange, documents: localDocuments, onSelectDocument, commands: [], onSearch
    });
    if (effects) hooks.effects.splice(0).forEach((effect) => effect());
  } while (effects && hooks.dirty);
  const nodes = collect(tree);
  return { input: nodes.find((node) => String(node.type) === "CommandInput")!.props,
    items: nodes.filter((node) => String(node.type) === "CommandItem"),
    dialog: nodes.find((node) => ["CommandDialog", "Dialog"].includes(String(node.type)))!.props };
}
function ids(effects = true) { return render(effects).items.map((node) => node.key); }
function edit(query: string, effects = true) { render().input.onValueChange!(query); return render(effects); }
async function tick() { await vi.advanceTimersByTimeAsync(200); render(); }
async function flush() { for (let i = 0; i < 20; i++) await Promise.resolve(); render(); }
async function reply(index: number, documentId: string) {
  const request = requests[index];
  if (!request) throw new Error(`Missing request ${index}`);
  request.resolve([hit(documentId)]); await flush();
}
beforeEach(() => {
  hooks.cursor = 0; hooks.slots = []; hooks.effects = []; hooks.cleanups = []; hooks.dirty = false;
  requests.length = 0; open = true; onSearch = requestSearch; vi.clearAllMocks(); vi.useFakeTimers();
  vi.stubGlobal("window", { setTimeout, clearTimeout });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "/api/agents") return new Response(JSON.stringify({ data: { agents: [] } }));
    const query = new URL(url, "https://fixture.invalid").searchParams.get("q")!;
    const hits = await requestSearch(query);
    return new Response(JSON.stringify({ hits }));
  }));
});
afterEach(() => { hooks.cleanups.forEach((cleanup) => cleanup?.()); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe.each(["global", "documents"] as const)("%s palette search ownership", (paletteKind) => {
  beforeEach(() => { kind = paletteKind; });

  it("removes completed hits as soon as the query changes, before passive effects", async () => {
    edit("alpha"); await tick(); await reply(0, "remote-a");
    expect(ids()).toContain("remote-a");
    const next = edit("beta", false);
    expect(next.items.map((node) => node.key)).not.toContain("remote-a");
  });

  it("does not offer a previous query's hit while the current search is pending", async () => {
    edit("alpha"); await tick(); await reply(0, "remote-a");
    edit("beta"); await tick();
    expect(requests.map((request) => request.query)).toEqual(["alpha", "beta"]);
    expect(ids()).not.toContain("remote-a");
    if (kind === "documents") expect(ids()).toContain("local");
    await reply(1, "remote-b");
    expect(ids()).toContain("remote-b"); expect(ids()).not.toContain("remote-a");
    render().items.find((node) => node.key === "remote-b")!.props.onSelect!();
    if (kind === "global") expect(hooks.push).toHaveBeenCalledWith("/documents?path=notes%2Fremote-b.md");
    else expect(onSelectDocument).toHaveBeenCalledWith("remote-b");
    expect(open).toBe(false);
  });

  it("ignores a superseded response even when the transport does not abort", async () => {
    edit("alpha"); await tick(); edit("beta"); await tick();
    await reply(1, "remote-b"); await reply(0, "remote-a");
    expect(ids()).toContain("remote-b"); expect(ids()).not.toContain("remote-a");
  });

  it("does not clear current hits after a superseded search rejects", async () => {
    edit("alpha"); await tick(); edit("beta"); await tick(); await reply(1, "remote-b");
    requests[0]!.reject(new Error("offline")); await flush();
    expect(ids()).toContain("remote-b");
  });

  it("does not resurrect completed hits when the query changes away and back", async () => {
    edit("alpha"); await tick(); await reply(0, "remote-a");
    edit("beta"); await tick(); edit("alpha"); await tick();
    expect(ids()).not.toContain("remote-a");
    await reply(1, "remote-b"); expect(ids()).not.toContain("remote-b");
    await reply(2, "remote-current"); expect(ids()).toContain("remote-current");
  });

  it("ignores the first pending response after an A-B-A query transition", async () => {
    edit("alpha"); await tick(); edit("beta"); await tick(); edit("alpha"); await tick();
    await reply(0, "remote-a"); expect(ids()).not.toContain("remote-a");
    await reply(1, "remote-b"); expect(ids()).not.toContain("remote-b");
    await reply(2, "remote-current"); expect(ids()).toContain("remote-current");
  });

  it("does not restore remote hits after clearing the query", async () => {
    edit("alpha"); await tick(); edit(""); await reply(0, "remote-a");
    expect(ids()).not.toContain("remote-a");
    if (kind === "documents") expect(ids()).toEqual(["local"]);
  });

  it("discards pending results across close and reopen", async () => {
    edit("alpha"); await tick(); render().dialog.onOpenChange!(false); render();
    open = true; render(); edit("beta"); await tick();
    await reply(0, "remote-a"); expect(ids()).not.toContain("remote-a");
    await reply(1, "remote-b"); expect(ids()).toContain("remote-b");
  });

  it("preserves whitespace-equivalent query results", async () => {
    edit("alpha"); await tick(); await reply(0, "remote-a");
    edit("  alpha  "); expect(ids()).toContain("remote-a");
  });

  it("keeps remote results absent after the current search fails", async () => {
    edit("alpha"); await tick(); await reply(0, "remote-a"); edit("beta"); await tick();
    requests[1]!.reject(new Error("offline")); await flush();
    expect(ids()).not.toContain("remote-a");
    if (kind === "documents") expect(ids()).toContain("local");
  });
});

describe("document palette search source", () => {
  beforeEach(() => { kind = "documents"; });
  it("does not show old source hits when onSearch changes with the same query", async () => {
    edit("alpha"); await tick(); await reply(0, "remote-a");
    onSearch = (query) => requestSearch(query);
    expect(ids(false)).not.toContain("remote-a");
    render(); await tick(); await reply(1, "remote-b");
    expect(ids()).toContain("remote-b");
  });
  it("discards completed hits after the search source changes away and back", async () => {
    edit("alpha"); await tick(); await reply(0, "remote-a");
    const originalSearch = onSearch;
    onSearch = (query) => requestSearch(query); render(); await tick();
    onSearch = originalSearch; render(); await tick();
    expect(ids()).not.toContain("remote-a");
    await reply(1, "remote-b"); expect(ids()).not.toContain("remote-b");
    await reply(2, "remote-current"); expect(ids()).toContain("remote-current");
  });
  it("hides body hits immediately in command mode and cancels pending search", async () => {
    edit("alpha"); await tick(); edit("> run"); await reply(0, "remote-a");
    expect(ids()).toEqual([]); expect(requests).toHaveLength(1);
  });
});

it("keeps the document browser search source stable across host re-renders", () => {
  const source = readFileSync(new URL("../app/app/documents/documents-browser.tsx", import.meta.url), "utf8");
  expect(source).toMatch(/const searchDocuments = useCallback\([\s\S]*?\}, \[scopeParams\]\);/);
  expect(source).toContain("onSearch={searchDocuments}");
});
