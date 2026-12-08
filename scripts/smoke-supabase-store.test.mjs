import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { main, runExactMigrationSetup } from "./smoke-supabase-store.mjs";

const version = "20260827000000";
const file = `${version}_fake_test.sql`;

function fixtureRun({ inspectionStatus = 0, inspectionOutput, applyStatus = 0 }) {
  const calls = [];
  let stderr = "";
  const status = runExactMigrationSetup({
    env: { PATH: "/fixture/bin" },
    cwd: "/fixture/repo",
    stderr: { write: (chunk) => (stderr += chunk) },
    spawn(command, args, options) {
      calls.push({ command, args, options });
      if (args.includes("--list")) {
        return { status: inspectionStatus, stdout: inspectionOutput, stderr: "" };
      }
      return { status: applyStatus };
    }
  });
  return { calls, status, stderr };
}

async function fixtureMain({ url, argv = [] }) {
  const calls = [];
  let stderr = "";
  const status = await main({
    argv: ["--skip-db-push", "--skip-seed", ...argv],
    env: {
      SUPABASE_URL: url,
      SUPABASE_SERVICE_ROLE_KEY: "fixture-service-role-key"
    },
    stderr: { write: (chunk) => (stderr += chunk) },
    spawn(command, args, options) {
      calls.push({ command, args, options });
      return { status: 17 };
    }
  });
  return { calls, status, stderr };
}

test("misleading and malformed Supabase URLs are refused before spawning commands", async (t) => {
  const cases = [
    ["misleading subdomain", "https://localhost.example.invalid"],
    ["misleading path", "https://example.invalid/localhost"],
    ["misleading query", "https://x.supabase.co/?h=127.0.0.1"],
    ["misleading IPv4 prefix", "https://127.0.0.1.evil.example"],
    ["userinfo trick", "https://localhost@evil.example"],
    ["malformed URL", "not a URL"]
  ];

  for (const [name, url] of cases) {
    await t.test(name, async () => {
      const result = await fixtureMain({ url });

      assert.equal(result.status, 1);
      assert.equal(result.calls.length, 0);
      assert.match(result.stderr, /Refusing to run write smoke against a non-local Supabase URL/u);
    });
  }
});

test("loopback Supabase URLs are accepted", async (t) => {
  const cases = [
    ["localhost", "http://localhost:54321"],
    ["127.0.0.1", "http://127.0.0.1:54321"],
    ["IPv6 loopback", "http://[::1]:54321"]
  ];

  for (const [name, url] of cases) {
    await t.test(name, async () => {
      const result = await fixtureMain({ url });

      assert.equal(result.status, 17);
      assert.equal(result.calls.length, 1);
    });
  }
});

test("the shared database opt-in accepts a non-local Supabase URL", async () => {
  const result = await fixtureMain({
    url: "https://project.supabase.co",
    argv: ["--allow-shared-db"]
  });

  assert.equal(result.status, 17);
  assert.equal(result.calls.length, 1);
});

test("default disposable smoke discovers and applies migrations through db:push:exact", () => {
  const result = fixtureRun({
    inspectionOutput: `${JSON.stringify({ mode: "list", pending: [version], files: [file] })}\n`
  });

  assert.equal(result.status, 0);
  assert.deepEqual(result.calls.map(({ command, args }) => [command, args]), [
    ["node", ["/fixture/repo/scripts/db-push-exact.mjs", "--list", "--json"]],
    ["pnpm", ["db:push:exact", version, "--apply"]]
  ]);
  assert.deepEqual(result.calls[0].options.stdio, ["ignore", "pipe", "pipe"]);
  assert.equal(result.calls[1].options.stdio, "inherit");
});

test("an empty disposable queue skips the apply command", () => {
  const result = fixtureRun({
    inspectionOutput: `${JSON.stringify({ mode: "list", pending: [], files: [] })}\n`
  });

  assert.equal(result.status, 0);
  assert.equal(result.calls.length, 1);
});

test("malformed queue output and inspection failures stop before apply", async (t) => {
  await t.test("malformed JSON", () => {
    const result = fixtureRun({ inspectionOutput: "not-json" });
    assert.equal(result.status, 1);
    assert.equal(result.calls.length, 1);
    assert.match(result.stderr, /malformed JSON.*Applying nothing/u);
  });

  await t.test("inspection failure", () => {
    const result = fixtureRun({ inspectionStatus: 7, inspectionOutput: "" });
    assert.equal(result.status, 7);
    assert.equal(result.calls.length, 1);
  });
});

test("smoke source no longer invokes the disabled bare migration push", () => {
  const source = readFileSync(new URL("./smoke-supabase-store.mjs", import.meta.url), "utf8");

  assert.doesNotMatch(source, /\["db:push"\]/u);
  assert.match(source, /db:push:exact/u);
});
