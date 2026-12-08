import { NextResponse } from "next/server";
import { authorizeWebViewer, WebAuthError } from "@/lib/actor-auth";
import type { DbClient } from "@/lib/db";
import {
  assertTemplateInstallOwner,
  installPublishedTemplateWithCredentials,
  TemplateInstallRequestError
} from "@/lib/dao/template-install";
import { TemplateNotFoundError } from "@/lib/dao/templates";
import {
  OwnerApiKeyAuthError,
  ownerApiErrorResponse,
  readOwnerApiJsonBody,
  recordOwnerApiKeyReceipt,
  requireOwnerApiKey,
  resolveOwnerApiScope
} from "@/lib/owner-api-key-auth";
import { flushRuntimeStore, loadRuntimeStore } from "@/lib/runtime-store";
import { resolveWorkspaceProjectMutationScope } from "@/lib/workspace-api-services";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    const auth = await requireOwnerApiKey(request);
    const parsed = await readOwnerApiJsonBody(request);
    if (parsed.error) return parsed.error;
    const body = (parsed.body && typeof parsed.body === "object" && !Array.isArray(parsed.body))
      ? parsed.body as { workspaceId?: string; projectId?: string; slug?: string; credentials?: unknown }
      : {};
    const slug = typeof body.slug === "string" ? body.slug.trim() : undefined;
    if (!slug) return NextResponse.json({ error: "slug is required." }, { status: 400 });
    // Owner-key scope comes from the body alone (no request scope). The shared resolver refuses a
    // non-string workspaceId/projectId instead of reading it as absent, which would fall back to
    // the owner's first workspace.
    const bodyScope = resolveWorkspaceProjectMutationScope(body, {});
    if (bodyScope.kind === "error") {
      return NextResponse.json({ error: bodyScope.error }, { status: bodyScope.status });
    }
    const scope = await resolveOwnerApiScope(auth, {
      workspaceId: bodyScope.workspaceId,
      projectId: bodyScope.projectId
    });
    const store = auth.source === "demo"
      ? auth.store
      : await loadRuntimeStore({ workspaceId: scope.workspaceId, projectId: scope.projectId });
    const db: DbClient = auth.source === "demo"
      ? { kind: "demo", reason: "explicit-demo" }
      : {
          kind: "supabase",
          url: process.env.NEXT_PUBLIC_SUPABASE_URL ?? "owner-api-auth",
          client: auth.client
        };
    const requestedActorId = auth.source === "demo"
      ? store.snapshot().actors.find((actor) =>
          actor.workspaceId === scope.workspaceId &&
          actor.ownerId === auth.ownerId &&
          (!scope.projectId || actor.projectId === scope.projectId || !actor.projectId)
        )?.id
      : undefined;
    const webAuth = await authorizeWebViewer(db, store.snapshot(), {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      requestedActorId
    });
    if (webAuth.ownerId !== auth.ownerId) {
      throw new WebAuthError(403, "You do not have access to this workspace.");
    }
    const actorId = assertTemplateInstallOwner(webAuth);
    const data = await installPublishedTemplateWithCredentials(store, {
      scope,
      actorId,
      slug,
      credentials: body.credentials
    });
    await flushRuntimeStore(store);
    const receipt = await recordOwnerApiKeyReceipt(auth, scope, {
      toolName: "owner_api_install_agent_template",
      request: {
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        slug,
        credentialSlots: body.credentials && typeof body.credentials === "object" && !Array.isArray(body.credentials)
          ? Object.keys(body.credentials)
          : []
      },
      output: data
    });
    return NextResponse.json(
      { data: { source: scope.source, ...data }, receipt },
      { status: data.failedStep ? 422 : data.alreadyInstalled ? 200 : 201 }
    );
  } catch (error) {
    if (error instanceof TemplateNotFoundError) {
      return NextResponse.json({ error: "Template not found." }, { status: 404 });
    }
    if (error instanceof TemplateInstallRequestError || error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof OwnerApiKeyAuthError) return ownerApiErrorResponse(error);
    logServerError("[owner.v1.templates.install.POST] failed", error);
    return NextResponse.json({ error: "Could not install template." }, { status: 500 });
  }
}
