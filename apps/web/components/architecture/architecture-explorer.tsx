"use client";

import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { SectionLabel } from "@/components/landing/section-label";
import { parseDeepLink, patchSearch } from "@/lib/architecture/deep-link";
import { dockFocusAfter, type DockAction } from "@/lib/architecture/dock-focus";
import { computeEmphasis } from "@/lib/architecture/emphasis";
import { DRAWER_GUTTER, DRAWER_WIDTH } from "@/lib/architecture/fit";
import { clampStep, findFlow, resolveFlowSteps } from "@/lib/architecture/flows";
import { buildGraphIndex, computeMapStats, orderedLayers, visualNodeOrder } from "@/lib/architecture/graph";
import { DEFAULT_LOCALE, LOCALE_STORAGE_KEY, browserLocale, langParamFor, resolveLocale } from "@/lib/architecture/locale";
import { searchNodes } from "@/lib/architecture/search";
import type { ArchEdgeKind, ArchitectureMap, Locale } from "@/lib/architecture/types";
import { ArchFooter } from "./arch-footer";
import { ArchHero } from "./arch-hero";
import { ArchNav } from "./arch-nav";
import { ArchitectureCanvas } from "./architecture-canvas";
import { ArchCopyContext, makeArchCopy } from "./copy-context";
import { FlowDock, type DockFocusRequest } from "./flow-dock";
import { FlowsSection } from "./flows-section";
import { MapToolbar } from "./map-toolbar";
import { NodeDrawer } from "./node-drawer";
import { DESKTOP_QUERY, REDUCED_MOTION_QUERY, SIDE_DRAWER_QUERY, useMediaQuery } from "./use-media-query";

/** How long an autoplaying flow rests on each step. */
const STEP_INTERVAL_MS = 3800;
const DRAWER_ID = "architecture-node-detail";
/** Matches the canvas transform transition, so a post-resize scroll measures the settled layout. */
const CANVAS_SETTLE_MS = 340;

type UrlPatch = Parameters<typeof patchSearch>[1];

function readBrowserLocale(): Locale {
  return (
    browserLocale({ navigatorLanguages: window.navigator.languages, navigatorLanguage: window.navigator.language }) ??
    DEFAULT_LOCALE
  );
}

/**
 * serai.run/architecture, interactive layer. Renders the whole page (in English on the server,
 * so the HTML carries every label, purpose, layer and flow before any JavaScript runs) and then
 * owns all state on the client: language, hover/focus spotlight, search, kind filter, the open
 * detail panel, and the spine-flow player. Deep links (`?node=`, `?flow=`, `?lang=`) are read on
 * mount and on Back/Forward, and kept in sync with `history.replaceState(null, …)` (Next's
 * documented pattern) — never a navigation.
 */
export function ArchitectureExplorer({ map }: { map: ArchitectureMap }) {
  const [locale, setLocale] = useState<Locale>(DEFAULT_LOCALE);
  const copy = useMemo(() => makeArchCopy(locale), [locale]);

  const index = useMemo(() => buildGraphIndex(map), [map]);
  const stats = useMemo(() => computeMapStats(map), [map]);
  const layers = useMemo(() => orderedLayers(map), [map]);
  const visualOrder = useMemo(() => visualNodeOrder(map), [map]);

  const [pointerId, setPointerId] = useState<string | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [hiddenKinds, setHiddenKinds] = useState<ReadonlySet<ArchEdgeKind>>(() => new Set());
  const [flowId, setFlowId] = useState<string | null>(null);
  const [stepIndex, setStepIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [dockFocus, setDockFocus] = useState<DockFocusRequest | null>(null);

  const isDesktop = useMediaQuery(DESKTOP_QUERY, true);
  const wideForSideDrawer = useMediaQuery(SIDE_DRAWER_QUERY, true);
  const reducedMotion = useMediaQuery(REDUCED_MOTION_QUERY, false);
  const sideDrawer = isDesktop && wideForSideDrawer;

  const cardRefs = useRef(new Map<string, HTMLButtonElement>());
  const mapSectionRef = useRef<HTMLElement>(null);
  const focusNonce = useRef(0);
  const flowIdRef = useRef<string | null>(null);
  const register = useCallback((id: string, element: HTMLButtonElement | null) => {
    if (element) cardRefs.current.set(id, element);
    else cardRefs.current.delete(id);
  }, []);

  // ---- derived state -------------------------------------------------------------------------
  const deferredQuery = useDeferredValue(query);
  const search = useMemo(
    () => searchNodes(map.nodes, deferredQuery, locale, visualOrder),
    [map.nodes, deferredQuery, locale, visualOrder]
  );
  const searchMatches = search?.matches ?? null;
  const activeFlow = useMemo(() => (flowId ? (findFlow(map.flows, flowId) ?? null) : null), [flowId, map.flows]);
  const flowSteps = useMemo(() => (activeFlow ? resolveFlowSteps(activeFlow, index) : []), [activeFlow, index]);
  const safeStep = clampStep(stepIndex, flowSteps.length);
  const currentStep = activeFlow ? (flowSteps[safeStep] ?? null) : null;
  const selectedNode = selectedId ? (index.nodes.get(selectedId) ?? null) : null;
  useEffect(() => {
    flowIdRef.current = flowId;
  }, [flowId]);
  const drawerReserve = selectedNode && sideDrawer ? DRAWER_WIDTH + DRAWER_GUTTER : 0;

  const emphasis = useMemo(
    () =>
      computeEmphasis({
        index,
        pointerId: pointerId ?? focusId,
        searchMatches,
        flow: activeFlow ? { steps: flowSteps, stepIndex: safeStep } : null,
        selectedId,
        hiddenKinds
      }),
    [index, pointerId, focusId, searchMatches, activeFlow, flowSteps, safeStep, selectedId, hiddenKinds]
  );

  // ---- URL + scrolling + focus helpers -------------------------------------------------------
  const replaceQuery = useCallback((patch: UrlPatch) => {
    const next = patchSearch(window.location.search, patch);
    // `null` state is Next's documented way to update the URL without navigating; passing the
    // current state (which carries Next's own marker) would skip Next's URL bookkeeping.
    window.history.replaceState(null, "", `${window.location.pathname}${next}${window.location.hash}`);
  }, []);

  const scrollBehavior = reducedMotion ? "auto" : "smooth";

  const scrollToNode = useCallback(
    (id: string, options: { ifNeeded?: boolean; rightInset?: number } = {}) => {
      const element = cardRefs.current.get(id);
      if (!element || element.offsetParent === null) return;
      if (options.ifNeeded) {
        const box = element.getBoundingClientRect();
        // Keep clear of the fixed nav + sticky toolbar above, the flow dock below, and the side
        // drawer on the right when it is open.
        const rightBound = window.innerWidth - (options.rightInset ?? 0);
        const clear = box.top >= 150 && box.bottom <= window.innerHeight - 240;
        if (clear && box.left >= 0 && box.right <= rightBound) return;
      }
      element.scrollIntoView({ block: "center", inline: "nearest", behavior: scrollBehavior });
    },
    [scrollBehavior]
  );

  const scrollToMap = useCallback(() => {
    mapSectionRef.current?.scrollIntoView({ block: "start", behavior: scrollBehavior });
  }, [scrollBehavior]);

  const requestDockFocus = useCallback((action: DockAction) => {
    const target = dockFocusAfter(action);
    if (!target) return;
    focusNonce.current += 1;
    setDockFocus({ target, nonce: focusNonce.current });
  }, []);

  // ---- deep links: on mount, and again on Back/Forward -----------------------------------------
  const applyDeepLink = useCallback(
    (search: string, options: { scroll: boolean }) => {
      const link = parseDeepLink(search, map);
      const nextFlow = link.flowId ?? null;
      if (nextFlow !== flowIdRef.current) {
        flowIdRef.current = nextFlow;
        setFlowId(nextFlow);
        setStepIndex(0);
        setPlaying(false);
      }
      setSelectedId(link.nodeId ?? null);
      if (!options.scroll) return;
      if (link.nodeId) {
        const nodeId = link.nodeId;
        window.requestAnimationFrame(() => cardRefs.current.get(nodeId)?.scrollIntoView({ block: "center" }));
      } else if (link.flowId) {
        window.requestAnimationFrame(() => mapSectionRef.current?.scrollIntoView({ block: "start" }));
      }
    },
    [map]
  );

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    let stored: string | null = null;
    try {
      stored = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    } catch {
      stored = null;
    }
    setLocale(
      resolveLocale({
        query: params.get("lang"),
        stored,
        navigatorLanguages: window.navigator.languages,
        navigatorLanguage: window.navigator.language
      }).locale
    );
    applyDeepLink(window.location.search, { scroll: true });

    const onPopState = () => {
      applyDeepLink(window.location.search, { scroll: false });
      const fromQuery = parseDeepLink(window.location.search, map).locale;
      if (fromQuery) setLocale(fromQuery);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [map, applyDeepLink]);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);
  useEffect(
    () => () => {
      document.documentElement.lang = DEFAULT_LOCALE;
    },
    []
  );

  const chooseLocale = useCallback(
    (next: Locale) => {
      setLocale(next);
      try {
        window.localStorage.setItem(LOCALE_STORAGE_KEY, next);
      } catch {
        // Private mode / storage disabled: the URL parameter below still carries a non-default choice.
      }
      replaceQuery({ lang: langParamFor(next, readBrowserLocale()) });
    },
    [replaceQuery]
  );

  // ---- node detail -----------------------------------------------------------------------------
  const openNode = useCallback(
    (id: string, options: { scroll?: boolean } = {}) => {
      if (!index.nodes.has(id)) return;
      setSelectedId(id);
      replaceQuery({ node: id });
      if (options.scroll) scrollToNode(id, { ifNeeded: true, rightInset: sideDrawer ? DRAWER_WIDTH + DRAWER_GUTTER : 0 });
    },
    [index, replaceQuery, scrollToNode, sideDrawer]
  );
  const onCardOpen = useCallback((id: string) => openNode(id), [openNode]);
  const jumpToNode = useCallback((id: string) => openNode(id, { scroll: true }), [openNode]);

  // Opening the side drawer shrinks the canvas to make room, which moves every card. Once the
  // canvas settles, bring the selected piece back into view if the move took it off screen.
  useEffect(() => {
    if (!selectedId || !sideDrawer) return;
    const timer = window.setTimeout(
      () => scrollToNode(selectedId, { ifNeeded: true, rightInset: DRAWER_WIDTH + DRAWER_GUTTER }),
      reducedMotion ? 0 : CANVAS_SETTLE_MS
    );
    return () => window.clearTimeout(timer);
  }, [selectedId, sideDrawer, reducedMotion, scrollToNode]);

  const closeNode = useCallback(() => {
    const returnTo = selectedId;
    setSelectedId(null);
    replaceQuery({ node: null });
    if (returnTo) {
      window.requestAnimationFrame(() => cardRefs.current.get(returnTo)?.focus({ preventScroll: true }));
    }
  }, [replaceQuery, selectedId]);

  useEffect(() => {
    if (!selectedId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      closeNode();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [selectedId, closeNode]);

  // ---- flows -----------------------------------------------------------------------------------
  const startFlow = useCallback(
    (id: string, options: { play?: boolean; scroll?: boolean } = {}) => {
      const flow = findFlow(map.flows, id);
      if (!flow) return;
      setFlowId(flow.id);
      setStepIndex(0);
      setPlaying(options.play ?? true);
      replaceQuery({ flow: flow.id });
      if (options.scroll) scrollToMap();
      requestDockFocus({ type: "open" });
    },
    [map.flows, replaceQuery, scrollToMap, requestDockFocus]
  );
  const stopFlow = useCallback(() => {
    const closing = flowId;
    setFlowId(null);
    setPlaying(false);
    setStepIndex(0);
    replaceQuery({ flow: null });
    if (closing) requestDockFocus({ type: "close", flowId: closing });
  }, [flowId, replaceQuery, requestDockFocus]);
  const goToStep = useCallback(
    (next: number, via: "prev" | "next" | "dot") => {
      const clamped = clampStep(next, flowSteps.length);
      setPlaying(false);
      setStepIndex(clamped);
      requestDockFocus({ type: "step", via, stepIndex: clamped, total: flowSteps.length });
    },
    [flowSteps.length, requestDockFocus]
  );
  const togglePlay = useCallback(() => {
    if (playing) {
      setPlaying(false);
      return;
    }
    if (safeStep >= flowSteps.length - 1) setStepIndex(0);
    setPlaying(true);
  }, [playing, safeStep, flowSteps.length]);

  // Autoplay: advance one step per interval, stop on the last step. Never moves focus.
  useEffect(() => {
    if (!playing || flowSteps.length === 0) return;
    if (safeStep >= flowSteps.length - 1) {
      setPlaying(false);
      return;
    }
    const timer = window.setTimeout(() => setStepIndex((current) => clampStep(current + 1, flowSteps.length)), STEP_INTERVAL_MS);
    return () => window.clearTimeout(timer);
  }, [playing, safeStep, flowSteps.length]);

  // Keep the current step's piece on screen, but only while the visitor is looking at the map,
  // never yanking them back from the flows list or the footer.
  const currentNodeId = currentStep?.nodeId ?? null;
  useEffect(() => {
    if (!currentNodeId) return;
    const section = mapSectionRef.current?.getBoundingClientRect();
    if (!section || section.bottom < 0 || section.top > window.innerHeight) return;
    scrollToNode(currentNodeId, { ifNeeded: true, rightInset: drawerReserve });
  }, [currentNodeId, safeStep, scrollToNode, drawerReserve]);

  // ---- search + filter -------------------------------------------------------------------------
  const submitSearch = useCallback(() => {
    // The best match: active-language hits first, then in the order the page shows them.
    const first = search?.ranked[0];
    if (first) openNode(first, { scroll: true });
  }, [search, openNode]);

  const toggleKind = useCallback((kind: ArchEdgeKind) => {
    setHiddenKinds((current) => {
      const next = new Set(current);
      if (next.has(kind)) next.delete(kind);
      else next.add(kind);
      return next;
    });
  }, []);

  const firstFlow = map.flows[0];

  return (
    <ArchCopyContext.Provider value={copy}>
      <a
        href="#main-content"
        className="sr-only rounded-md bg-parchment px-3 py-2 text-sm font-medium text-night focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[100]"
      >
        {copy.s.skipToContent}
      </a>
      <ArchNav onLocaleChange={chooseLocale} />

      <main id="main-content" tabIndex={-1} className="outline-none">
        <ArchHero
          stats={stats}
          canPlay={Boolean(firstFlow)}
          onPlay={() => (firstFlow ? startFlow(firstFlow.id, { play: true, scroll: true }) : undefined)}
        />

        <section
          ref={mapSectionRef}
          id="map"
          aria-labelledby="map-title"
          tabIndex={-1}
          className="relative scroll-mt-16 outline-none"
        >
          <div className="mx-auto max-w-7xl px-6 pb-8 pt-6 lg:px-10">
            <SectionLabel index="02">{copy.s.mapKicker}</SectionLabel>
            <h2 id="map-title" className="mt-6 max-w-3xl text-balance font-serif text-4xl leading-[1.08] tracking-tight text-parchment sm:text-5xl">
              {copy.s.mapTitle}
            </h2>
            <p className="mt-5 max-w-2xl text-base leading-relaxed text-sand">{copy.s.mapIntro}</p>
          </div>

          {/* Sticky scopes: the toolbar sticks while the map (toolbar + canvas) is on screen; the
              flow dock sticks only while the canvas itself is, so it never covers the heading
              above or peeks into the hero. */}
          <div className="relative">
            <MapToolbar
              layers={layers}
              query={query}
              onQueryChange={setQuery}
              onSubmitSearch={submitSearch}
              matchCount={searchMatches ? searchMatches.size : null}
              hiddenKinds={hiddenKinds}
              onToggleKind={toggleKind}
            />

            <div className="relative">
              <div role="region" aria-label={copy.s.mapRegionLabel} className="pt-8">
                <ArchitectureCanvas
                  map={map}
                  layers={layers}
                  index={index}
                  emphasis={emphasis}
                  hiddenKinds={hiddenKinds}
                  selectedId={selectedId}
                  searchMatches={searchMatches}
                  flowStep={currentStep}
                  flowKey={`${flowId ?? ""}:${safeStep}`}
                  isDesktop={isDesktop}
                  reducedMotion={reducedMotion}
                  reservedRight={drawerReserve}
                  cardRefs={cardRefs}
                  drawerId={DRAWER_ID}
                  register={register}
                  onPointer={setPointerId}
                  onFocusNode={setFocusId}
                  onOpen={onCardOpen}
                />
              </div>

              <FlowDock
                flows={map.flows}
                edges={map.edges}
                activeFlow={activeFlow}
                steps={flowSteps}
                stepIndex={safeStep}
                playing={playing}
                onSelectFlow={(id) => startFlow(id, { play: true })}
                onStep={goToStep}
                onTogglePlay={togglePlay}
                onClose={stopFlow}
                onOpenNode={jumpToNode}
                drawerOpen={drawerReserve > 0}
                focusRequest={dockFocus}
              />
            </div>
            <div className="h-16" aria-hidden />
          </div>
        </section>

        <FlowsSection
          flows={map.flows}
          index={index}
          activeFlowId={activeFlow?.id ?? null}
          onPlay={(id) => startFlow(id, { play: true, scroll: true })}
        />
      </main>

      <ArchFooter />

      {selectedNode ? (
        <NodeDrawer
          dialogId={DRAWER_ID}
          node={selectedNode}
          map={map}
          index={index}
          layers={layers}
          mode={sideDrawer ? "side" : "sheet"}
          onClose={closeNode}
          onJump={jumpToNode}
          onPlayFlow={(id) => {
            if (!sideDrawer) closeNode();
            startFlow(id, { play: true });
          }}
        />
      ) : null}
    </ArchCopyContext.Provider>
  );
}
