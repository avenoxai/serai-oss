import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { getHubTokenSecret } from "@serai/core";

const CURSOR_DOMAIN = "serai.graph-head-cursor.v1\0";
const CURSOR_VERSION = 1 as const;
const CURSOR_TTL_SECONDS = 300;
const MAX_CURSOR_TTL_SECONDS = 600;
const MAX_OFFSET = 100000;
const SHA256_HEX = /^[0-9a-f]{64}$/;

const QUERY_CONTRACT = JSON.stringify({
  pageSize: 300,
  includeGlobal: true,
  schema: "graph-version-heads-v1",
  kinds: ["context-source", "document", "fact", "integration", "mcp-connection", "memory", "skill", "tool"]
});

export const GRAPH_VERSION_HEAD_QUERY_HASH = createHash("sha256").update(QUERY_CONTRACT).digest("hex");

export type GraphVersionHeadCursorPayload = {
  v: 1;
  digest: string;
  offset: number;
  queryHash: string;
  scopeHash: string;
  viewerHash: string;
  issuedAt: number;
  expiresAt: number;
};

export type GraphVersionHeadCursorBinding = {
  workspaceId: string;
  projectId: string;
  ownerId: string;
  actorId: string;
};

export class GraphVersionHeadCursorError extends Error {
  readonly code = "invalid_continuation";
  constructor() {
    super("The graph continuation is invalid or expired.");
    this.name = "GraphVersionHeadCursorError";
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function bindingHashes(binding: GraphVersionHeadCursorBinding): { scopeHash: string; viewerHash: string } {
  return {
    scopeHash: sha256(JSON.stringify([binding.workspaceId, binding.projectId])),
    viewerHash: sha256(JSON.stringify([binding.ownerId, binding.actorId]))
  };
}

function resolveSecret(secret: string | undefined): string {
  const value = secret ?? getHubTokenSecret();
  if (!value?.trim()) throw new Error("Graph continuation signing is unavailable.");
  return value;
}

function sign(payload: string, secret: string): string {
  return createHmac("sha256", secret).update(CURSOR_DOMAIN).update(payload).digest("base64url");
}

function safeEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

function isSafeEpoch(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function decodePayload(encoded: string): GraphVersionHeadCursorPayload {
  try {
    const decoded = Buffer.from(encoded, "base64url").toString("utf8");
    const value = JSON.parse(decoded) as Partial<GraphVersionHeadCursorPayload>;
    if (value.v !== CURSOR_VERSION || !SHA256_HEX.test(String(value.digest))
      || !Number.isSafeInteger(value.offset) || Number(value.offset) < 0 || Number(value.offset) > MAX_OFFSET
      || value.queryHash !== GRAPH_VERSION_HEAD_QUERY_HASH || !SHA256_HEX.test(String(value.scopeHash))
      || !SHA256_HEX.test(String(value.viewerHash)) || !isSafeEpoch(value.issuedAt) || !isSafeEpoch(value.expiresAt)
      || Number(value.expiresAt) <= Number(value.issuedAt)
      || Number(value.expiresAt) - Number(value.issuedAt) > MAX_CURSOR_TTL_SECONDS) throw new Error("shape");
    return value as GraphVersionHeadCursorPayload;
  } catch {
    throw new GraphVersionHeadCursorError();
  }
}

export function mintGraphVersionHeadCursor(input: {
  digest: string;
  offset: number;
  binding: GraphVersionHeadCursorBinding;
  now?: Date;
  secret?: string;
}): string {
  if (!SHA256_HEX.test(input.digest) || !Number.isSafeInteger(input.offset) || input.offset < 0 || input.offset > MAX_OFFSET) {
    throw new GraphVersionHeadCursorError();
  }
  const now = Math.floor((input.now ?? new Date()).getTime() / 1000);
  const payload: GraphVersionHeadCursorPayload = {
    v: CURSOR_VERSION,
    digest: input.digest,
    offset: input.offset,
    queryHash: GRAPH_VERSION_HEAD_QUERY_HASH,
    ...bindingHashes(input.binding),
    issuedAt: now,
    expiresAt: now + CURSOR_TTL_SECONDS
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `v1.${encoded}.${sign(encoded, resolveSecret(input.secret))}`;
}

export function verifyGraphVersionHeadCursor(
  token: string,
  binding: GraphVersionHeadCursorBinding,
  options: { now?: Date; secret?: string } = {}
): GraphVersionHeadCursorPayload {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1" || !parts[1] || !parts[2]) throw new GraphVersionHeadCursorError();
  const secret = resolveSecret(options.secret);
  if (!safeEqual(parts[2], sign(parts[1], secret))) throw new GraphVersionHeadCursorError();
  const payload = decodePayload(parts[1]);
  const expected = bindingHashes(binding);
  const now = Math.floor((options.now ?? new Date()).getTime() / 1000);
  if (payload.expiresAt <= now || payload.issuedAt > now + 60
    || !safeEqual(payload.scopeHash, expected.scopeHash) || !safeEqual(payload.viewerHash, expected.viewerHash)) {
    throw new GraphVersionHeadCursorError();
  }
  return payload;
}
