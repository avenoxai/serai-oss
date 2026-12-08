import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";

const helper = join(import.meta.dirname, "db-q.mjs");

function runHelper(sql, extraEnv = {}) {
  return spawnSync(process.execPath, [helper, sql], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      ...extraEnv
    }
  });
}

test("rejects the governed validator's administrative, file, network, and sequence functions", () => {
  for (const sql of [
    "select pg_terminate_backend(123)",
    "select pg_read_file('/tmp/fixture')",
    "select dblink('fixture', 'select 1')",
    "select nextval('fixture_sequence')"
  ]) {
    const result = runHelper(sql);
    assert.equal(result.status, 3, `${sql}: ${result.stderr}`);
    assert.match(result.stderr, /REFUSED: read-only helper/);
  }
});

test("allows a validator-approved select to reach the fixture-only credential prerequisite", () => {
  const result = runHelper("select count(*) from fixture_rows");
  assert.equal(result.status, 1, result.stderr);
  assert.doesNotMatch(result.stderr, /REFUSED/);
});

test("quotes a generated retry argument containing whitespace and a shell metacharacter", () => {
  const configPath = "/tmp/fixture repo/it's.config";
  const key = ["SERAI", "HOST", "ENV", "FILE"].join("_");
  const result = runHelper("select 1", { [key]: configPath });
  assert.equal(result.status, 1, result.stderr);
  const command = result.stderr.match(/Re-run as: (node .*?)\n?$/u)?.[1];
  assert.ok(command, result.stderr);
  const quotedEnvArg = `'--env-file=${configPath.replace(/'/gu, "'\"'\"'")}'`;
  assert.equal(command, `node ${quotedEnvArg} scripts/db-q.mjs "select ..."`);
});

test("never tells a caller that fleet lanes are handed the host env file (INJ-2)", () => {
  // Lanes run permission-skipped and are never given the env-file path; the fallback hint must
  // not advertise one and instead names the hub-held read-only route they do have.
  const result = runHelper("select 1");
  assert.equal(result.status, 1, result.stderr);
  assert.doesNotMatch(result.stderr, /fleet lanes get/u);
  assert.match(result.stderr, /fleet lanes are never given an env file/u);
  assert.match(result.stderr, /hub invoke-host-command/u);
});
