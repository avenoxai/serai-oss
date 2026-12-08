import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_PROBE_TIMEOUT_MS,
  DIAGNOSTIC_FIELD_MAX,
  LEGACY_UNVERSIONED_COMPAT,
  READY_REASONS,
  READY_SCHEMA_VERSION,
  REQUIRED_DATABASE_KIND,
  REQUIRED_HTTP_STATUS,
  REQUIRED_STATUS,
  SUPPORTED_SCHEMA_VERSIONS,
  boundedDiagnostic,
  evaluateReadyPayload,
  formatVerdict,
  parseCliArgs,
  probeReady,
  runCli
} from "./ready-parse.mjs";

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), "ready-parse.mjs");

/** The payload a healthy production container serves today. */
function currentOkPayload(overrides = {}) {
  return JSON.stringify({
    schemaVersion: READY_SCHEMA_VERSION,
    status: "ready",
    phase: "live",
    checkedAt: "2026-08-11T00:00:00.000Z",
    checks: { database: { kind: "ok", latencyMs: 4 } },
    ...overrides
  });
}

/** The same payload as it looked before `schemaVersion` existed. */
function legacyOkPayload(overrides = {}) {
  return JSON.stringify({
    status: "ready",
    phase: "live",
    checkedAt: "2026-08-11T00:00:00.000Z",
    checks: { database: { kind: "ok", latencyMs: 4 } },
    ...overrides
  });
}

function evaluate(httpStatus, body, options = {}) {
  return evaluateReadyPayload({ httpStatus, body, ...options });
}

// ---------------------------------------------------------------------------
// The contract itself
// ---------------------------------------------------------------------------

test("the contract constants are the exact ones the deploy and monitor gate on", () => {
  assert.equal(READY_SCHEMA_VERSION, "serai.ready.v1");
  assert.deepEqual([...SUPPORTED_SCHEMA_VERSIONS], ["serai.ready.v1"]);
  assert.equal(REQUIRED_HTTP_STATUS, 200);
  assert.equal(REQUIRED_STATUS, "ready");
  assert.equal(REQUIRED_DATABASE_KIND, "ok");
});

test("a valid current payload passes", () => {
  const result = evaluate(200, currentOkPayload());
  assert.equal(result.ok, true);
  assert.equal(result.reason, READY_REASONS.ok);
  assert.equal(result.schemaVersion, READY_SCHEMA_VERSION);
  assert.equal(result.status, "ready");
  assert.equal(result.databaseKind, "ok");
  assert.equal(result.legacy, false);
  assert.equal(result.summary, "ready: ok http=200 schema=serai.ready.v1 status=ready database=ok");
});

test("a valid payload with unknown extra fields still passes (the tag is additive)", () => {
  const result = evaluate(200, currentOkPayload({ futureField: { nested: true } }));
  assert.equal(result.ok, true);
});

// ---------------------------------------------------------------------------
// The legacy window
// ---------------------------------------------------------------------------

test("the legacy window is a declared, reviewable decision rather than an accident", () => {
  assert.equal(typeof LEGACY_UNVERSIONED_COMPAT.enabled, "boolean");
  assert.match(LEGACY_UNVERSIONED_COMPAT.openedOn, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(LEGACY_UNVERSIONED_COMPAT.reviewBy, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(LEGACY_UNVERSIONED_COMPAT.exitCriterion.length > 0);
  assert.ok(LEGACY_UNVERSIONED_COMPAT.removal.includes("enabled:false"));
  assert.ok(
    Date.parse(LEGACY_UNVERSIONED_COMPAT.reviewBy) > Date.parse(LEGACY_UNVERSIONED_COMPAT.openedOn),
    "the review date must be after the window opened"
  );
});

test("an unversioned ok payload passes while the window is open", () => {
  const result = evaluate(200, legacyOkPayload(), { allowLegacyUnversioned: true });
  assert.equal(result.ok, true);
  assert.equal(result.legacy, true);
  assert.equal(result.schemaVersion, null);
  assert.match(result.summary, /schema=<unversioned>/);
});

test("an unversioned payload fails once the window is closed", () => {
  const result = evaluate(200, legacyOkPayload(), { allowLegacyUnversioned: false });
  assert.equal(result.ok, false);
  assert.equal(result.reason, READY_REASONS.legacySchemaRejected);
  assert.equal(result.legacy, true);
});

test("the window never rescues a payload that fails the rest of the contract", () => {
  const demo = evaluate(200, legacyOkPayload({ checks: { database: { kind: "demo" } } }), {
    allowLegacyUnversioned: true
  });
  assert.equal(demo.ok, false);
  assert.equal(demo.reason, READY_REASONS.databaseNotOk);
});

test("the default legacy posture follows the declared flag, not the caller", () => {
  const result = evaluate(200, legacyOkPayload());
  assert.equal(result.ok, LEGACY_UNVERSIONED_COMPAT.enabled);
});

// ---------------------------------------------------------------------------
// Failure matrix
// ---------------------------------------------------------------------------

const failures = [
  {
    name: "demo backend — the container is serving nobody's real data",
    httpStatus: 200,
    body: currentOkPayload({ checks: { database: { kind: "demo", reason: "no-supabase-env" } } }),
    reason: READY_REASONS.databaseNotOk,
    expect: (result) => assert.equal(result.databaseKind, "demo")
  },
  {
    name: "error backend",
    httpStatus: 200,
    body: currentOkPayload({ checks: { database: { kind: "error", message: "ECONNREFUSED", latencyMs: 5 } } }),
    reason: READY_REASONS.databaseNotOk,
    expect: (result) => assert.equal(result.databaseKind, "error")
  },
  {
    name: "503 not_ready — the honest broken-but-alive answer",
    httpStatus: 503,
    body: JSON.stringify({
      schemaVersion: READY_SCHEMA_VERSION,
      status: "not_ready",
      checks: { database: { kind: "error", message: "probe failed", latencyMs: 3001 } }
    }),
    reason: READY_REASONS.httpStatus,
    expect: (result) => {
      // A transport-level violation still reports the diagnostics underneath it.
      assert.equal(result.status, "not_ready");
      assert.equal(result.databaseKind, "error");
    }
  },
  {
    name: "200 with status not_ready (a proxy that rewrote the code)",
    httpStatus: 200,
    body: currentOkPayload({ status: "not_ready" }),
    reason: READY_REASONS.statusNotReady
  },
  {
    name: "missing body",
    httpStatus: 200,
    body: "",
    reason: READY_REASONS.emptyBody
  },
  {
    name: "whitespace-only body",
    httpStatus: 200,
    body: "   \n  ",
    reason: READY_REASONS.emptyBody
  },
  {
    name: "no body at all (undefined)",
    httpStatus: 200,
    body: undefined,
    reason: READY_REASONS.emptyBody
  },
  {
    name: "malformed JSON (an HTML error page from an edge)",
    httpStatus: 200,
    body: "<!doctype html><title>502 Bad Gateway</title>",
    reason: READY_REASONS.malformedJson
  },
  {
    name: "JSON that is not an object",
    httpStatus: 200,
    body: '["ready"]',
    reason: READY_REASONS.notAnObject
  },
  {
    name: "JSON null",
    httpStatus: 200,
    body: "null",
    reason: READY_REASONS.notAnObject
  },
  {
    name: "unsupported future schema",
    httpStatus: 200,
    body: JSON.stringify({
      schemaVersion: "serai.ready.v2",
      status: "ready",
      checks: { database: { kind: "ok" } }
    }),
    reason: READY_REASONS.unsupportedSchema,
    expect: (result) => {
      assert.equal(result.schemaVersion, "serai.ready.v2");
      // Fields of a schema we cannot interpret are reported as unread, never guessed at.
      assert.equal(result.status, null);
      assert.equal(result.databaseKind, null);
    }
  },
  {
    name: "non-string schema tag",
    httpStatus: 200,
    body: JSON.stringify({ schemaVersion: 1, status: "ready", checks: { database: { kind: "ok" } } }),
    reason: READY_REASONS.unsupportedSchema
  },
  {
    name: "checks envelope missing entirely",
    httpStatus: 200,
    body: JSON.stringify({ schemaVersion: READY_SCHEMA_VERSION, status: "ready" }),
    reason: READY_REASONS.databaseNotOk,
    expect: (result) => assert.equal(result.databaseKind, "<missing>")
  },
  {
    name: "database kind of the wrong type",
    httpStatus: 200,
    body: JSON.stringify({
      schemaVersion: READY_SCHEMA_VERSION,
      status: "ready",
      checks: { database: { kind: { nested: "ok" } } }
    }),
    reason: READY_REASONS.databaseNotOk,
    expect: (result) => assert.equal(result.databaseKind, "<object>")
  },
  {
    name: "checks.database is an array (a shape a naive reader would index into)",
    httpStatus: 200,
    body: JSON.stringify({
      schemaVersion: READY_SCHEMA_VERSION,
      status: "ready",
      checks: { database: [{ kind: "ok" }] }
    }),
    reason: READY_REASONS.databaseNotOk
  },
  {
    name: "no http status at all (nothing answered)",
    httpStatus: undefined,
    body: currentOkPayload(),
    reason: READY_REASONS.unreachable
  },
  {
    name: "http status 0 (connection never established)",
    httpStatus: 0,
    body: "",
    reason: READY_REASONS.unreachable
  },
  {
    name: "non-numeric http status",
    httpStatus: "not-a-number",
    body: currentOkPayload(),
    reason: READY_REASONS.unreachable
  },
  {
    name: "301 redirect body",
    httpStatus: 301,
    body: currentOkPayload(),
    reason: READY_REASONS.httpStatus
  }
];

for (const scenario of failures) {
  test(`fails closed: ${scenario.name}`, () => {
    const result = evaluate(scenario.httpStatus, scenario.body, {
      allowLegacyUnversioned: scenario.allowLegacyUnversioned
    });
    assert.equal(result.ok, false, `expected a failure verdict, got ${result.summary}`);
    assert.equal(result.reason, scenario.reason);
    assert.match(result.summary, /^not-ready: reason=/);
    scenario.expect?.(result);
  });
}

test("every failure reason in the vocabulary is reachable and distinct", () => {
  const reached = new Set(
    failures.map(
      (scenario) =>
        evaluate(scenario.httpStatus, scenario.body, {
          allowLegacyUnversioned: scenario.allowLegacyUnversioned
        }).reason
    )
  );
  reached.add(evaluate(200, legacyOkPayload(), { allowLegacyUnversioned: false }).reason);
  reached.add(READY_REASONS.ok);
  reached.add(READY_REASONS.timeout);
  const vocabulary = new Set(Object.values(READY_REASONS));
  assert.deepEqual([...vocabulary].sort(), [...new Set([...vocabulary, ...reached])].sort());
  for (const reason of vocabulary) {
    assert.ok(reached.has(reason), `no test reaches the "${reason}" verdict`);
  }
});

// ---------------------------------------------------------------------------
// Bounded diagnostics — the payload must never reach a log
// ---------------------------------------------------------------------------

test("never emits the payload, however sensitive the fields it grows", () => {
  const body = JSON.stringify({
    schemaVersion: READY_SCHEMA_VERSION,
    status: "ready",
    checks: { database: { kind: "demo" } },
    connectionString: "postgres://user:hunter2@db.internal:5432/serai",
    operatorEmail: "ops@example.com"
  });
  const result = evaluate(200, body);
  const serialized = JSON.stringify(result);
  assert.equal(result.ok, false);
  assert.ok(!serialized.includes("hunter2"), "credential material leaked into the verdict");
  assert.ok(!serialized.includes("postgres://"), "connection string leaked into the verdict");
  assert.ok(!serialized.includes("ops@example.com"), "contact detail leaked into the verdict");
  assert.ok(!result.summary.includes("connectionString"));
});

test("malformed bodies are reported by length only", () => {
  const result = evaluate(200, "SECRET-TOKEN-abcdefghijklmnop not json");
  assert.equal(result.reason, READY_REASONS.malformedJson);
  assert.equal(result.detail, "bytes=38");
  assert.ok(!JSON.stringify(result).includes("SECRET-TOKEN"));
});

test("hostile field values are truncated and sanitized in both the verdict and the summary", () => {
  const hostile = `${"A".repeat(200)}\n::error::spoofed "quoted" $(whoami)`;
  const result = evaluate(200, JSON.stringify({ schemaVersion: hostile }));
  assert.equal(result.reason, READY_REASONS.unsupportedSchema);
  assert.ok(result.schemaVersion.length <= DIAGNOSTIC_FIELD_MAX + 3);
  // The payload-derived token carries no character that could break out of a log line, a shell
  // double-quoted string, or a GitHub Actions workflow command. ":" is excluded on purpose:
  // "::error::" at the head of a step's output is an instruction, not text.
  for (const token of ["\n", " ", '"', "'", "$", "(", ")", ":", "`", "\\"]) {
    assert.ok(!result.schemaVersion.includes(token), `field must not carry ${JSON.stringify(token)}`);
  }
  assert.ok(!result.summary.includes("::error::"));
  assert.ok(!result.summary.includes("whoami"));
  // The summary's own separators (": " and " ") are the format, and it stays one line.
  assert.equal(result.summary.split("\n").length, 1);
});

test("boundedDiagnostic classifies non-strings without echoing them", () => {
  assert.equal(boundedDiagnostic(undefined), "<missing>");
  assert.equal(boundedDiagnostic(null), "<null>");
  assert.equal(boundedDiagnostic(""), "<empty>");
  assert.equal(boundedDiagnostic({ secret: "x" }), "<object>");
  assert.equal(boundedDiagnostic([1, 2]), "<array>");
  assert.equal(boundedDiagnostic(42), "<number>");
  assert.equal(boundedDiagnostic("ok"), "ok");
  assert.equal(boundedDiagnostic("not_ready"), "not_ready");
  assert.equal(boundedDiagnostic("serai.ready.v1"), "serai.ready.v1");
  // Idempotent: a value that has already been bounded survives a second pass unchanged.
  assert.equal(boundedDiagnostic(boundedDiagnostic(undefined)), "<missing>");
});

test("the summary is a single line whatever the payload does", () => {
  const result = evaluate(200, JSON.stringify({ schemaVersion: "a\nb\nc" }));
  assert.equal(result.summary.split("\n").length, 1);
});

test("formatVerdict distinguishes an unversioned payload from an unread one", () => {
  const legacy = evaluate(200, legacyOkPayload(), { allowLegacyUnversioned: true });
  assert.match(legacy.summary, /schema=<unversioned>/);
  const malformed = evaluate(200, "{");
  assert.match(malformed.summary, /schema=<unread>/);
  assert.equal(
    formatVerdict({
      ok: false,
      reason: READY_REASONS.timeout,
      httpStatus: null,
      schemaVersion: null,
      status: null,
      databaseKind: null,
      legacy: false,
      detail: null
    }),
    "not-ready: reason=timeout http=<none> schema=<unread> status=<unread> database=<unread>"
  );
});

// ---------------------------------------------------------------------------
// probeReady — transport behavior
// ---------------------------------------------------------------------------

async function withServer(handler, run) {
  const server = createServer(handler);
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address();
  try {
    return await run(`http://127.0.0.1:${port}/api/ready`);
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
  }
}

test("probeReady passes against a real server serving the current payload", async () => {
  const result = await withServer(
    (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(currentOkPayload());
    },
    (url) => probeReady({ url, timeoutMs: 5000 })
  );
  assert.equal(result.ok, true);
  assert.equal(result.httpStatus, 200);
});

test("probeReady fails on a real 503 and keeps the underlying diagnostics", async () => {
  const result = await withServer(
    (_req, res) => {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          schemaVersion: READY_SCHEMA_VERSION,
          status: "not_ready",
          checks: { database: { kind: "error", message: "probe failed", latencyMs: 3001 } }
        })
      );
    },
    (url) => probeReady({ url, timeoutMs: 5000 })
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, READY_REASONS.httpStatus);
  assert.equal(result.httpStatus, 503);
  assert.equal(result.databaseKind, "error");
});

test("probeReady times out instead of hanging the gate forever", async () => {
  const started = Date.now();
  const result = await withServer(
    () => {
      // Never responds: the exact shape of a wedged app that accepts the socket and stalls.
    },
    (url) => probeReady({ url, timeoutMs: 120 })
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, READY_REASONS.timeout);
  assert.ok(Date.now() - started < 5000, "the probe must be bounded by its own timeout");
});

test("probeReady classifies a refused connection as unreachable, not as a bad payload", async () => {
  // Port 1 on loopback: nothing listens, and the connection is refused immediately.
  const result = await probeReady({ url: "http://127.0.0.1:1/api/ready", timeoutMs: 2000 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, READY_REASONS.unreachable);
});

test("probeReady never surfaces the error text, which can embed the url", async () => {
  const result = await probeReady({
    url: "https://ready.example.invalid/api/ready?token=sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
    timeoutMs: 2000,
    fetchImpl: () => {
      throw Object.assign(new Error("connect failed for https://ready.example.invalid/api/ready?token=sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"), {
        cause: { code: "ENOTFOUND" }
      });
    }
  });
  assert.equal(result.reason, READY_REASONS.unreachable);
  assert.equal(result.detail, "ENOTFOUND");
  assert.ok(!JSON.stringify(result).includes("sk-FAKE_TEST_TOKEN"));
});

test("probeReady refuses to run without a url or a fetch implementation", async () => {
  await assert.rejects(() => probeReady({}), /requires a url/);
  await assert.rejects(() => probeReady({ url: "http://x", fetchImpl: null }), /requires a fetch implementation/);
  assert.ok(DEFAULT_PROBE_TIMEOUT_MS > 0);
});

// ---------------------------------------------------------------------------
// CLI surface — the shape shell wrappers depend on
// ---------------------------------------------------------------------------

test("parseCliArgs rejects ambiguous or incomplete invocations", () => {
  assert.throws(() => parseCliArgs(["--url", "http://x", "--stdin"]), /cannot be combined/);
  assert.throws(() => parseCliArgs(["--http-status", "200"]), /exactly one of/);
  assert.throws(() => parseCliArgs(["--http-status", "200", "--stdin", "--body-base64", "e30="]), /exactly one of/);
  assert.throws(() => parseCliArgs([]), /either --url or --http-status/);
  assert.throws(() => parseCliArgs(["--url"]), /requires a value/);
  assert.throws(() => parseCliArgs(["--timeout-ms", "0", "--url", "http://x"]), /positive integer/);
  assert.throws(() => parseCliArgs(["--nope"]), /unknown argument/);
});

test("parseCliArgs defaults the legacy posture to the declared window and honors both overrides", () => {
  assert.equal(parseCliArgs(["--url", "http://x"]).allowLegacyUnversioned, LEGACY_UNVERSIONED_COMPAT.enabled);
  assert.equal(parseCliArgs(["--url", "http://x", "--allow-legacy"]).allowLegacyUnversioned, true);
  assert.equal(parseCliArgs(["--url", "http://x", "--no-allow-legacy"]).allowLegacyUnversioned, false);
});

test("runCli returns 0 for ready, 1 for not ready, 2 for a usage error", async () => {
  const lines = [];
  const stdout = (line) => lines.push(line);
  const stderr = () => {};

  assert.equal(
    await runCli(["--http-status", "200", "--stdin"], { stdout, stderr, readInput: () => currentOkPayload() }),
    0
  );
  assert.equal(
    await runCli(["--http-status", "200", "--stdin"], {
      stdout,
      stderr,
      readInput: () => currentOkPayload({ checks: { database: { kind: "demo" } } })
    }),
    1
  );
  assert.equal(await runCli(["--bogus"], { stdout, stderr }), 2);
  assert.equal(lines.length, 2, "a usage error must not print a verdict line");
  assert.match(lines[0], /^ready: ok /);
  assert.match(lines[1], /^not-ready: reason=database-not-ok/);
});

test("runCli --json emits the machine verdict and nothing else", async () => {
  const lines = [];
  const code = await runCli(["--http-status", "200", "--stdin", "--json"], {
    stdout: (line) => lines.push(line),
    stderr: () => {},
    readInput: () => currentOkPayload()
  });
  assert.equal(code, 0);
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.schemaVersion, READY_SCHEMA_VERSION);
});

test("runCli reads a body from a file and from base64 (the deploy origin-probe path)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ready-parse-"));
  try {
    const file = join(dir, "body.json");
    writeFileSync(file, currentOkPayload(), "utf8");
    const noop = () => {};
    assert.equal(await runCli(["--http-status", "200", "--body-file", file], { stdout: noop, stderr: noop }), 0);

    const base64 = Buffer.from(currentOkPayload(), "utf8").toString("base64");
    assert.equal(await runCli(["--http-status", "200", "--body-base64", base64], { stdout: noop, stderr: noop }), 0);

    // An empty base64 body is what the origin probe sends when the container answered nothing.
    assert.equal(await runCli(["--http-status", "0", "--body-base64", ""], { stdout: noop, stderr: noop }), 1);
    // An unreadable body source is a verdict, not a crash.
    assert.equal(
      await runCli(["--http-status", "200", "--body-file", join(dir, "missing.json")], { stdout: noop, stderr: noop }),
      1
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the executable exits 0/1 and prints only the verdict line", () => {
  const ready = spawnSync(process.execPath, [SCRIPT, "--http-status", "200", "--stdin"], {
    input: currentOkPayload(),
    encoding: "utf8"
  });
  assert.equal(ready.status, 0);
  assert.equal(ready.stdout.trim(), "ready: ok http=200 schema=serai.ready.v1 status=ready database=ok");
  assert.equal(ready.stderr, "");

  const broken = spawnSync(process.execPath, [SCRIPT, "--http-status", "503", "--stdin"], {
    input: JSON.stringify({
      schemaVersion: READY_SCHEMA_VERSION,
      status: "not_ready",
      checks: { database: { kind: "error", message: "PGRST116 relation public.workspaces" } }
    }),
    encoding: "utf8"
  });
  assert.equal(broken.status, 1);
  assert.match(broken.stdout, /reason=http-status/);
  // The route sanitizes its own error text, but the parser must not relay it either way.
  assert.ok(!broken.stdout.includes("public.workspaces"));

  const usage = spawnSync(process.execPath, [SCRIPT, "--help"], { encoding: "utf8" });
  assert.equal(usage.status, 2);
  assert.match(usage.stdout, /usage:/);
});

test("importing the module runs nothing", () => {
  // The CLI guard matters: deploy.sh and the workflow both import-by-execute, and a module with
  // side effects would fire a network probe on any test that merely reads a constant.
  const probe = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `import * as m from ${JSON.stringify(SCRIPT)}; console.log(typeof m.evaluateReadyPayload);`],
    { encoding: "utf8" }
  );
  assert.equal(probe.status, 0);
  assert.equal(probe.stdout.trim(), "function");
  assert.equal(probe.stderr, "");
});
