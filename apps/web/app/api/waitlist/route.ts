import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { isHubHost } from "@/lib/host-route";
import { readBoundedJsonBody } from "@/lib/http-bounds";
import { evaluateWaitlistSubmission, waitlistRateLimitKey } from "@/lib/waitlist";
import { logServerError } from "@/lib/server-log";

// Public, UNAUTHENTICATED waitlist capture — the only such write endpoint in the app, and the
// reason lib/waitlist.ts carries its own honeypot + rate limiter. Everything governed still
// goes through authorizeWebViewer; this route deliberately touches exactly one table and
// never reads tenant data.
//
// Durability contract: Serai's own table is the system of record and Resend is a best-effort
// mirror. A signup is reported successful only after Postgres accepts it; otherwise a Resend-only
// contact would contradict the system-of-record contract and leave no durable reconciliation row.

export const dynamic = "force-dynamic";

const WAITLIST_BODY_MAX_BYTES = 4 * 1024;
const RESEND_TIMEOUT_MS = 4_000;

function serviceRoleClient(): SupabaseClient | undefined {
  const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceRoleKey) return undefined;
  return createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
}

type StoreOutcome = { stored: boolean; alreadyPresent: boolean };

// Bounded retry for the durable insert. A statement timeout or a dropped pooler connection is a
// property of the attempt, not of the address, so retrying it recovers a signup that would
// otherwise be lost. Anything else (a missing table, a constraint the row genuinely violates,
// a rejected key) is a property of the request: retrying it only burns the visitor's time.
//
// The contract this must not break (8604e023): `{stored:false}` never lies. Exhausting the
// budget still fails closed with a 503 the visitor can act on — it never reports success.
const STORE_MAX_ATTEMPTS = 3;
const STORE_RETRY_BACKOFF_MS: readonly number[] = [100, 250];

// Transient Postgres classes. 57014 = query_canceled (statement timeout); 57P01/57P02/57P03 =
// admin shutdown / crash shutdown / cannot connect now; 08* = connection exception; 40001/40P01 =
// serialization failure / deadlock. supabase-js also surfaces transport faults with no SQLSTATE
// at all, which are transient by construction.
const TRANSIENT_INSERT_CODES = new Set([
  "57014", "57P01", "57P02", "57P03",
  "08000", "08003", "08006", "08001", "08004", "08007", "08P01",
  "40001", "40P01",
  "53300",
  "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"
]);

function isTransientInsertError(
  error: { code?: string | null } | null | undefined,
  status?: number
): boolean {
  const code = error?.code;
  if (code === undefined || code === null || code === "") {
    // postgrest-js reports `{ message }` with no SQLSTATE for ANY non-JSON error body, so a
    // gateway or WAF page is indistinguishable from a dropped connection by the error alone.
    // Fall back to the HTTP status: a transport failure has none (or 0), an upstream fault is
    // 5xx, and a 4xx page is a decision about this request that retrying cannot change.
    if (status === undefined || status === 0) return true;
    return status >= 500;
  }
  return TRANSIENT_INSERT_CODES.has(code);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function storeSignup(email: string, source: string): Promise<StoreOutcome> {
  const client = serviceRoleClient();
  if (!client) return { stored: false, alreadyPresent: false };

  for (let attempt = 1; attempt <= STORE_MAX_ATTEMPTS; attempt += 1) {
    const { error, status } = await client.from("waitlist_signups").insert({ email, source });
    if (!error) return { stored: true, alreadyPresent: false };

    // 23505 = unique_violation: they already signed up. That is a success from the visitor's
    // point of view, and must not look like an error to them. Never retried: the second attempt
    // would collide identically.
    if (error.code === "23505") return { stored: true, alreadyPresent: true };

    const retryable = isTransientInsertError(error, status) && attempt < STORE_MAX_ATTEMPTS;
    logServerError("[waitlist] durable insert failed", error, { status, attempt, retrying: retryable });
    if (!retryable) return { stored: false, alreadyPresent: false };
    await sleep(STORE_RETRY_BACKOFF_MS[attempt - 1] ?? STORE_RETRY_BACKOFF_MS.at(-1) ?? 0);
  }

  // Budget exhausted on transient errors: still fail closed.
  return { stored: false, alreadyPresent: false };
}

/**
 * Mirror into the Resend audience. Never throws: a Resend failure must not fail the request
 * once the address is safely in Postgres. Returns the contact id when it lands.
 */
async function syncToResend(email: string): Promise<string | undefined> {
  const apiKey = process.env.RESEND_API_KEY;
  const audienceId = process.env.RESEND_AUDIENCE_ID;
  if (!apiKey || !audienceId) return undefined;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RESEND_TIMEOUT_MS);
  try {
    const response = await fetch(`https://api.resend.com/audiences/${audienceId}/contacts`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ email, unsubscribed: false }),
      signal: controller.signal
    });
    if (!response.ok) {
      console.error("[waitlist] resend sync failed", { status: response.status });
      return undefined;
    }
    const payload = (await response.json().catch(() => ({}))) as { id?: unknown };
    return typeof payload.id === "string" ? payload.id : undefined;
  } catch (error) {
    logServerError("[waitlist] resend sync threw", error);
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function markSynced(email: string, contactId: string): Promise<void> {
  const client = serviceRoleClient();
  if (!client) return;
  const { error } = await client
    .from("waitlist_signups")
    .update({ resend_contact_id: contactId, resend_synced_at: new Date().toISOString() })
    .eq("email", email);
  if (error) {
    logServerError("[waitlist] sync stamp failed", error);
  }
}

export async function POST(request: Request) {
  const parsed = await readBoundedJsonBody(request, { maxBytes: WAITLIST_BODY_MAX_BYTES });
  if (parsed.error) return parsed.error;

  const verdict = evaluateWaitlistSubmission(parsed.body, {
    rateLimitKey: waitlistRateLimitKey(request.headers)
  });

  if (verdict.action === "silent-drop") {
    // Answer exactly as if it succeeded — see lib/waitlist.ts.
    return NextResponse.json({ data: { status: "ok" } }, { status: 200 });
  }
  if (verdict.action === "reject") {
    return NextResponse.json({ error: verdict.error }, { status: verdict.status });
  }

  const source = isHubHost(request.headers.get("host")) ? "hub" : "apex";
  const outcome = await storeSignup(verdict.email, source);

  if (!outcome.stored) {
    return NextResponse.json(
      { error: "We couldn't save your email just now. Try again in a moment." },
      { status: 503 }
    );
  }

  const contactId = await syncToResend(verdict.email);
  if (contactId) {
    await markSynced(verdict.email, contactId);
  }

  return NextResponse.json(
    { data: { status: outcome.alreadyPresent ? "already-subscribed" : "subscribed" } },
    { status: 200 }
  );
}
