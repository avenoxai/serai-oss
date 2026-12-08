import { describe, expect, it } from "vitest";
import { detectDataSource, detectWebRuntimeConfiguration, isLiveDataSource } from "../lib/data-source";

function envOf(values: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const result = {} as NodeJS.ProcessEnv;
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

describe("apps/web detectDataSource", () => {
  it("falls back to demo when no env is provided", () => {
    const source = detectDataSource(envOf({}));
    expect(source).toEqual({ kind: "demo", reason: "no-supabase-env" });
    expect(isLiveDataSource(source)).toBe(false);
  });

  it("does not treat a service-role key as a web runtime data source", () => {
    const source = detectDataSource(
      envOf({
        NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: "service-role-key"
      })
    );
    expect(source).toEqual({ kind: "demo", reason: "no-supabase-env" });
    expect(isLiveDataSource(source)).toBe(false);
  });

  it("returns supabase when url + anon key are set", () => {
    const source = detectDataSource(
      envOf({
        NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
        NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon-key"
      })
    );
    expect(source.kind).toBe("supabase");
  });

  it("falls back to demo when only one of url/key is set", () => {
    const source = detectDataSource(
      envOf({ NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co" })
    );
    expect(source).toEqual({ kind: "demo", reason: "no-supabase-env" });
  });

  it("honors the SERAI_FORCE_DEMO escape hatch even with full env", () => {
    const source = detectDataSource(
      envOf({
        NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: "service-role-key",
        SERAI_FORCE_DEMO: "1"
      })
    );
    expect(source).toEqual({ kind: "demo", reason: "explicit-demo" });
  });

  it("honors the legacy VEGRUN_FORCE_DEMO escape hatch", () => {
    const source = detectDataSource(
      envOf({
        NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
        NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon-key",
        VEGRUN_FORCE_DEMO: "1"
      })
    );
    expect(source).toEqual({ kind: "demo", reason: "explicit-demo" });
  });
});

describe("web backend capability is separate from human authentication", () => {
  it("follows core's Supabase precedence when a fallback JSONL path is also configured", () => {
    expect(detectWebRuntimeConfiguration(envOf({
      SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "sk-FAKE_TEST_TOKEN_service",
      NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
      NEXT_PUBLIC_SUPABASE_ANON_KEY: "sk-FAKE_TEST_TOKEN_anon",
      SERAI_STORE_PATH: "/fixture/fallback.jsonl"
    }))).toEqual({ backend: "supabase", authentication: "supabase-session" });
  });
  it("does not confuse explicit web fixtures with an authentication bypass", () => {
    expect(detectWebRuntimeConfiguration(envOf({
      SERAI_WEB_DEMO: "1",
      SERAI_STORE_PATH: "/fixture/store.jsonl"
    }))).toEqual({ backend: "jsonl", authentication: "none" });
  });
});
