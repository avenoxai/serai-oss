import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LEGACY_UNVERSIONED_COMPAT,
  READY_SCHEMA_VERSION,
  evaluateReadyPayload
} from "../../../scripts/ready-parse.mjs";

// The loop the 2026-08-07 outage left open: the route serves a payload, the deploy gate and the
// scheduled monitor judge it, and NOTHING checked that the two halves still agreed. The scheduled
// monitor read a field that did not exist for as long as it existed. This suite closes the loop by
// feeding the REAL route response through the REAL shared parser — the same module scripts/deploy.sh
// and .github/workflows/ready-probe.yml execute — so a change to either side fails here first.
vi.mock("@/lib/db", () => ({
  pingDb: vi.fn(),
  resolveDbProbeTimeoutMs: () => 5000,
  normalizeDbProbeError: (error: unknown) =>
    typeof error === "string" && error.trim() ? error.trim() : "database probe failed"
}));

import { GET } from "../app/api/ready/route";
import { pingDb } from "@/lib/db";

const mockedPing = vi.mocked(pingDb);

/** Exactly what a consumer sees: the transport status and the raw body, nothing pre-digested. */
async function probeThroughParser(options: { allowLegacyUnversioned?: boolean } = {}) {
  const response = await GET();
  const body = await response.text();
  return {
    body,
    verdict: evaluateReadyPayload({ httpStatus: response.status, body, ...options })
  };
}

describe("/api/ready <-> shared readiness parser", () => {
  afterEach(() => {
    mockedPing.mockReset();
    vi.restoreAllMocks();
  });

  it("stamps the schema version the parser supports", async () => {
    mockedPing.mockResolvedValue({ kind: "ok", url: "https://x.supabase.co", workspaceCount: 3, latencyMs: 4 });
    const { body } = await probeThroughParser();
    // The route holds its own literal so the Next bundle stays free of repo tooling; that
    // duplication is only safe while something asserts the two strings are the same one.
    expect(JSON.parse(body).schemaVersion).toBe(READY_SCHEMA_VERSION);
  });

  it("passes the contract when the real database probe succeeds", async () => {
    mockedPing.mockResolvedValue({ kind: "ok", url: "https://x.supabase.co", workspaceCount: 3, latencyMs: 4 });
    const { verdict } = await probeThroughParser();
    expect(verdict.ok).toBe(true);
    expect(verdict.reason).toBe("ok");
    expect(verdict.httpStatus).toBe(200);
    expect(verdict.schemaVersion).toBe(READY_SCHEMA_VERSION);
    expect(verdict.legacy).toBe(false);
  });

  it.each([
    {
      name: "demo backend — 200 and 'ready', yet serving nobody's real data",
      probe: { kind: "demo" as const, reason: "no-supabase-env" as const },
      reason: "database-not-ok",
      databaseKind: "demo"
    },
    {
      name: "error backend — the honest 503",
      probe: { kind: "error" as const, url: "https://x.supabase.co", message: "ECONNREFUSED", latencyMs: 5 },
      reason: "http-status",
      databaseKind: "error"
    }
  ])("fails the contract on $name", async ({ probe, reason, databaseKind }) => {
    mockedPing.mockResolvedValue(probe);
    const { verdict } = await probeThroughParser();
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toBe(reason);
    expect(verdict.databaseKind).toBe(databaseKind);
  });

  it("fails the contract when the client is misconfigured and pingDb throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockedPing.mockRejectedValue(new Error("Service-role env present but data source is demo — split-brain"));
    const { verdict } = await probeThroughParser();
    expect(verdict.ok).toBe(false);
    expect(verdict.httpStatus).toBe(503);
    expect(verdict.databaseKind).toBe("error");
  });

  it("keeps the verdict free of anything the route itself would not expose", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockedPing.mockResolvedValue({
      kind: "error",
      url: "https://secret-project.supabase.co",
      message: 'permission denied for table "workspaces" (SQLSTATE 42501)',
      latencyMs: 9
    });
    const { verdict } = await probeThroughParser();
    const serialized = JSON.stringify(verdict);
    expect(serialized).not.toContain("secret-project");
    expect(serialized).not.toContain("SQLSTATE");
    expect(serialized).not.toContain("42501");
    expect(serialized).not.toContain("workspaces");
  });

  it("is judged identically whether or not the legacy window is open", async () => {
    // The current payload is versioned, so the compatibility flag must make no difference to it.
    // If it ever does, the window is doing something other than what it was opened for.
    mockedPing.mockResolvedValue({ kind: "ok", url: "https://x.supabase.co", workspaceCount: 1, latencyMs: 2 });
    const open = await probeThroughParser({ allowLegacyUnversioned: true });
    mockedPing.mockResolvedValue({ kind: "ok", url: "https://x.supabase.co", workspaceCount: 1, latencyMs: 2 });
    const closed = await probeThroughParser({ allowLegacyUnversioned: false });

    expect(open.verdict.ok).toBe(true);
    expect(closed.verdict.ok).toBe(true);
    expect(closed.verdict.legacy).toBe(false);
  });

  it("would still accept the payload this route served before the tag existed", async () => {
    // The window's whole justification: the image being replaced, and any image a forward-revert
    // rollback can land on, serves this shape. When that stops being true the window can close.
    mockedPing.mockResolvedValue({ kind: "ok", url: "https://x.supabase.co", workspaceCount: 1, latencyMs: 2 });
    const { body } = await probeThroughParser();
    const { schemaVersion, ...untagged } = JSON.parse(body) as Record<string, unknown>;
    expect(schemaVersion).toBe(READY_SCHEMA_VERSION);

    const legacyBody = JSON.stringify(untagged);
    expect(evaluateReadyPayload({ httpStatus: 200, body: legacyBody, allowLegacyUnversioned: true }).ok).toBe(true);
    expect(evaluateReadyPayload({ httpStatus: 200, body: legacyBody, allowLegacyUnversioned: false }).ok).toBe(false);
    expect(LEGACY_UNVERSIONED_COMPAT.enabled).toBe(true);
  });
});
