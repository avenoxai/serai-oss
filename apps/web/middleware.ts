import { createServerClient } from "@supabase/ssr";
import type { CookieOptions } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { isBoardEnabled } from "./app/api/board/availability";
import { detectDataSource, detectWebRuntimeConfiguration } from "./lib/data-source";
import { isHubHost, resolveApexHandoff, resolveHostRoute } from "./lib/host-route";
import { LOGIN_PATH, decideAuthAccess, requestRendersHub } from "./lib/auth-routing";
import { COMING_SOON_PATH, decideAccessGate, publicApexPathFor, readAccessConfig } from "./lib/access-control";
import { requestRedirectOrigin } from "./lib/request-origin";

const MARKETING_HTML_CACHE_CONTROL = "public, max-age=0, s-maxage=300, stale-while-revalidate=3600";
// Pre-launch gate responses. Short shared TTL, NO stale-while-revalidate: flipping
// SERAI_ACCESS_MODE must take effect at the edge in about a minute, not up to an hour.
const GATED_HTML_CACHE_CONTROL = "public, max-age=0, s-maxage=60";
const MARKETING_DEPLOYMENT_ID = ([
  process.env.NEXT_PUBLIC_SERAI_DEPLOYMENT_ID,
  process.env.SERAI_DEPLOYMENT_ID,
  process.env.CF_PAGES_COMMIT_SHA,
  process.env.SERAI_COMMIT
].map((value) => value?.trim()).find(Boolean) ?? "local").replace(/[^a-zA-Z0-9._-]/g, "-");
const MARKETING_CACHE_TAG = `serai-marketing-html-${MARKETING_DEPLOYMENT_ID}`;

function rewriteUrlForRequest(request: NextRequest, pathname: string): URL {
  const url = request.nextUrl.clone();
  url.pathname = pathname;

  // Next's app.localhost alias correction is development-only. Forwarding headers
  // and cf-ray are request input, never evidence that a deployment is development.
  if (process.env.NODE_ENV === "development" && isHubHost(request.headers.get("host")) && !request.headers.has("cf-ray")) {
    const origin = new URL(requestRedirectOrigin(request, { localHostname: "app.localhost" }));
    url.protocol = origin.protocol;
    url.host = origin.host;
  }

  return url;
}

export async function middleware(request: NextRequest) {
  const boardPath = request.nextUrl.pathname;
  if (!isBoardEnabled() && ["/board", "/app/board", "/api/board"].some((path) => boardPath === path || boardPath.startsWith(path + "/"))) {
    return new NextResponse(null, { status: 404 });
  }
  // This HTTP refusal precedes route/page/server-action execution, including handlers
  // that construct their DB client outside their own error envelope.
  const runtime = detectWebRuntimeConfiguration();
  if ((runtime.backend === "jsonl" || runtime.backend === "sqlite") && runtime.authentication === "none") {
    return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  }
  // 0. Plaintext upgrade. The zone serves http:// visitors a full 200 through the tunnel
  //    (no edge "Always Use HTTPS"), so upgrade here. Gated on the tunnel marker so local
  //    dev over plain http keeps working; requestRedirectOrigin only ever emits trusted
  //    hosts, and we force the scheme since it otherwise mirrors x-forwarded-proto.
  if (request.headers.has("cf-ray") && request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() === "http") {
    const httpsOrigin = new URL(requestRedirectOrigin(request));
    httpsOrigin.protocol = "https:";
    return NextResponse.redirect(
      new URL(`${request.nextUrl.pathname}${request.nextUrl.search}`, httpsOrigin),
      301
    );
  }

  const pathname = request.nextUrl.pathname;
  // API routes authorize themselves, but they still need the transport gate above: owner API
  // clients can carry long-lived bearer credentials that must never cross first contact over
  // plaintext. Once the request is already HTTPS, keep API traffic off the page host-routing and
  // Supabase session-refresh paths.
  if (pathname.startsWith("/api/")) {
    return NextResponse.next({ request });
  }

  // 1. Host routing: split apex (marketing) from the app.* hub subdomain. The
  //    hub is mounted at the subdomain root and hard-cut from the apex.
  const route = resolveHostRoute(request.headers.get("host"), request.nextUrl.pathname);
  if (route.action === "redirect") {
    const origin = requestRedirectOrigin(request);
    if (route.host === "apex") {
      // A public marketing page requested on the hub host (app.serai.run/architecture): send it
      // to the apex copy, keeping deep-link params (?flow=, ?node=, ?lang=). Runs before the
      // access gate on purpose — the page is public in both modes, so no session is consulted.
      const handoff = resolveApexHandoff({
        hubOrigin: origin,
        pathname: route.pathname,
        search: request.nextUrl.search,
        serverOrigin: request.nextUrl.origin,
        // Explicit, not inferred from request input: outside `next dev` this is always a redirect.
        development: process.env.NODE_ENV === "development"
      });
      if (handoff.action === "redirect") return NextResponse.redirect(handoff.url);
      // `next dev` only (resolveApexHandoff never returns serve-here otherwise): the apex is this
      // server's own loopback origin, where Next would turn the redirect into a loop, so render
      // the public page in place. A plain same-origin rewrite on purpose: rewriteUrlForRequest
      // would re-origin it to app.localhost, which Next proxies as an external hop straight back
      // into this branch.
      const inPlace = request.nextUrl.clone();
      inPlace.pathname = route.pathname;
      return NextResponse.rewrite(inPlace, { request });
    }
    return NextResponse.redirect(new URL(route.pathname, origin));
  }

  // Build the base response — a rewrite into the `/app` tree for the subdomain,
  // or a plain passthrough — and reuse it as cookies get refreshed below.
  const makeResponse = () => {
    if (route.action === "rewrite") {
      const url = rewriteUrlForRequest(request, route.pathname);
      return NextResponse.rewrite(url, { request });
    }
    return NextResponse.next({ request });
  };

  const host = request.headers.get("host");
  const onHubHost = isHubHost(host);

  // 1b. Pre-launch access gate (presentation half). While SERAI_ACCESS_MODE is closed, both
  //     hosts serve the waitlist page instead of the product. The apex needs no session to
  //     decide — the hub is hard-cut there — so it short-circuits here, before any Supabase
  //     work. The hub subdomain re-enters the gate below, once claims are known.
  //     The one apex exception is the explicit PUBLIC_APEX_PATHS allowlist (serai.run/architecture):
  //     decideAccessGate passes it in both modes, so it falls through to the marketing short-circuit
  //     and gets the marketing HTML cache policy, not the short gated one.
  //
  //     ENV IS READ AT RUNTIME, verified against the built bundle: self-hosted Next keeps
  //     `process.env.SERAI_ACCESS_MODE` as a live read here rather than inlining it the way it
  //     inlines NEXT_PUBLIC_* into the client bundle. Flipping the launch switch is therefore
  //     an .env edit plus a container restart — no image rebuild — and this presentation gate
  //     flips in lockstep with the Node-runtime security gates instead of lagging a build
  //     behind them. Re-check this if the middleware ever moves to a true Edge deploy target.
  const access = readAccessConfig();
  const comingSoonResponse = () =>
    NextResponse.rewrite(rewriteUrlForRequest(request, COMING_SOON_PATH), { request });

  if (!onHubHost) {
    const gate = decideAccessGate({
      mode: access.mode,
      isHubHost: false,
      pathname,
      allowlist: access.allowlist
    });
    if (gate.action === "coming-soon") {
      const response = comingSoonResponse();
      // Deliberately NOT the marketing cache policy. That one carries
      // stale-while-revalidate=3600, which is right for a landing page that changes on
      // deploys and wrong for a gate that flips: at launch the edge would keep serving the
      // waitlist page for up to an hour AFTER the switch went open. A short shared TTL with
      // no SWR still absorbs a launch-day traffic spike but converges within a minute.
      response.headers.set("Cache-Control", GATED_HTML_CACHE_CONTROL);
      response.headers.set("CDN-Cache-Control", GATED_HTML_CACHE_CONTROL);
      response.headers.set("Cache-Tag", MARKETING_CACHE_TAG);
      response.headers.set("X-Serai-Marketing-Deployment", MARKETING_DEPLOYMENT_ID);
      return response;
    }
  }

  // Marketing-apex short-circuit. Apex app-layer paths already returned as a redirect
  // above, so a remaining "pass" on a non-hub host is pure marketing: it needs no
  // session and must emit NO Supabase auth cookies. Cache only the static HTML at
  // the edge with a deployment-keyed tag; hub subdomain responses never enter here.
  if (!onHubHost && route.action === "pass") {
    // A public apex page renders the allowlisted constant, not the raw request path: middleware
    // sees a dot-segment-normalized pathname while Next routes the raw one, so passing the
    // request through could render whatever the raw path names. Rewriting to the constant makes
    // the approved route the only thing the exemption can ever serve.
    const publicPath = publicApexPathFor(pathname);
    const response = publicPath
      ? NextResponse.rewrite(new URL(`${publicPath}${request.nextUrl.search}`, request.url), { request })
      : makeResponse();
    response.headers.set("Cache-Control", MARKETING_HTML_CACHE_CONTROL);
    response.headers.set("CDN-Cache-Control", MARKETING_HTML_CACHE_CONTROL);
    response.headers.set("Cache-Tag", MARKETING_CACHE_TAG);
    response.headers.set("X-Serai-Marketing-Deployment", MARKETING_DEPLOYMENT_ID);
    return response;
  }

  // 2. Supabase session refresh (no-op outside supabase mode).
  const source = detectDataSource();
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (source.kind !== "supabase" || !anonKey) {
    // No auth backend means no session to check an allowlist against, so a closed deployment
    // gates the hub outright here. Local/demo hub work therefore needs SERAI_ACCESS_MODE=open.
    const gate = decideAccessGate({
      mode: access.mode,
      isHubHost: onHubHost,
      pathname,
      allowlist: access.allowlist
    });
    return gate.action === "coming-soon" ? comingSoonResponse() : makeResponse();
  }

  let response = makeResponse();
  const supabase = createServerClient(source.url, anonKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet: Array<{ name: string; value: string; options: CookieOptions }>) {
        for (const { name, value } of cookiesToSet) {
          request.cookies.set(name, value);
        }
        response = makeResponse();
        for (const { name, value, options } of cookiesToSet) {
          response.cookies.set(name, value, options);
        }
      }
    }
  });

  // 3. Auth gate. The hub subdomain is private; the auth surface (/login, /auth/*) and the apex
  //    marketing site stay public. `next` is the original incoming path+query so the user returns
  //    to the intended subdomain URL after signing in; sanitizeNextPath strips one-time agent
  //    claim codes before they can be copied into auth redirects. An already-authed visitor on
  //    /login is sent to the root (which rewrites into the hub on the subdomain).
  const nextPath = `${pathname}${request.nextUrl.search}`;
  const rendersHub = requestRendersHub({
    hostRouteAction: route.action,
    isHubHost: onHubHost,
    pathname
  });
  const isLoginPath = pathname === LOGIN_PATH || pathname.startsWith(`${LOGIN_PATH}/`);

  // Only gate-relevant requests (hub pages + /login) need to KNOW whether a session exists.
  // They use getClaims(), which verifies the JWT locally (WebCrypto + a process-cached JWKS —
  // the project signs with ES256) instead of paying a GoTrue /user round-trip on every hub
  // navigation; on legacy HS256 projects it falls back to getUser() internally, so the gate
  // never weakens to an unverified cookie parse. Token refresh semantics are preserved:
  // getClaims() reads the session via getSession(), which refreshes an expired access token
  // and writes the new cookies through the adapter above. This gate only routes; every data
  // read still independently verifies the viewer at the DAO layer (getVerifiedUserId /
  // authorizeWebViewer). Everything else still reaching here (e.g. /auth/* passthrough on the
  // hub host) just refreshes the cookie via getSession() — no verification needed — since
  // decideAuthAccess returns "pass" for it regardless of session.
  let hasSession = false;
  let viewerEmail: string | undefined;
  if (rendersHub || isLoginPath) {
    const { data } = await supabase.auth.getClaims();
    hasSession = Boolean(data?.claims);
    const email = (data?.claims as { email?: unknown } | undefined)?.email;
    viewerEmail = typeof email === "string" ? email : undefined;
  } else {
    await supabase.auth.getSession();
  }

  // 3a. Pre-launch access gate (hub half). Runs BEFORE the auth gate so a closed deployment
  //     shows anonymous visitors the waitlist instead of advertising /login, and so an account
  //     that already exists but is not on the allowlist is shut out too — not just new signups.
  //     Allowlisted operators reach the sign-in page by going to /login directly (exempt path).
  const accessGate = decideAccessGate({
    mode: access.mode,
    isHubHost: onHubHost,
    pathname,
    viewerEmail,
    allowlist: access.allowlist
  });
  if (accessGate.action === "coming-soon") {
    const gated = comingSoonResponse();
    for (const cookie of response.cookies.getAll()) {
      gated.cookies.set(cookie);
    }
    return gated;
  }

  const decision = decideAuthAccess({
    rendersHub,
    isLoginPath,
    hasSession,
    isSupabaseMode: true,
    nextPath,
    loginRedirectTo: "/"
  });

  if (decision.action === "redirect") {
    const origin = requestRedirectOrigin(request, { localHostname: "app.localhost" });
    const redirect = NextResponse.redirect(new URL(decision.to, origin));
    // Carry any cookies the session refresh just set so the hop doesn't drop the session.
    for (const cookie of response.cookies.getAll()) {
      redirect.cookies.set(cookie);
    }
    return redirect;
  }

  return response;
}

export const config = {
  matcher: [
    // Page + auth requests. Next internals / metadata probes / static asset extensions
    // need neither host routing nor the auth gate — keep middleware off all of them.
    // mp4/webm matter: without the exclusion the hero video was stamped with the
    // marketing HTML cache policy instead of the immutable media header.
    "/((?!api/|_next/|favicon\\.ico|robots\\.txt|sitemap\\.xml|manifest\\.webmanifest|\\.well-known/|.*\\.(?:svg|png|jpg|jpeg|gif|webp|avif|ico|mp4|webm|txt|xml|woff|woff2|map)$).*)",
    // API routes self-authorize, but must enter middleware for the plaintext upgrade above.
    "/api/:path*"
  ]
};
