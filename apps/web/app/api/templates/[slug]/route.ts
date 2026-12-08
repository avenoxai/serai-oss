import { NextResponse } from "next/server";
import { WebAuthError } from "@/lib/actor-auth";
import { getTemplateForWeb, TemplateNotFoundError } from "@/lib/dao/templates";
import { scopeFromRequest } from "@/lib/request-scope";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ slug: string }> }
) {
  try {
    const { slug } = await context.params;
    const data = await getTemplateForWeb({ ...scopeFromRequest(request), slug });
    return NextResponse.json({ data });
  } catch (error) {
    if (error instanceof TemplateNotFoundError) {
      return NextResponse.json({ error: "Template not found." }, { status: 404 });
    }
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    logServerError("[templates.slug.GET] failed", error);
    return NextResponse.json({ error: "Could not load template." }, { status: 500 });
  }
}
