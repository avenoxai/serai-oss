import { afterEach, describe, expect, it, vi } from "vitest";

// Readiness must reflect a REAL bounded dependency probe, so the route is tested
// against a controllable pingDb rather than a live Supabase.
vi.mock("@/lib/db", () => ({
  pingDb: vi.fn(),
  resolveDbProbeTimeoutMs: () => 5000,
  normalizeDbProbeError: (error: unknown) =>
    typeof error === "string" && error.trim() ? error.trim() : "database probe failed"
}));

import { GET } from "../app/api/ready/route";
import { pingDb } from "@/lib/db";

const mockedPing = vi.mocked(pingDb);

describe("apps/web /api/ready", () => {
  afterEach(() => {
    mockedPing.mockReset();
  });

  it("returns 200 ready when the database probe succeeds", async () => {
    mockedPing.mockResolvedValue({ kind: "ok", url: "https://x.supabase.co", workspaceCount: 3, latencyMs: 4 });
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("Server-Timing")).toContain("db;dur=");
    const body = (await res.json()) as { status: string; checks: { database: { kind: string } } };
    expect(body.status).toBe("ready");
    expect(body.checks.database.kind).toBe("ok");
  });

  it("returns 200 ready in demo mode (no external dependency to be ready for)", async () => {
    mockedPing.mockResolvedValue({ kind: "demo", reason: "no-supabase-env" });
    const res = await GET();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; checks: { database: { kind: string } } };
    expect(body.status).toBe("ready");
    expect(body.checks.database.kind).toBe("demo");
  });

  // A container that has not finished warming and one that is broken both fail the probe, and
  // before `phase` existed nothing downstream could tell them apart. Measured 2026-07-27: a
  // healthy deployment returned a truthful 503 across several probes while the schedule ticker's
  // boot hydration held the database busy. `phase` labels that WITHOUT softening the contract.
  describe("startup phase", () => {
    const okProbe = { kind: "ok", url: "https://x.supabase.co", workspaceCount: 3, latencyMs: 4 } as const;
    const errProbe = {
      kind: "error",
      url: "https://x.supabase.co",
      message: "workspaces readiness probe exceeded 3000ms",
      latencyMs: 3002
    } as const;

    afterEach(() => {
      vi.useRealTimers();
    });

    it("reports starting inside the boot grace window", async () => {
      mockedPing.mockResolvedValue(okProbe);
      const body = (await (await GET()).json()) as { phase: string };
      expect(body.phase).toBe("starting");
    });

    it("reports live once past the grace window", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(Date.now() + 10 * 60 * 1000);
      mockedPing.mockResolvedValue(okProbe);
      const body = (await (await GET()).json()) as { phase: string };
      expect(body.phase).toBe("live");
    });

    it("labels process age, not probe health — a ready container still reports starting", async () => {
      mockedPing.mockResolvedValue(okProbe);
      const res = await GET();
      const body = (await res.json()) as { status: string; phase: string };
      expect(body.status).toBe("ready");
      expect(body.phase).toBe("starting");
      expect(res.status).toBe(200);
    });

    it("never softens a real failure: not_ready is still 503 while starting", async () => {
      // The whole risk of a grace window is that it becomes an excuse to return 200. It must not.
      mockedPing.mockResolvedValue(errProbe);
      const res = await GET();
      const body = (await res.json()) as { status: string; phase: string };
      expect(body.phase).toBe("starting");
      expect(body.status).toBe("not_ready");
      expect(res.status).toBe(503);
    });

    it("keeps a sustained failure a 503 after the window too", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(Date.now() + 10 * 60 * 1000);
      mockedPing.mockResolvedValue(errProbe);
      const res = await GET();
      const body = (await res.json()) as { status: string; phase: string };
      expect(body.phase).toBe("live");
      expect(body.status).toBe("not_ready");
      expect(res.status).toBe(503);
    });
  });

  it("returns 503 not_ready when the database probe errors (the broken-but-alive case)", async () => {
    mockedPing.mockResolvedValue({
      kind: "error",
      url: "https://x.supabase.co",
      message: "ECONNREFUSED",
      latencyMs: 5
    });
    const res = await GET();
    expect(res.status).toBe(503);
    const body = (await res.json()) as { status: string; checks: { database: { message: string } } };
    expect(body.status).toBe("not_ready");
    expect(body.checks.database.message).toBe("ECONNREFUSED");
  });

  it("never exposes an empty database error message", async () => {
    mockedPing.mockResolvedValue({
      kind: "error",
      url: "https://x.supabase.co",
      message: "",
      latencyMs: 5
    });
    const res = await GET();
    const body = (await res.json()) as { status: string; checks: { database: { message: string } } };
    expect(res.status).toBe(503);
    expect(body.status).toBe("not_ready");
    expect(body.checks.database.message).toBe("database probe failed");
  });

  it("returns 503 not_ready (not a generic 500) when getDbClient throws on misconfig", async () => {
    // pingDb calls getDbClient(), which THROWS on the split-brain misconfig. The route must catch
    // it and honor the 503 not_ready contract, without echoing the raw config-guidance message.
    mockedPing.mockRejectedValue(new Error("Service-role env present but data source is demo — split-brain misconfiguration"));
    const res = await GET();
    expect(res.status).toBe(503);
    const body = (await res.json()) as { status: string; checks: { database: { kind: string; message: string } } };
    expect(body.status).toBe("not_ready");
    expect(body.checks.database.kind).toBe("error");
    expect(body.checks.database.message).not.toContain("split-brain");
  });

  it("probes with a bounded timeout rather than unbounded", async () => {
    mockedPing.mockResolvedValue({ kind: "demo", reason: "explicit-demo" });
    await GET();
    expect(mockedPing).toHaveBeenCalledTimes(1);
    const arg = mockedPing.mock.calls[0]?.[0];
    expect(arg?.timeoutMs).toBe(5000);
  });

  it("returns an ISO-8601 checkedAt timestamp", async () => {
    mockedPing.mockResolvedValue({ kind: "demo", reason: "no-supabase-env" });
    const body = (await (await GET()).json()) as { checkedAt: string };
    expect(Number.isNaN(Date.parse(body.checkedAt))).toBe(false);
  });
});
