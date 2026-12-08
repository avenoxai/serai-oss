import { describe, expect, it, vi } from "vitest";
import { seedDataset } from "../lib/runtime-dataset";

describe("runtime dataset seed helper", () => {
  it("returns a fresh demo dataset when Supabase runtime env is absent", async () => {
    vi.unstubAllEnvs();

    const first = seedDataset();
    const second = seedDataset();
    first.workspaces = [];

    expect(second.workspaces.length).toBeGreaterThan(0);
    expect(second).not.toBe(first);
  });

  it("returns a fresh EMPTY dataset per call in Supabase mode (no demo bleed, no 106KB parse)", async () => {
    vi.stubEnv("SUPABASE_URL", "http://127.0.0.1:1");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx");
    try {
      const first = seedDataset();
      const second = seedDataset();

      // Empty: refresh() overlays hydrated facets from Postgres; demo fixtures must never
      // bleed into non-hydrated facets on the live hub (they're ws_demo-scoped anyway).
      expect(first.workspaces).toEqual([]);
      expect(first.tools).toEqual([]);
      expect(first.receipts).toEqual([]);

      // Fresh per call: the store mutates its dataset in place — never a shared object.
      expect(second).not.toBe(first);
      first.workspaces.push({ id: "ws_mutation_probe" } as never);
      expect(second.workspaces).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
