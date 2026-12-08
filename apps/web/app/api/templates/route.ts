import { NextResponse } from "next/server";
import { WebAuthError } from "@/lib/actor-auth";
import { listTemplatesForWeb } from "@/lib/dao/templates";
import { scopeFromRequest } from "@/lib/request-scope";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const data = await listTemplatesForWeb(scopeFromRequest(request));
    return NextResponse.json({ data });
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    logServerError("[templates.GET] failed", error);
    return NextResponse.json({ error: "Could not load templates." }, { status: 500 });
  }
}
