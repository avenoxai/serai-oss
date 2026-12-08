// Pure auth routing helpers shared by the middleware gate, the login form, and the
// /auth/callback route. Kept dependency-free (no lucide / next / supabase imports) so it is
// safe to pull into the Edge middleware bundle and trivial to unit test.
import { stripAgentClaimCodeFromPath } from "./agent-claim-url";

// PHYSICAL mount of the hub route tree (`app/app/*`). NOTE: this is NOT the visible base.
// The hub is root-mounted on the `app.*` subdomain — lib/nav.ts `APP_BASE` is "" and host
// routing rewrites `/x` → `/app/x` — so this constant exists only to recognize requests that
// land directly on the `/app` tree (e.g. the already-rewritten internal path). Duplicated here
// deliberately so the Edge middleware does not transitively import lucide-react via nav.ts.
export const APP_BASE = "/app";
// Where an authenticated user lands when there is no explicit `next`: the subdomain root, which
// host routing rewrites into the hub. Must NOT be `/app` — that path has no index page under the
// root-mount and would 404.
export const HUB_HOME = "/";
export const LOGIN_PATH = "/login";

export type OAuthProvider = "google" | "github";
export const OAUTH_PROVIDERS: readonly OAuthProvider[] = ["google", "github"];

export function isOAuthProvider(value: unknown): value is OAuthProvider {
  return typeof value === "string" && (OAUTH_PROVIDERS as readonly string[]).includes(value);
}

// Which OAuth buttons the login page renders. Driven by NEXT_PUBLIC_AUTH_PROVIDERS (comma-
// separated) so a provider only appears once its credentials are actually wired in Supabase — no
// dead buttons that error on click. Unset/blank → GitHub only (Google stays hidden until you opt
// in by adding it). Invalid entries are dropped; output follows the canonical OAUTH_PROVIDERS
// order regardless of input order. An explicit all-invalid value (e.g. "none") yields [] —
// magic-link-only.
export const DEFAULT_OAUTH_PROVIDERS: readonly OAuthProvider[] = ["github"];

export function parseEnabledProviders(raw: string | null | undefined): OAuthProvider[] {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return [...DEFAULT_OAUTH_PROVIDERS];
  }
  const requested = new Set(
    raw
      .split(",")
      .map((entry) => entry.trim().toLowerCase())
      .filter((entry) => isOAuthProvider(entry))
  );
  return OAUTH_PROVIDERS.filter((provider) => requested.has(provider));
}

// Email OTP / magic-link verification types we accept on the callback. Anything else is rejected
// so a crafted `?type=` cannot drive verifyOtp into an unexpected flow.
export const EMAIL_OTP_TYPES = ["magiclink", "email", "signup", "recovery", "invite", "email_change"] as const;
export type AcceptedEmailOtpType = (typeof EMAIL_OTP_TYPES)[number];

export function isAcceptedEmailOtpType(value: unknown): value is AcceptedEmailOtpType {
  return typeof value === "string" && (EMAIL_OTP_TYPES as readonly string[]).includes(value);
}

// Control characters (NUL–US plus DEL) — header/redirect smuggling vectors that must never
// survive into a Location redirect. Declared as a RegExp via String.fromCharCode so the source
// file stays free of literal control bytes.
const CONTROL_CHARS = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(31)}${String.fromCharCode(127)}]`);

// Open-redirect guard for the post-login `next` target. Only same-site, single-leading-slash
// paths are allowed; protocol-relative (`//evil`), backslash tricks (`/\evil`), absolute URLs,
// control characters, and self-referential auth paths (which would loop) all fall back.
export function sanitizeNextPath(raw: string | null | undefined, fallback: string = HUB_HOME): string {
  if (typeof raw !== "string") return fallback;
  const value = raw.trim();
  if (value.length === 0) return fallback;
  if (CONTROL_CHARS.test(value)) return fallback;
  if (!value.startsWith("/")) return fallback;
  // Browsers treat backslashes as forward slashes in URLs, so `/\evil.com` ≈ `//evil.com`.
  const normalized = value.replace(/\\/g, "/");
  if (normalized.startsWith("//")) return fallback;
  // Never bounce back into the auth surface — that just loops the user through the gate.
  if (normalized === LOGIN_PATH || normalized.startsWith(`${LOGIN_PATH}/`)) return fallback;
  if (normalized === "/auth" || normalized.startsWith("/auth/")) return fallback;
  return stripAgentClaimCodeFromPath(value);
}

// `0.0.0.0` / `[::]` are bind addresses that Next prints for servers, not stable browser
// destinations. If one leaks into an OAuth callback or sign-out Location header, the browser lands
// on a refused connection. Preserve the protocol/port, but rewrite the host to a real loopback
// name. Auth surfaces prefer `app.localhost` because the hub is subdomain-mounted in local dev.
export function browserSafeOrigin(
  rawOrigin: string,
  options: { localHostname?: "localhost" | "app.localhost" } = {}
): string {
  const localHostname = options.localHostname ?? "localhost";
  try {
    const url = new URL(rawOrigin);
    const hostname = url.hostname.toLowerCase();
    if (hostname === "0.0.0.0" || hostname === "::" || hostname === "[::]") {
      url.hostname = localHostname;
    }
    return url.origin;
  } catch {
    return rawOrigin;
  }
}

export type AuthAccessDecision = { action: "pass" } | { action: "redirect"; to: string };

// Whether a request will render a hub page (and therefore needs a session). The hub lives on the
// `app.*` subdomain and its pages physically sit under `/app/*`, so a request renders the hub when
// host routing rewrites it into the `/app` tree (`/agents` → `/app/agents`, `/` → the hub default)
// OR when it hits the `/app` tree directly on the hub host. On the apex the hub is hard-cut, so
// this is always false there. Kept separate from decideAuthAccess so the host-derived inputs and
// the auth decision can each be tested in isolation.
export function requestRendersHub(input: {
  hostRouteAction: "pass" | "rewrite" | "redirect";
  isHubHost: boolean;
  pathname: string;
}): boolean {
  if (input.hostRouteAction === "rewrite") return true;
  const inAppTree = input.pathname === APP_BASE || input.pathname.startsWith(`${APP_BASE}/`);
  return input.isHubHost && inAppTree;
}

// The single source of truth for the middleware auth gate. Demo mode (no Supabase env) is
// intentionally open so the public live demo keeps working without auth; gating only applies when
// a real Supabase backend is wired. Inside Supabase mode: any hub-rendering request requires a
// session (else bounce to /login carrying a `next`), and an authenticated user landing on /login
// is sent on to `loginRedirectTo` (the hub root). Host-specific facts arrive as plain booleans so
// this stays pure and host-agnostic.
export function decideAuthAccess(input: {
  rendersHub: boolean;
  isLoginPath: boolean;
  hasSession: boolean;
  isSupabaseMode: boolean;
  nextPath?: string;
  loginRedirectTo?: string;
}): AuthAccessDecision {
  const { rendersHub, isLoginPath, hasSession, isSupabaseMode } = input;
  if (!isSupabaseMode) return { action: "pass" };

  if (rendersHub && !hasSession) {
    const next = sanitizeNextPath(input.nextPath);
    return { action: "redirect", to: `${LOGIN_PATH}?next=${encodeURIComponent(next)}` };
  }
  if (isLoginPath && hasSession) {
    return { action: "redirect", to: input.loginRedirectTo ?? HUB_HOME };
  }
  return { action: "pass" };
}

// Pragmatic email check for the magic-link field. Not RFC-5322 complete on purpose: it rejects
// the obvious garbage before we spend a network round-trip, and Supabase is the real validator.
export function isValidEmail(value: string): boolean {
  const v = value.trim();
  if (v.length === 0 || v.length > 254) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
}
