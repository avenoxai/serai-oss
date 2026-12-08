"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import type { SupabaseClient } from "@supabase/supabase-js";
import { ArrowLeft, Loader2, MailCheck } from "lucide-react";
import { loadBrowserSupabaseClient } from "./load-supabase";
import {
  browserSafeOrigin,
  isValidEmail,
  parseEnabledProviders,
  sanitizeNextPath,
  type OAuthProvider
} from "@/lib/auth-routing";
import { BrandLogo } from "@/components/app-shell/brand-logo";
import { GitHubIcon, GoogleIcon } from "./provider-icons";

type Pending = OAuthProvider | "email" | null;

// Label + glyph per provider. Which of these actually render is decided by
// NEXT_PUBLIC_AUTH_PROVIDERS (inlined at build), so an unconfigured provider never shows.
const PROVIDER_META: Record<OAuthProvider, { label: string; Icon: React.ComponentType<{ className?: string }> }> = {
  google: { label: "Continue with Google", Icon: GoogleIcon },
  github: { label: "Continue with GitHub", Icon: GitHubIcon }
};

const ENABLED_PROVIDERS = parseEnabledProviders(process.env.NEXT_PUBLIC_AUTH_PROVIDERS);

// Maps a raw Supabase / config error into something a human should read.
function friendlyError(message: string): string {
  if (/not configured|fetch failed|Failed to fetch/i.test(message)) {
    return "Sign-in isn't available right now. Please try again in a moment.";
  }
  return message;
}

export function LoginForm() {
  const searchParams = useSearchParams();
  const next = sanitizeNextPath(searchParams.get("next"));
  const initialError = searchParams.get("error");

  const [pending, setPending] = useState<Pending>(null);
  const [email, setEmail] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(
    initialError ? friendlyError(initialError) : null
  );

  const busy = pending !== null;

  function callbackUrl(): string {
    const configuredOrigin = process.env.NEXT_PUBLIC_APP_URL?.trim();
    const origin = browserSafeOrigin(configuredOrigin || window.location.origin, {
      localHostname: "app.localhost"
    });
    return `${origin}/auth/callback?next=${encodeURIComponent(next)}`;
  }

  async function signInWithProvider(provider: OAuthProvider) {
    setError(null);
    // Set pending BEFORE awaiting the lazy Supabase chunk so the button disables immediately —
    // this preserves the original double-submit guard now that a network fetch precedes the call.
    setPending(provider);
    let supabase: SupabaseClient | null = null;
    try {
      supabase = await loadBrowserSupabaseClient();
      if (!supabase) {
        setError(friendlyError("not configured"));
        setPending(null);
        return;
      }
      const { error: oauthError } = await supabase.auth.signInWithOAuth({
        provider,
        options: { redirectTo: callbackUrl() }
      });
      // On success the browser is navigating; keep the form disabled until it leaves.
      if (oauthError) {
        setError(friendlyError(oauthError.message));
        setPending(null);
      }
    } catch {
      // Loading the client, constructing the callback, or starting auth can throw.
      setError(friendlyError("Failed to fetch"));
      setPending(null);
    }
  }

  async function sendMagicLink(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    if (!isValidEmail(email)) {
      setError("Enter a valid email address.");
      return;
    }
    // Validate locally first (unchanged), then set pending BEFORE awaiting the lazy Supabase
    // chunk so a double-click can't fire a second magic-link request during the fetch window.
    setPending("email");
    let supabase: SupabaseClient | null = null;
    try {
      supabase = await loadBrowserSupabaseClient();
      if (!supabase) {
        setError(friendlyError("not configured"));
        return;
      }
      const { error: otpError } = await supabase.auth.signInWithOtp({
        email: email.trim(),
        options: { emailRedirectTo: callbackUrl(), shouldCreateUser: true }
      });
      if (otpError) {
        setError(friendlyError(otpError.message));
        return;
      }
      setSentTo(email.trim());
    } catch {
      setError(friendlyError("Failed to fetch"));
    } finally {
      setPending(null);
    }
  }

  return (
    <div className="w-full max-w-sm">
      <div className="flex flex-col items-center text-center">
        <BrandLogo variant="mark" decorative className="h-10 w-10 text-parchment" />
        <h1 className="mt-6 font-serif text-3xl tracking-tight text-parchment">Enter the Hub</h1>
        <p className="mt-2 text-sm text-sand">
          Sign in to your Serai control plane — the gate to your agents.
        </p>
      </div>

      {error ? (
        <div
          role="alert"
          className="mt-6 rounded-xl border border-risk-external/40 bg-risk-external/10 px-4 py-3 text-sm text-parchment"
        >
          {error}
        </div>
      ) : null}

      {sentTo ? (
        <div className="mt-8 flex flex-col items-center text-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-full border border-ember/40 bg-ember/10">
            <MailCheck className="h-5 w-5 text-ember" />
          </div>
          <h2 className="mt-4 text-lg font-medium text-parchment">Check your inbox</h2>
          <p className="mt-2 text-sm text-sand">
            We sent a sign-in link to <span className="text-parchment">{sentTo}</span>. Open it on
            this device to enter the hub.
          </p>
          <button
            type="button"
            onClick={() => {
              setSentTo(null);
              setEmail("");
            }}
            className="mt-6 inline-flex items-center gap-2 text-sm text-sand transition-colors hover:text-parchment"
          >
            <ArrowLeft className="h-4 w-4" />
            Use a different email
          </button>
        </div>
      ) : (
        <div className="mt-8 space-y-3">
          {ENABLED_PROVIDERS.length > 0 ? (
            <>
              {ENABLED_PROVIDERS.map((provider) => {
                const { label, Icon } = PROVIDER_META[provider];
                return (
                  <button
                    key={provider}
                    type="button"
                    onClick={() => void signInWithProvider(provider)}
                    disabled={busy}
                    className="flex w-full items-center justify-center gap-3 rounded-xl border border-parchment/15 bg-night-raised/60 px-4 py-3 text-sm font-medium text-parchment transition-all hover:border-parchment/30 hover:bg-night-raised disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {pending === provider ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Icon className="h-4 w-4" />
                    )}
                    {label}
                  </button>
                );
              })}

              <div className="flex items-center gap-4 py-2">
                <span className="h-px flex-1 bg-parchment/10" />
                <span className="text-xs uppercase tracking-[0.2em] text-sand/60">or</span>
                <span className="h-px flex-1 bg-parchment/10" />
              </div>
            </>
          ) : null}

          <form onSubmit={sendMagicLink} className="space-y-3">
            <input
              type="email"
              name="email"
              autoComplete="email"
              inputMode="email"
              placeholder="you@example.com"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              disabled={busy}
              aria-label="Email address"
              className="w-full rounded-xl border border-parchment/15 bg-night-raised/60 px-4 py-3 text-sm text-parchment placeholder:text-sand/50 transition-colors focus:border-ember focus:outline-none focus:ring-1 focus:ring-ember/50 disabled:opacity-60"
            />
            <button
              type="submit"
              disabled={busy}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-parchment px-4 py-3 text-sm font-semibold text-night transition-colors hover:bg-white disabled:cursor-not-allowed disabled:opacity-60"
            >
              {pending === "email" ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              Continue with email
            </button>
          </form>

          <p className="pt-1 text-center text-xs text-sand/70">
            We&rsquo;ll email you a magic link — no password required.
          </p>
        </div>
      )}

      <p className="mt-10 text-center text-xs text-sand/60">
        By continuing you agree to keep the gate.{" "}
        <Link href="/" className="text-sand underline-offset-4 hover:text-parchment hover:underline">
          Back to serai.run
        </Link>
      </p>
    </div>
  );
}
