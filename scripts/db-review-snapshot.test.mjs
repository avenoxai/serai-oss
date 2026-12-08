// Offline subprocess test for scripts/db-review-snapshot.mjs. Never reaches the network or a
// shared temp path: a preloaded stub replaces `fetch` (and refuses any URL outside the fixture
// project) and refuses any file the script writes, creates or removes outside the test's fixture.
// Run: node --test scripts/db-review-snapshot.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

const SCRIPT = join(import.meta.dirname, "db-review-snapshot.mjs");
const REF = "fixtureprojectref";
const TOKEN = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
const QUERY_COUNT = 15;
const ADVISORS = ["advisor_security", "advisor_performance"];

// Modes: STUB_FAIL_QUERIES is "all", "none", or a comma list of substrings; a query whose SQL
// contains one of them answers 500. STUB_FAIL_ADVISORS is a comma list of advisor kinds.
// STUB_THROW=1 makes every request reject, the way an unreachable network does.
// STUB_OBJECT_QUERIES selects queries the same way, but they answer 200 with an error OBJECT, and
// STUB_QUERY_BODY replaces that object with a raw body. STUB_ADVISOR_BODIES is a JSON map from
// advisor kind to the raw 200 body it answers with.
const STUB_SOURCE = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { resolve, sep } from "node:path";

const out = process.env.STUB_OUT;
// Every path the script touches must sit inside the fixture, wherever its output directory is.
const writeRoot = fs.realpathSync(process.env.STUB_WRITE_ROOT);
const inside = (path) => {
  const text = resolve(String(path));
  let existing = text;
  while (!fs.existsSync(existing)) existing = resolve(existing, "..");
  const real = fs.realpathSync(existing) + text.slice(existing.length);
  if (real !== writeRoot && !real.startsWith(writeRoot + sep)) throw new Error("stub: write outside the fixture: " + text);
  return path;
};
const base = "https://api.supabase.com/v1/projects/${REF}";
const failQueries = process.env.STUB_FAIL_QUERIES ?? "none";
const failAdvisors = (process.env.STUB_FAIL_ADVISORS ?? "").split(",").filter(Boolean);
const objectQueries = process.env.STUB_OBJECT_QUERIES ?? "none";
const queryBody = process.env.STUB_QUERY_BODY ?? JSON.stringify({ message: "stub: permission denied for the catalog" });
const advisorBodies = JSON.parse(process.env.STUB_ADVISOR_BODIES ?? "{}");
const selected = (mode, sql) => mode === "all" || (mode !== "none" && mode.split(",").some((needle) => sql.includes(needle)));
const realWrite = fs.writeFileSync;
const realMkdir = fs.mkdirSync;
const realMkdtemp = fs.mkdtempSync;
const realRm = fs.rmSync;
fs.writeFileSync = (path, ...rest) => realWrite(inside(path), ...rest);
fs.mkdirSync = (path, ...rest) => realMkdir(inside(path), ...rest);
fs.mkdtempSync = (prefix, ...rest) => realMkdtemp(inside(prefix), ...rest);
fs.rmSync = (path, ...rest) => realRm(inside(path), ...rest);
syncBuiltinESMExports();

const reply = (status, body) => ({ status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });
globalThis.fetch = async (url, init = {}) => {
  const target = String(url);
  realWrite(out + "/_calls.jsonl", JSON.stringify({ url: target, method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : null, auth: init.headers?.Authorization ?? null }) + "\\n", { flag: "a" });
  if (process.env.STUB_THROW === "1") throw new Error("stub: network unreachable");
  if (target === base + "/database/query") {
    const sql = JSON.parse(init.body).query;
    if (selected(failQueries, sql)) return reply(500, "stub: query refused");
    return selected(objectQueries, sql) ? reply(200, queryBody) : reply(200, [{ row: 1 }, { row: 2 }]);
  }
  if (target.startsWith(base + "/advisors/")) {
    const kind = target.slice((base + "/advisors/").length);
    if (Object.hasOwn(advisorBodies, kind)) return reply(200, advisorBodies[kind]);
    return failAdvisors.includes(kind)
      ? reply(503, "stub: advisor down")
      : reply(200, { lints: [{ level: "WARN", name: "fixture_lint" }] });
  }
  throw new Error("stub: unexpected URL " + target);
};
`;

function run(t, stubEnv = {}, env = {}, seed = {}) {
  const dir = mkdtempSync(join(tmpdir(), "db-review-snapshot-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stub = join(dir, "stub.mjs");
  writeFileSync(stub, STUB_SOURCE);
  const out = join(dir, "out");
  // Files a previous run left behind in the snapshot directory.
  if (Object.keys(seed).length > 0) mkdirSync(out);
  for (const [name, content] of Object.entries(seed)) writeFileSync(join(out, name), content);
  const result = spawnSync(process.execPath, ["--import", pathToFileURL(stub).href, SCRIPT], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      SUPABASE_PROJECT_REF: REF,
      SUPABASE_ACCESS_TOKEN: TOKEN,
      SERAI_DB_REVIEW_OUTPUT_DIR: out,
      STUB_OUT: out,
      STUB_WRITE_ROOT: dir,
      ...stubEnv,
      ...env
    }
  });
  const summaryPath = join(out, "_summary.json");
  const callsPath = join(out, "_calls.jsonl");
  return {
    ...result,
    out,
    summary: existsSync(summaryPath) ? JSON.parse(readFileSync(summaryPath, "utf8")) : null,
    calls: existsSync(callsPath)
      ? readFileSync(callsPath, "utf8").trim().split("\n").map((line) => JSON.parse(line))
      : []
  };
}

const sections = (summary) => Object.keys(summary).filter((key) => !key.startsWith("_"));
const failed = (summary) => sections(summary).filter((key) => typeof summary[key] === "string" && summary[key].startsWith("ERROR "));

test("a clean run exits 0, writes every section and reports no failure", (t) => {
  const result = run(t);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(sections(result.summary).length, QUERY_COUNT + ADVISORS.length);
  assert.deepEqual(failed(result.summary), []);
  assert.equal("_failed" in result.summary, false);
  assert.equal(result.summary.tables, 2);
  assert.deepEqual(result.summary.advisor_security, { total: 1, byLevel: { WARN: 1 }, byName: { fixture_lint: 1 } });
  assert.match(result.stdout, /SNAPSHOT WRITTEN TO .*\/out$/mu);
  const files = readdirSync(result.out);
  for (const name of [...sections(result.summary), "_summary"]) assert.ok(files.includes(`${name}.json`), name);
});

// A fixed path under a shared temp directory can be prepared by another account before the run.
// Without SERAI_DB_REVIEW_OUTPUT_DIR (unset or empty) every run makes its own directory.
for (const [label, outputDirEnv] of [["unset", {}], ["empty", { SERAI_DB_REVIEW_OUTPUT_DIR: "" }]]) {
  test(`with the output directory ${label}, each run writes to its own private directory`, (t) => {
    const fixture = mkdtempSync(join(tmpdir(), "db-review-snapshot-default-"));
    t.after(() => rmSync(fixture, { recursive: true, force: true }));
    const stub = join(fixture, "stub.mjs");
    writeFileSync(stub, STUB_SOURCE);
    const calls = join(fixture, "calls");
    mkdirSync(calls);
    const temp = join(fixture, "tmp");
    mkdirSync(temp);
    const invoke = () => spawnSync(process.execPath, ["--import", pathToFileURL(stub).href, SCRIPT], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        SUPABASE_PROJECT_REF: REF,
        SUPABASE_ACCESS_TOKEN: TOKEN,
        // The script's own temp directory: nothing is written outside this fixture.
        TMPDIR: temp,
        TMP: temp,
        TEMP: temp,
        STUB_OUT: calls,
        STUB_WRITE_ROOT: fixture,
        ...outputDirEnv
      }
    });
    const first = invoke();
    const second = invoke();
    const outputPath = (result) => result.stdout.match(/^SNAPSHOT WRITTEN TO (.+)$/mu)?.[1];
    const firstOut = outputPath(first);
    const secondOut = outputPath(second);

    assert.equal(first.status, 0, first.stderr);
    assert.equal(second.status, 0, second.stderr);
    assert.notEqual(firstOut, secondOut);
    assert.deepEqual(readdirSync(temp).sort(), [basename(firstOut), basename(secondOut)].sort());
    for (const out of [firstOut, secondOut]) {
      assert.match(basename(out), /^serai-db-review-.+$/u);
      assert.equal(realpathSync(dirname(out)), realpathSync(temp));
      assert.ok(existsSync(join(out, "_summary.json")));
      assert.ok(existsSync(join(out, "tables.json")));
      if (process.platform !== "win32") assert.equal(statSync(out).mode & 0o777, 0o700);
    }
  });
}

test("every request is a read-only query or an advisor read against the configured project", (t) => {
  const result = run(t);

  const queries = result.calls.filter((call) => call.url.endsWith("/database/query"));
  assert.equal(queries.length, QUERY_COUNT);
  for (const call of queries) {
    assert.equal(call.method, "POST");
    assert.equal(call.body.read_only, true);
    assert.equal(call.auth, `Bearer ${TOKEN}`);
  }
  assert.equal(result.calls.length, QUERY_COUNT + ADVISORS.length);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(TOKEN, "u"));
});

test("exits non-zero when every query fails, and says nothing was captured", (t) => {
  const result = run(t, { STUB_FAIL_QUERIES: "all", STUB_FAIL_ADVISORS: "security,performance" });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /SNAPSHOT FAILED: none of the 15 catalog queries succeeded/u);
  assert.equal(failed(result.summary).length, QUERY_COUNT + ADVISORS.length);
  assert.equal(result.summary.tables, "ERROR query 500: stub: query refused");
  assert.deepEqual(result.summary._failed, sections(result.summary));
  assert.doesNotMatch(result.stdout, /SNAPSHOT WRITTEN/u);
});

test("exits non-zero when every request rejects before a response", (t) => {
  const result = run(t, { STUB_THROW: "1" });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /SNAPSHOT FAILED: none of the 15 catalog queries succeeded/u);
  assert.equal(result.summary.columns, "ERROR stub: network unreachable");
});

test("exits non-zero when every query fails even though the advisors answered", (t) => {
  const result = run(t, { STUB_FAIL_QUERIES: "all" });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /SNAPSHOT FAILED: none of the 15 catalog queries succeeded/u);
  assert.deepEqual(result.summary.advisor_performance.total, 1);
  assert.equal(result.summary._failed.length, QUERY_COUNT);
});

test("a partial run keeps exit 0 and names each failed section on stderr and in the summary", (t) => {
  const result = run(t, { STUB_FAIL_QUERIES: "from pg_policies,pg_extension", STUB_FAIL_ADVISORS: "security" });

  assert.equal(result.status, 0, result.stderr);
  const expected = ["policies", "extensions", "advisor_security"];
  assert.deepEqual(failed(result.summary), expected);
  assert.deepEqual(result.summary._failed, expected);
  assert.match(
    result.stderr,
    /PARTIAL SNAPSHOT: 3 of 17 sections failed: policies, extensions, advisor_security\n/u
  );
  assert.equal(result.summary.tables, 2);
  assert.equal(result.summary.advisor_performance.total, 1);
  assert.match(result.stdout, /SNAPSHOT WRITTEN TO .*\/out$/mu);
  assert.equal(existsSync(join(result.out, "policies.json")), false);
  assert.equal(existsSync(join(result.out, "tables.json")), true);
});

test("a single surviving query is still a partial snapshot, not a failed one", (t) => {
  const result = run(t, {
    STUB_FAIL_QUERIES: "pg_class,information_schema,pg_constraint,pg_indexes,pg_policies,pg_proc,pg_type,pg_extension",
    STUB_FAIL_ADVISORS: "security,performance"
  });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    sections(result.summary).filter((key) => !result.summary._failed.includes(key)),
    ["applied_migrations"]
  );
  assert.match(result.stderr, /PARTIAL SNAPSHOT: 16 of 17 sections failed: /u);
});

test("refuses without credentials before any request", (t) => {
  const result = run(t, {}, { SUPABASE_ACCESS_TOKEN: "" });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing SUPABASE_PROJECT_REF \/ SUPABASE_ACCESS_TOKEN/u);
  assert.deepEqual(result.calls, []);
  assert.equal(result.summary, null);
});

// A 200 is not a result. The Management API can answer 200 with an error object, and an advisor
// can answer 200 without its lint list; neither is a section that was read.
const OBJECT_ERROR = /^ERROR query returned no row list: \{"message":"stub: permission denied for the catalog"\}$/u;

test("exits non-zero when every query answers 200 with an error object", (t) => {
  const result = run(t, { STUB_OBJECT_QUERIES: "all" });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /SNAPSHOT FAILED: none of the 15 catalog queries succeeded/u);
  assert.equal(result.summary._failed.length, QUERY_COUNT);
  assert.match(result.summary.tables, OBJECT_ERROR);
  assert.equal(result.summary.advisor_security.total, 1);
  assert.doesNotMatch(result.stdout, /SNAPSHOT WRITTEN/u);
  assert.deepEqual(readdirSync(result.out).filter((name) => !name.startsWith("_") && !name.startsWith("advisor_")), []);
});

test("one query answering 200 with an error object is a failed section of a partial snapshot", (t) => {
  const result = run(t, { STUB_OBJECT_QUERIES: "from pg_policies" });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.summary._failed, ["policies"]);
  assert.match(result.summary.policies, OBJECT_ERROR);
  assert.match(result.stderr, /ERR policies: query returned no row list: /u);
  assert.match(result.stderr, /PARTIAL SNAPSHOT: 1 of 17 sections failed: policies\n/u);
  assert.doesNotMatch(result.stdout, /ok {2}policies/u);
  assert.equal(existsSync(join(result.out, "policies.json")), false);
  assert.equal(result.summary.tables, 2);
});

for (const [label, body] of [
  ["null", "null"],
  ["a string", '"denied"'],
  ["a number", "7"],
  ["an object wrapping rows", '{"rows":[{"row":1}]}'],
  ["an empty body", ""],
  ["text that is not JSON", "<html>bad gateway</html>"]
]) {
  test(`a query body that is ${label} is a failed section`, (t) => {
    const result = run(t, { STUB_OBJECT_QUERIES: "pg_extension", STUB_QUERY_BODY: body });

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.summary._failed, ["extensions"]);
    assert.match(result.summary.extensions, /^ERROR /u);
    assert.equal(existsSync(join(result.out, "extensions.json")), false);
  });
}

test("an empty row list is still a read section", (t) => {
  const result = run(t, { STUB_OBJECT_QUERIES: "pg_extension", STUB_QUERY_BODY: "[]" });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(result.summary.extensions, 0);
  assert.equal("_failed" in result.summary, false);
  assert.equal(readFileSync(join(result.out, "extensions.json"), "utf8"), "[]");
});

test("a failed section does not leave an earlier run's file behind", (t) => {
  const stale = JSON.stringify([{ stale: true }]);
  const result = run(
    t,
    { STUB_OBJECT_QUERIES: "from pg_policies", STUB_FAIL_QUERIES: "pg_extension", STUB_FAIL_ADVISORS: "security" },
    {},
    {
      "policies.json": stale,
      "extensions.json": stale,
      "advisor_security.json": stale,
      "tables.json": stale,
      "unrelated.txt": "kept"
    }
  );

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.summary._failed, ["policies", "extensions", "advisor_security"]);
  for (const name of result.summary._failed) assert.equal(existsSync(join(result.out, `${name}.json`)), false, name);
  // A section that was read replaces its file; anything else in the directory is left alone.
  assert.deepEqual(JSON.parse(readFileSync(join(result.out, "tables.json"), "utf8")), [{ row: 1 }, { row: 2 }]);
  assert.equal(readFileSync(join(result.out, "unrelated.txt"), "utf8"), "kept");
});

test("a run that reads nothing removes every earlier section file", (t) => {
  const result = run(t, { STUB_THROW: "1" }, {}, { "tables.json": "[]", "advisor_performance.json": "{}" });

  assert.equal(result.status, 1);
  assert.deepEqual(readdirSync(result.out).sort(), ["_calls.jsonl", "_summary.json"]);
});

for (const [label, body] of [
  ["without lints", { message: "stub: advisor unavailable" }],
  ["whose lints is not a list", { lints: { level: "ERROR" } }],
  ["whose lints is null", { lints: null }],
  ["that is null", null],
  ["that is a bare list", [{ level: "WARN", name: "fixture_lint" }]],
  ["with a lint that is not an object", { lints: [null] }]
]) {
  test(`an advisor answering 200 ${label} is listed as failed, not as zero lints`, (t) => {
    const result = run(
      t,
      { STUB_ADVISOR_BODIES: JSON.stringify({ security: body }) },
      {},
      { "advisor_security.json": "{}" }
    );

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.summary._failed, ["advisor_security"]);
    assert.match(result.summary.advisor_security, /^ERROR advisor security returned no lint list/u);
    assert.match(result.stderr, /PARTIAL SNAPSHOT: 1 of 17 sections failed: advisor_security\n/u);
    assert.doesNotMatch(result.stdout, /ok {2}advisor_security/u);
    assert.equal(existsSync(join(result.out, "advisor_security.json")), false);
    assert.equal(result.summary.advisor_performance.total, 1);
  });
}

test("an advisor with an empty lint list is still read", (t) => {
  const result = run(t, { STUB_ADVISOR_BODIES: JSON.stringify({ performance: { lints: [] } }) });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.summary.advisor_performance, { total: 0, byLevel: {}, byName: {} });
  assert.equal("_failed" in result.summary, false);
});
