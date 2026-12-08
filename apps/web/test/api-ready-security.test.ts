import { afterEach, describe, expect, it, vi } from "vitest";

// Mirror of api-db-ping-security.test.ts for the OTHER unauthenticated database probe.
// /api/db/ping already strips database identity and tenant cardinality and pins it; /api/ready
// returned the whole DbPingResult verbatim, so `url` and `workspaceCount` were public. These tests
// pin the projection so the two public probes cannot drift apart again.
vi.mock("@/lib/db", () => ({
  pingDb: vi.fn(),
  resolveDbProbeTimeoutMs: () => 5000,
  normalizeDbProbeError: (error: unknown) =>
    typeof error === "string" && error.trim() ? error.trim() : "database probe failed"
}));

import { GET } from "../app/api/ready/route";
import { pingDb } from "@/lib/db";

const mockedPing = vi.mocked(pingDb);

const SECRET_URL = "https://secret-project.supabase.co";

describe("/api/ready public response", () => {
  afterEach(() => {
    mockedPing.mockReset();
    vi.restoreAllMocks();
  });

  it("does not expose the database URL or tenant cardinality on the ready path", async () => {
    // Tenant cardinality must be a value that cannot occur incidentally in the response. With a
    // two-digit count this assertion was time-dependent and genuinely failed: the body carries an
    // ISO `checkedAt`, so `not.toContain("47")` went red whenever the clock minute or second was
    // 47 (caught live at 15:47:49). The invariant is "the tenant count never reaches the caller",
    // not "these two characters are absent" — so use a count that cannot collide with a timestamp
    // or a latency.
    mockedPing.mockResolvedValue({ kind: "ok", url: SECRET_URL, workspaceCount: 424242, latencyMs: 12 });

    const response = await GET();
    const raw = JSON.stringify(await response.json());

    expect(response.status).toBe(200);
    expect(raw).not.toContain("secret-project");
    expect(raw).not.toContain("workspaceCount");
    expect(raw).not.toContain("424242");
    expect(raw).toContain('"kind":"ok"');
    // Latency is deliberately retained: it is the useful part of the signal and leaks nothing.
    expect(raw).toContain('"latencyMs":12');
  });

  it("does not expose the database URL on the error path", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockedPing.mockResolvedValue({
      kind: "error",
      url: SECRET_URL,
      message: 'permission denied for table "workspaces" (SQLSTATE 42501)',
      latencyMs: 9
    });

    const response = await GET();
    const raw = JSON.stringify(await response.json());

    expect(response.status).toBe(503);
    expect(raw).not.toContain("secret-project");
    // Raw backend text stays server-side; the caller gets the static message.
    expect(raw).not.toContain("permission denied");
    expect(raw).not.toContain("42501");
    expect(raw).toContain("database probe failed");
    expect(raw).toContain('"latencyMs":9');
  });

  it("preserves a benign transport message while still withholding the URL", async () => {
    mockedPing.mockResolvedValue({
      kind: "error",
      url: SECRET_URL,
      message: "ECONNREFUSED 127.0.0.1:5432",
      latencyMs: 4
    });

    const response = await GET();
    const body = (await response.json()) as { checks: { database: Record<string, unknown> } };

    expect(response.status).toBe(503);
    expect(body.checks.database.message).toBe("ECONNREFUSED 127.0.0.1:5432");
    expect(body.checks.database).not.toHaveProperty("url");
  });

  it("keeps the demo reason without inventing a URL", async () => {
    mockedPing.mockResolvedValue({ kind: "demo", reason: "no-supabase-env" });

    const response = await GET();
    const body = (await response.json()) as { checks: { database: Record<string, unknown> } };

    expect(response.status).toBe(200);
    expect(body.checks.database).toEqual({ kind: "demo", reason: "no-supabase-env" });
  });

  // The load-bearing assertion: the projected check is a CLOSED key set per kind. A future field
  // added to DbPingResult (another aggregate, a driver detail) then cannot reach this public route
  // without failing here first — which is exactly how `workspaceCount` became public.
  it.each([
    {
      name: "ok",
      probe: { kind: "ok" as const, url: SECRET_URL, workspaceCount: 47, latencyMs: 12 },
      keys: ["kind", "latencyMs"]
    },
    {
      name: "demo",
      probe: { kind: "demo" as const, reason: "explicit-demo" as const },
      keys: ["kind", "reason"]
    },
    {
      name: "error",
      probe: { kind: "error" as const, url: SECRET_URL, message: "timed out", latencyMs: 3001 },
      keys: ["kind", "message", "latencyMs"]
    }
  ])("exposes exactly the allowed keys for a $name probe", async ({ probe, keys }) => {
    mockedPing.mockResolvedValue(probe);

    const response = await GET();
    const body = (await response.json()) as { checks: { database: Record<string, unknown> } };

    expect(Object.keys(body.checks.database).sort()).toEqual([...keys].sort());
  });

  it("keeps the envelope contract deploy.sh gates on", async () => {
    // scripts/deploy.sh blocks on `.status` and `.checks.database.kind` only; the docker-compose
    // healthcheck and scripts/runtime-truth.mjs read `.status`. Pin both so the projection above
    // can never break the deploy readiness gate.
    mockedPing.mockResolvedValue({ kind: "ok", url: SECRET_URL, workspaceCount: 15, latencyMs: 78 });

    const response = await GET();
    const body = (await response.json()) as {
      status: string;
      checkedAt: string;
      checks: { database: { kind: string } };
    };

    expect(body.status).toBe("ready");
    expect(body.checks.database.kind).toBe("ok");
    expect(Number.isNaN(Date.parse(body.checkedAt))).toBe(false);
  });
});
