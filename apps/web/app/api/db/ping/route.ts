import { NextResponse } from "next/server";
import { pingDb } from "@/lib/db";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const result = await pingDb();
    if (result.kind === "error") {
      // This endpoint is public. Keep database identity and driver details in server logs;
      // callers only need a stable availability signal.
      logServerError("[api/db/ping] database probe failed", result.message);
      return NextResponse.json(
        { kind: "error", message: "database probe failed", latencyMs: result.latencyMs },
        { status: 503 }
      );
    }
    if (result.kind === "demo") {
      return NextResponse.json({ kind: "demo" });
    }
    return NextResponse.json({ kind: "ok", latencyMs: result.latencyMs });
  } catch (error) {
    logServerError("[api/db/ping] database client unavailable", error);
    return NextResponse.json({ kind: "error", message: "database probe failed", latencyMs: 0 }, { status: 503 });
  }
}
