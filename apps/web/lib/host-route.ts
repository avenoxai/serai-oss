// Host-based routing for the split between the marketing apex (serai.run) and
// the operational hub subdomain (app.serai.run).
//
// The hub's pages physically live under `app/app/*`, but we want them served at
// the ROOT of the subdomain (`app.serai.run/command-center`, not `/app/command-center`) and NOT
// served at all from the apex (hard cut). This pure resolver encodes those rules
// so middleware stays thin and the logic is unit-testable without a NextRequest.

import { isPublicApexPath } from "./access-control";

export type HostRoute =
  | { action: "pass" }
  | { action: "rewrite"; pathname: string }
  /**
   * Same-host redirect by default. `host: "apex"` sends the visitor to the marketing apex that
   * pairs with this hub host (see {@link apexOriginFor}), keeping the query string.
   */
  | { action: "redirect"; pathname: string; host?: "apex" };

/** The bare hub path a subdomain visitor lands on at `/`. */
export const HUB_DEFAULT_PATH = "/app/command-center";

const DEFAULT_HUB_HOSTNAME = "app.serai.run";
const LOCAL_HUB_HOSTNAMES = new Set(["app", "app.localhost"]);

function configuredHubHostname(): string {
  try {
    return new URL(process.env.NEXT_PUBLIC_APP_URL ?? `https://${DEFAULT_HUB_HOSTNAME}`).hostname.toLowerCase();
  } catch {
    return DEFAULT_HUB_HOSTNAME;
  }
}

function hostnameFromHostHeader(host: string | null | undefined): string | undefined {
  const value = host?.split(",")[0]?.trim();
  if (!value || value.includes("/") || value.includes("\\") || value.includes("://")) return undefined;
  try {
    return new URL(`https://${value}`).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/** True when the request targets the hub subdomain (`app.serai.run`, `app.localhost`, …). */
export function isHubHost(host: string | null | undefined): boolean {
  const name = hostnameFromHostHeader(host);
  if (!name) return false;
  return name === DEFAULT_HUB_HOSTNAME || name === configuredHubHostname() || LOCAL_HUB_HOSTNAMES.has(name);
}

function inSegment(pathname: string, base: string): boolean {
  return pathname === base || pathname.startsWith(`${base}/`);
}

// The app layer — every surface that belongs to the operational hub and must
// only ever be served from the `app.*` subdomain: the hub route tree (`/app/*`),
// the login page, and the OAuth/magic-link callback + signout (`/auth/*`). On the
// apex these are hard-cut; on the subdomain they're served directly (login/auth
// at the top level, `/app/*` is the rewrite target).
export function isAppLayerPath(pathname: string): boolean {
  return inSegment(pathname, "/app") || inSegment(pathname, "/login") || inSegment(pathname, "/auth");
}

// Paths that must never be host-rewritten on the subdomain: the app-layer surfaces
// that already resolve at the top level (login/auth) or under `/app`, plus
// top-level API routes (`app/api/*`), the pre-launch waitlist page, and Next internals.
// `/coming-soon` is physically top-level and is the middleware's rewrite target on BOTH
// hosts, so without this a direct visit to app.serai.run/coming-soon would be rewritten to
// the nonexistent /app/coming-soon and 404.
function isPassthroughPath(pathname: string): boolean {
  return (
    isAppLayerPath(pathname) ||
    inSegment(pathname, "/api") ||
    inSegment(pathname, "/coming-soon") ||
    pathname.startsWith("/_next")
  );
}

/**
 * Decide how a request should be routed based on its Host header and path.
 *
 * - Subdomain: `/` → rewrite to {@link HUB_DEFAULT_PATH}; `/x` → rewrite to
 *   `/app/x`; API/_next/already-`/app` pass through untouched; public apex pages
 *   (`/architecture`) redirect to the marketing apex.
 * - Apex: any app-layer path (`/app*`, `/login*`, `/auth*`) is redirected to `/`
 *   (hard cut — the entire app layer is subdomain-only); everything else passes
 *   through to the marketing site.
 */
export function resolveHostRoute(host: string | null | undefined, pathname: string): HostRoute {
  if (isHubHost(host)) {
    // Public marketing pages (serai.run/architecture) live on the apex only. Without this the
    // hub host would rewrite them into the /app tree, which has no such page, so a shared
    // app.serai.run/architecture link would 404 or hit the waitlist. Send it to the real page.
    if (isPublicApexPath(pathname)) return { action: "redirect", pathname, host: "apex" };
    if (isPassthroughPath(pathname)) return { action: "pass" };
    if (pathname === "/") return { action: "rewrite", pathname: HUB_DEFAULT_PATH };
    return { action: "rewrite", pathname: `/app${pathname}` };
  }

  // Apex (or any non-hub host): marketing only. The whole app layer lives on the
  // subdomain, so bounce login/auth/hub paths back to the landing.
  if (isAppLayerPath(pathname)) {
    return { action: "redirect", pathname: "/" };
  }
  return { action: "pass" };
}

const DEFAULT_APEX_ORIGIN = "https://serai.run";

const LOOPBACK_HOSTNAME = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;

function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTNAME.test(hostname);
}

/**
 * The marketing-apex origin paired with a hub origin: drop the leading `app.` label
 * (`https://app.serai.run` → `https://serai.run`). Protocol and port are kept. Any other shape
 * (a configured hub hostname without an `app.` label, or an unparseable origin) falls back to
 * production `https://serai.run`, never to a host derived from request input.
 *
 * Local aliases (`app.localhost:<port>` → `localhost:<port>`, bare `app` → `localhost`) are
 * honoured only with `allowLocal` — development. Outside development they also resolve to
 * production, so a forwarded-host header can never steer the redirect at a loopback address.
 */
export function apexOriginFor(hubOrigin: string, options: { allowLocal?: boolean } = {}): string {
  try {
    const url = new URL(hubOrigin);
    if (url.protocol !== "http:" && url.protocol !== "https:") return DEFAULT_APEX_ORIGIN;
    const hostname = url.hostname.toLowerCase();
    if (hostname === "app") url.hostname = "localhost";
    else if (hostname.startsWith("app.") && hostname.length > "app.".length) url.hostname = hostname.slice("app.".length);
    else return DEFAULT_APEX_ORIGIN;
    if (isLoopbackHostname(url.hostname) && !options.allowLocal) return DEFAULT_APEX_ORIGIN;
    return url.origin;
  } catch {
    return DEFAULT_APEX_ORIGIN;
  }
}

/** Query parameters a hub-host → apex hand-off carries over; everything else is dropped. */
export const APEX_HANDOFF_PARAMS: readonly string[] = Object.freeze(["lang", "node", "flow"]);

export type ApexHandoff = { action: "redirect"; url: string } | { action: "serve-here" };

/**
 * How a hub-host request for a public apex page reaches it: a redirect to the absolute apex URL
 * (`app.serai.run/architecture?flow=A` → `https://serai.run/architecture?flow=A`), carrying only
 * the {@link APEX_HANDOFF_PARAMS}.
 *
 * The single exception is local development, and only when the caller says so explicitly
 * (`development: true`, i.e. `NODE_ENV === "development"`): Next normalizes every loopback host
 * to `localhost` and turns a `Location` on its own origin into a relative path, which the browser
 * resolves back onto the hub host — so on a dev server whose own origin IS the local apex, a
 * redirect would loop and the page is served in place instead ("serve-here"). Outside
 * development this never happens, whatever the request headers say: it always redirects.
 */
export function resolveApexHandoff(input: {
  hubOrigin: string;
  pathname: string;
  search: string;
  serverOrigin: string;
  development: boolean;
}): ApexHandoff {
  const target = new URL(input.pathname, apexOriginFor(input.hubOrigin, { allowLocal: input.development }));
  const incoming = new URLSearchParams(input.search);
  for (const key of APEX_HANDOFF_PARAMS) {
    const value = incoming.get(key);
    if (value !== null) target.searchParams.set(key, value);
  }
  if (input.development) {
    try {
      const server = new URL(input.serverOrigin);
      if (
        isLoopbackHostname(target.hostname) &&
        isLoopbackHostname(server.hostname) &&
        target.port === server.port &&
        target.protocol === server.protocol
      ) {
        return { action: "serve-here" };
      }
    } catch {
      // An unparseable server origin cannot collide with anything; redirect normally.
    }
  }
  return { action: "redirect", url: target.toString() };
}
