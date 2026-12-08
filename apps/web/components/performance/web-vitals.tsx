"use client";

import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";
import { useReportWebVitals } from "next/web-vitals";

type PerfEventKind = "web-vital" | "nav-start" | "route-loading" | "hydration-commit" | "route-data-ready" | "loading-visible" | "route-settled" | "long-task";

type PerfEvent = {
  kind: PerfEventKind;
  name: string;
  value?: number;
  route: string;
  targetRoute?: string;
  startedAt?: number;
  durationMs?: number;
  timestamp: number;
  details?: Record<string, unknown>;
};

type NavigationState = {
  targetRoute: string;
  startedAt: number;
  loadingVisibleAt?: number;
  dataReadyAt?: number;
  loadingObserver?: MutationObserver;
  longTaskCount: number;
};

declare global {
  interface Window {
    __SERAI_PERF__?: {
      events: PerfEvent[];
      lastNavigation?: PerfEvent;
    };
  }
}

const MAX_EVENTS = 200;

function currentRoute(): string {
  return `${window.location.pathname}${window.location.search}`;
}

// W-41-13 — the collector's boundary, stated honestly.
//
// `currentRoute()` is `pathname + search`, and hub URLs carry identifying values in BOTH
// halves: `?q=<search text>`, `?doc=<document id>`, `?token=<invite>` in the query, and a
// record id in the path (`/operations/<slug>`, `/fleet/<key>`). The in-memory
// `window.__SERAI_PERF__` buffer is the operator's own debug view and keeps the full route;
// anything that LEAVES the browser is reduced to the route SHAPE first.
//
// The rule is an allowlist, not a heuristic on segment shape: a slug like
// `weekly-review` is indistinguishable from a static route word, so only the hub's own
// checked-in static routes survive verbatim and EVERY other segment becomes `:id`. The list
// below is pinned against `apps/web/app/app/**/page.tsx` by performance-source.test.ts — add
// a page and that test fails until this list names it, and until then the new page reports as
// `:id` rather than leaking. Failing closed is the point.
const STATIC_ROUTES = [
  "/",
  "/activity",
  "/adoption",
  "/agents",
  "/approvals",
  "/automations",
  "/board",
  "/capabilities",
  "/command-center",
  "/context",
  "/crew",
  "/documents",
  "/documents/graph",
  "/documents/tags",
  "/fleet",
  "/governance",
  "/graph",
  "/knowledge",
  "/lifecycle",
  "/memory",
  "/operations",
  "/ops",
  "/projects",
  "/receipts",
  "/recipes",
  "/runs",
  "/schedules",
  "/scratchpad",
  "/settings",
  "/skills",
  "/soul",
  "/templates",
  "/tools",
  "/triggers",
  "/war-room",
  "/worklog",
  "/workspace",
  "/workspace/elevation",
  "/workspace/members",
  "/workspace/positions"
];

// Every prefix of every static route, so `/documents/graph` survives whole while
// `/documents/<id>` loses only its last segment.
const STATIC_ROUTE_PREFIXES = new Set<string>(
  STATIC_ROUTES.flatMap((route) => {
    const segments = route.split("/").filter(Boolean);
    return segments.map((_segment, index) => `/${segments.slice(0, index + 1).join("/")}`);
  })
);

export function sanitizeRouteForReport(route: string): string {
  if (typeof route !== "string") return "/";
  const [path = ""] = route.split(/[?#]/, 1);
  if (path === "" || path === "/") return "/";
  let prefix = "";
  let redacted = false;
  const sanitized = path
    .split("/")
    .map((segment, index) => {
      if (index === 0 || segment === "") return segment;
      if (redacted) return ":id";
      const candidate = `${prefix}/${segment}`;
      if (STATIC_ROUTE_PREFIXES.has(candidate)) {
        prefix = candidate;
        return segment;
      }
      redacted = true;
      return ":id";
    })
    .join("/");
  return sanitized === "" ? "/" : sanitized;
}

export const HUB_STATIC_ROUTES: readonly string[] = STATIC_ROUTES;

// Every route-shaped field on an outbound payload. Sanitizing at the single egress point
// rather than at each call site means a newly added `reportToEndpoint({ route: … })` is
// covered by construction instead of by reviewer memory.
const REPORTED_ROUTE_FIELDS = ["route", "targetRoute"] as const;

export function sanitizeReportPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const sanitized: Record<string, unknown> = { ...payload };
  for (const field of REPORTED_ROUTE_FIELDS) {
    const value = sanitized[field];
    if (typeof value === "string") sanitized[field] = sanitizeRouteForReport(value);
  }
  return sanitized;
}

function publishPerfEvent(event: PerfEvent) {
  const store = window.__SERAI_PERF__ ?? { events: [] };
  store.events.push(event);
  if (store.events.length > MAX_EVENTS) store.events.splice(0, store.events.length - MAX_EVENTS);
  if (event.kind === "route-settled") store.lastNavigation = event;
  window.__SERAI_PERF__ = store;
  window.dispatchEvent(new CustomEvent("serai:perf", { detail: event }));
}

function recordPerf(kind: PerfEventKind, input: Omit<PerfEvent, "kind" | "timestamp" | "route"> & { route?: string }) {
  publishPerfEvent({
    kind,
    route: input.route ?? currentRoute(),
    timestamp: Date.now(),
    ...input
  });
}

function markPerf(name: "route-loading" | "hydration-commit" | "route-data-ready", detail?: Record<string, unknown>): number {
  const markedAt = performance.now();
  performance.mark(`serai:${name}`, detail ? { detail } : undefined);
  return markedAt;
}

function disconnectLoadingObserver(navigation: NavigationState | null) {
  navigation?.loadingObserver?.disconnect();
  if (navigation) navigation.loadingObserver = undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function targetFromClick(event: MouseEvent): string | null {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
  const anchor = (event.target as Element | null)?.closest?.("a[href]");
  if (!(anchor instanceof HTMLAnchorElement)) return null;
  if (anchor.target && anchor.target !== "_self") return null;

  const url = new URL(anchor.href, window.location.href);
  if (url.origin !== window.location.origin) return null;
  const target = `${url.pathname}${url.search}`;
  if (target === currentRoute()) return null;
  return target;
}

// Both switches are `NEXT_PUBLIC_*`, so Next inlines them at BUILD time: flipping either one
// in the environment of a running container changes nothing until the image is rebuilt, and
// the endpoint is overridable by whoever controls the build. Documented in `.env.example`.
function shouldReportToEndpoint(): boolean {
  return process.env.NEXT_PUBLIC_SERAI_PERF_REPORTING === "1";
}

function reportToEndpoint(payload: Record<string, unknown>) {
  if (!shouldReportToEndpoint()) return;
  const endpoint = process.env.NEXT_PUBLIC_SERAI_PERF_ENDPOINT || "/api/performance/vitals";
  const body = JSON.stringify(sanitizeReportPayload(payload));
  if (navigator.sendBeacon) {
    navigator.sendBeacon(endpoint, new Blob([body], { type: "application/json" }));
    return;
  }
  void fetch(endpoint, {
    method: "POST",
    body,
    keepalive: true,
    headers: { "Content-Type": "application/json" }
  }).catch(() => undefined);
}

export function WebVitals() {
  const pathname = usePathname();
  const navigationRef = useRef<NavigationState | null>(null);

  useReportWebVitals((metric) => {
    const event = {
      name: metric.name,
      value: metric.value,
      route: currentRoute(),
      details: {
        id: metric.id,
        label: metric.label,
        rating: "rating" in metric ? metric.rating : undefined,
        navigationType: "navigationType" in metric ? metric.navigationType : undefined
      }
    };
    recordPerf("web-vital", event);
    reportToEndpoint({ kind: "web-vital", ...event, timestamp: Date.now() });
  });

  useEffect(() => {
    const markedAt = markPerf("hydration-commit", { route: currentRoute() });
    recordPerf("hydration-commit", { name: "serai:hydration-commit", startedAt: markedAt });
    reportToEndpoint({ kind: "hydration-commit", name: "serai:hydration-commit", route: currentRoute(), timestamp: Date.now() });
  }, []);

  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      const targetRoute = targetFromClick(event);
      if (!targetRoute) return;
      const startedAt = performance.now();
      disconnectLoadingObserver(navigationRef.current);
      const navigation: NavigationState = { targetRoute, startedAt, longTaskCount: 0 };
      if ("MutationObserver" in window) {
        const observer = new MutationObserver(() => {
          if (navigation.loadingVisibleAt !== undefined) return;
          if (!document.querySelector("[data-serai-route-loading]")) return;
          navigation.loadingVisibleAt = markPerf("route-loading", { targetRoute, startedAt });
          recordPerf("route-loading", {
            name: "serai:route-loading",
            targetRoute,
            startedAt,
            durationMs: navigation.loadingVisibleAt - startedAt
          });
          reportToEndpoint({
            kind: "route-loading",
            name: "serai:route-loading",
            targetRoute,
            startedAt,
            durationMs: navigation.loadingVisibleAt - startedAt,
            timestamp: Date.now()
          });
          recordPerf("loading-visible", {
            name: "nav:loading_visible",
            targetRoute,
            startedAt,
            durationMs: navigation.loadingVisibleAt - startedAt
          });
          disconnectLoadingObserver(navigation);
        });
        observer.observe(document.body, { childList: true, subtree: true });
        navigation.loadingObserver = observer;
      }
      navigationRef.current = navigation;
      recordPerf("nav-start", { name: "nav:start", targetRoute, startedAt });
    };

    document.addEventListener("click", onClick, { capture: true });
    return () => {
      document.removeEventListener("click", onClick, { capture: true });
      disconnectLoadingObserver(navigationRef.current);
    };
  }, []);

  useEffect(() => {
    const onRouteDataReady = (event: Event) => {
      const navigation = navigationRef.current;
      if (!navigation || navigation.dataReadyAt !== undefined) return;
      const detail = event instanceof CustomEvent && isRecord(event.detail) ? event.detail : {};
      navigation.dataReadyAt = markPerf("route-data-ready", { targetRoute: navigation.targetRoute, ...detail });
      recordPerf("route-data-ready", {
        name: "serai:route-data-ready",
        route: currentRoute(),
        targetRoute: navigation.targetRoute,
        startedAt: navigation.startedAt,
        durationMs: navigation.dataReadyAt - navigation.startedAt,
        details: detail
      });
      reportToEndpoint({
        kind: "route-data-ready",
        name: "serai:route-data-ready",
        route: currentRoute(),
        targetRoute: navigation.targetRoute,
        durationMs: navigation.dataReadyAt - navigation.startedAt,
        timestamp: Date.now()
      });
    };
    window.addEventListener("serai:route-data-ready", onRouteDataReady);
    return () => window.removeEventListener("serai:route-data-ready", onRouteDataReady);
  }, []);

  useEffect(() => {
    if (!("PerformanceObserver" in window)) return undefined;
    try {
      const observer = new PerformanceObserver((list) => {
        const navigation = navigationRef.current;
        if (!navigation) return;
        const count = list.getEntries().filter((entry) => entry.duration >= 50).length;
        if (count === 0) return;
        navigation.longTaskCount += count;
        recordPerf("long-task", {
          name: "nav:long_task",
          targetRoute: navigation.targetRoute,
          startedAt: navigation.startedAt,
          details: { count: navigation.longTaskCount }
        });
      });
      observer.observe({ type: "longtask", buffered: true });
      return () => observer.disconnect();
    } catch {
      return undefined;
    }
  }, []);

  useEffect(() => {
    const navigation = navigationRef.current;
    if (!navigation) return;
    const frame = requestAnimationFrame(() => {
      const settledAt = performance.now();
      if (navigation.dataReadyAt === undefined) {
        navigation.dataReadyAt = markPerf("route-data-ready", { targetRoute: navigation.targetRoute, fallback: "route-settled" });
        recordPerf("route-data-ready", {
          name: "serai:route-data-ready",
          route: currentRoute(),
          targetRoute: navigation.targetRoute,
          startedAt: navigation.startedAt,
          durationMs: navigation.dataReadyAt - navigation.startedAt,
          details: { fallback: "route-settled" }
        });
        reportToEndpoint({
          kind: "route-data-ready",
          name: "serai:route-data-ready",
          route: currentRoute(),
          targetRoute: navigation.targetRoute,
          durationMs: navigation.dataReadyAt - navigation.startedAt,
          timestamp: Date.now()
        });
      }
      recordPerf("route-settled", {
        name: "nav:route_settled",
        route: currentRoute(),
        targetRoute: navigation.targetRoute,
        startedAt: navigation.startedAt,
        durationMs: settledAt - navigation.startedAt,
        details: {
          loadingVisibleMs: navigation.loadingVisibleAt === undefined
            ? undefined
            : navigation.loadingVisibleAt - navigation.startedAt,
          dataReadyMs: navigation.dataReadyAt - navigation.startedAt,
          longTaskCount: navigation.longTaskCount
        }
      });
      reportToEndpoint({
        kind: "route-settled",
        name: "nav:route_settled",
        route: currentRoute(),
        targetRoute: navigation.targetRoute,
        durationMs: settledAt - navigation.startedAt,
        loadingVisibleMs: navigation.loadingVisibleAt === undefined
          ? undefined
          : navigation.loadingVisibleAt - navigation.startedAt,
        dataReadyMs: navigation.dataReadyAt - navigation.startedAt,
        longTaskCount: navigation.longTaskCount,
        timestamp: Date.now()
      });
      disconnectLoadingObserver(navigation);
      navigationRef.current = null;
    });

    return () => cancelAnimationFrame(frame);
  }, [pathname]);

  return null;
}
