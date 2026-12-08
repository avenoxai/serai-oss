import { NextResponse, type NextRequest } from "next/server";
import { defaultCedarPolicyEngine, type PolicySimulationCase } from "@serai/core";
import { authorizeWebSession, WebAuthError } from "../../../../../lib/actor-auth";
import { readBoundedJsonBody } from "../../../../../lib/http-bounds";
import { getRequestDbClient } from "../../../../../lib/request-context";

export const dynamic = "force-dynamic";

// Live Cedar validation + optional simulation for the gate-node editor (Batch 11, LG7).
// The Cedar runtime is Node-only, so the editor calls this server route rather than
// validating in the browser. This is read-only — it never writes; committing a rule goes
// through POST /api/graph/mutations { mutationType: "upsert_policy_rule" }.
//
// Verify the session before parsing, compiling, or simulating a draft. Bound authenticated
// requests too: policy text and per-case simulations are CPU work. Return a static failure
// instead of reflecting the engine's internal error message.
const MAX_BODY_BYTES = 64 * 1024;
const MAX_SIMULATION_CASES = 64;

export async function POST(request: NextRequest) {
  try {
    await authorizeWebSession(await getRequestDbClient());
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }

  const bounded = await readBoundedJsonBody(request, { maxBytes: MAX_BODY_BYTES, emptyBody: {} });
  if (bounded.error) return bounded.error;
  // Valid JSON can still be null or a scalar; only an object is a draft.
  if (!bounded.body || typeof bounded.body !== "object" || Array.isArray(bounded.body)) {
    return NextResponse.json({ error: "invalid_payload" }, { status: 400 });
  }
  const body = bounded.body as { policyText?: string; cases?: PolicySimulationCase[] };

  const policyText = typeof body.policyText === "string" ? body.policyText : "";
  const cases = Array.isArray(body.cases) ? body.cases : [];
  if (cases.length > MAX_SIMULATION_CASES) {
    return NextResponse.json({ error: "too_many_simulation_cases" }, { status: 400 });
  }

  try {
    const validation = defaultCedarPolicyEngine.validateDraft(policyText);
    const simulations = validation.valid && cases.length > 0 ? defaultCedarPolicyEngine.simulate(cases) : [];
    return NextResponse.json({ validation, simulations }, { status: 200 });
  } catch {
    return NextResponse.json({ error: "Policy validation failed." }, { status: 400 });
  }
}
