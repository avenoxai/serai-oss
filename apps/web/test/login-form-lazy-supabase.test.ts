import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The /login first load must NOT ship @supabase/supabase-js (~63 kB gz). login-form.tsx defers the
// browser Supabase client to a dynamic import() that only runs when the user actually submits.
//
// This suite has two halves:
//   1. Behavioral coverage of the dynamic-import boundary (components/auth/load-supabase.ts) —
//      including the rejected-import (offline) path — mocked at the app's own module boundary
//      (@/lib/supabase-browser), which is allowed (it's not @serai/core or node:crypto).
//   2. Source-shape regression pins so the deferral (and its error handling in BOTH submit paths)
//      can't silently drift back into a static import. Same approach as bundle-splitting.test.ts.

const loginForm = readFileSync(
  fileURLToPath(new URL("../components/auth/login-form.tsx", import.meta.url)),
  "utf8"
);
const loadSupabase = readFileSync(
  fileURLToPath(new URL("../components/auth/load-supabase.ts", import.meta.url)),
  "utf8"
);

describe("loadBrowserSupabaseClient (the deferred sign-in boundary)", () => {
  beforeEach(() => {
    // Re-evaluate the loader per test so each picks up its own mock of the import target.
    vi.resetModules();
  });

  it("resolves the live browser client so the sign-in call runs against a real client", async () => {
    // Minimal stand-in for a SupabaseClient — identity is all the loader forwards.
    const fakeClient = { auth: { signInWithOAuth: vi.fn(), signInWithOtp: vi.fn() } };
    vi.doMock("@/lib/supabase-browser", () => ({
      getBrowserSupabaseClient: () => fakeClient
    }));

    const { loadBrowserSupabaseClient } = await import("../components/auth/load-supabase");

    await expect(loadBrowserSupabaseClient()).resolves.toBe(fakeClient);
  });

  it("resolves null when Supabase is unconfigured (demo mode) — the not-configured branch", async () => {
    vi.doMock("@/lib/supabase-browser", () => ({
      getBrowserSupabaseClient: () => null
    }));

    const { loadBrowserSupabaseClient } = await import("../components/auth/load-supabase");

    await expect(loadBrowserSupabaseClient()).resolves.toBeNull();
  });

  it("rejects (does not swallow) when the Supabase chunk fails to load, so the handler can show its error", async () => {
    // Simulate an offline user clicking sign-in: the dynamic import() rejects.
    vi.doMock("@/lib/supabase-browser", () => {
      throw new Error("Failed to fetch dynamically imported module: /_next/static/chunks/supabase.js");
    });

    const { loadBrowserSupabaseClient } = await import("../components/auth/load-supabase");

    // The contract: a failed chunk load propagates as a rejected promise (not a resolved null and
    // not a silent swallow) so login-form's try/catch can turn it into the form's error state.
    await expect(loadBrowserSupabaseClient()).rejects.toThrow();
  });
});

describe("login-form defers @supabase off the /login first load", () => {
  it("no longer statically imports the browser client as a value (that pulled @supabase eagerly)", () => {
    expect(loginForm).not.toContain('import { getBrowserSupabaseClient } from "@/lib/supabase-browser"');
    // The only reference must be through the lazy loader module.
    expect(loginForm).toContain('import { loadBrowserSupabaseClient } from "./load-supabase"');
  });

  it("keeps the SupabaseClient type via an erasable `import type` (no runtime @supabase in the chunk)", () => {
    expect(loginForm).toContain('import type { SupabaseClient } from "@supabase/supabase-js"');
    // A value import of @supabase from the form would defeat the split.
    expect(loginForm).not.toMatch(/import\s+\{[^}]*\}\s+from\s+"@supabase\//);
  });

  it("loads the client lazily inside BOTH submit handlers, not at module scope", () => {
    const awaited = loginForm.match(/await loadBrowserSupabaseClient\(\)/g) ?? [];
    expect(awaited).toHaveLength(2); // OAuth path + magic-link path
    // Both real auth calls survive and still run against the awaited client.
    expect(loginForm).toContain("signInWithOAuth");
    expect(loginForm).toContain("signInWithOtp");
  });

  it("wraps each lazy load in a try/catch that surfaces the form's error instead of crashing", () => {
    const catches = loginForm.match(/catch \{[\s\S]*?setError\(friendlyError\("Failed to fetch"\)\)/g) ?? [];
    expect(catches).toHaveLength(2); // a chunk-load failure is handled on both paths
    // The friendly copy for network/fetch failures already reads as an auth outage, not a stack trace.
    expect(loginForm).toContain('friendlyError("Failed to fetch")');
  });

  it("sets pending before the async import so the double-submit guard survives the fetch window", () => {
    // In both handlers the disabling state (pending) is set before `await loadBrowserSupabaseClient()`.
    expect(loginForm).toMatch(/setPending\(provider\);\s*let supabase[\s\S]*?await loadBrowserSupabaseClient/);
    expect(loginForm).toMatch(/setPending\("email"\);\s*let supabase[\s\S]*?await loadBrowserSupabaseClient/);
  });
});

describe("load-supabase module is a pure lazy boundary", () => {
  it("defers the client behind a dynamic import of the browser module", () => {
    expect(loadSupabase).toContain('await import("@/lib/supabase-browser")');
  });

  it("only type-imports @supabase (erased at build) — it must add no runtime Supabase code itself", () => {
    expect(loadSupabase).toContain('import type { SupabaseClient } from "@supabase/supabase-js"');
    expect(loadSupabase).not.toMatch(/import\s+\{[^}]*\}\s+from\s+"@supabase\//);
    expect(loadSupabase).not.toMatch(/import\s+\w+\s+from\s+"@supabase\//);
  });
});
