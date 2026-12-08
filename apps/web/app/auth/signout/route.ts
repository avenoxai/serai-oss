import { NextResponse, type NextRequest } from "next/server";
import { getDbClient } from "@/lib/db";
import { requestRedirectOrigin } from "@/lib/request-origin";

// Sign out via POST (so links can't trigger it and CSRF surface stays small). signOut clears the
// auth cookies on this response; 303 flips the POST to a GET on the redirect back to the gate.
export async function POST(request: NextRequest) {
  const db = await getDbClient();
  if (db.kind === "supabase") {
    await db.client.auth.signOut();
  }
  const origin = requestRedirectOrigin(request, { localHostname: "app.localhost" });
  return NextResponse.redirect(new URL("/", origin), { status: 303 });
}
