import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  MEM0_BOOT_TIMEOUT_DEFAULT_MS,
  MEM0_CONTEXT_TIMEOUT_MS,
  mem0BootTimeoutMs,
  mem0DeadlineForFramePurpose
} from "../src/server-context.js";

const serverContextSource = readFileSync(new URL("../src/server-context.ts", import.meta.url), "utf8");

describe("MCP mem0 boot deadline", () => {
  describe("mem0DeadlineForFramePurpose", () => {
    it("uses the snappy boot deadline (400ms, not the legacy 1500) for the live-search purposes", () => {
      // Regression: server-context.ts previously hardcoded timeoutMs:1500 on the boot
      // search regardless of framePurpose. The latency-sensitive live-search purposes (boot AND
      // reanchor — ctx-audit-v1 P2c) must now use the bounded budget.
      expect(MEM0_BOOT_TIMEOUT_DEFAULT_MS).toBe(400);
      for (const purpose of ["boot", "reanchor"]) {
        expect(mem0DeadlineForFramePurpose(purpose, {})).toBe(MEM0_BOOT_TIMEOUT_DEFAULT_MS);
        expect(mem0DeadlineForFramePurpose(purpose, {})).toBeLessThan(MEM0_CONTEXT_TIMEOUT_MS);
      }
    });

    it("keeps the full explicit-read deadline for the non-live-search purposes", () => {
      for (const purpose of [undefined, "gate", "delegate", "liveness"]) {
        expect(mem0DeadlineForFramePurpose(purpose, {})).toBe(MEM0_CONTEXT_TIMEOUT_MS);
      }
    });
  });

  describe("mem0BootTimeoutMs (mirrors CLI behavior)", () => {
    it("returns the default when the env override is unset/blank", () => {
      expect(mem0BootTimeoutMs({})).toBe(MEM0_BOOT_TIMEOUT_DEFAULT_MS);
      expect(mem0BootTimeoutMs({ SERAI_MEM0_BOOT_TIMEOUT_MS: "   " })).toBe(MEM0_BOOT_TIMEOUT_DEFAULT_MS);
    });

    it("floors a valid override and clamps above the explicit-read deadline", () => {
      expect(mem0BootTimeoutMs({ SERAI_MEM0_BOOT_TIMEOUT_MS: "800.9" })).toBe(800);
      expect(mem0BootTimeoutMs({ SERAI_MEM0_BOOT_TIMEOUT_MS: "99999" })).toBe(MEM0_CONTEXT_TIMEOUT_MS);
    });

    it("rejects non-numeric / sub-1 overrides back to the default", () => {
      expect(mem0BootTimeoutMs({ SERAI_MEM0_BOOT_TIMEOUT_MS: "nope" })).toBe(MEM0_BOOT_TIMEOUT_DEFAULT_MS);
      expect(mem0BootTimeoutMs({ SERAI_MEM0_BOOT_TIMEOUT_MS: "0" })).toBe(MEM0_BOOT_TIMEOUT_DEFAULT_MS);
    });
  });

  it("wires the framePurpose-aware deadline into the mem0 search through the core orchestrator", () => {
    // Deadline selection moved into the shared core orchestrator (buildHostContextBundle, which
    // calls mem0DeadlineForFramePurpose); the MCP host's fetchHits closure receives the computed
    // timeoutMs and passes it straight to the network fetch — never a hardcoded 1500.
    expect(serverContextSource).toContain("buildHostContextBundle(");
    expect(serverContextSource).toContain("fetchHits: (request, credential, timeoutMs, signal) => fetchMem0SearchHits({");
    // The closure forwards the orchestrator-computed deadline straight through (shorthand `timeoutMs`).
    const fetchClosure = serverContextSource.slice(
      serverContextSource.indexOf("fetchHits: (request, credential, timeoutMs, signal)")
    );
    expect(fetchClosure.slice(0, 220)).toContain("credential,");
    expect(fetchClosure.slice(0, 220)).toMatch(/timeoutMs,\s*\n/);
    expect(fetchClosure.slice(0, 220)).toContain("signal");
    expect(serverContextSource).not.toContain("timeoutMs: 1500");
  });
});
