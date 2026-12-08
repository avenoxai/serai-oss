import { readFileSync } from "node:fs";
import ts from "typescript";
import type { HubDataset, HubStore, HubStoreHydrationFacetName } from "@serai/core";
import {
  normalizeRefreshSections,
  shouldRefreshSection,
  withResourceAudienceForGatedSections
} from "../../../../packages/core/src/supabase/refresh-config.js";

/**
 * Hydration read recorder (GPF A3, re-ported 2026-09-26).
 *
 * A per-command hydration diet is a CLAIM about which facets a handler reads. A declared map
 * asserted against itself proves nothing, so this helper observes the claim: it wraps the real
 * store's backing dataset in a read-recording proxy, lets the real handler run, and then maps
 * every collection the handler touched back to the facet(s) that hydrate it on the live
 * Supabase refresh.
 *
 * Collection ownership is derived from the PRODUCTION refresh (`supabase/refresh.ts`), never from
 * the diet under test: a `ctx.dataset.<collection> = ...` assignment guarded by
 * `if (apply.<facet>)` or `if (shouldRefreshSection(selected, "<facet>"))` (locals are followed
 * through their initializers) names `<facet>` as an owner. A collection with no mapping fails closed
 * as a violation, so a new collection cannot silently escape the check.
 */
export function hydrationCollectionFacets(
  source = readFileSync(new URL("../../../../packages/core/src/supabase/refresh.ts", import.meta.url), "utf8")
): Map<string, Set<HubStoreHydrationFacetName>> {
  const file = ts.createSourceFile("refresh.ts", source, ts.ScriptTarget.Latest, true);
  const aliases = new Map<string, ts.Expression>();
  const collectAliases = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) aliases.set(node.name.text, node.initializer);
    ts.forEachChild(node, collectAliases);
  };
  collectAliases(file);
  // `apply.<facet>` names a facet directly; a local such as `applyExecutionControl` is followed
  // through its initializer so derived guards resolve to the facets they are built from.
  const facetsOf = (node: ts.Node, seen = new Set<string>()): string[] => {
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "apply") return [node.name.text];
    // `shouldRefreshSection(selectedSections, "<facet>")` guards the same way `apply.<facet>` does.
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "shouldRefreshSection") {
      const facet = node.arguments[1];
      if (facet && ts.isStringLiteral(facet)) return [facet.text];
    }
    if (ts.isIdentifier(node) && aliases.has(node.text) && !seen.has(node.text)) {
      return facetsOf(aliases.get(node.text)!, new Set([...seen, node.text]));
    }
    const found: string[] = [];
    ts.forEachChild(node, (child) => { found.push(...facetsOf(child, seen)); });
    return found;
  };
  const ownership = new Map<string, Set<HubStoreHydrationFacetName>>();
  const own = (collection: string, guards: readonly string[]) => {
    const set = ownership.get(collection) ?? new Set<HubStoreHydrationFacetName>();
    for (const facet of guards) set.add(facet as HubStoreHydrationFacetName);
    ownership.set(collection, set);
  };
  const walk = (node: ts.Node, guards: string[]) => {
    if (ts.isIfStatement(node)) {
      walk(node.thenStatement, [...guards, ...facetsOf(node.expression)]);
      if (node.elseStatement) walk(node.elseStatement, guards);
      return;
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isPropertyAccessExpression(node.left) && ts.isPropertyAccessExpression(node.left.expression)
      && node.left.expression.getText(file) === "ctx.dataset" && guards.length) {
      own(node.left.name.text, guards);
    }
    // Accepted Skill Forge membership is replaced in place rather than assigned; its guarded
    // first argument is the same ownership seam.
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)
      && node.expression.text === "replaceAcceptedSkillForgeProjectionMembership" && guards.length) {
      const target = node.arguments[0];
      if (target && ts.isPropertyAccessExpression(target) && target.expression.getText(file) === "ctx.dataset") {
        own(target.name.text, guards);
      }
    }
    ts.forEachChild(node, (child) => walk(child, guards));
  };
  walk(file, []);
  return ownership;
}

export interface HydrationReadRecorder {
  /** The recorded store: every method call is also noted in `methods`. */
  store: HubStore;
  /** Dataset collections the handler read (property access on the backing dataset). */
  reads: Set<string>;
  /** Store methods invoked through the recorder or the in-place wrapped boundaries. */
  methods: Set<string>;
  reset(): void;
  restore(): void;
  /**
   * Every observed read whose production owner facet(s) the declared diet does not select.
   * `residentCollections` names reads a local (JSONL/in-memory) adapter performs against its own
   * resident arrays for a write it owns (e.g. a receipt hash chain), which Supabase serves through
   * a keyed/atomic call instead of the prehydrated dataset — they are evidence, not diet gaps.
   */
  violations(declared: readonly HubStoreHydrationFacetName[] | undefined, residentCollections?: readonly string[]): string[];
}

/**
 * Instrument a real InMemory/JSONL store. The store's protected backing dataset is swapped for a
 * recording proxy only inside the test (after construction, so load-time normalisation is not
 * counted); public behaviour is unchanged. Call `restore()` when done.
 */
export function recordHydrationReads(store: HubStore, ownership = hydrationCollectionFacets()): HydrationReadRecorder {
  const reads = new Set<string>();
  const methods = new Set<string>();
  const backing = store as unknown as { dataset: HubDataset };
  const previous = backing.dataset;
  if (!previous || typeof previous !== "object") {
    throw new Error("recordHydrationReads needs a store with a resident backing dataset (InMemory/JSONL).");
  }
  backing.dataset = new Proxy(previous, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (typeof key === "string" && !["then", "toJSON", "constructor"].includes(key) && typeof value !== "function") reads.add(key);
      return value;
    }
  });
  // The real Hub holds the store itself, not the reporting proxy below, so boundaries the
  // evidence depends on are wrapped in place. Calls keep their original implementation/receiver.
  const descriptors = new Map<string, PropertyDescriptor | undefined>();
  const keys = new Set(["refresh", "syncFromDisk", "appendReceipt", "appendHookEvent", "appendWarRoomEvent", "appendRunEvent",
    "delegateTask", "delegateBatch", "upsertDocument", "intakeScratchpadNote", "appendRetrievalReceipt",
    "appendContextExposures", "appendSkillForgeObservation"]);
  for (let prototype: object | null = store; prototype; prototype = Object.getPrototypeOf(prototype)) {
    for (const key of Object.getOwnPropertyNames(prototype)) if (/Point$/.test(key)) keys.add(key);
  }
  for (const key of keys) {
    const originalMethod = Reflect.get(store, key) as unknown;
    if (typeof originalMethod !== "function") continue;
    descriptors.set(key, Object.getOwnPropertyDescriptor(store, key));
    Reflect.set(store, key, function (this: HubStore, ...args: unknown[]) {
      methods.add(key);
      return Reflect.apply(originalMethod as (...a: unknown[]) => unknown, this, args);
    });
  }
  const recordingStore = new Proxy(store, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        methods.add(String(key));
        return Reflect.apply(value as (...a: unknown[]) => unknown, target, args);
      };
    }
  });
  return {
    store: recordingStore,
    reads,
    methods,
    reset() { reads.clear(); methods.clear(); },
    restore() {
      backing.dataset = previous;
      for (const [key, descriptor] of descriptors) {
        if (descriptor) Object.defineProperty(store, key, descriptor);
        else Reflect.deleteProperty(store, key);
      }
    },
    violations(declared, residentCollections = []) {
      if (!declared) return ["command has no declared hydration diet"];
      // Model the live refresh exactly: it adds `resourceAudience` to any diet that hydrates
      // audience-gated rows (supabase/refresh.ts), so that facet is selected even when undeclared.
      const selected = normalizeRefreshSections(withResourceAudienceForGatedSections([...declared])) ?? new Set(declared);
      return [...reads].sort().flatMap((collection) => {
        if (residentCollections.includes(collection)) return [];
        const owners = ownership.get(collection);
        if (!owners?.size) return [`${collection}: no production hydration ownership mapping`];
        return [...owners].some((facet) => shouldRefreshSection(selected, facet)) ? []
          : [`${collection}: observed ${[...owners].join("|")} outside declared ${declared.join(",")}`];
      });
    }
  };
}

/**
 * Registry-derived dispatch spellings. A colon verb also dispatches as `verb sub` only when the
 * real parser maps that argv back to the same verb; no test-only alias dictionary is trusted.
 */
export function hydrationDispatchSpellings(
  commands: readonly string[],
  variant: (command: string, argv: string[]) => string
): Array<{ command: string; argv: string[]; label: string }> {
  return commands.flatMap((command) => {
    const spellings = [[command]];
    if (command.includes(":")) {
      const argv = command.split(":");
      if (variant(argv[0]!, argv) === command) spellings.push(argv);
    }
    return spellings.map((argv) => ({ command, argv, label: argv.join(" ") }));
  });
}
