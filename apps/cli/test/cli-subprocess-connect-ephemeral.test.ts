import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MULTI_COMMAND_TEST_TIMEOUT_MS, runHub } from "./cli-subprocess-helpers.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("connect on an ephemeral demo backend", () => {
  it("refuses before writing HOME or repository files, while dryRun still succeeds", async () => {
    const root = mkdtempSync(join(tmpdir(), "serai-connect-ephemeral-"));
    roots.push(root);
    const fixtureHome = join(root, "home");
    const projectRoot = join(root, "repo");
    mkdirSync(fixtureHome);
    mkdirSync(join(projectRoot, ".git"), { recursive: true });
    const env = { HOME: fixtureHome, SERAI_RUNTIME_MODE: "demo", SERAI_STORE_PATH: "", NODE_ENV: "test" };
    const args = [
      "connect", "--homeDir", fixtureHome, "--projectRoot", projectRoot,
      "--workspace", "ws_demo", "--project", "proj_serai", "--surface", "codex", "--json"
    ];

    const refused = await runHub(args, env, "", projectRoot);
    expect(refused.code).not.toBeNull();
    expect(refused.code).not.toBe(0);
    expect(JSON.parse(refused.stdout).error).toMatchObject({ code: "ephemeral_backend_connect", retryable: false });
    expect(readdirSync(fixtureHome)).toEqual([]);
    expect(readdirSync(projectRoot, { recursive: true })).toEqual([".git"]);

    const preview = await runHub([...args, "--dryRun"], env, "", projectRoot);
    expect(preview.code, preview.stderr + preview.stdout).toBe(0);
    expect(JSON.parse(preview.stdout)).not.toHaveProperty("error");
    expect(readdirSync(fixtureHome)).toEqual([]);
    expect(readdirSync(projectRoot, { recursive: true })).toEqual([".git"]);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);
});

describe("init and disconnect on an ephemeral demo backend", () => {
  function fixture(): { fixtureHome: string; projectRoot: string; env: Record<string, string> } {
    const root = mkdtempSync(join(tmpdir(), "serai-binding-ephemeral-"));
    roots.push(root);
    const fixtureHome = join(root, "home");
    const projectRoot = join(root, "repo");
    mkdirSync(fixtureHome);
    mkdirSync(join(projectRoot, ".git"), { recursive: true });
    return { fixtureHome, projectRoot, env: { HOME: fixtureHome, SERAI_RUNTIME_MODE: "demo", SERAI_STORE_PATH: "", NODE_ENV: "test" } };
  }

  it("refuses init before writing a repository binding to a project that only lives in memory", async () => {
    const { fixtureHome, projectRoot, env } = fixture();
    const refused = await runHub([
      "init", "--homeDir", fixtureHome, "--projectRoot", projectRoot,
      "--workspace", "ws_demo", "--actor", "agent_codex", "--json"
    ], env, "", projectRoot);
    expect(refused.code).not.toBeNull();
    expect(refused.code).not.toBe(0);
    expect(JSON.parse(refused.stdout).error).toMatchObject({ code: "no_durable_backend", retryable: false });
    expect(JSON.parse(refused.stdout).error.message).toMatch(/\.serai\/config\.json would name a project/);
    expect(readdirSync(fixtureHome)).toEqual([]);
    expect(readdirSync(projectRoot, { recursive: true })).toEqual([".git"]);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  it("refuses disconnect before deleting a binding whose revoke would never reach a durable store", async () => {
    const { fixtureHome, projectRoot, env } = fixture();
    mkdirSync(join(projectRoot, ".serai"));
    const binding = `${JSON.stringify({ workspace: "ws_demo", project: "proj_serai", schemaVersion: 1 })}\n`;
    writeFileSync(join(projectRoot, ".serai", "config.json"), binding, "utf8");
    const refused = await runHub([
      "disconnect", "--homeDir", fixtureHome, "--projectRoot", projectRoot, "--json"
    ], env, "", projectRoot);
    expect(refused.code).not.toBeNull();
    expect(refused.code).not.toBe(0);
    expect(JSON.parse(refused.stdout).error).toMatchObject({ code: "no_durable_backend", retryable: false });
    expect(JSON.parse(refused.stdout).error.message).toMatch(/enrollment revoke would land in a store that vanishes/);
    expect(readFileSync(join(projectRoot, ".serai", "config.json"), "utf8")).toBe(binding);
    expect(readdirSync(fixtureHome)).toEqual([]);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);
});
