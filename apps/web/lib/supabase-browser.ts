"use client";

import { createBrowserClient } from "@supabase/ssr";
import type { SupabaseClient } from "@supabase/supabase-js";

let cachedClient: SupabaseClient | null | undefined;

// Singleton browser Supabase client, or null when the public env is absent (demo mode).
// Callers MUST treat null as "realtime unavailable → fall back to HTTP polling" (LG5):
// realtime is primary, polling is the degraded fallback, never the other way around.
export function getBrowserSupabaseClient(): SupabaseClient | null {
  if (cachedClient !== undefined) return cachedClient;
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anonKey) {
    cachedClient = null;
    return cachedClient;
  }
  // createBrowserClient (not plain createClient) shares the SSR cookie session, so the
  // Realtime connection authenticates with the signed-in user's JWT. The realtime.messages
  // RLS policy (20260521000600) requires that to authorize the private war-room channel;
  // without it the channel errors and the UI silently falls back to HTTP polling.
  cachedClient = createBrowserClient(url, anonKey, {
    realtime: { params: { eventsPerSecond: 10 } }
  });
  return cachedClient;
}
