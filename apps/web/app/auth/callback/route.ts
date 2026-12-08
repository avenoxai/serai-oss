import { NextResponse, type NextRequest } from "next/server";
import type { EmailOtpType } from "@supabase/supabase-js";
import { getDbClient } from "@/lib/db";
import {
  LOGIN_PATH,
  isAcceptedEmailOtpType,
  sanitizeNextPath
} from "@/lib/auth-routing";
import { requestRedirectOrigin } from "@/lib/request-origin";
import { decideSignInAccess, readAccessConfig } from "@/lib/access-control";
import { getVerifiedUserIdentity } from "@/lib/request-context";
import { logServerWarning } from "@/lib/server-log";

// THE security half of the pre-launch gate, and the reason the coming-soon rewrite can be a
// pure presentation concern. Runs in the Node runtime, so it reads SERAI_ACCESS_MODE at real
// runtime — a stale Edge bundle can never hand out access.
//
// Magic-link signup intentionally still CREATES the Supabase user (shouldCreateUser stays true
// so an allowlisted teammate can be added without pre-provisioning), which means a stranger can
// mint an auth.users row. This is where that becomes worthless: the session is revoked before
// the redirect, so they never reach the hub and never reconcile an invite.
async function denyIfNotAllowlisted(
  db: Awaited<ReturnType<typeof getDbClient>>
): Promise<string | undefined> {
  if (db.kind !== "supabase") return undefined;

  const access = readAccessConfig();
  if (access.mode === "open") return undefined;

  const identity = await getVerifiedUserIdentity(db.client);
  const decision = decideSignInAccess({
    mode: access.mode,
    email: identity?.email,
    allowlist: access.allowlist
  });
  if (decision.action === "allow") return undefined;

  // Revoke the session we just minted. Best-effort: even if signOut fails, the middleware gate
  // and every provisioning write independently re-check the allowlist.
  try {
    await db.client.auth.signOut();
  } catch (err) {
    logServerWarning("[serai] closed-beta signout failed", err);
  }
  return decision.reason;
}

// Email-invited seats are claimed at login. Signup-time claiming only covers
// provider-confirmed emails; magic-link users are created before confirmation.
async function reconcilePendingEmailInvites(db: Awaited<ReturnType<typeof getDbClient>>) {
  if (db.kind !== "supabase") return;

  try {
    const { error } = await db.client.rpc("reconcile_my_pending_invites");
    if (error) {
      logServerWarning("[serai] auth callback invite reconciliation failed", error);
    }
  } catch (err) {
    logServerWarning("[serai] auth callback invite reconciliation failed", err);
  }
}

// OAuth + magic-link landing. Supabase (after Google/GitHub consent, or after the user clicks
// the emailed link) redirects here with either a PKCE `?code=` or a `?token_hash=&type=` pair.
// We exchange it for a session — the SSR client writes the auth cookies onto this response — then
// forward to the sanitized `next`. Any failure lands back on /login with a readable message
// instead of a raw 500. Reusing getDbClient keeps cookie handling identical to the rest of the app.
export async function GET(request: NextRequest) {
  const url = new URL(request.url);
  const origin = requestRedirectOrigin(request, { localHostname: "app.localhost" });
  const next = sanitizeNextPath(url.searchParams.get("next"));
  const code = url.searchParams.get("code");
  const tokenHash = url.searchParams.get("token_hash");
  const type = url.searchParams.get("type");
  const providerError =
    url.searchParams.get("error_description") ?? url.searchParams.get("error");

  const loginRedirect = (message: string) =>
    NextResponse.redirect(new URL(`${LOGIN_PATH}?error=${encodeURIComponent(message)}`, origin));

  if (providerError) {
    return loginRedirect(providerError);
  }

  const db = await getDbClient();
  if (db.kind !== "supabase") {
    // No backend to authenticate against (demo mode) — nothing to exchange; just move along.
    return NextResponse.redirect(new URL(next, origin));
  }

  if (code) {
    const { error } = await db.client.auth.exchangeCodeForSession(code);
    if (error) return loginRedirect(error.message);
    const denial = await denyIfNotAllowlisted(db);
    if (denial) return loginRedirect(denial);
    await reconcilePendingEmailInvites(db);
    return NextResponse.redirect(new URL(next, origin));
  }

  if (tokenHash && isAcceptedEmailOtpType(type)) {
    const { error } = await db.client.auth.verifyOtp({
      type: type as EmailOtpType,
      token_hash: tokenHash
    });
    if (error) return loginRedirect(error.message);
    const denial = await denyIfNotAllowlisted(db);
    if (denial) return loginRedirect(denial);
    await reconcilePendingEmailInvites(db);
    return NextResponse.redirect(new URL(next, origin));
  }

  return loginRedirect("Invalid or expired sign-in link.");
}
