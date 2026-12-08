"use client";

import type { SupabaseClient } from "@supabase/supabase-js";

// Lazily pull in the browser Supabase client so @supabase/supabase-js + @supabase/ssr are NOT
// in the /login first-load bundle (~63 kB gz). The chunk is fetched only when the user actually
// submits a sign-in. Mirrors the deferral already used in app/app/activity/use-war-room-realtime.ts.
//
// The `import type` above is fully erased at compile time, so this module pulls in zero Supabase
// runtime code until the dynamic import() below executes. A chunk-load failure (e.g. an offline
// user hitting "Continue with Google") rejects this promise — callers MUST catch it and surface a
// user-visible error rather than letting the rejection escape unhandled.
export async function loadBrowserSupabaseClient(): Promise<SupabaseClient | null> {
  const { getBrowserSupabaseClient } = await import("@/lib/supabase-browser");
  return getBrowserSupabaseClient();
}
