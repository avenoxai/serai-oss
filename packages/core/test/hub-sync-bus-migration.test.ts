import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const migrationsDir = resolve(repoRoot, "supabase/migrations");

// The live behavior is the LAST create-or-replace of hub_sync_broadcast() across the ordered
// migration chain — later migrations replace the function body for every existing trigger.
function latestHubSyncBroadcastBody(): string {
  const source = readdirSync(migrationsDir)
    .filter((file) => file.endsWith(".sql"))
    .sort()
    .map((file) => readFileSync(resolve(migrationsDir, file), "utf8"))
    .join("\n");
  const matches = [...source.matchAll(
    /create or replace function public\.hub_sync_broadcast\(\)([\s\S]*?)\$\$;/g
  )];
  const latest = matches[matches.length - 1]?.[1];
  if (!latest) throw new Error("Could not find hub_sync_broadcast() definition.");
  return latest;
}

describe("hub_sync_broadcast broadcasts an invalidation-only envelope", () => {
  const body = latestHubSyncBroadcastBody();

  it("never ships raw row bodies (no broadcast_changes; no row vars in the send payload)", () => {
    // broadcast_changes(topic, event, op, table, schema, NEW, OLD) shipped the full row, which
    // re-exposed seat-private content (memories/facts/documents/...) over the member-level topic,
    // bypassing audience RLS. The envelope path must not use it, and the realtime.send payload
    // must carry no row body (no NEW/OLD/to_jsonb), only scalar identifiers.
    expect(body).not.toContain("broadcast_changes");

    const sendArgs = body.match(/realtime\.send\(([\s\S]*?)\);/)?.[1];
    expect(sendArgs, "expected a realtime.send(...) call").toBeDefined();
    expect(sendArgs).not.toContain("to_jsonb");
    expect(sendArgs).not.toMatch(/\bNEW\b/);
    expect(sendArgs).not.toMatch(/\bOLD\b/);
  });

  it("sends a slim {table, op, id} envelope on the private workspace topic", () => {
    expect(body).toContain("realtime.send(");
    expect(body).toContain("jsonb_build_object(");
    expect(body).toContain("'table', TG_TABLE_NAME");
    expect(body).toContain("'op', TG_OP");
    expect(body).toContain("'hub:workspace:' || v_workspace_id::text");
  });
});
