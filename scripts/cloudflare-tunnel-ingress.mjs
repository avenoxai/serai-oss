#!/usr/bin/env node
// Idempotently configure the Cloudflare Tunnel ingress so the serai.run hostname
// routes to the in-network serai-web:3091 service.
//
// Why this script exists: the docker-compose tunnel runs with --token, which is
// a "remotely-managed" tunnel — cloudflared expects its ingress config to live
// on the Cloudflare side (not a local config.yml). Without this, traffic returns
// 503/404 even when the tunnel connection is healthy.
//
// AUTH (important): this PUTs to the Cloudflare REST API, which needs a real
// **API token** with `Account → Cloudflare Tunnel → Edit`. The tunnel CONNECTOR
// token (CLOUDFLARE_TUNNEL_TOKEN) is NOT valid REST auth — using it returns
// `9106 Authentication failed`. It only authenticates the connector itself.
// We resolve an API token in this order:
//   1. CLOUDFLARE_API_TOKEN env
//   2. the token cloudflared embeds in ~/.cloudflared/cert.pem at `tunnel login`
// The account + tunnel IDs are still decoded from CLOUDFLARE_TUNNEL_TOKEN.
//
// Hostnames: SERAI_TUNNEL_HOSTNAME is a comma-separated list (default
// "serai.run"); every entry maps to SERVICE. SERAI_MCP_TUNNEL_HOSTNAME, if set,
// adds the MCP route. Safe to run repeatedly.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { isMainModule } from "./lib/script-entry.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

function loadDotEnvFallback() {
  if (process.env.CLOUDFLARE_TUNNEL_TOKEN) return;
  try {
    const dotenv = readFileSync(resolve(HERE, "..", ".env"), "utf8");
    for (const rawLine of dotenv.split("\n")) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      const value = line.slice(eq + 1).trim();
      if (!(key in process.env)) process.env[key] = value;
    }
  } catch {
    // .env is optional when env is already injected (e.g. systemd service)
  }
}

// The connector token is base64(JSON({a: accountId, t: tunnelId, s: secret})).
export function decodeConnectorToken(token) {
  const parsed = JSON.parse(Buffer.from(token, "base64").toString("utf8"));
  return { accountId: parsed.a, tunnelId: parsed.t };
}

// cloudflared embeds an API token inside cert.pem (the credential it uses for
// `tunnel route dns` etc.). Extract it so operators don't need a second token.
export function apiTokenFromCert(certPath) {
  try {
    const pem = readFileSync(certPath, "utf8");
    const m = pem.match(/-----BEGIN ARGO TUNNEL TOKEN-----([\s\S]*?)-----END ARGO TUNNEL TOKEN-----/);
    if (!m) return null;
    const json = JSON.parse(Buffer.from(m[1].replace(/\s/g, ""), "base64").toString("utf8"));
    return json.apiToken ?? null;
  } catch {
    return null;
  }
}

function resolveApiToken() {
  if (process.env.CLOUDFLARE_API_TOKEN) return process.env.CLOUDFLARE_API_TOKEN;
  return apiTokenFromCert(resolve(homedir(), ".cloudflared", "cert.pem"));
}

// Build the ingress rule list. Pure + exported for tests. The catch-all 404 rule
// must always be last; hostnames are de-duped preserving order.
export function buildIngress(hostnames, service, extras = []) {
  const seen = new Set();
  const rules = [];
  for (const hostname of hostnames) {
    const h = hostname.trim();
    if (!h || seen.has(h)) continue;
    seen.add(h);
    rules.push({ hostname: h, service });
  }
  for (const e of extras) {
    if (!e?.hostname || seen.has(e.hostname)) continue;
    seen.add(e.hostname);
    rules.push({ hostname: e.hostname, service: e.service });
  }
  rules.push({ service: "http_status:404" });
  return rules;
}

async function main() {
  loadDotEnvFallback();

  const TOKEN = process.env.CLOUDFLARE_TUNNEL_TOKEN;
  const HOSTNAMES = (process.env.SERAI_TUNNEL_HOSTNAME ?? "serai.run").split(",");
  const SERVICE = process.env.SERAI_TUNNEL_SERVICE ?? "http://serai-web:3091";

  // Optional: publish the Claude Managed Agents MCP HTTP target as a second route.
  const MCP_HOSTNAME = process.env.SERAI_MCP_TUNNEL_HOSTNAME;
  const MCP_SERVICE =
    process.env.SERAI_MCP_TUNNEL_SERVICE ??
    `http://serai-mcp:${process.env.SERAI_MCP_HTTP_PORT ?? "3092"}`;

  if (!TOKEN) {
    console.error("✗ Missing CLOUDFLARE_TUNNEL_TOKEN in env or .env (needed for account/tunnel IDs)");
    process.exit(1);
  }

  const apiToken = resolveApiToken();
  if (!apiToken) {
    console.error("✗ No API token. Set CLOUDFLARE_API_TOKEN, or run `cloudflared tunnel login`");
    console.error("  so an API token is embedded in ~/.cloudflared/cert.pem.");
    console.error("  (The connector token CLOUDFLARE_TUNNEL_TOKEN is NOT valid REST auth — it 9106s.)");
    process.exit(1);
  }

  const { accountId, tunnelId } = decodeConnectorToken(TOKEN);
  const extras = MCP_HOSTNAME ? [{ hostname: MCP_HOSTNAME, service: MCP_SERVICE }] : [];
  const ingress = buildIngress(HOSTNAMES, SERVICE, extras);

  console.log(`→ account=${accountId} tunnel=${tunnelId}`);
  for (const rule of ingress) {
    if (rule.hostname) console.log(`→ ingress: ${rule.hostname} → ${rule.service}`);
  }

  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/cfd_tunnel/${tunnelId}/configurations`;
  const res = await fetch(url, {
    method: "PUT",
    headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ config: { ingress } })
  });

  const result = await res.json();
  if (!result.success) {
    console.error("✗ ingress push failed");
    console.error(JSON.stringify(result, null, 2));
    process.exit(1);
  }

  console.log(`✓ ingress v${result.result.version} applied`);
  console.log("  cloudflared picks this up within ~30s (or restart the tunnel container).");
}

// Only run when invoked directly, so the pure helpers above stay importable.
if (isMainModule(import.meta.url)) {
  await main();
}
