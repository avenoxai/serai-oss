import { NextResponse } from "next/server";
import {
  ownerApiErrorResponse,
  ownerApiKeyRecordFromRow,
  publicOwnerApiKey,
  revokeDemoOwnerApiKey
} from "@/lib/owner-api-key-auth";
import { getDbClient } from "@/lib/db";
import { getVerifiedUserId } from "@/lib/request-context";
import { isUuid } from "@/lib/scope-refs";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";

type BackendError = {
  code?: string | null;
  message?: string;
};

function backendErrorResponse(label: string, error: BackendError, clientMessage: string) {
  logServerError(label, error);
  return NextResponse.json({ error: clientMessage }, { status: 400 });
}

export async function DELETE(_request: Request, context: { params: Promise<{ keyId: string }> }) {
  try {
    const { keyId } = await context.params;
    const db = await getDbClient();
    if (db.kind === "demo") {
      return NextResponse.json({ data: { source: "demo", key: revokeDemoOwnerApiKey(keyId) } });
    }

    const ownerId = await getVerifiedUserId(db.client);
    if (!ownerId) return NextResponse.json({ error: "Authentication required." }, { status: 401 });

    // owner_api_keys.id is a uuid column: a non-uuid id cannot match a key, and the update would fail
    // with a type error that surfaces as the generic backend 400.
    if (!isUuid(keyId)) return NextResponse.json({ error: "Owner API key not found." }, { status: 404 });

    const result = await db.client
      .from("owner_api_keys")
      .update({ revoked_at: new Date().toISOString() })
      .eq("id", keyId)
      .eq("owner_id", ownerId)
      .is("revoked_at", null)
      .select("id, owner_id, label, key_hash, key_preview, created_at, last_used_at, expires_at, revoked_at")
      .maybeSingle();
    if (result.error) {
      return backendErrorResponse("Profile API key revoke failed", result.error, "Could not revoke owner API key.");
    }
    if (!result.data) return NextResponse.json({ error: "Owner API key not found." }, { status: 404 });

    return NextResponse.json({
      data: {
        source: "supabase",
        key: publicOwnerApiKey(ownerApiKeyRecordFromRow(result.data as Parameters<typeof ownerApiKeyRecordFromRow>[0]))
      }
    });
  } catch (error) {
    return ownerApiErrorResponse(error);
  }
}
