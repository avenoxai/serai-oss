import { NextResponse } from "next/server";
import { readBoundedJsonBody } from "@/lib/http-bounds";

export const dynamic = "force-dynamic";

const ALLOWED_KINDS = new Set(["web-vital", "route-loading", "hydration-commit", "route-data-ready", "route-settled", "response-budget"]);
const MAX_BODY_BYTES = 16 * 1024;

export async function POST(request: Request) {
  const parsed = await readBoundedJsonBody(request, { maxBytes: MAX_BODY_BYTES });
  if (parsed.error) return parsed.error;
  const payload = parsed.body;

  if (!payload || typeof payload !== "object") {
    return NextResponse.json({ error: "invalid_payload" }, { status: 400 });
  }

  const kind = "kind" in payload ? payload.kind : undefined;
  const name = "name" in payload ? payload.name : undefined;
  if (typeof kind !== "string" || !ALLOWED_KINDS.has(kind) || typeof name !== "string" || name.length === 0) {
    return NextResponse.json({ error: "invalid_metric" }, { status: 400 });
  }

  // Intentionally no durable persistence yet. Production can enable this endpoint
  // and collect route marks/response budgets without changing the client bundle.
  return new Response(null, { status: 204 });
}
