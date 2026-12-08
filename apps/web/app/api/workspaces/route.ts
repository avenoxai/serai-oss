import { NextResponse } from "next/server";
import { createWorkspace, listWorkspaces } from "@/lib/dao/workspaces";
import { boundedIntegerParam, readBoundedJsonBody } from "@/lib/http-bounds";

export const dynamic = "force-dynamic";

// Next's generated route types require the strict `(request: Request)` shape —
// an optional param fails the .next/types ParamCheck during typecheck. Tests
// that exercise this handler directly pass a real Request, same as production.
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const result = await listWorkspaces({
    limit: boundedIntegerParam(params.get("limit"), { defaultValue: 200, min: 1, max: 1000 })
  });
  const status = result.kind === "error" ? result.status ?? 503 : 200;
  return NextResponse.json(result, { status });
}

export async function POST(request: Request) {
  const parsed = await readBoundedJsonBody(request, { maxBytes: 64 * 1024 });
  if (parsed.error) return parsed.error;
  const body = parsed.body && typeof parsed.body === "object" && !Array.isArray(parsed.body)
    ? parsed.body as Record<string, unknown>
    : {};
  if (body.name !== undefined && typeof body.name !== "string") {
    return NextResponse.json({ error: "Workspace name must be a string." }, { status: 400 });
  }
  if (body.slug !== undefined && typeof body.slug !== "string") {
    return NextResponse.json({ error: "Workspace slug must be a string." }, { status: 400 });
  }
  const name = (body.name ?? "").trim();
  if (!name) {
    return NextResponse.json({ error: "Workspace name is required." }, { status: 400 });
  }

  const result = await createWorkspace({
    name,
    slug: body.slug?.trim() || undefined
  });
  if (result.kind === "error") {
    return NextResponse.json({ error: result.message }, { status: result.status ?? 400 });
  }
  return NextResponse.json(
    {
      data: {
        workspace: result.data.workspace,
        defaultProject: result.data.defaultProject
      }
    },
    { status: 201 }
  );
}
