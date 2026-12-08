import { NextResponse } from "next/server";
import { pingDb, normalizeDbProbeError, resolveDbProbeTimeoutMs, type DbPingResult } from "@/lib/db";
import { formatServerTiming, timeAsync } from "@/lib/performance/server-timing";
import { logServerError } from "@/lib/server-log";
import { resolveRuntimeStoreProbe, type RuntimeStoreProbe } from "@/lib/runtime-store-probe";

export const dynamic = "force-dynamic";

// The probe result carries `url` (the Supabase project endpoint) and `workspaceCount` (live tenant
// cardinality, pollable over time to watch the business grow). /api/ready is UNAUTHENTICATED, so
// neither may reach the caller — /api/db/ping already strips both and pins that in
// api-db-ping-security.test.ts. This is the mirror of that projection: readiness callers need only
// a stable availability signal plus latency, never database identity or tenant aggregates.
type PublicDatabaseCheck =
  | { kind: "demo"; reason: "no-supabase-env" | "explicit-demo" }
  | { kind: "ok"; latencyMs: number }
  | { kind: "error"; message: string; latencyMs: number };

/**
 * The runtime store every dashboard route reads through.
 *
 * Readiness previously probed the database alone, which cannot see this: `detectDataSource` calls
 * demo mode "ready" on a missing Supabase env, while `createRuntimeStore` REFUSES to build an
 * in-memory store under NODE_ENV=production. Those two disagree, so a container with demo selected
 * and no SERAI_STORE_PATH answered /api/ready 200 while every /api/dashboards/* route threw. The
 * probe reuses the same planRuntimeStore the real constructor calls, so this reports the backend
 * that will actually be built rather than a second, re-derived opinion of it.
 */
type PublicRuntimeStoreCheck =
  | { kind: "ok" }
  | { kind: "error"; message: "runtime store unavailable" };

// Same rule as the database projection above: /api/ready is UNAUTHENTICATED. Which backend a
// deployment runs on and the refusal text (it names environment variables) are deployment
// internals, so the caller gets the verdict alone and the detail goes to the server log.
function toPublicRuntimeStoreCheck(result: RuntimeStoreProbe): PublicRuntimeStoreCheck {
  return result.kind === "ok" ? { kind: "ok" } : { kind: "error", message: "runtime store unavailable" };
}

function toPublicDatabaseCheck(result: DbPingResult): PublicDatabaseCheck {
  if (result.kind === "demo") return { kind: "demo", reason: result.reason };
  if (result.kind === "ok") return { kind: "ok", latencyMs: result.latencyMs };
  return { kind: "error", message: result.message, latencyMs: result.latencyMs };
}

// Process start. Module scope, so it is the container's boot instant.
const BOOTED_AT = Date.now();

// How long a failing probe is still attributable to startup rather than to a sustained fault.
// Sized from the measured post-deploy window on 2026-07-27: the schedule ticker's boot
// hydration held the database busy from roughly t+30s to t+142s, so /api/ready truthfully
// returned 503 across several consecutive probes on a healthy deployment. 99dd615b removed that
// cost from the common boot (hydration is now two-phase), but a boot that genuinely finds due
// schedules still pays a full refresh, so the window is real and this is sized to cover it.
const STARTUP_GRACE_MS = 180_000;

/**
 * Readiness envelope schema tag. Consumers (scripts/deploy.sh, .github/workflows/ready-probe.yml,
 * scripts/ready-parse.mjs) must refuse to interpret a payload whose schema they do not know rather
 * than silently read a field that moved — the failure mode this tag exists to make impossible is a
 * monitor that reads a path which no longer exists and reports a healthy hub as broken (or, worse,
 * a broken hub as healthy). The literal is duplicated in scripts/ready-parse.mjs deliberately: the
 * route must not import repo tooling into the Next bundle. api-ready-contract.test.ts asserts the
 * two are the same string, so the duplication cannot drift.
 *
 * Additive by construction — every existing field keeps its name, type, and meaning, so a consumer
 * that has not been taught about `schemaVersion` yet is unaffected.
 */
const READY_SCHEMA_VERSION = "serai.ready.v1";

type ReadinessBody = {
  schemaVersion: typeof READY_SCHEMA_VERSION;
  status: "ready" | "not_ready";
  /**
   * Process age bucket, NOT a softer status: "starting" for the first STARTUP_GRACE_MS of the
   * process, "live" after. It lets an alert tell a container that has not finished warming from
   * one that is broken, without weakening the readiness contract — a not_ready is still
   * status:"not_ready" and still HTTP 503 in either phase. Reported independently of the probe
   * result, so a ready container inside the window still reports "starting".
   */
  phase: "starting" | "live";
  checkedAt: string;
  checks: {
    database: PublicDatabaseCheck;
    /**
     * Additive: the route stamps schemaVersion serai.ready.v1, and a consumer that has not been
     * taught this key still reads the one it knows. No existing field changed name, type, or
     * meaning, so scripts/ready-parse.mjs is unaffected by its presence.
     */
    runtimeStore: PublicRuntimeStoreCheck;
  };
};

// Detect raw backend/SQL text (table/column/constraint/SQLSTATE/RLS). Mirrors the predicate in
// dashboards/_lib/envelope.ts; kept local because that helper is not exported. Benign transport
// errors (ECONNREFUSED, timeouts) do not match and stay surfaced as-is.
function looksLikeBackendError(message: string): boolean {
  return (
    /\b(postgrest|sqlstate|permission denied|row-level security|relation|table|function|schema|column)\b/i.test(message) ||
    /\bpublic\.[a-z_]+\b/i.test(message) ||
    /\b42P01\b|\b42501\b|\b42703\b/.test(message)
  );
}

// Readiness, NOT liveness. Unlike /api/health (cheap, env-presence, always 200),
// this performs a bounded real dependency probe and returns HTTP 503 when a
// required dependency is unreachable — so deploy smoke / monitoring can tell a
// genuinely serving container from one that is merely answering.
//
// There are TWO such dependencies, and a database probe alone is not one of them. Every dashboard
// route reads through the runtime store, and its constructor refuses an in-memory store under
// NODE_ENV=production — a refusal a database probe cannot observe, because a demo data source is by
// definition reachable. So readiness also plans the store (see resolveRuntimeStoreProbe).
export async function GET() {
  // Held as the FULL probe result so the error-normalization below and the server-side logs keep
  // database identity; only the response body is projected through toPublicDatabaseCheck.
  let database: DbPingResult;
  let databaseDurationMs = 0;
  try {
    const result = await timeAsync("db", () => pingDb({ timeoutMs: resolveDbProbeTimeoutMs() }));
    database = result.value;
    databaseDurationMs = result.durationMs;
  } catch {
    // pingDb calls getDbClient(), which THROWS (not returns kind:"error") on the split-brain
    // misconfig (demo data source while service-role env is present). Honor the documented 503
    // not_ready contract instead of rejecting into a generic 500; don't echo the raw config message.
    database = { kind: "error", url: "", message: "database client unavailable", latencyMs: 0 };
  }

  // /api/ready is UNAUTHENTICATED. Never echo raw backend text (table/column/SQLSTATE/RLS) from the
  // ordinary query-error path to the caller; log the detail server-side and return a static message.
  if (database.kind === "error") {
    const message = normalizeDbProbeError(database.message);
    if (looksLikeBackendError(message)) {
      logServerError("[api/ready] database probe error", message);
      database = { kind: "error", url: database.url, message: "database probe failed", latencyMs: database.latencyMs };
    } else if (message !== database.message) {
      database = { ...database, message };
    }
  }

  // The store probe is synchronous and at most asks the file system about one configured path, so
  // it needs no timer of its own — but a plan failure is
  // exactly the fault this route exists to catch, so it reaches the server log with the same
  // treatment the database probe gets rather than being silently folded into the status.
  const runtimeStore = resolveRuntimeStoreProbe();
  if (runtimeStore.kind === "error") {
    logServerError("[api/ready] runtime store probe error", runtimeStore.message);
  }

  // BOTH dependencies gate readiness. A container that cannot build the store its dashboards read
  // through serves 500 on every dashboard route, so calling it ready tells the deploy gate, the
  // scheduled monitor, and the container healthcheck that a fully broken hub is serving.
  const ready = database.kind !== "error" && runtimeStore.kind !== "error";

  const body: ReadinessBody = {
    schemaVersion: READY_SCHEMA_VERSION,
    status: ready ? "ready" : "not_ready",
    phase: Date.now() - BOOTED_AT < STARTUP_GRACE_MS ? "starting" : "live",
    checkedAt: new Date().toISOString(),
    checks: { database: toPublicDatabaseCheck(database), runtimeStore: toPublicRuntimeStoreCheck(runtimeStore) }
  };

  return NextResponse.json(body, {
    status: ready ? 200 : 503,
    headers: {
      "Server-Timing": formatServerTiming([
        { name: "db", durationMs: databaseDurationMs, description: "database readiness probe" }
      ])
    }
  });
}
