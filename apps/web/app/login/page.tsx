import { Suspense } from "react";
import type { Metadata } from "next";
import { Fraunces } from "next/font/google";
import { LoginForm } from "@/components/auth/login-form";
import { LoginAside } from "@/components/auth/login-aside";

// Display serif for the login surface — mirrors the marketing layout config so the auth
// headlines ('Enter the Hub', the aside blockquote) get --font-serif. Scoped to this <main>
// so Fraunces is not reshipped to the hub (app/app) routes.
const fraunces = Fraunces({
  subsets: ["latin"],
  variable: "--font-serif",
  display: "swap",
  // Only opsz — driven by `font-optical-sizing: auto` (globals.css). The SOFT axis is unused
  // (no font-variation-settings anywhere), so dropping it trims the variable woff2 with no
  // visual change.
  axes: ["opsz"]
});

export const metadata: Metadata = {
  title: "Sign in · Serai",
  description: "Sign in to your Serai control plane."
};

// The login surface is always the dark caravanserai palette regardless of the user's theme,
// matching the marketing landing. The middleware bounces already-authenticated visitors here
// straight on to /app, so this renders only for signed-out sessions (or demo mode).
export default function LoginPage() {
  return (
    <main className={`${fraunces.variable} grid min-h-screen grid-cols-1 bg-night text-parchment lg:grid-cols-2`}>
      <section className="relative flex items-center justify-center px-6 py-16 sm:px-12">
        <Suspense fallback={<div className="h-px w-full max-w-sm" />}>
          <LoginForm />
        </Suspense>
      </section>
      <LoginAside />
    </main>
  );
}
