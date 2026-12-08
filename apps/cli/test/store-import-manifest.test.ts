import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterEach, expect, it } from "vitest";
import { handleStoreImportSupabaseCommand, handleStoreVerifyCommand } from "../src/handlers/store.js";
import { FrozenImportFixture } from "../../../packages/core/test/helpers/frozen-supabase-import.js";
import { runHub } from "./cli-subprocess-helpers.js";

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

it("loads source evidence through the CLI while resuming main's original staging path", async () => {
  const directory = mkdtempSync(join(tmpdir(), "serai-cli-manifest-")); directories.push(directory);
  const source = new FrozenImportFixture();
  const destination = join(directory, "hub.sqlite"); const sourceManifest = join(directory, "manifest.json");
  writeFileSync(sourceManifest, JSON.stringify(source.manifest()), { mode: 0o600 });
  await expect(handleStoreImportSupabaseCommand({ destination, sourceManifest }, { source, env: {}, onProgress(message) {
    if (/pass=1 relation=import_extra rows=2 /.test(message)) throw new Error("fixture page interruption");
  } })).rejects.toThrow("fixture page interruption");
  expect(existsSync(`${destination}.import-staging.sqlite`)).toBe(true);
  await expect(handleStoreImportSupabaseCommand({ destination, sourceManifest }, { source, env: {}, onProgress() {} })).resolves.toMatchObject({ status: "imported", sourceEvidence: { completeness: "independent-full-source-manifest" } });
  await expect(handleStoreVerifyCommand({ source: destination })).resolves.toMatchObject({ status: "verified", sourceEvidence: { completeness: "independent-full-source-manifest" } });
  await expect(handleStoreImportSupabaseCommand({ destination }, { source, env: {}, onProgress() {} })).rejects.toThrow(/original independent source manifest/);
});

it("refuses missing, malformed and valueless manifest files before accessing the source", async () => {
  const directory = mkdtempSync(join(tmpdir(), "serai-cli-manifest-invalid-")); directories.push(directory);
  const source = new FrozenImportFixture(); const destination = join(directory, "hub.sqlite");
  const sourceManifest = join(directory, "manifest.json");
  for (const value of [true, "", join(directory, "absent.json")]) await expect(handleStoreImportSupabaseCommand({ destination, sourceManifest: value }, { source, env: {} })).rejects.toThrow();
  for (const content of ["{invalid", JSON.stringify({ ...source.manifest(), readKey: "forbidden-extra-field" })]) {
    writeFileSync(sourceManifest, content);
    await expect(handleStoreImportSupabaseCommand({ destination, sourceManifest }, { source, env: {} })).rejects.toThrow();
  }
  expect(source.reads).toEqual([]);
  expect(existsSync(destination)).toBe(false);
  expect(existsSync(`${destination}.import-staging.sqlite`)).toBe(false);
});

it("fails-before repair: malformed manifest content stays out of handler diagnostics", async () => {
  const directory = mkdtempSync(join(tmpdir(), "serai-cli-manifest-private-")); directories.push(directory);
  const source = new FrozenImportFixture(); const destination = join(directory, "hub.sqlite");
  const sourceManifest = join(directory, "manifest.json");
  writeFileSync(sourceManifest, "private-source-manifest-content");
  await expect(handleStoreImportSupabaseCommand({ destination, sourceManifest }, { source, env: {} })).rejects.toThrow(/^Independent source manifest contains invalid JSON\.$/);
  expect(source.reads).toEqual([]);
  expect(existsSync(`${destination}.import-staging.sqlite`)).toBe(false);
});

it.each(["endpoint", "table"])("fails-before round 2: handler diagnostics redact invalid %s values in valid JSON", async (input) => {
  const directory = mkdtempSync(join(tmpdir(), "serai-cli-manifest-validation-")); directories.push(directory);
  const source = new FrozenImportFixture(); const destination = join(directory, "hub.sqlite");
  const sourceManifest = join(directory, "manifest.json"); const manifest = source.manifest();
  const privateContent = `private-handler-validation-${input}!`;
  if (input === "endpoint") manifest.source.endpoint = privateContent;
  else manifest.tables = { [privateContent]: manifest.tables.import_extra! };
  writeFileSync(sourceManifest, JSON.stringify(manifest));
  let caught: unknown;
  try { await handleStoreImportSupabaseCommand({ destination, sourceManifest }, { source, env: {} }); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(Error);
  expect(caught).not.toHaveProperty("input");
  expect(caught).not.toHaveProperty("cause");
  expect(inspect(caught)).not.toContain(privateContent);
  expect(source.reads).toEqual([]);
  expect(existsSync(destination)).toBe(false);
  expect(existsSync(`${destination}.import-staging.sqlite`)).toBe(false);
});

it.each(["endpoint", "table"])("fails-before round 2: real CLI diagnostics redact invalid %s values in valid JSON", async (input) => {
  const directory = mkdtempSync(join(tmpdir(), "serai-cli-process-validation-")); directories.push(directory);
  const destination = join(directory, "hub.sqlite"); const sourceManifest = join(directory, "manifest.json");
  const manifest = new FrozenImportFixture().manifest(); const privateContent = `private-cli-validation-${input}!`;
  if (input === "endpoint") manifest.source.endpoint = privateContent;
  else manifest.tables = { [privateContent]: manifest.tables.import_extra! };
  writeFileSync(sourceManifest, JSON.stringify(manifest));
  const result = await runHub(["store-import-supabase", "--destination", destination, "--source-manifest", sourceManifest, "--json"], {}, "", directory);
  expect(result.code).not.toBe(0);
  const diagnostics = `${result.stdout}\n${result.stderr}`;
  expect(diagnostics).toContain(input === "endpoint"
    ? "Import source identity requires a valid endpoint URL."
    : "Source manifest table has an invalid identifier, order, count or SHA-256 hash.");
  expect(diagnostics).not.toContain(privateContent);
  expect(existsSync(destination)).toBe(false);
  expect(existsSync(`${destination}.import-staging.sqlite`)).toBe(false);
});

it("parses --source-manifest in a real CLI process over the current HTTP/cursor contract", async () => {
  const directory = mkdtempSync(join(tmpdir(), "serai-cli-manifest-http-")); directories.push(directory);
  const source = new FrozenImportFixture(); const names = Object.keys(source.tables);
  const cursors: (string | null)[] = [];
  const server = createServer((request, response) => {
    expect(request.method).toBe("GET");
    const url = new URL(request.url!, "http://127.0.0.1"); response.setHeader("Content-Type", "application/json");
    if (url.pathname === "/rest/v1/") {
      response.end(JSON.stringify({ paths: Object.fromEntries(names.map((name) => [`/${name}`, {}])), definitions: Object.fromEntries(names.map((name) => [name, { properties: { id: { description: "<pk/>" } } }])) })); return;
    }
    const name = url.pathname.split("/").at(-1)!; const cursor = url.searchParams.get("id");
    if (name === "import_extra") cursors.push(cursor);
    const rows = source.tables[name]!.filter((row) => !cursor || String(row.id) > cursor.slice(3));
    const page = rows.slice(0, Math.min(2, Number(url.searchParams.get("limit"))));
    response.setHeader("Content-Range", page.length ? `0-${page.length - 1}/${rows.length}` : "*/0");
    response.end(JSON.stringify(page));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    source.endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const destination = join(directory, "hub.sqlite"); const sourceManifest = join(directory, "manifest.json");
    writeFileSync(sourceManifest, JSON.stringify(source.manifest()), { mode: 0o600 });
    const result = await runHub(["store-import-supabase", "--destination", destination, "--source-manifest", sourceManifest, "--json"], {
      SERAI_IMPORT_SUPABASE_URL: source.endpoint,
      SERAI_IMPORT_SUPABASE_READ_KEY: ["sk", "FAKE_TEST_TOKEN_xxxx"].join("-")
    }, "", directory);
    expect(result.code, result.stderr || result.stdout).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "imported", sourceEvidence: { completeness: "independent-full-source-manifest" }, tables: { import_extra: { count: 7 } } });
    expect(cursors.filter((cursor) => cursor === "gt.row-00000006")).toHaveLength(2);
  } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
});
