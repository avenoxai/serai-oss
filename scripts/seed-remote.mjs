#!/usr/bin/env node
// Idempotently seeds the live Supabase project with a minimal Serai bootstrap:
// one workspace (Northwind) + two projects (Serai Agent Hub, AvenoxOS Vault Pattern)
// + an owner membership row.
//
// Reads env from process.env (load .env beforehand: `node --env-file=.env scripts/seed-remote.mjs`).
// Uses the service role key, so it bypasses RLS — never bundle this into client code.

import { createClient } from "@supabase/supabase-js";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

// Fallback: parse .env ourselves if --env-file wasn't used. Keeps the script
// usable as a bare `node scripts/seed-remote.mjs` from the repo root.
function loadDotEnvFallback() {
  if (process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) return;
  try {
    const dotenv = readFileSync(resolve(HERE, "..", ".env"), "utf8");
    for (const rawLine of dotenv.split("\n")) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      const value = line.slice(eq + 1).trim();
      if (!(key in process.env)) process.env[key] = value;
    }
  } catch {
    // no .env, fall through and let the explicit checks fail loud
  }
}

loadDotEnvFallback();

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!url || !serviceKey) {
  console.error(
    "✗ Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY — populate .env first."
  );
  process.exit(1);
}

const supabase = createClient(url, serviceKey, {
  auth: { persistSession: false, autoRefreshToken: false }
});

const SYSTEM_OWNER = "00000000-0000-4000-8000-000000000001";

async function upsertWorkspace() {
  const { data, error } = await supabase
    .from("workspaces")
    .upsert(
      { owner_id: SYSTEM_OWNER, slug: "northwind", name: "Northwind" },
      { onConflict: "owner_id,slug" }
    )
    .select("id, slug, name")
    .single();
  if (error) throw new Error(`workspaces upsert: ${error.message}`);
  return data;
}

async function upsertProjects(workspaceId) {
  const { data, error } = await supabase
    .from("projects")
    .upsert(
      [
        { workspace_id: workspaceId, owner_id: SYSTEM_OWNER, slug: "serai", name: "Serai Agent Hub" },
        {
          workspace_id: workspaceId,
          owner_id: SYSTEM_OWNER,
          slug: "avenoxos",
          name: "AvenoxOS Vault Pattern"
        }
      ],
      { onConflict: "workspace_id,slug" }
    )
    .select("id, slug, name");
  if (error) throw new Error(`projects upsert: ${error.message}`);
  return data;
}

async function upsertOwnerMembership(workspaceId) {
  const { data, error } = await supabase
    .from("workspace_members")
    .upsert(
      {
        workspace_id: workspaceId,
        user_id: SYSTEM_OWNER,
        role: "owner",
        status: "active",
        invited_by: SYSTEM_OWNER
      },
      { onConflict: "workspace_id,user_id" }
    )
    .select("id, role, status")
    .single();
  if (error) throw new Error(`workspace_members upsert: ${error.message}`);
  return data;
}

try {
  console.log(`→ Seeding ${url}`);
  const ws = await upsertWorkspace();
  console.log(`  ✓ workspace ${ws.slug} (${ws.id})`);
  const projects = await upsertProjects(ws.id);
  for (const p of projects) console.log(`  ✓ project   ${p.slug} (${p.id})`);
  const member = await upsertOwnerMembership(ws.id);
  console.log(`  ✓ member    ${member.role} / ${member.status}`);

  const { count, error: countError } = await supabase
    .from("workspaces")
    .select("id", { count: "exact", head: true });
  if (countError) throw new Error(`workspace count: ${countError.message}`);
  console.log(`→ ${count} workspace(s) in DB`);
  console.log("✓ seed complete");
} catch (err) {
  console.error(`✗ seed failed: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
}
