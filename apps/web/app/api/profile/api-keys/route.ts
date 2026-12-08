import {
  generateOwnerApiKey,
  hashOwnerApiKey,
  isoInstantToEpochMs,
  previewOwnerApiKey
} from "@serai/core";
import { NextResponse } from "next/server";
import { readBoundedJsonBody, requireJsonObjectBody } from "@/lib/http-bounds";
import {
  assertOwnerKeyIssuanceOpen,
  createDemoOwnerApiKey,
  listDemoOwnerApiKeys,
  OwnerApiKeyAuthError,
  ownerApiErrorResponse,
  ownerApiKeyRecordFromRow,
  publicOwnerApiKey
} from "@/lib/owner-api-key-auth";
import { getDbClient } from "@/lib/db";
import { boundedIntegerParam } from "@/lib/http-bounds";
import { getVerifiedUserId } from "@/lib/request-context";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";

type BackendError = {
  code?: string | null;
  message?: string;
};

function backendErrorResponse(
  label: string,
  error: BackendError,
  clientMessage: string,
  options: { status?: number; duplicateMessage?: string } = {}
) {
  logServerError(label, error);
  if (error.code === "23505" && options.duplicateMessage) {
    return NextResponse.json({ error: options.duplicateMessage }, { status: 409 });
  }
  return NextResponse.json({ error: clientMessage }, { status: options.status ?? 400 });
}

// Same rule as the owner bind route and the canonical bindAgentToSeat path: an expiry is a strict,
// zoned, calendar-possible ISO-8601 instant or it is absent (undefined / null). The empty string is
// not "no expiry", and Date.parse is not a validator: it reads phrases, zone-less values as host
// local time, and relocates impossible dates.
function normalizedExpiresAt(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const epochMs = isoInstantToEpochMs(value);
  if (epochMs === null) {
    // The typed refusal: ownerApiErrorResponse answers any other thrown value with fixed text.
    throw new OwnerApiKeyAuthError(400, "expiresAt must be an ISO-8601 timestamp with a zone.");
  }
  return new Date(epochMs).toISOString();
}

// Next's generated route types require the strict `(request: Request)` shape —
// an optional param fails the .next/types ParamCheck during typecheck. Tests
// that exercise this handler directly pass a real Request, same as production.
export async function GET(request: Request) {
  const limit = boundedIntegerParam(new URL(request.url).searchParams.get("limit"), {
    defaultValue: 200,
    min: 1,
    max: 1000
  });
  const db = await getDbClient();
  if (db.kind === "demo") {
    return NextResponse.json({ data: { source: "demo", keys: listDemoOwnerApiKeys().slice(0, limit) } });
  }

  const ownerId = await getVerifiedUserId(db.client);
  if (!ownerId) return NextResponse.json({ error: "Authentication required." }, { status: 401 });

  const result = await db.client
    .from("owner_api_keys")
    .select("id, owner_id, label, key_hash, key_preview, created_at, last_used_at, expires_at, revoked_at")
    .eq("owner_id", ownerId)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (result.error) {
    return backendErrorResponse("Profile API key list failed", result.error, "Could not list owner API keys.");
  }

  const keys = ((result.data ?? []) as Parameters<typeof ownerApiKeyRecordFromRow>[0][]).map((row) =>
    publicOwnerApiKey(ownerApiKeyRecordFromRow(row))
  );
  return NextResponse.json({ data: { source: "supabase", keys } });
}

export async function POST(request: Request) {
  try {
    const parsed = requireJsonObjectBody(await readBoundedJsonBody(request, { maxBytes: 64 * 1024 }));
    if (parsed.error) return parsed.error;
    const body = parsed.body as { label?: string; expiresAt?: unknown };
    const label = typeof body.label === "string" ? body.label.trim() : "";
    if (!label) return NextResponse.json({ error: "Owner API key label is required." }, { status: 400 });
    const expiresAt = normalizedExpiresAt(body.expiresAt);

    const db = await getDbClient();
    if (db.kind === "demo") {
      const created = createDemoOwnerApiKey({ label, expiresAt });
      return NextResponse.json({ data: { source: "demo", key: created.key, rawKey: created.rawKey } }, { status: 201 });
    }

    const ownerId = await getVerifiedUserId(db.client);
    if (!ownerId) return NextResponse.json({ error: "Authentication required." }, { status: 401 });

    // Pre-launch gate: minting a credential is provisioning, so it closes with the product. This
    // route authorizes with getVerifiedUserId rather than authorizeWebViewer, so it does not
    // inherit the wall's gate and has to state it. GET/DELETE deliberately stay open — a launch
    // flag must never leave a live key unlistable or unrevokable.
    await assertOwnerKeyIssuanceOpen(db.client);

    const rawKey = generateOwnerApiKey();
    const insert = await db.client
      .from("owner_api_keys")
      .insert({
        owner_id: ownerId,
        label,
        key_hash: hashOwnerApiKey(rawKey),
        key_preview: previewOwnerApiKey(rawKey),
        expires_at: expiresAt ?? null
      })
      .select("id, owner_id, label, key_hash, key_preview, created_at, last_used_at, expires_at, revoked_at")
      .single();
    if (insert.error) {
      return backendErrorResponse("Profile API key create failed", insert.error, "Could not create owner API key.", {
        duplicateMessage: "Owner API key already exists."
      });
    }

    return NextResponse.json(
      {
        data: {
          source: "supabase",
          key: publicOwnerApiKey(ownerApiKeyRecordFromRow(insert.data as Parameters<typeof ownerApiKeyRecordFromRow>[0])),
          rawKey
        }
      },
      { status: 201 }
    );
  } catch (error) {
    return ownerApiErrorResponse(error);
  }
}
