import { describe, expect, it } from "vitest";
import { detectDataSource } from "../lib/data-source";
import {
  assertCoherentDataSource,
  WebAuthError,
  DataSourceCoherenceError
} from "../lib/data-source-coherence";

// Build a ProcessEnv-typed object. The strict test tsconfig types process.env with a required
// NODE_ENV, so plain object literals can't be cast directly; this helper centralizes that.
function mkEnv(values: Record<string, string | undefined>): NodeJS.ProcessEnv {
  return values as unknown as NodeJS.ProcessEnv;
}

// Mirror of core's hasSupabaseRuntimeEnv predicate (packages/core/src/supabase-store.ts). Kept
// local on purpose: the test computes the "would the runtime pick the RLS-bypassing service-role
// store?" answer independently, so the property below is a real cross-check of the production
// predicate rather than a tautology against the same code.
function runtimeWouldUseServiceRole(env: NodeJS.ProcessEnv): boolean {
  if (env.SERAI_RUNTIME_MODE === "demo") return false;
  if (env.SERAI_FORCE_DEMO === "1" || env.VEGRUN_FORCE_DEMO === "1") return false;
  return Boolean((env.SUPABASE_URL ?? env.NEXT_PUBLIC_SUPABASE_URL) && env.SUPABASE_SERVICE_ROLE_KEY);
}

const present = [undefined, "x"] as const;
const modes = [undefined, "demo", "production"] as const;
const flags = [undefined, "1"] as const;

type Combo = {
  env: NodeJS.ProcessEnv;
  label: string;
};

function* envMatrix(): Generator<Combo> {
  for (const nextUrl of present) {
    for (const runtimeUrl of present) {
      for (const anon of present) {
        for (const service of present) {
          for (const mode of modes) {
            for (const forceDemo of flags) {
              for (const legacyForceDemo of flags) {
                const env = mkEnv({
                  NEXT_PUBLIC_SUPABASE_URL: nextUrl && "https://example.supabase.co",
                  SUPABASE_URL: runtimeUrl && "https://runtime.supabase.co",
                  NEXT_PUBLIC_SUPABASE_ANON_KEY: anon && "anon",
                  SUPABASE_SERVICE_ROLE_KEY: service && "service",
                  SERAI_RUNTIME_MODE: mode,
                  SERAI_FORCE_DEMO: forceDemo,
                  VEGRUN_FORCE_DEMO: legacyForceDemo
});
                const label = JSON.stringify({
                  nextUrl: Boolean(nextUrl),
                  runtimeUrl: Boolean(runtimeUrl),
                  anon: Boolean(anon),
                  service: Boolean(service),
                  mode,
                  forceDemo,
                  legacyForceDemo
                });
                yield { env, label };
              }
            }
          }
        }
      }
    }
  }
}

describe("assertCoherentDataSource", () => {
  it("throws exactly on demo web auth paired with a live service-role runtime, returns source otherwise", () => {
    let unsafeSeen = 0;
    let safeSeen = 0;

    for (const { env, label } of envMatrix()) {
      const source = detectDataSource(env);
      const unsafe = source.kind === "demo" && runtimeWouldUseServiceRole(env);
      const act = () => assertCoherentDataSource(source, { env, context: "property" });

      if (unsafe) {
        unsafeSeen += 1;
        expect(act, label).toThrow(DataSourceCoherenceError);
        expect(act, label).toThrow(/misconfiguration/i);
      } else if (source.kind === "demo" && !env.SERAI_FORCE_DEMO && !env.VEGRUN_FORCE_DEMO && env.SERAI_RUNTIME_MODE !== "demo") {
        expect(act, label).toThrow(WebAuthError);
      } else {
        safeSeen += 1;
        // On a coherent env the guard is a pass-through identity.
        expect(act(), label).toBe(source);
      }
    }

    // Guard against a vacuous property: the matrix must actually exercise both branches.
    expect(unsafeSeen).toBeGreaterThan(0);
    expect(safeSeen).toBeGreaterThan(0);
  });

  it("passes a supabase source unchanged even when service-role env is present (coherent live)", () => {
    const env = mkEnv({
      SUPABASE_URL: "https://runtime.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "service"
});
    const source = { kind: "supabase", url: "https://example.supabase.co" } as const;
    expect(assertCoherentDataSource(source, { env })).toBe(source);
  });

  it("respects SERAI_FORCE_DEMO=1 as a safe override even with service-role creds present", () => {
    const env = mkEnv({
      SUPABASE_URL: "https://runtime.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "service",
      SERAI_FORCE_DEMO: "1"
});
    const source = detectDataSource(env);
    expect(source.kind).toBe("demo");
    expect(assertCoherentDataSource(source, { env })).toBe(source);
  });

  it("respects SERAI_RUNTIME_MODE=demo as a safe override even with service-role creds present", () => {
    const env = mkEnv({
      SUPABASE_URL: "https://runtime.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "service",
      SERAI_RUNTIME_MODE: "demo"
});
    // detectDataSource ignores SERAI_RUNTIME_MODE, so it resolves demo via no anon key; the
    // runtime side also returns false for this flag, so the pair stays coherent.
    const source = detectDataSource(env);
    expect(source.kind).toBe("demo");
    expect(assertCoherentDataSource(source, { env })).toBe(source);
  });

  describe("DataSourceCoherenceError", () => {
    it("carries a stable code, 503 status, and a context-prefixed message", () => {
      const env = mkEnv({
        SUPABASE_URL: "https://runtime.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: "service"
});
      const source = detectDataSource(env);
      expect(source.kind).toBe("demo");

      let caught: unknown;
      try {
        assertCoherentDataSource(source, { env, context: "unit-ctx" });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DataSourceCoherenceError);
      const error = caught as DataSourceCoherenceError;
      expect(error.code).toBe("web_demo_with_live_service_role");
      expect(error.status).toBe(503);
      expect(error.context).toBe("unit-ctx");
      expect(error.message).toMatch(/^unit-ctx: /);
      expect(error.safeMessage).toMatch(/misconfiguration/i);
    });

    it("defaults the context to web-data-source", () => {
      const env = mkEnv({
        NEXT_PUBLIC_SUPABASE_URL: "https://runtime.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: "service"
});
      const source = detectDataSource(env); // demo: anon key missing
      expect(source.kind).toBe("demo");
      try {
        assertCoherentDataSource(source, { env });
        throw new Error("expected throw");
      } catch (err) {
        expect((err as DataSourceCoherenceError).context).toBe("web-data-source");
      }
    });
  });
});
