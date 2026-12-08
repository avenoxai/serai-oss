import { createServer } from "node:http";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { SUPABASE_IMPORT_DOMAINS } from "../../../packages/core/src/supabase/import-domains.js";
import { sha256 } from "../../../packages/core/src/receipt.js";
import { handleStoreImportSupabaseCommand } from "../src/handlers/store.js";
import { runHub } from "./cli-subprocess-helpers.js";

const roots: string[] = [];
afterEach(() => { roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })); });
function fixtureRoot() { const root = mkdtempSync(join(tmpdir(), "serai-cli-live-import-")); roots.push(root); return root; }

it("parses live-source opt-ins and imports a changing synthetic HTTP source in a fresh CLI process", async () => {
  const root = fixtureRoot(); const destination = join(root, "hub.sqlite");
  const tables = [...new Set([...Object.values(SUPABASE_IMPORT_DOMAINS).map((domain) => domain.table), "checkpoint_items", "bench_traces", "bench_experiment_events"])];
  const key = ["sk", "FAKE_TEST_TOKEN_xxxx"].join("-"); let ticks = 0;
  const version = { id: "historical-version", workspace_id: "fixture-ws", scope: "global", resource_kind: "memory", resource_id: "historical-resource", resource_name: "Fixture", version: 1, operation: "create", status: "active", snapshot: { value: "after mutation" }, content_hash: sha256("historical content"), created_at: "2026-10-09T00:00:00Z" };
  const calls: { method: string; query: URLSearchParams }[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url!, "http://127.0.0.1"); calls.push({ method: request.method!, query: url.searchParams }); response.setHeader("Content-Type", "application/json");
    if (url.pathname === "/rest/v1/") { response.end(JSON.stringify({ paths: Object.fromEntries(tables.map((name) => [`/${name}`, {}])), definitions: Object.fromEntries(tables.map((name) => [name, { properties: { id: { description: "<pk/>" } } }])) })); return; }
    if (url.pathname === "/rest/v1/agent_enrollments") {
      response.end(JSON.stringify([{ id: "fixture-enrollment", agent_id: "fixture-agent", token_hash: sha256("fixture"), token_preview: "fixture", status: "claimed", claimed_workspace_id: "fixture-ws", created_at: "2026-10-09T00:00:00Z", claim_expires_at: "2026-10-09T00:00:00Z", last_used_at: `2026-10-09T00:00:0${++ticks}Z`, metadata: {} }])); return;
    }
    if (url.pathname === "/rest/v1/resource_versions") { response.end(JSON.stringify([version])); return; }
    response.end("[]");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address(); if (!address || typeof address === "string") throw new Error("Fixture failed to listen.");
    const sourceUrl = `http://127.0.0.1:${address.port}`;
    const attestation = { version: 1, sourceIdentity: sha256({ url: sourceUrl, visibility: sha256(key) }), attestedBy: "fixture operator", reason: "Reviewed exact historical hash mismatch; preserve the archive and withhold its lineage.", resourceVersions: [{ id: version.id, version: 1, rawRowHash: sha256(version), storedContentHash: version.content_hash, computedContentHash: sha256({ resourceKind: version.resource_kind, resourceId: version.resource_id, resourceName: version.resource_name, snapshot: version.snapshot }) }] };
    const attestationFile = join(root, "quarantine.json"); writeFileSync(attestationFile, JSON.stringify(attestation));
    const result = await runHub(["store-import-supabase", "--destination", destination, "--live-source", "--accept-operational-churn", "--live-read-attempts", "3", "--integrity-quarantine", attestationFile, "--json"], {
      HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "xdg"), SERAI_RUNTIME_MODE: "", SERAI_IMPORT_SUPABASE_URL: `http://127.0.0.1:${address.port}`, SERAI_IMPORT_SUPABASE_READ_KEY: key
    }, "", root);
    expect(result.code, result.stderr || result.stdout).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "imported", capture: { mode: "live-source", maxRelationReads: 3, acceptOperationalChurn: true, relations: { agent_enrollments: { stability: "operational-columns", reads: 2, accepted: { columns: ["last_used_at"], changedRows: 1 } } } } });
    expect(result.stderr).toContain("mode=live-source relation=agent_enrollments read=2/3");
    expect(JSON.parse(result.stdout)).toMatchObject({ verificationStatus: "verified-with-quarantine", integrityQuarantine: { attestation, resourceVersionIds: [version.id], checkpointIds: [] } });
    expect(result.stderr).toContain("phase=quarantine resource-versions=1 checkpoints=0 raw-archive=preserved");
    expect(calls.every((call) => call.method === "GET")).toBe(true);
    expect(calls.some((call) => call.query.get("order") === "id.desc")).toBe(true);
    expect(calls.some((call) => call.query.get("id") === "lte.fixture-enrollment")).toBe(true);
    expect(result.stdout).not.toContain(key); expect(result.stderr).not.toContain(key); expect(existsSync(destination)).toBe(true);
    const verification = await runHub(["store-verify", "--source", destination, "--json"], { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "xdg"), SERAI_RUNTIME_MODE: "" }, "", root);
    expect(verification.code, verification.stderr).toBe(0);
    expect(JSON.parse(verification.stdout).capture).toEqual(JSON.parse(result.stdout).capture);
    expect(JSON.parse(verification.stdout)).toMatchObject({ status: "verified-with-quarantine", integrityQuarantine: JSON.parse(result.stdout).integrityQuarantine });
  } finally {
    server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it.each([
  { acceptOperationalChurn: true }, { liveReadAttempts: 3 }, { integrityQuarantine: "quarantine.json" },
  { liveSource: "true" }, { liveSource: true, acceptOperationalChurn: "false" },
  { liveSource: true, liveReadAttempts: 1 }, { liveSource: true, liveReadAttempts: 11 }
])("rejects malformed or incomplete opt-ins before reading any source (%j)", async (flags) => {
  let contacted = false;
  const source = { inventory: async () => { contacted = true; throw new Error("unexpected source IO"); }, page: async () => ({ rows: [] }) };
  await expect(handleStoreImportSupabaseCommand({ destination: join(fixtureRoot(), "hub.sqlite"), ...flags }, { source })).rejects.toThrow(/require --live-source|boolean flag|integer from 2 to 10/);
  expect(contacted).toBe(false);
});
