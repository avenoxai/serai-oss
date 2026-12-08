import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { runHub } from "./cli-subprocess-helpers.js";
import { scopedAliasReceipt } from "../../../packages/core/test/fixtures/import-legacy-receipts.js";
import { SUPABASE_IMPORT_DOMAINS } from "../../../packages/core/src/supabase/import-domains.js";

const roots: string[] = [];
afterEach(() => { roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })); });
const key = ["sk", "FAKE_TEST_TOKEN_xxxx"].join("-");
async function withPostgrestFixture(handler: (request: IncomingMessage, response: ServerResponse) => void, run: (url: string) => Promise<void>) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  try {
    const address = server.address(); if (!address || typeof address === "string") throw new Error("Fixture failed to listen.");
    await run(`http://127.0.0.1:${address.port}`);
  } finally { server.closeAllConnections(); await new Promise<void>((resolve, reject) => { server.close((error) => error ? reject(error) : resolve()); }); }
}

it("prints live import progress to stderr and one parseable JSON result to stdout", async () => {
  const root = mkdtempSync(join(tmpdir(), "serai-cli-import-")); roots.push(root); const destination = join(root, "hub.sqlite");
  const tables = [...new Set([...Object.values(SUPABASE_IMPORT_DOMAINS).map((domain) => domain.table), "checkpoint_items", "bench_traces", "bench_experiment_events", "extra_archive"])];
  const calls: { method: string; query: URLSearchParams; prefer?: string }[] = [];
  await withPostgrestFixture((request, response) => {
    const url = new URL(request.url!, "http://127.0.0.1"); calls.push({ method: request.method!, query: url.searchParams, prefer: String(request.headers.prefer ?? "") });
    response.setHeader("Content-Type", "application/json");
    if (url.pathname === "/rest/v1/") response.end(JSON.stringify({ paths: Object.fromEntries(tables.map((name) => [`/${name}`, {}])), definitions: Object.fromEntries(tables.map((name) => [name, { properties: { id: { description: "<pk/>" } } }])) }));
    else response.end(JSON.stringify(url.pathname === "/rest/v1/extra_archive" && !url.searchParams.has("id") ? [{ id: "fixture-row", payload: "fixture" }] : []));
  }, async (url) => {
    const result = await runHub(["store-import-supabase", "--destination", destination, "--json"], {
      HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "xdg"), SERAI_RUNTIME_MODE: "",
      SERAI_IMPORT_SUPABASE_URL: url, SERAI_IMPORT_SUPABASE_READ_KEY: key
    }, "", root);
    expect(result.code, result.stderr || result.stdout).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "imported", tables: { extra_archive: { count: 1 } } });
    expect(result.stderr).toContain("[store-import] pass=1 relation=extra_archive complete rows=1");
    expect(result.stderr).toContain("[store-import] pass=2 relation=extra_archive complete rows=1");
    expect(result.stderr).toContain("phase=verify-local receipt-chains=required");
    expect(result.stderr).not.toContain(key); expect(result.stdout).not.toContain(key); expect(existsSync(destination)).toBe(true);
    expect(calls.every((call) => call.method === "GET" && !call.query.has("offset") && !call.prefer?.includes("count=exact"))).toBe(true);
  });
});

it("preserves actionable permanent HTTP failure diagnostics in the CLI JSON result", async () => {
  const root = mkdtempSync(join(tmpdir(), "serai-cli-import-error-")); roots.push(root); const destination = join(root, "hub.sqlite"); let attempts = 0;
  await withPostgrestFixture((_request, response) => {
    attempts++; response.writeHead(403, { "Content-Type": "application/json" }); response.end(JSON.stringify({ message: key }));
  }, async (url) => {
    const result = await runHub(["store-import-supabase", "--destination", destination, "--json"], {
      HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "xdg"), SERAI_RUNTIME_MODE: "",
      SERAI_IMPORT_SUPABASE_URL: url, SERAI_IMPORT_SUPABASE_READ_KEY: key
    }, "", root);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ error: { code: "store_import_failed", message: expect.stringMatching(/relation=inventory request=inventory.*HTTP 403.*attempts=1/) } });
    expect(result.stderr).not.toContain("retry relation=inventory");
    expect(attempts).toBe(1); expect(existsSync(destination)).toBe(false);
    expect(result.stdout).not.toContain(key); expect(result.stderr).not.toContain(key);
  });
});

it("reruns the same command in a fresh process from its retained relation cursor", async () => {
  const root = mkdtempSync(join(tmpdir(), "serai-cli-import-resume-")); roots.push(root); const destination = join(root, "hub.sqlite");
  const tables = [...new Set([...Object.values(SUPABASE_IMPORT_DOMAINS).map((domain) => domain.table), "checkpoint_items", "bench_traces", "bench_experiment_events", "extra_archive"])];
  const rows = ["a", "b", "c", "d", "e"].map((id) => ({ id, payload: `row-${id}` }));
  let fail = true; const cursors: (string | null)[] = [];
  await withPostgrestFixture((request, response) => {
    const url = new URL(request.url!, "http://127.0.0.1"); response.setHeader("Content-Type", "application/json");
    if (url.pathname === "/rest/v1/") { response.end(JSON.stringify({ paths: Object.fromEntries(tables.map((name) => [`/${name}`, {}])), definitions: Object.fromEntries(tables.map((name) => [name, { properties: { id: { description: "<pk/>" } } }])) })); return; }
    if (url.pathname !== "/rest/v1/extra_archive") { response.end("[]"); return; }
    const cursor = url.searchParams.get("id"); cursors.push(cursor);
    if (fail && cursor === "gt.b") { response.writeHead(403); response.end("{}"); return; }
    const remaining = rows.filter((row) => !cursor || row.id > cursor.slice(3));
    const page = remaining.slice(0, Math.min(2, Number(url.searchParams.get("limit"))));
    response.setHeader("Content-Range", page.length ? `0-${page.length - 1}/${remaining.length}` : "*/0"); response.end(JSON.stringify(page));
  }, async (url) => {
    const env = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "xdg"), SERAI_RUNTIME_MODE: "", SERAI_IMPORT_SUPABASE_URL: url, SERAI_IMPORT_SUPABASE_READ_KEY: key };
    const first = await runHub(["store-import-supabase", "--destination", destination, "--json"], env, "", root);
    expect(first.code).toBe(1); expect(existsSync(destination)).toBe(false);
    expect(existsSync(`${destination}.import-staging.sqlite`)).toBe(true);
    fail = false; cursors.length = 0;
    const second = await runHub(["store-import-supabase", "--destination", destination, "--json"], env, "", root);
    expect(second.code, second.stderr || second.stdout).toBe(0);
    expect(JSON.parse(second.stdout)).toMatchObject({ status: "imported", tables: { extra_archive: { count: 5 } } });
    expect(cursors).toEqual(["gt.b", "gt.d", null, "gt.b", "gt.d"]);
    expect(second.stderr).toContain("pass=1 relation=extra_archive resume rows=2 complete=false");
    expect(second.stderr).toContain("rowsPerSecond="); expect(second.stderr).toContain("latencyMs=");
    expect(existsSync(`${destination}.import-staging.sqlite`)).toBe(false);
  });
});

it("shows safe moving-source refusals in JSON and text, retains capture, and explains staging verification", async () => {
  const root = mkdtempSync(join(tmpdir(), "serai-cli-import-moving-")); roots.push(root); const destination = join(root, "hub.sqlite");
  const tables = [...new Set([...Object.values(SUPABASE_IMPORT_DOMAINS).map((domain) => domain.table), "checkpoint_items", "bench_traces", "bench_experiment_events", "agent_enrollments"])];
  let inventories = 0; let frozen = false;
  let privateRow = `private-row ${key}`;
  await withPostgrestFixture((request, response) => {
    const url = new URL(request.url!, "http://127.0.0.1"); response.setHeader("Content-Type", "application/json");
    if (url.pathname === "/rest/v1/") {
      inventories++;
      response.end(JSON.stringify({ paths: Object.fromEntries(tables.map((name) => [`/${name}`, {}])), definitions: Object.fromEntries(tables.map((name) => [name, { properties: { id: { description: "<pk/>" } } }])) })); return;
    }
    response.end(JSON.stringify(url.pathname === "/rest/v1/agent_enrollments" ? ["a", "b", "c"].map((id) => ({ id, agent_id: `fixture-${id}`, token_hash: `fixture-hash-${id}`, token_preview: "fixture", status: "pending", created_at: "2026-10-09T00:00:00Z", claim_expires_at: "2026-10-10T00:00:00Z", metadata: { note: frozen || inventories === 1 ? "original" : privateRow } })) : []));
  }, async (url) => {
    privateRow += ` ${url}`;
    const env = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "xdg"), SERAI_RUNTIME_MODE: "", SERAI_IMPORT_SUPABASE_URL: url, SERAI_IMPORT_SUPABASE_READ_KEY: key };
    for (const json of [true, false]) {
      const result = await runHub(["store-import-supabase", "--destination", destination, ...(json ? ["--json"] : [])], env, "", root);
      expect(result.code).toBe(1);
      const message = json ? JSON.parse(result.stdout).error.message : result.stdout + result.stderr;
      expect(message).toMatch(/pass=2 relation=agent_enrollments.*3 rows.*source changed between passes.*content hash differs/);
      expect(message).toMatch(/stop writers.*restored frozen copy/i);
      expect(result.stdout + result.stderr).not.toContain(privateRow);
      expect(result.stdout + result.stderr).not.toContain(key);
      expect(result.stdout + result.stderr).not.toContain(url);
      expect(result.stderr).toContain("phase=interrupted staging=retained destination=unpublished");
      if (!json) expect(result.stderr).toContain("pass=1 relation=agent_enrollments resume rows=3 complete=true");
      expect(existsSync(destination)).toBe(false);
    }
    for (const source of [destination, `${destination}.import-staging.sqlite`]) {
      const verify = await runHub(["store-verify", "--source", source, "--json"], env, "", root);
      expect(verify.code).toBe(1); expect(JSON.parse(verify.stdout).error.message).toMatch(/incomplete.*stop writers/i);
    }
    frozen = true;
    const resumed = await runHub(["store-import-supabase", "--destination", destination, "--json"], env, "", root);
    expect(resumed.code, resumed.stderr || resumed.stdout).toBe(0);
    expect(resumed.stderr).toContain("pass=1 relation=agent_enrollments resume rows=3 complete=true");
    expect(resumed.stderr).not.toMatch(/pass=1 relation=agent_enrollments rows=/);
  });
});

it("reports the exact historical receipt rule after import and offline store-verify", async () => {
  const root = mkdtempSync(join(tmpdir(), "serai-cli-import-legacy-receipt-")); roots.push(root);
  const destination = join(root, "hub.sqlite");
  const tables = [...new Set([...Object.values(SUPABASE_IMPORT_DOMAINS).map((domain) => domain.table), "checkpoint_items", "bench_traces", "bench_experiment_events"])];
  const rows: Record<string, readonly unknown[]> = { tool_call_receipts: [scopedAliasReceipt.row], sessions: [scopedAliasReceipt.session] };
  let reads = 0;
  await withPostgrestFixture((request, response) => {
    expect(request.method).toBe("GET"); reads++;
    const url = new URL(request.url!, "http://127.0.0.1"); response.setHeader("Content-Type", "application/json");
    if (url.pathname === "/rest/v1/") {
      response.end(JSON.stringify({ paths: Object.fromEntries(tables.map((name) => [`/${name}`, {}])), definitions: Object.fromEntries(tables.map((name) => [name, { properties: { id: { description: "<pk/>" } } }])) })); return;
    }
    const name = url.pathname.split("/").at(-1)!;
    response.end(JSON.stringify(url.searchParams.has("id") ? [] : rows[name] ?? []));
  }, async (url) => {
    const env = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "xdg"), SERAI_RUNTIME_MODE: "", SERAI_IMPORT_SUPABASE_URL: url, SERAI_IMPORT_SUPABASE_READ_KEY: key };
    const imported = await runHub(["store-import-supabase", "--destination", destination, "--json"], env, "", root);
    expect(imported.code, imported.stderr || imported.stdout).toBe(0);
    expect(JSON.parse(imported.stdout)).toMatchObject({ receiptCompatibility: { legacyReceiptsVerified: 1, rules: { "receipt-scoped-session-alias-v1": 1 } } });
    const readsAtImport = reads;
    const verified = await runHub(["store-verify", "--source", destination, "--json"], env, "", root);
    expect(verified.code, verified.stderr || verified.stdout).toBe(0);
    expect(JSON.parse(verified.stdout)).toMatchObject({ receiptCompatibility: { version: 1, nativeReceiptsVerified: 0, legacyReceiptsVerified: 1, rules: { "receipt-scoped-session-alias-v1": 1 } } });
    expect(reads).toBe(readsAtImport);
  });
});
