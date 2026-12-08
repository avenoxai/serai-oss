import { NextResponse } from "next/server";
import { authorizeWebSession, WebAuthError } from "./actor-auth";
import { getRequestDbClient } from "./request-context";
import { webFailureJson } from "./failure-response";

/** Authenticate a browser API request before its body or query shape is inspected. */
export async function authenticateWebRoute(options: { envelope?: "skill" } = {}): Promise<NextResponse | undefined> {
  try {
    await authorizeWebSession(await getRequestDbClient());
    return undefined;
  } catch (error) {
    if (error instanceof WebAuthError) {
      return webFailureJson(error.message, error.status, { cause: error, shape: options.envelope });
    }
    throw error;
  }
}
