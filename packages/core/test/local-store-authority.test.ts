import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { applyFreshConnectStoreDefault, applyRepositoryStoreAuthority, assertNotLocalStoreEgress } from "../src/store/local-authority.js";
import { createRuntimeStore, getRuntimeSupabaseClient } from "../src/store/runtime.js";
import { createSupabaseRuntimeClient } from "../src/supabase/runtime-config.js";
import { createEmptyDataset } from "../src/store/in-memory.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
const roots: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })); });
function fixture() { const root = mkdtempSync(join(tmpdir(), "serai-local-authority-")); roots.push(root); mkdirSync(join(root, ".git")); mkdirSync(join(root, ".serai")); writeFileSync(join(root, ".serai", "config.json"), JSON.stringify({ localStore: { mode: "sqlite" } })); return root; }
it("uses a durable SQLite default for fresh local connect and retains explicit choices", () => {
  const env: NodeJS.ProcessEnv = {};
  expect(applyFreshConnectStoreDefault(env, "connect", "/fixture")).toBe(true);
  expect(env).toMatchObject({ SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: "/fixture/.serai/hub.sqlite", SERAI_SQLITE_CREATE_IF_MISSING: "1" });
  expect(applyFreshConnectStoreDefault({ SERAI_STORE_MODE: "supabase" }, "connect", "/fixture")).toBe(false);
  expect(applyFreshConnectStoreDefault({}, "status", "/fixture")).toBe(false);
});
it("repository authority outranks ambient hosted credentials and refuses conflicting modes", () => {
  const root = fixture(); const env: NodeJS.ProcessEnv = { SUPABASE_URL: "https://fixture.invalid", SUPABASE_SERVICE_ROLE_KEY: ["sk", "FAKE_TEST_TOKEN_xxxx"].join("-") };
  expect(applyRepositoryStoreAuthority(root, env, root)).toBe(true);
  expect(env.SERAI_STORE_PATH).toBe(join(root, ".serai", "hub.sqlite"));
  const blank: NodeJS.ProcessEnv = { SERAI_STORE_PATH: "", SERAI_LOCAL_STORE_PATH: "" };
  expect(applyRepositoryStoreAuthority(root, blank, root)).toBe(true);
  expect(blank.SERAI_STORE_PATH).toBe(join(root, ".serai", "hub.sqlite"));
  expect(() => applyRepositoryStoreAuthority(root, { SERAI_STORE_MODE: "mirror" }, root)).toThrow(/conflicting/);
});
it("does not inherit store authority through a nested or unbound repository", () => {
  const root = fixture(); const nested = join(root, "nested"); mkdirSync(join(nested, ".git"), { recursive: true });
  expect(applyRepositoryStoreAuthority(nested, {}, root)).toBe(false);
  const loose = mkdtempSync(join(tmpdir(), "serai-loose-")); roots.push(loose); mkdirSync(join(loose, ".serai")); writeFileSync(join(loose, ".serai", "config.json"), '{"localStore":{"mode":"sqlite"}}');
  expect(applyRepositoryStoreAuthority(loose, {}, loose)).toBe(false);
});
it("fences both shared and direct Supabase runtime clients while SQLite is selected", () => {
  vi.stubEnv("SERAI_STORE_MODE", "sqlite");
  expect(() => assertNotLocalStoreEgress()).toThrow(/active store authority/);
  expect(() => getRuntimeSupabaseClient()).toThrow(/active store authority/);
  expect(() => createSupabaseRuntimeClient()).toThrow(/active store authority/);
});
it("opens the same repository SQLite authority from runtime factory options and fails closed when missing", () => {
  const root = fixture(); const path = join(root, "hub.sqlite");
  vi.stubEnv("SERAI_RUNTIME_MODE", ""); vi.stubEnv("SERAI_STORE_MODE", ""); vi.stubEnv("SERAI_STORE_PATH", path); vi.stubEnv("SERAI_SQLITE_CREATE_IF_MISSING", "0");
  expect(() => createRuntimeStore(undefined, { repositoryRoot: root })).toThrow(/does not exist/);
  new SqliteHubStore(createEmptyDataset(), path).close();
  const store = createRuntimeStore(undefined, { repositoryRoot: root }); expect(store.capabilities.backendKind).toBe("sqlite"); (store as SqliteHubStore).close();
});
it.each([["null", "null"], ["an array", "[]"], ["a string", '"x"'], ["a number", "7"]])(
  "refuses a repository binding that is %s with a typed error",
  (_label, text) => {
    const root = fixture(); writeFileSync(join(root, ".serai", "config.json"), text);
    expect(() => applyRepositoryStoreAuthority(root, {}, root)).toThrow("Repository binding must be a JSON object.");
  }
);
it("refuses a null localStore selection with the SQLite authority error", () => {
  const root = fixture(); writeFileSync(join(root, ".serai", "config.json"), '{"localStore":null}');
  expect(() => applyRepositoryStoreAuthority(root, {}, root)).toThrow(/requires mode sqlite/);
});
it.each([["empty", ""], ["truncated", '{"localStore":']])("refuses a %s repository binding with a typed error", (_label, text) => {
  const root = fixture(); writeFileSync(join(root, ".serai", "config.json"), text);
  expect(() => applyRepositoryStoreAuthority(root, {}, root)).toThrow("Repository binding must contain valid JSON.");
});
