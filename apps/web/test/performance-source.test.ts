import { readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

// Importing the client component pulls in next/navigation + next/web-vitals at module load;
// stub both so the pure route-sanitizing helpers can be exercised in the node env. The React
// component itself is never rendered here.
vi.mock("next/navigation", () => ({ usePathname: () => "/" }));
vi.mock("next/web-vitals", () => ({ useReportWebVitals: () => undefined }));

import { HUB_STATIC_ROUTES, sanitizeReportPayload, sanitizeRouteForReport } from "../components/performance/web-vitals";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(appRoot, "../..");

async function readApp(relative: string): Promise<string> {
  return readFile(resolve(appRoot, relative), "utf8");
}

/** Every .ts/.tsx source file under one apps/web directory, as appRoot-relative paths. */
function sourceFilesUnder(dir: string): string[] {
  return readdirSync(resolve(appRoot, dir), { recursive: true, encoding: "utf8" })
    .filter((file) => /\.(ts|tsx)$/.test(file) && !file.split(/[\\/]/).includes("node_modules"))
    .map((file) => `${dir}/${file.replaceAll("\\", "/")}`);
}

describe("web performance instrumentation source contract", () => {
  it("mounts the web-vitals client boundary from the hub layout only", async () => {
    // The instrumentation measures hub route transitions; mounting it in the root layout
    // made the marketing page hydrate observers it can never use. It lives in the hub
    // layout now, and the root layout must stay instrumentation-free.
    const rootLayout = await readApp("app/layout.tsx");
    const hubLayout = await readApp("app/app/layout.tsx");
    expect(hubLayout).toContain("@/components/performance/web-vitals");
    expect(hubLayout).toContain("<WebVitals />");
    expect(rootLayout).not.toContain("web-vitals");
    expect(rootLayout).not.toContain("<WebVitals");
  });

  it("does not preload the below-the-fold mono font", async () => {
    // Geist Mono never renders LCP text; a high-priority font preload for it competes
    // with the landing hero + serif headline during the critical window.
    const rootLayout = await readApp("app/layout.tsx");
    const monoBlock = rootLayout.slice(rootLayout.indexOf("Geist_Mono({"), rootLayout.indexOf("});", rootLayout.indexOf("Geist_Mono({")));
    expect(monoBlock).toContain("preload: false");
  });

  it("splits marketing serif font from hub providers", async () => {
    const rootLayout = await readApp("app/layout.tsx");
    const marketingLayout = await readApp("app/(marketing)/layout.tsx");
    const hubLayout = await readApp("app/app/layout.tsx");

    expect(rootLayout).not.toContain("Fraunces");
    expect(rootLayout).not.toContain("ThemeProvider");
    expect(rootLayout).not.toContain("Toaster");
    expect(marketingLayout).toContain("Fraunces");
    expect(marketingLayout).toContain('axes: ["opsz"]');
    expect(hubLayout).toContain("ThemeProvider");
    expect(hubLayout).toContain("LazyToaster");
    expect(hubLayout).not.toContain("@/components/ui/sonner");

    const lazyToaster = await readApp("components/providers/lazy-toaster.tsx");
    expect(lazyToaster).toContain('dynamic<ToasterProps>');
    expect(lazyToaster).toContain('import("@/components/ui/sonner")');
    expect(lazyToaster).toContain("ssr: false");
  });

  it("keeps sonner out of first-load JS: only the lazy Toaster module imports it statically", async () => {
    // C-WEB-first-load-js: toasts fire after a click, so callers go through
    // components/ui-bits/lazy-toast.ts (a dynamic import of the same sonner module the lazy
    // Toaster mounts). A static `from "sonner"` anywhere else re-attaches sonner to that route.
    const files = ["app", "components", "lib"].flatMap(sourceFilesUnder);
    expect(files.length).toBeGreaterThan(100);
    const staticImporters: string[] = [];
    for (const file of files) {
      const source = await readApp(file);
      if (/^\s*import\s+(?!type\b)[^;]*?\sfrom\s*["']sonner["']/m.test(source)) staticImporters.push(file);
    }
    expect(staticImporters).toEqual(["components/ui/sonner.tsx"]);
    const lazyToast = await readApp("components/ui-bits/lazy-toast.ts");
    expect(lazyToast).toContain('await import("sonner")');
  });

  it("loads the members invite dialog and role menu only on interaction", async () => {
    const members = await readApp("app/app/workspace/members/members-client.tsx");
    expect(members).toContain('import("./member-overlays")');
    expect(members).not.toMatch(/^\s*import\s+(?!type\b)[^;]*from\s*["']\.\/member-overlays["']/m);
    for (const eager of ["@/components/ui/dialog", "@/components/ui/dropdown-menu", "@/components/ui/input"]) {
      expect(members).not.toContain(eager);
    }
    const overlays = await readApp("app/app/workspace/members/member-overlays.tsx");
    expect(overlays).toContain("@/components/ui/dialog");
    expect(overlays).toContain("@/components/ui/dropdown-menu");
  });

  it("marks route loading skeletons for soft-navigation timing", async () => {
    const skeletons = await readApp("components/ui-bits/surface-skeletons.tsx");
    expect(skeletons).toContain("data-serai-route-loading");
  });

  it("gives the server-blocking operations routes loading skeletons", async () => {
    // operations/ and operations/[slug] are the only hub pages that await their DAO in the
    // server component; without loading.tsx a navigation there freezes the previous page
    // with zero feedback until the store hydration completes.
    for (const route of ["app/app/operations/loading.tsx", "app/app/operations/[slug]/loading.tsx"]) {
      const loading = await readApp(route);
      expect(loading).toContain("SurfacePageSkeleton");
      expect(loading).toContain("export default function");
    }
  });

  it("emits explicit User Timing marks and scopes the loading observer to an active navigation", async () => {
    const webVitals = await readApp("components/performance/web-vitals.tsx");
    expect(webVitals).toContain("serai:route-loading");
    expect(webVitals).toContain("serai:hydration-commit");
    expect(webVitals).toContain("serai:route-data-ready");
    expect(webVitals).toContain("disconnectLoadingObserver(navigation)");
    // Real regression guard for the per-navigation observer scoping. (The prior
    // `not.toContain("...\\n...")` needle used a literal backslash-n, so it could
    // never match real source and pinned nothing.) The body MutationObserver must
    // be created INSIDE the click handler — between `const onClick =` and the
    // click listener registration — not at effect top-level where the old single
    // shared observer leaked; and it is torn down via disconnectLoadingObserver.
    const onClickIdx = webVitals.indexOf("const onClick =");
    const bodyObserveIdx = webVitals.indexOf("observer.observe(document.body");
    const clickListenerIdx = webVitals.indexOf('document.addEventListener("click"');
    expect(onClickIdx).toBeGreaterThan(-1);
    expect(bodyObserveIdx).toBeGreaterThan(onClickIdx);
    expect(clickListenerIdx).toBeGreaterThan(bodyObserveIdx);
    expect(webVitals).toContain("disconnectLoadingObserver(navigationRef.current)");
  });

  it("keeps production beacon reporting opt-in", async () => {
    const webVitals = await readApp("components/performance/web-vitals.tsx");
    expect(webVitals).toContain("NEXT_PUBLIC_SERAI_PERF_REPORTING");
    expect(webVitals).toContain("navigator.sendBeacon");
    expect(webVitals).toContain("__SERAI_PERF__");
  });
});

// ---------------------------------------------------------------------------
// W-41-13 — the perf collector's boundary must be honest, not just opt-in.
//
// `currentRoute()` is `pathname + search`, so before this fix an enabled beacon posted the
// raw hub URL — search text, document ids, invite tokens and record slugs included — to an
// endpoint the build can point anywhere. Only the route SHAPE may leave the browser now.
// ---------------------------------------------------------------------------

describe("sanitizeRouteForReport", () => {
  it.each([
    ["/documents", "/documents"],
    ["/war-room", "/war-room"],
    ["/command-center", "/command-center"],
    ["/", "/"],
    ["/workspace/members", "/workspace/members"],
    ["/documents/tags", "/documents/tags"],
    ["/documents/graph", "/documents/graph"]
  ])("keeps the static route %j intact", (route, expected) => {
    expect(sanitizeRouteForReport(route)).toBe(expected);
  });

  it.each([
    ["/documents?q=severance%20terms", "/documents"],
    ["/receipts?actor=agent_codex&cursor=42", "/receipts"],
    ["/governance?tab=policies&next=/workspace/members", "/governance"],
    ["/documents#section-3", "/documents"],
    ["/documents?q=a#b", "/documents"]
  ])("strips the query and fragment from %j", (route, expected) => {
    expect(sanitizeRouteForReport(route)).toBe(expected);
  });

  it.each([
    // A slug is shaped exactly like a static route word — only the allowlist separates them.
    ["/operations/weekly-review", "/operations/:id"],
    ["/operations/weekly-review-2026", "/operations/:id"],
    ["/fleet/review-0916", "/fleet/:id"],
    ["/documents/doc_q3_board_memo", "/documents/:id"],
    ["/agents/9f1c2b3d-4e5f-6071-8293-a4b5c6d7e8f9", "/agents/:id"],
    ["/receipts/RCPT-2026-09-16", "/receipts/:id"],
    ["/operations/a%2Fb", "/operations/:id"],
    ["/documents/graphql", "/documents/:id"],
    ["/Documents", "/:id"],
    ["/not-a-hub-page", "/:id"],
    ["/operations/one/two/three", "/operations/:id/:id/:id"]
  ])("reduces the identifying segment in %j", (route, expected) => {
    expect(sanitizeRouteForReport(route)).toBe(expected);
  });

  it.each([
    ["", "/"],
    ["?q=only-a-query", "/"],
    ["#only-a-fragment", "/"],
    ["/", "/"],
    ["/documents/", "/documents/"],
    ["//documents", "//documents"]
  ])("normalizes the boundary input %j to %j", (route, expected) => {
    expect(sanitizeRouteForReport(route)).toBe(expected);
  });

  it("never emits a query separator, however deep the path", () => {
    const hostile = "/operations/" + "id-9?y=1/".repeat(12);
    const sanitized = sanitizeRouteForReport(hostile);
    expect(sanitized).toBe("/operations/:id");
    expect(sanitized).not.toContain("?");
    expect(sanitized).not.toContain("=");
  });

  it("tolerates a non-string route rather than throwing inside a metric callback", () => {
    expect(sanitizeRouteForReport(undefined as unknown as string)).toBe("/");
    expect(sanitizeRouteForReport(null as unknown as string)).toBe("/");
  });
});

describe("sanitizeReportPayload", () => {
  it("sanitizes every route-shaped field on the payload", () => {
    const sanitized = sanitizeReportPayload({
      kind: "route-settled",
      name: "nav:route_settled",
      route: "/documents?q=severance",
      targetRoute: "/operations/weekly-review?tab=cycles",
      durationMs: 412,
      timestamp: 1_758_000_000_000
    });

    expect(sanitized.route).toBe("/documents");
    expect(sanitized.targetRoute).toBe("/operations/:id");
    expect(JSON.stringify(sanitized)).not.toContain("?");
    expect(JSON.stringify(sanitized)).not.toContain("severance");
  });

  it("leaves non-route fields and their values untouched", () => {
    const payload = {
      kind: "web-vital",
      name: "LCP",
      value: 1234.5,
      details: { id: "v3-1758", rating: "good" },
      timestamp: 1_758_000_000_000
    };
    expect(sanitizeReportPayload(payload)).toEqual(payload);
  });

  it("does not mutate the caller's payload", () => {
    const payload: Record<string, unknown> = { route: "/documents?q=x" };
    sanitizeReportPayload(payload);
    expect(payload.route).toBe("/documents?q=x");
  });

  it("ignores route fields that are not strings", () => {
    const sanitized = sanitizeReportPayload({ route: undefined, targetRoute: 7 });
    expect(sanitized.route).toBeUndefined();
    expect(sanitized.targetRoute).toBe(7);
  });
});

describe("hub static route allowlist", () => {
  it("names exactly the checked-in static hub page routes", async () => {
    // The allowlist is what keeps `/operations/<slug>` from leaking, so it must track the
    // real route tree. Derived here from the filesystem (root-mounted: the physical
    // app/app/<x>/page.tsx is served as /<x>); dynamic [segment] directories are excluded on
    // purpose — those are the ones that must reduce to :id.
    const { readdir } = await import("node:fs/promises");
    const appTree = resolve(appRoot, "app/app");

    async function routesUnder(dir: string, prefix: string): Promise<string[]> {
      const entries = await readdir(dir, { withFileTypes: true });
      const found: string[] = [];
      if (entries.some((entry) => entry.isFile() && entry.name === "page.tsx")) {
        found.push(prefix === "" ? "/" : prefix);
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith("[")) continue;
        found.push(...(await routesUnder(resolve(dir, entry.name), `${prefix}/${entry.name}`)));
      }
      return found;
    }

    const discovered = new Set(await routesUnder(appTree, ""));
    // HUB_HOME is "/" and has no page under the physical /app tree; it is always static.
    discovered.add("/");
    expect([...HUB_STATIC_ROUTES].sort()).toEqual([...discovered].sort());
  });

  it("has no duplicate or query-bearing entries", () => {
    expect(new Set(HUB_STATIC_ROUTES).size).toBe(HUB_STATIC_ROUTES.length);
    for (const route of HUB_STATIC_ROUTES) {
      expect(route.startsWith("/"), `${route} must be absolute`).toBe(true);
      expect(route).not.toContain("?");
      expect(route).not.toContain("[");
    }
  });

  it("round-trips every allowlisted route unchanged", () => {
    for (const route of HUB_STATIC_ROUTES) {
      expect(sanitizeRouteForReport(route), `${route} must survive sanitization`).toBe(route);
    }
  });
});

describe("perf collector egress boundary", () => {
  it("routes every beacon body through the sanitizer, not through the raw payload", async () => {
    const webVitals = await readApp("components/performance/web-vitals.tsx");
    // Single egress chokepoint: the ONLY JSON.stringify feeding sendBeacon/fetch must be the
    // sanitized one, so a future reportToEndpoint() call site is covered by construction.
    expect(webVitals).toContain("const body = JSON.stringify(sanitizeReportPayload(payload));");
    expect(webVitals).not.toContain("const body = JSON.stringify(payload);");
  });

  it("keeps the full route in the local debug buffer", async () => {
    const webVitals = await readApp("components/performance/web-vitals.tsx");
    // recordPerf() feeds window.__SERAI_PERF__, which never leaves the browser; it must keep
    // using the unsanitized currentRoute() so the debug view stays useful.
    expect(webVitals).toContain("route: input.route ?? currentRoute()");
  });

  it("documents both build-time switches and the rebuild caveat in .env.example", async () => {
    const template = await readFile(resolve(repoRoot, ".env.example"), "utf8");
    expect(template).toContain("NEXT_PUBLIC_SERAI_PERF_REPORTING=");
    expect(template).toContain("NEXT_PUBLIC_SERAI_PERF_ENDPOINT=");
    expect(template).toMatch(/inlined into the browser bundle at BUILD time/);
    expect(template).toMatch(/requires an image rebuild/);
  });

  it("warns that the perf switches are not forwarded as Docker build args, and drops the warning once they are", async () => {
    // REV-L9 non-blocking §1: "requires an image rebuild" is true but incomplete. `.env` is
    // .dockerignored, so a NEXT_PUBLIC_* value only reaches `next build` through an explicit
    // ARG + compose build arg — and only four are wired. An operator who fills these in and
    // rebuilds still ships a dark beacon.
    //
    // Two-way pin, so the caveat cannot outlive the defect: it asserts the DOCUMENTED text and
    // the FACT it documents. Wire either variable into the Dockerfile or compose and this test
    // fails until the caveat is removed.
    const template = await readFile(resolve(repoRoot, ".env.example"), "utf8");
    const dockerfile = await readFile(resolve(repoRoot, "Dockerfile"), "utf8");
    const compose = await readFile(resolve(repoRoot, "docker-compose.yml"), "utf8");

    const forwarded = ["NEXT_PUBLIC_SERAI_PERF_REPORTING", "NEXT_PUBLIC_SERAI_PERF_ENDPOINT"]
      .filter((name) => dockerfile.includes(name) || compose.includes(name));
    expect(forwarded, "perf vars are now build args — delete the caveat from .env.example").toEqual([]);

    expect(template).toMatch(/NOT YET WIRED FOR THE IMAGE/);
    expect(template).toMatch(/not forwarded as a Docker build arg/);
    expect(template).toMatch(/prerequisite/);
  });

  it("names a real count of wired NEXT_PUBLIC_ build args, so the caveat's premise stays true", async () => {
    // The caveat says "only four NEXT_PUBLIC_* ARGs". Derive that number instead of trusting it.
    const dockerfile = await readFile(resolve(repoRoot, "Dockerfile"), "utf8");
    const compose = await readFile(resolve(repoRoot, "docker-compose.yml"), "utf8");
    const args = new Set([...dockerfile.matchAll(/^ARG\s+(NEXT_PUBLIC_[A-Z0-9_]+)\s*$/gm)].map((m) => m[1]));
    const composeArgs = new Set([...compose.matchAll(/^\s{8}(NEXT_PUBLIC_[A-Z0-9_]+):/gm)].map((m) => m[1]));
    expect(args.size).toBe(4);
    expect([...composeArgs].sort()).toEqual([...args].sort());
  });
});
