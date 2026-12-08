import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { afterEach, expect, it } from "vitest";
import { createFrozenSupabaseSourceManifestFromJsonl, SupabaseReadOnlyImportSource, validateFrozenSupabaseSourceManifest, type FrozenSupabaseJsonlExport } from "../src/store/supabase-sqlite-import.js";
import { FrozenImportFixture } from "./helpers/frozen-supabase-import.js";

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "serai-offline-manifest-")); directories.push(directory);
  const source = new FrozenImportFixture();
  const expected = source.manifest();
  const exported: FrozenSupabaseJsonlExport = { version: 1, visibility: "complete-public-schema", source: source.identity(), snapshotId: expected.snapshotId, tables: {} };
  for (const [name, rows] of Object.entries(source.tables)) {
    exported.tables[name] = { order: ["id"], file: `${name}.jsonl` };
    writeFileSync(join(directory, `${name}.jsonl`), rows.map((row) => JSON.stringify(row)).join("\n"));
  }
  return { directory, expected, exported };
}

it("hashes an independent local JSONL export with the same canonical row contract", async () => {
  const { directory, expected, exported } = fixture();
  await expect(createFrozenSupabaseSourceManifestFromJsonl(exported, directory)).resolves.toEqual(expected);
  writeFileSync(join(directory, "import_extra.jsonl"), "null\n");
  await expect(createFrozenSupabaseSourceManifestFromJsonl(exported, directory)).rejects.toThrow(/row object/);
});

it("runs the offline manifest command as a real process and never replaces an output", () => {
  const { directory, expected, exported } = fixture();
  const inventory = join(directory, "export.json"); const output = join(directory, "manifest.json");
  writeFileSync(inventory, JSON.stringify(exported));
  const args = ["--import", "tsx", fileURLToPath(new URL("../../../scripts/sqlite-import-manifest.ts", import.meta.url)), "--inventory", inventory, "--output", output];
  const first = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 15_000 });
  expect(first.status, first.stderr).toBe(0);
  expect(JSON.parse(first.stdout)).toMatchObject({ status: "created" });
  expect(JSON.parse(readFileSync(output, "utf8"))).toEqual(expected);
  const repeated = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 15_000 });
  expect(repeated.status).not.toBe(0);
  expect(JSON.parse(readFileSync(output, "utf8"))).toEqual(expected);
});

it("fails-before repair: malformed export rows never enter parser diagnostics", async () => {
  const { directory, exported } = fixture();
  const privateContent = "private-export-row-content";
  writeFileSync(join(directory, "import_extra.jsonl"), `${privateContent}\n`);
  await expect(createFrozenSupabaseSourceManifestFromJsonl(exported, directory)).rejects.toThrow(/^Independent export contains an invalid UTF-8 JSON row\.$/);
});

it.each(["inventory", "row"])("fails-before repair: the offline command keeps malformed %s content out of stderr", (input) => {
  const { directory, exported } = fixture();
  const inventory = join(directory, "export.json"); const output = join(directory, "manifest.json");
  const privateContent = "private-export-command-content";
  writeFileSync(inventory, input === "inventory" ? privateContent : JSON.stringify(exported));
  if (input === "row") writeFileSync(join(directory, "import_extra.jsonl"), `${privateContent}\n`);
  const result = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(new URL("../../../scripts/sqlite-import-manifest.ts", import.meta.url)), "--inventory", inventory, "--output", output], { encoding: "utf8", timeout: 15_000 });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain(input === "inventory" ? "Export inventory contains invalid JSON." : "Independent export contains an invalid UTF-8 JSON row.");
  expect(result.stderr).not.toContain(privateContent);
  expect(result.stdout).toBe("");
  expect(() => readFileSync(output)).toThrow();
});

it.each(["endpoint", "table"])("fails-before round 2: valid JSON with an invalid %s has private validation diagnostics", (input) => {
  const { expected } = fixture();
  const privateContent = `private-valid-json-${input}!`;
  if (input === "endpoint") expected.source.endpoint = privateContent;
  else expected.tables = { [privateContent]: expected.tables.import_extra! };
  let caught: unknown;
  try { validateFrozenSupabaseSourceManifest(expected); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(Error);
  expect(caught).not.toHaveProperty("input");
  expect(caught).not.toHaveProperty("cause");
  expect(inspect(caught)).not.toContain(privateContent);
  expect((caught as Error).message).toBe(input === "endpoint"
    ? "Import source identity requires a valid endpoint URL."
    : "Source manifest table has an invalid identifier, order, count or SHA-256 hash.");
});

it.each(["endpoint", "table"])("fails-before round 2: the offline command redacts invalid %s values in valid JSON", (input) => {
  const { directory, exported } = fixture();
  const privateContent = `private-offline-validation-${input}!`;
  if (input === "endpoint") exported.source.endpoint = privateContent;
  else exported.tables = { [privateContent]: exported.tables.import_extra! };
  const inventory = join(directory, "export.json"); const output = join(directory, "manifest.json");
  writeFileSync(inventory, JSON.stringify(exported));
  const result = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(new URL("../../../scripts/sqlite-import-manifest.ts", import.meta.url)), "--inventory", inventory, "--output", output], { encoding: "utf8", timeout: 15_000 });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain(input === "endpoint"
    ? "Import source identity requires a valid endpoint URL."
    : "Independent export requires valid table names and explicit local JSONL paths.");
  expect(result.stderr).not.toContain(privateContent);
  expect(result.stdout).toBe("");
  expect(() => readFileSync(output)).toThrow();
});

it("rejects unsupported credentials, noncanonical identity and incomplete manifest declarations", () => {
  const { expected } = fixture();
  for (const changed of [
    { ...expected, readKey: "forbidden-extra-field" },
    { ...expected, source: { ...expected.source, endpoint: `${expected.source.endpoint}/` } },
    { ...expected, source: { ...expected.source, key: "forbidden-extra-field" } },
    { ...expected, visibility: "rest-visible" },
    { ...expected, tables: {} },
    { ...expected, tables: { import_extra: { order: [], count: 1, hash: "f".repeat(64) } } }
  ]) expect(() => validateFrozenSupabaseSourceManifest(changed)).toThrow();
});

it("rejects control characters in snapshot identifiers before they reach output", () => {
  const { expected } = fixture();
  expect(() => validateFrozenSupabaseSourceManifest({ ...expected, snapshotId: "snapshot\nforged-output" })).toThrow(/printable snapshot id/);
});

it("does not silently discard credentials, query or fragment from the HTTP source identity", () => {
  const key = ["sk", "FAKE_TEST_TOKEN_xxxx"].join("-");
  const credentialUrl = new URL("https://example.test"); credentialUrl.username = "fixture"; credentialUrl.password = ["FAKE", "TEST_PASSWORD"].join("_");
  for (const url of [credentialUrl.toString(), "https://example.test?tenant=restricted", "https://example.test#fragment"]) {
    expect(() => new SupabaseReadOnlyImportSource(url, key).identity()).toThrow(/credentials, query or fragment/);
  }
  expect(new SupabaseReadOnlyImportSource("https://example.test/", key).identity()).toEqual({ endpoint: "https://example.test", schema: "public" });
});
