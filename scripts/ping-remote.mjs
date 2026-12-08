#!/usr/bin/env node
// Liveness probe for the remote Supabase project.
// Hits the workspaces table with a head-only count query and reports latency.

import { createClient } from "@supabase/supabase-js";

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

if (!url || !key) {
  console.error("✗ Missing NEXT_PUBLIC_SUPABASE_URL or a key — populate .env first.");
  process.exit(1);
}

const supabase = createClient(url, key, {
  auth: { persistSession: false, autoRefreshToken: false }
});

const start = Date.now();
const { count, error } = await supabase
  .from("workspaces")
  .select("id", { count: "exact", head: true });
const latencyMs = Date.now() - start;

if (error) {
  console.error(`✗ ${url} → ${error.message} (${latencyMs}ms)`);
  process.exit(1);
}

console.log(`✓ ${url}`);
console.log(`  workspaces=${count} latency=${latencyMs}ms`);
