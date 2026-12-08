import { NextResponse, type NextRequest } from "next/server";
import { WebAuthError } from "../../../../../lib/actor-auth";
import { answerDelegationQuestionRecord } from "../../../../../lib/dao/delegation-messages";
import { bodyScopeTypeError } from "../../../../../lib/workspace-api-services";
import { readBoundedJsonBody } from "@/lib/http-bounds";
import { authenticateWebRoute } from "@/lib/web-route-auth";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const authError = await authenticateWebRoute();
  if (authError) return authError;
  const { id } = await params;
  const parsed = await readBoundedJsonBody(request, { maxBytes: 64 * 1024 });
  if (parsed.error) return parsed.error;
  // Valid JSON can still be null, an array or a scalar; read it as the empty body so the answer check answers.
  parsed.body = parsed.body && typeof parsed.body === "object" && !Array.isArray(parsed.body) ? parsed.body : {};
  const body = parsed.body as Record<string, unknown>;
  const scopeError = bodyScopeTypeError(body);
  if (scopeError) return NextResponse.json({ error: scopeError }, { status: 400 });
  try {
    const result = await answerDelegationQuestionRecord({
      messageId: id,
      answer: body.answer,
      workspaceId: typeof body.workspaceId === "string" ? body.workspaceId : undefined,
      projectId: typeof body.projectId === "string" ? body.projectId : body.projectId === null ? null : undefined,
      actorId: typeof body.actorId === "string" ? body.actorId : undefined,
      decidedBy: typeof body.decidedBy === "string" ? body.decidedBy : undefined,
      reason: typeof body.reason === "string" ? body.reason : undefined,
      ownerOverride: body.ownerOverride === true
    });
    return NextResponse.json(result, { status: 200 });
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: (error as Error).message }, { status: 400 });
  }
}
