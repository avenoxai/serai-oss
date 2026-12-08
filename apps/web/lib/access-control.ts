// Pre-launch access control: the single source of truth for "is Serai open yet?".
//
// Two env vars drive everything:
//   SERAI_ACCESS_MODE       "closed" (default) | "open"
//   SERAI_ACCESS_ALLOWLIST  comma-separated emails that count as "us"
//
// While closed, both hosts serve the coming-soon page and NO new account can provision
// itself. The module is deliberately pure and dependency-free (no next / supabase imports)
// so it is safe in the Edge middleware bundle and trivial to unit test — same discipline as
// host-route.ts and auth-routing.ts.
//
// FAIL-SAFE BY DEFAULT: an unset/garbled SERAI_ACCESS_MODE resolves to "closed". A missing
// env var must never be the thing that opens the product to the public.

export type AccessMode = "closed" | "open";

/** What an unset or unrecognized SERAI_ACCESS_MODE resolves to. */
export const DEFAULT_ACCESS_MODE: AccessMode = "closed";

/** Where a gated visitor is served the waitlist page. */
export const COMING_SOON_PATH = "/coming-soon";

/**
 * Resolve the access mode. Anything that is not exactly "open" (case/whitespace-insensitive)
 * is treated as closed, so a typo (`SERAI_ACCESS_MODE=opne`) fails safe rather than opening
 * the gate.
 */
export function parseAccessMode(raw: string | null | undefined): AccessMode {
  if (typeof raw !== "string") return DEFAULT_ACCESS_MODE;
  return raw.trim().toLowerCase() === "open" ? "open" : "closed";
}

/**
 * Normalize an email for allowlist comparison: trim + lowercase. Returns undefined for
 * anything that isn't a plausible address, so blank entries and stray commas in the env
 * value can never widen the allowlist to match an empty session email.
 */
export function normalizeEmail(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized.length === 0 || normalized.length > 254) return undefined;
  if (!/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(normalized)) return undefined;
  return normalized;
}

/**
 * Parse SERAI_ACCESS_ALLOWLIST into normalized, de-duplicated emails. Separators are commas,
 * whitespace, semicolons, and newlines so the value survives being pasted out of a .env, a
 * shell export, or a compose file without silently producing one giant non-matching entry.
 */
export function parseAllowlist(raw: string | null | undefined): string[] {
  if (typeof raw !== "string") return [];
  const seen = new Set<string>();
  for (const entry of raw.split(/[,;\s]+/)) {
    const email = normalizeEmail(entry);
    if (email) seen.add(email);
  }
  return [...seen];
}

/** True when this email is one of "us". Always false for a blank/invalid email. */
export function isAllowlisted(
  email: string | null | undefined,
  allowlist: readonly string[]
): boolean {
  const normalized = normalizeEmail(email);
  if (!normalized) return false;
  return allowlist.includes(normalized);
}

export interface AccessConfig {
  mode: AccessMode;
  allowlist: string[];
}

/**
 * Read the access config off an env bag (defaults to process.env). Call this at the point of
 * enforcement rather than caching at module scope — that is what makes the flag genuinely
 * runtime-flippable: an .env edit plus a container restart takes effect everywhere, including
 * the middleware bundle (verified: self-hosted Next keeps this a live process.env read rather
 * than inlining it). Caching the result in a module-level const would silently reintroduce a
 * restart-only-on-rebuild flag.
 */
export function readAccessConfig(env: Record<string, string | undefined> = process.env): AccessConfig {
  return {
    mode: parseAccessMode(env.SERAI_ACCESS_MODE),
    allowlist: parseAllowlist(env.SERAI_ACCESS_ALLOWLIST)
  };
}

// ---------------------------------------------------------------------------
// Presentation gate — which requests see the coming-soon page.
// ---------------------------------------------------------------------------

export type AccessGateDecision = { action: "pass" } | { action: "coming-soon" };

/**
 * Paths that must stay reachable even while closed, or the operator locks themselves out:
 * the auth surface (so an allowlisted human can still sign in) and the coming-soon page
 * itself. `/api/*` never reaches here — middleware returns before the gate so API routes keep
 * self-authorizing.
 */
export function isAccessExemptPath(pathname: string): boolean {
  if (pathname === COMING_SOON_PATH) return true;
  if (pathname === "/login" || pathname.startsWith("/login/")) return true;
  if (pathname === "/auth" || pathname.startsWith("/auth/")) return true;
  return false;
}

/**
 * Marketing pages the operator has made public ahead of launch. They render on the marketing apex
 * even while the gate is closed. Exact pathnames only, matched by strict equality: this is an
 * explicit allowlist that can never widen by prefix, so `/architecture/x`, `/architecturex` and
 * `/architecture/` all stay gated. Apex only: the hub subdomain never serves these (host routing
 * sends `app.*` visitors to the apex copy instead).
 */
export const PUBLIC_APEX_PATHS: readonly string[] = Object.freeze(["/architecture"]);

export function isPublicApexPath(pathname: string): boolean {
  return PUBLIC_APEX_PATHS.includes(pathname);
}

/**
 * The allowlisted constant a request path resolves to, or undefined. Middleware renders THIS
 * value (not the raw request path), so whatever reached the matcher — dot segments, encodings —
 * only the approved route can ever render through the exemption.
 */
export function publicApexPathFor(pathname: string): string | undefined {
  return PUBLIC_APEX_PATHS.find((path) => path === pathname);
}

/**
 * Decide whether a page request renders normally or is replaced by the waitlist page.
 *
 * While closed:
 *   - the marketing apex serves coming-soon at every path except the explicit
 *     {@link PUBLIC_APEX_PATHS} allowlist;
 *   - the hub subdomain serves coming-soon unless the visitor holds a session whose email is
 *     on the allowlist — so a stray account that already exists is shut out too, not just
 *     new signups.
 *
 * Host facts arrive as plain booleans so this stays pure and host-agnostic.
 */
export function decideAccessGate(input: {
  mode: AccessMode;
  isHubHost: boolean;
  pathname: string;
  viewerEmail?: string | null;
  allowlist: readonly string[];
}): AccessGateDecision {
  if (input.mode === "open") return { action: "pass" };
  if (isAccessExemptPath(input.pathname)) return { action: "pass" };
  if (!input.isHubHost && isPublicApexPath(input.pathname)) return { action: "pass" };
  if (input.isHubHost && isAllowlisted(input.viewerEmail, input.allowlist)) {
    return { action: "pass" };
  }
  return { action: "coming-soon" };
}

// ---------------------------------------------------------------------------
// Security gate — who may hold a usable session and provision durable state.
// ---------------------------------------------------------------------------

export type SignInDecision = { action: "allow" } | { action: "deny"; reason: string };

/** Message shown to a non-allowlisted human who completes a magic link while closed. */
export const CLOSED_BETA_DENIAL =
  "Serai is in private beta. Your email is not on the access list yet — join the waitlist and we'll be in touch.";

/**
 * The authorization half of the flag: may this email hold a usable Serai session?
 *
 * Deliberately independent of the presentation gate. Even if the coming-soon rewrite were
 * bypassed or stale, this decision still runs in the Node runtime on the auth callback and on
 * every provisioning write, so a non-allowlisted email cannot end up owning a workspace.
 *
 * Note the empty-allowlist case: closed + empty means NOBODY may sign in. That is the correct
 * fail-safe (an unset allowlist must not mean "everyone"), but it will lock you out too, so
 * SERAI_ACCESS_ALLOWLIST must carry your address before you deploy with the flag closed.
 */
export function decideSignInAccess(input: {
  mode: AccessMode;
  email: string | null | undefined;
  allowlist: readonly string[];
}): SignInDecision {
  if (input.mode === "open") return { action: "allow" };
  if (isAllowlisted(input.email, input.allowlist)) return { action: "allow" };
  return { action: "deny", reason: CLOSED_BETA_DENIAL };
}

/**
 * True when the deployment is closed but no allowlist was configured — a misconfiguration
 * that bricks sign-in for everyone including the operator. Surfaced by /api/health so it is
 * caught by the deploy's health probe instead of by a locked-out human.
 */
export function isLockoutMisconfigured(config: AccessConfig): boolean {
  return config.mode === "closed" && config.allowlist.length === 0;
}
