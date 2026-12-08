import { NextResponse } from "next/server";
import { WebAuthError } from "@/lib/actor-auth";
import {
  assertTemplateInstallOwner,
  installPublishedTemplateWithCredentials,
  TemplateInstallRequestError
} from "@/lib/dao/template-install";
import { TemplateNotFoundError } from "@/lib/dao/templates";
import { readBoundedJsonBody } from "@/lib/http-bounds";
import { scopeFromRequest } from "@/lib/request-scope";
import { withWebWrite } from "@/lib/web-effect";
import { resolveWorkspaceProjectMutationScope } from "@/lib/workspace-api-services";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";

function knownInstallError(error: unknown): NextResponse | undefined {
  if (error instanceof TemplateNotFoundError) {
    return NextResponse.json({ error: "Template not found." }, { status: 404 });
  }
  if (error instanceof TemplateInstallRequestError || error instanceof WebAuthError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  return undefined;
}

export async function POST(
  request: Request,
  context: { params: Promise<{ slug: string }> }
) {
  const parsed = await readBoundedJsonBody(request, { maxBytes: 64 * 1024 });
  if (parsed.error) return parsed.error;
  const body = (parsed.body && typeof parsed.body === "object" && !Array.isArray(parsed.body))
    ? parsed.body as { workspaceId?: string; projectId?: string; credentials?: unknown }
    : {};
  const mutationScope = resolveWorkspaceProjectMutationScope(body, scopeFromRequest(request));
  if (mutationScope.kind === "error") {
    return NextResponse.json({ error: mutationScope.error }, { status: mutationScope.status });
  }

  try {
    const { slug } = await context.params;
    const data = await withWebWrite(mutationScope, {}, (ctx) => {
      const actorId = assertTemplateInstallOwner(ctx.auth);
      return installPublishedTemplateWithCredentials(ctx.store, {
        scope: ctx.scope,
        actorId,
        slug,
        credentials: body.credentials
      });
    });
    return NextResponse.json(
      { data },
      { status: data.failedStep ? 422 : data.alreadyInstalled ? 200 : 201 }
    );
  } catch (error) {
    const known = knownInstallError(error);
    if (known) return known;
    logServerError("[templates.slug.install.POST] failed", error);
    return NextResponse.json({ error: "Could not install template." }, { status: 500 });
  }
}
