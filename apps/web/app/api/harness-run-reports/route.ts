import { NextResponse, type NextRequest } from "next/server";
import type { RiskLevel } from "@serai/core";
import { ingestHarnessRunReportRecord } from "../../../lib/dao/triggers";
import { authorizeWebSession, WebAuthError } from "../../../lib/actor-auth";
import { readBoundedJsonBody } from "../../../lib/http-bounds";
import { getRequestDbClient } from "../../../lib/request-context";

export const dynamic = "force-dynamic";

const HARNESS_RUN_REPORT_BODY_MAX_BYTES = 256 * 1024;
const riskLevels: RiskLevel[] = ["read", "write", "external", "destructive"];

function isRiskLevel(value: unknown): value is RiskLevel {
  return typeof value === "string" && riskLevels.includes(value as RiskLevel);
}

export async function POST(request: NextRequest) {
  // WEB-1: verify the session (and the private-beta wall) before reading up to 256 KiB of
  // caller-controlled JSON. The DAO then resolves the caller's own scope before any hydration.
  try {
    await authorizeWebSession(await getRequestDbClient());
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
  const parsed = await readBoundedJsonBody(request, { maxBytes: HARNESS_RUN_REPORT_BODY_MAX_BYTES, emptyBody: undefined });
  if (parsed.error) return parsed.error;
  const body = parsed.body;
  const report = body && typeof body === "object" && !Array.isArray(body) && "report" in body
    ? (body as Record<string, unknown>).report
    : body;
  const idempotencyKey =
    body && typeof body === "object" && !Array.isArray(body) && typeof (body as Record<string, unknown>).idempotencyKey === "string"
      ? String((body as Record<string, unknown>).idempotencyKey)
      : undefined;
  if (body && typeof body === "object" && !Array.isArray(body) && "riskLevel" in body && !isRiskLevel((body as Record<string, unknown>).riskLevel)) {
    return NextResponse.json({ error: "riskLevel must be read, write, external, or destructive." }, { status: 400 });
  }
  const riskLevel =
    body && typeof body === "object" && !Array.isArray(body) && isRiskLevel((body as Record<string, unknown>).riskLevel)
      ? (body as Record<string, unknown>).riskLevel as RiskLevel
      : undefined;
  try {
    const result = await ingestHarnessRunReportRecord({ report, idempotencyKey, riskLevel });
    return NextResponse.json(result, { status: 201 });
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Unable to ingest harness run report." }, { status: 400 });
  }
}
