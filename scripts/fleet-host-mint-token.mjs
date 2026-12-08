#!/usr/bin/env node

import { createHmac, randomUUID } from "node:crypto";
import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireUuid(value, flag) {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw new Error(`${flag} requires a UUID.`);
  }
  return value;
}

function envValue(contents, key) {
  const prefix = `${key}=`;
  const line = contents.split(/\r?\n/).find((candidate) => candidate.startsWith(prefix));
  if (line === undefined) return undefined;
  const value = line.slice(prefix.length).trim();
  if (
    value.length >= 2
    && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function encodeBase64Url(value) {
  return Buffer.from(value).toString("base64url");
}

function mintToken({ secret, userId, workspaceId, projectId, actorId, expiresInSeconds }) {
  const issuedAt = Math.floor(Date.now() / 1000);
  const claims = {
    aud: "authenticated",
    role: "authenticated",
    iss: "serai",
    sub: userId,
    workspace_id: workspaceId,
    project_id: projectId,
    actor_id: actorId,
    iat: issuedAt,
    exp: issuedAt + expiresInSeconds,
    jti: randomUUID()
  };
  const header = { alg: "HS256", typ: "JWT" };
  const unsigned = `${encodeBase64Url(JSON.stringify(header))}.${encodeBase64Url(JSON.stringify(claims))}`;
  const signature = createHmac("sha256", secret).update(unsigned).digest("base64url");
  return { token: `${unsigned}.${signature}`, claims };
}

function rewriteToken(envFile, contents, token) {
  const tokenLine = /(^|\n)SERAI_HUB_TOKEN=[^\r\n]*(?=\r?\n|$)/;
  const newline = contents.includes("\r\n") ? "\r\n" : "\n";
  const updated = tokenLine.test(contents)
    ? contents.replace(tokenLine, (_match, prefix) => `${prefix}SERAI_HUB_TOKEN=${token}`)
    : `${contents}${contents.length > 0 && !contents.endsWith("\n") ? newline : ""}SERAI_HUB_TOKEN=${token}${newline}`;
  const temporaryPath = `${envFile}.tmp`;
  writeFileSync(temporaryPath, updated, { encoding: "utf8", mode: 0o600 });
  chmodSync(temporaryPath, 0o600);
  renameSync(temporaryPath, envFile);
}

function main() {
  const { values } = parseArgs({
    options: {
      "env-file": { type: "string", default: "./.env" },
      config: { type: "string", default: "./.serai/config.json" },
      user: { type: "string" },
      actor: { type: "string" },
      "expires-seconds": { type: "string", default: "21600" }
    },
    allowPositionals: false,
    strict: true
  });

  const userId = requireUuid(values.user, "--user");
  const actorId = requireUuid(values.actor, "--actor");
  const expiresInSeconds = Number(values["expires-seconds"]);
  if (!Number.isInteger(expiresInSeconds) || expiresInSeconds < 60 || expiresInSeconds > 86400) {
    throw new Error("--expires-seconds must be an integer from 60 to 86400.");
  }

  const envFile = values["env-file"];
  const configFile = values.config;
  const envContents = readFileSync(envFile, "utf8");
  const secret = envValue(envContents, "SERAI_HUB_TOKEN_SECRET")
    || envValue(envContents, "SUPABASE_JWT_SECRET");
  if (!secret) {
    throw new Error(`No hub token secret found in ${envFile}; set SERAI_HUB_TOKEN_SECRET or SUPABASE_JWT_SECRET.`);
  }

  const config = JSON.parse(readFileSync(configFile, "utf8"));
  const workspaceId = requireUuid(config?.workspace, `${configFile} workspace`);
  const projectId = requireUuid(config?.project, `${configFile} project`);
  const minted = mintToken({ secret, userId, workspaceId, projectId, actorId, expiresInSeconds });

  rewriteToken(envFile, envContents, minted.token);
  process.stdout.write(`${JSON.stringify({
    expiresAt: new Date(minted.claims.exp * 1000).toISOString(),
    jti: minted.claims.jti
  })}\n`);
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
