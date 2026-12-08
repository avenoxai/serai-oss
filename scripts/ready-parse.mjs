#!/usr/bin/env node
/**
 * The ONE readiness contract for GET /api/ready (apps/web/app/api/ready/route.ts).
 *
 * Why this file exists (OPS-01): the readiness predicate was written three times — inline `jq`
 * in scripts/deploy.sh, an inline `node -e` origin probe in the same script, and a third copy in
 * .github/workflows/ready-probe.yml. The workflow copy read `.database.kind`, a path that has
 * NEVER existed in the payload (the field is `.checks.database.kind`), so the scheduled monitor
 * read "missing" on a perfectly healthy hub and failed every 15 minutes since it was authored —
 * a permanently-red monitor, which is the same as no monitor at all. One parser, one contract,
 * one place to change when the payload moves.
 *
 * The contract is deliberately EXACT and fail-closed. A deploy or a monitor passes only when:
 *   1. the transport returned HTTP 200 (a 503 is the route's truthful "alive but not serving"),
 *   2. the body is JSON object-shaped,
 *   3. the payload declares a schema this parser understands (see the legacy window below),
 *   4. `status` is exactly "ready",
 *   5. `checks.database.kind` is exactly "ok" — NOT merely "not error". "demo" means the
 *      container fell back to the demo/in-memory backend and is answering every request happily
 *      while serving nobody's real data.
 *
 * Diagnostics are BOUNDED by construction: this module never emits the payload, only a fixed set
 * of short, character-sanitized fields. /api/ready is unauthenticated today and its projection is
 * pinned by apps/web/test/api-ready-security.test.ts, but a future field could carry something
 * that should not land in a public CI log, so the parser cannot be the thing that leaks it.
 *
 * Consumers: scripts/deploy.sh (gate + origin probe), .github/workflows/ready-probe.yml
 * (scheduled monitor), scripts/runtime-truth.mjs (--expect-live), scripts/ready-parse.test.mjs and
 * apps/web/test/api-ready-contract.test.ts.
 * Shell wrappers may CALL this parser; they must not re-implement the JSON path.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Schema tag the current route stamps into every readiness body. */
export const READY_SCHEMA_VERSION = "serai.ready.v1";

/** Schema tags this parser is willing to interpret. Unknown tag => fail closed, never guess. */
export const SUPPORTED_SCHEMA_VERSIONS = Object.freeze([READY_SCHEMA_VERSION]);

export const REQUIRED_HTTP_STATUS = 200;
export const REQUIRED_STATUS = "ready";
export const REQUIRED_DATABASE_KIND = "ok";

/**
 * LEGACY WINDOW — opened 2026-08-11, review 2026-09-11.
 *
 * Payloads served before `schemaVersion` existed carry no tag at all. Rejecting them outright
 * would break the very first deploy that ships this parser (the live image is still untagged
 * when the gate runs) and any forward-revert rollback to a pre-tag image. So an untagged body is
 * accepted for ONE measured release window, and only when the caller opts in.
 *
 * Closing the window (one edit, one flag): set `enabled: false` here. Everything else — the
 * `--allow-legacy` call sites in scripts/deploy.sh and .github/workflows/ready-probe.yml — then
 * becomes a no-op that can be deleted at leisure, and scripts/ready-parse.test.mjs already pins
 * both modes so the removal is covered before it happens.
 *
 * Exit criterion (measured, not a date): every surface the gate reads — the live web image and
 * any image a rollback could land on — reports `schemaVersion: "serai.ready.v1"`. Verify with
 * `node scripts/ready-parse.mjs --url https://app.serai.run/api/ready --json` and read the
 * `schemaVersion` field; when it is the tag rather than null, the window can close.
 */
export const LEGACY_UNVERSIONED_COMPAT = Object.freeze({
  enabled: true,
  openedOn: "2026-08-11",
  reviewBy: "2026-09-11",
  exitCriterion:
    "every live/rollback-reachable web image reports schemaVersion serai.ready.v1 on /api/ready",
  removal: "set enabled:false here, then drop the --allow-legacy flags from deploy.sh and ready-probe.yml"
});

/**
 * Stable, bounded failure vocabulary. These strings land in CI annotations, deploy failure
 * messages, and (eventually) an alert destination, so they are part of the contract.
 */
export const READY_REASONS = Object.freeze({
  ok: "ok",
  unreachable: "unreachable",
  timeout: "timeout",
  httpStatus: "http-status",
  emptyBody: "empty-body",
  malformedJson: "malformed-json",
  notAnObject: "not-an-object",
  unsupportedSchema: "unsupported-schema",
  legacySchemaRejected: "legacy-schema-rejected",
  statusNotReady: "status-not-ready",
  databaseNotOk: "database-not-ok"
});

/** Longest a single diagnostic field may be before it is truncated. */
export const DIAGNOSTIC_FIELD_MAX = 32;

/**
 * Project an arbitrary payload value into a short, log-safe token. Anything outside a
 * conservative charset becomes "?" so a crafted or accidental payload cannot inject shell
 * metacharacters, ANSI escapes, newlines, or a GitHub workflow command into a log line.
 */
export function boundedDiagnostic(value) {
  if (value === undefined) return "<missing>";
  if (value === null) return "<null>";
  if (typeof value !== "string") return `<${Array.isArray(value) ? "array" : typeof value}>`;
  if (value === "") return "<empty>";
  // Idempotent on its own sentinels, so a value that has already been bounded survives a second
  // pass unchanged instead of decaying into "?missing?".
  if (/^<[a-z]+>$/.test(value)) return value;
  // Deliberately no ":" — a payload string containing "::error::" would otherwise be echoed into
  // a GitHub Actions log as a workflow command. No whitespace, quotes, or escapes either, so the
  // token is safe inside a shell double-quoted string, a JSON body, and a Markdown alert.
  const safe = value.replace(/[^\w.,=+-]/g, "?");
  return safe.length > DIAGNOSTIC_FIELD_MAX ? `${safe.slice(0, DIAGNOSTIC_FIELD_MAX)}...` : safe;
}

function boundedOrNull(value) {
  return value === undefined || value === null ? null : boundedDiagnostic(value);
}

function verdict(fields) {
  // Every payload-derived field is bounded HERE, so `--json` consumers get the same guarantee the
  // human summary line does: a hostile or oversized payload value cannot ride out of this module.
  const value = {
    ok: fields.reason === READY_REASONS.ok,
    reason: fields.reason,
    httpStatus: fields.httpStatus ?? null,
    schemaVersion: boundedOrNull(fields.schemaVersion),
    status: boundedOrNull(fields.status),
    databaseKind: boundedOrNull(fields.databaseKind),
    legacy: fields.legacy === true,
    detail: boundedOrNull(fields.detail)
  };
  return { ...value, summary: formatVerdict(value) };
}

/** One bounded line, safe to paste into a deploy log, a CI annotation, or an alert body. */
export function formatVerdict(value) {
  const parts = [
    value.ok ? "ready: ok" : `not-ready: reason=${value.reason}`,
    `http=${value.httpStatus === null ? "<none>" : value.httpStatus}`,
    `schema=${value.schemaVersion === null ? (value.legacy ? "<unversioned>" : "<unread>") : boundedDiagnostic(value.schemaVersion)}`,
    `status=${value.status === null ? "<unread>" : boundedDiagnostic(value.status)}`,
    `database=${value.databaseKind === null ? "<unread>" : boundedDiagnostic(value.databaseKind)}`
  ];
  if (value.legacy) parts.push("legacy=yes");
  if (value.detail) parts.push(`detail=${boundedDiagnostic(value.detail)}`);
  return parts.join(" ");
}

function readDatabaseKind(payload) {
  const checks = payload.checks;
  if (!checks || typeof checks !== "object" || Array.isArray(checks)) return undefined;
  const database = checks.database;
  if (!database || typeof database !== "object" || Array.isArray(database)) return undefined;
  return database.kind;
}

/**
 * Pure contract evaluation: no I/O, no clock, no environment. Everything else in this file is a
 * transport around this function.
 *
 * @param {{ httpStatus?: unknown, body?: unknown, allowLegacyUnversioned?: boolean }} input
 */
export function evaluateReadyPayload(input = {}) {
  const { body, allowLegacyUnversioned = LEGACY_UNVERSIONED_COMPAT.enabled } = input;
  const raw = input.httpStatus;
  const parsedStatus =
    typeof raw === "number" ? raw : typeof raw === "string" ? Number.parseInt(raw, 10) : Number.NaN;
  const httpStatus = Number.isInteger(parsedStatus) && parsedStatus > 0 ? parsedStatus : null;

  if (httpStatus === null) {
    return verdict({ reason: READY_REASONS.unreachable, detail: "no-http-status" });
  }

  const text = typeof body === "string" ? body : "";
  if (text.trim() === "") {
    return verdict({ reason: READY_REASONS.emptyBody, httpStatus, detail: `bytes=${text.length}` });
  }

  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    // Length only. The body is exactly the thing that must never reach a log here.
    return verdict({ reason: READY_REASONS.malformedJson, httpStatus, detail: `bytes=${text.length}` });
  }

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return verdict({ reason: READY_REASONS.notAnObject, httpStatus, detail: `bytes=${text.length}` });
  }

  // Schema first: an unrecognized schema means every field below is unread by definition, so the
  // verdict reports the tag and nothing else rather than guessing at fields it cannot trust.
  const declared = payload.schemaVersion;
  const legacy = declared === undefined || declared === null;
  if (legacy) {
    if (!allowLegacyUnversioned) {
      return verdict({ reason: READY_REASONS.legacySchemaRejected, httpStatus, legacy: true });
    }
  } else if (typeof declared !== "string" || !SUPPORTED_SCHEMA_VERSIONS.includes(declared)) {
    return verdict({
      reason: READY_REASONS.unsupportedSchema,
      httpStatus,
      schemaVersion: typeof declared === "string" ? declared : boundedDiagnostic(declared),
      detail: `supported=${SUPPORTED_SCHEMA_VERSIONS.join(",")}`
    });
  }

  const schemaVersion = legacy ? null : declared;
  const status = typeof payload.status === "string" ? payload.status : boundedDiagnostic(payload.status);
  const rawKind = readDatabaseKind(payload);
  const databaseKind = typeof rawKind === "string" ? rawKind : boundedDiagnostic(rawKind);
  const common = { httpStatus, schemaVersion, status, databaseKind, legacy };

  if (httpStatus !== REQUIRED_HTTP_STATUS) {
    return verdict({ ...common, reason: READY_REASONS.httpStatus, detail: `required=${REQUIRED_HTTP_STATUS}` });
  }
  if (payload.status !== REQUIRED_STATUS) {
    return verdict({ ...common, reason: READY_REASONS.statusNotReady, detail: `required=${REQUIRED_STATUS}` });
  }
  if (rawKind !== REQUIRED_DATABASE_KIND) {
    return verdict({ ...common, reason: READY_REASONS.databaseNotOk, detail: `required=${REQUIRED_DATABASE_KIND}` });
  }
  return verdict({ ...common, reason: READY_REASONS.ok });
}

/** Default bound on a single readiness probe. Callers that gate a loop should pass their own. */
export const DEFAULT_PROBE_TIMEOUT_MS = 10_000;

/**
 * Fetch a readiness URL under a hard timeout and evaluate it. Network faults are classified into
 * `timeout` vs `unreachable`; the error text itself is never surfaced (it can embed the URL and
 * any credentials a caller put in it) — only the bounded error name/code.
 */
export async function probeReady(options = {}) {
  const {
    url,
    timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
    allowLegacyUnversioned,
    fetchImpl = globalThis.fetch
  } = options;
  if (typeof url !== "string" || url === "") throw new TypeError("probeReady requires a url");
  if (typeof fetchImpl !== "function") throw new TypeError("probeReady requires a fetch implementation");

  try {
    const response = await fetchImpl(url, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "follow",
      headers: { accept: "application/json" }
    });
    const text = await response.text();
    return evaluateReadyPayload({ httpStatus: response.status, body: text, allowLegacyUnversioned });
  } catch (error) {
    const name = typeof error?.name === "string" ? error.name : "";
    const code = typeof error?.cause?.code === "string" ? error.cause.code : typeof error?.code === "string" ? error.code : "";
    const timedOut =
      name === "TimeoutError" ||
      name === "AbortError" ||
      code === "UND_ERR_CONNECT_TIMEOUT" ||
      code === "UND_ERR_HEADERS_TIMEOUT" ||
      code === "UND_ERR_BODY_TIMEOUT" ||
      code === "ETIMEDOUT";
    return verdict({
      reason: timedOut ? READY_REASONS.timeout : READY_REASONS.unreachable,
      detail: code || name || "unknown-error"
    });
  }
}

const USAGE = `usage:
  ready-parse.mjs --url <readiness-url> [--timeout-ms N] [--allow-legacy|--no-allow-legacy] [--json]
  ready-parse.mjs --http-status N (--stdin | --body-file <path> | --body-base64 <b64>) [--allow-legacy|--no-allow-legacy] [--json]

exit codes: 0 ready, 1 not ready, 2 usage error.
The verdict line is printed on stdout; the payload itself is never printed.`;

export function parseCliArgs(argv) {
  const options = { json: false, allowLegacyUnversioned: LEGACY_UNVERSIONED_COMPAT.enabled };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${arg} requires a value`);
      index += 1;
      return value;
    };
    switch (arg) {
      case "--url":
        options.url = next();
        break;
      case "--timeout-ms":
        options.timeoutMs = Number.parseInt(next(), 10);
        if (!Number.isInteger(options.timeoutMs) || options.timeoutMs <= 0) {
          throw new Error("--timeout-ms requires a positive integer");
        }
        break;
      case "--http-status":
        options.httpStatus = next();
        break;
      case "--body-file":
        options.bodyFile = next();
        break;
      case "--body-base64":
        options.bodyBase64 = next();
        break;
      case "--stdin":
        options.stdin = true;
        break;
      case "--allow-legacy":
        options.allowLegacyUnversioned = true;
        break;
      case "--no-allow-legacy":
        options.allowLegacyUnversioned = false;
        break;
      case "--json":
        options.json = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (options.help) return options;
  const bodySources = [options.stdin === true, options.bodyFile !== undefined, options.bodyBase64 !== undefined].filter(
    Boolean
  ).length;
  if (options.url === undefined && options.httpStatus === undefined) {
    throw new Error("either --url or --http-status with a body source is required");
  }
  if (options.url !== undefined && (options.httpStatus !== undefined || bodySources > 0)) {
    throw new Error("--url cannot be combined with --http-status/--stdin/--body-file/--body-base64");
  }
  if (options.url === undefined && bodySources !== 1) {
    throw new Error("--http-status requires exactly one of --stdin, --body-file, --body-base64");
  }
  return options;
}

function readStdin() {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

export async function runCli(argv, { stdout = console.log, stderr = console.error, readInput = readStdin } = {}) {
  let options;
  try {
    options = parseCliArgs(argv);
  } catch (error) {
    stderr(error instanceof Error ? error.message : String(error));
    stderr(USAGE);
    return 2;
  }
  if (options.help) {
    stdout(USAGE);
    return 2;
  }

  let result;
  if (options.url !== undefined) {
    result = await probeReady({
      url: options.url,
      timeoutMs: options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
      allowLegacyUnversioned: options.allowLegacyUnversioned
    });
  } else {
    let body = "";
    try {
      if (options.stdin) body = readInput();
      else if (options.bodyFile !== undefined) body = readFileSync(options.bodyFile, "utf8");
      else body = Buffer.from(options.bodyBase64 ?? "", "base64").toString("utf8");
    } catch {
      // A body source that cannot be read is an empty body, not a crash: the caller still needs a
      // verdict line and a non-zero exit, not a stack trace with a path in it.
      body = "";
    }
    result = evaluateReadyPayload({
      httpStatus: options.httpStatus,
      body,
      allowLegacyUnversioned: options.allowLegacyUnversioned
    });
  }

  stdout(options.json ? JSON.stringify(result) : result.summary);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
