import type { NextRequest } from "next/server";
import { browserSafeOrigin } from "./auth-routing";

const DEFAULT_PUBLIC_HUB_ORIGIN = "https://app.serai.run";
const TRUSTED_PUBLIC_HOSTS = new Set(["app.serai.run", "serai.run", "www.serai.run"]);
const TRUSTED_LOCAL_HOSTS = new Set(["app", "app.localhost", "localhost", "127.0.0.1", "::1"]);
const CONTROL_CHARS = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(31)}${String.fromCharCode(127)}]`);

function firstHeaderValue(value: string | null): string | undefined {
  return value?.split(",")[0]?.trim() || undefined;
}

function normalizeHostHeader(value: string | null): string | undefined {
  const host = firstHeaderValue(value);
  if (!host) return undefined;
  if (CONTROL_CHARS.test(host) || host.includes("/") || host.includes("\\") || host.includes("://")) {
    return undefined;
  }
  try {
    return new URL(`https://${host}`).host.toLowerCase();
  } catch {
    return undefined;
  }
}

function normalizeProtoHeader(value: string | null): "http" | "https" | undefined {
  const proto = firstHeaderValue(value)?.replace(/:$/, "").toLowerCase();
  if (proto === "http" || proto === "https") return proto;
  return undefined;
}

function hostnameFromHost(host: string): string | undefined {
  try {
    return new URL(`https://${host}`).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function configuredPublicHostname(): string | undefined {
  try {
    return new URL(process.env.NEXT_PUBLIC_APP_URL ?? DEFAULT_PUBLIC_HUB_ORIGIN).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function isTrustedRedirectHost(host: string | undefined): boolean {
  if (!host) return false;
  const hostname = hostnameFromHost(host);
  if (!hostname) return false;
  return TRUSTED_PUBLIC_HOSTS.has(hostname) || TRUSTED_LOCAL_HOSTS.has(hostname) || hostname === configuredPublicHostname();
}

function publicHubOrigin(): string {
  try {
    const url = new URL(process.env.NEXT_PUBLIC_APP_URL ?? DEFAULT_PUBLIC_HUB_ORIGIN);
    if (url.protocol !== "http:" && url.protocol !== "https:") return DEFAULT_PUBLIC_HUB_ORIGIN;
    return url.origin;
  } catch {
    return DEFAULT_PUBLIC_HUB_ORIGIN;
  }
}

function requestProto(request: NextRequest): "http" | "https" {
  return normalizeProtoHeader(request.headers.get("x-forwarded-proto")) ?? (request.nextUrl.protocol === "http:" ? "http" : "https");
}

function trustedHeaderOrigin(request: NextRequest): string | undefined {
  const proto = requestProto(request);
  const forwardedHost = normalizeHostHeader(request.headers.get("x-forwarded-host"));
  if (isTrustedRedirectHost(forwardedHost)) return `${proto}://${forwardedHost}`;
  const host = normalizeHostHeader(request.headers.get("host"));
  if (isTrustedRedirectHost(host)) return `${proto}://${host}`;
  return undefined;
}

function isTunnelLocalhost(origin: string): boolean {
  try {
    const url = new URL(origin);
    return url.hostname === "app.localhost" && url.port === "3091";
  } catch {
    return false;
  }
}

function isTrustedOrigin(origin: string): boolean {
  try {
    return isTrustedRedirectHost(new URL(origin).host);
  } catch {
    return false;
  }
}

export function requestRedirectOrigin(
  request: NextRequest,
  options: { localHostname?: "localhost" | "app.localhost" } = {}
): string {
  const safeOrigin = browserSafeOrigin(trustedHeaderOrigin(request) ?? request.nextUrl.origin, options);
  // cloudflared can expose the internal origin host to Next (`app.localhost:3091`). Never leak
  // that private service name into a public Location header.
  if (isTunnelLocalhost(safeOrigin) && request.headers.has("cf-ray")) {
    return publicHubOrigin();
  }
  if (!isTrustedOrigin(safeOrigin)) return publicHubOrigin();
  return safeOrigin;
}
