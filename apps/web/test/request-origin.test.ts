import { describe, expect, it } from "vitest";
import type { NextRequest } from "next/server";
import { requestRedirectOrigin } from "../lib/request-origin";

function request(url: string, headers: Record<string, string> = {}): NextRequest {
  return {
    headers: new Headers(headers),
    nextUrl: new URL(url)
  } as NextRequest;
}

describe("requestRedirectOrigin", () => {
  it("uses forwarded public host/proto when the app is behind a proxy", () => {
    expect(
      requestRedirectOrigin(
        request("https://app.localhost:3091/recipes", {
          "x-forwarded-host": "app.serai.run",
          "x-forwarded-proto": "https"
        }),
        { localHostname: "app.localhost" }
      )
    ).toBe("https://app.serai.run");
  });

  it("ignores untrusted forwarded hosts instead of reflecting them into redirects", () => {
    expect(
      requestRedirectOrigin(
        request("https://app.serai.run/login", {
          host: "app.serai.run",
          "x-forwarded-host": "evil.example",
          "x-forwarded-proto": "https"
        }),
        { localHostname: "app.localhost" }
      )
    ).toBe("https://app.serai.run");
  });

  it("falls back to the public hub origin when the request host is not trusted", () => {
    expect(
      requestRedirectOrigin(
        request("https://evil.example/auth/callback", {
          host: "evil.example",
          "x-forwarded-host": "evil.example"
        }),
        { localHostname: "app.localhost" }
      )
    ).toBe("https://app.serai.run");
  });

  it("trusts the configured public app origin when it differs from the default", () => {
    const previous = process.env.NEXT_PUBLIC_APP_URL;
    try {
      process.env.NEXT_PUBLIC_APP_URL = "https://control.serai.run";
      expect(
        requestRedirectOrigin(
          request("https://control.serai.run/login", {
            host: "control.serai.run"
          }),
          { localHostname: "app.localhost" }
        )
      ).toBe("https://control.serai.run");
    } finally {
      if (previous === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
      else process.env.NEXT_PUBLIC_APP_URL = previous;
    }
  });

  it("ignores invalid forwarded protocols and preserves the browser-safe request protocol", () => {
    expect(
      requestRedirectOrigin(
        request("http://app.localhost:3091/login", {
          host: "app.localhost:3091",
          "x-forwarded-proto": "javascript"
        }),
        { localHostname: "app.localhost" }
      )
    ).toBe("http://app.localhost:3091");
  });

  it("does not leak cloudflared's app.localhost origin into public redirects", () => {
    expect(
      requestRedirectOrigin(
        request("https://app.localhost:3091/recipes", {
          "cf-ray": "test-ray"
        }),
        { localHostname: "app.localhost" }
      )
    ).toBe("https://app.serai.run");
  });

  it("keeps local development redirects local and browser-safe", () => {
    expect(
      requestRedirectOrigin(request("http://0.0.0.0:3091/auth/signout"), {
        localHostname: "app.localhost"
      })
    ).toBe("http://app.localhost:3091");
  });
});
