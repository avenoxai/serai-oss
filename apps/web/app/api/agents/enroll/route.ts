import { timingSafeEqual } from "node:crypto";
import {
  claimExpiry,
  createRuntimeStore,
  demoDataset,
  generateAgentToken,
  generateClaimCode,
  hasSupabaseRuntimeEnv,
  hashClaimCode,
  hashSecret,
  previewClaimCode,
  previewToken,
  type AgentConnectionMode,
  type AgentRuntimeFamily,
  type AgentSurface
} from "@serai/core";
import { NextResponse } from "next/server";
import { buildAgentClaimUrl } from "@/lib/agent-claim-url";
import { readBoundedJsonBody, requireJsonObjectBody } from "@/lib/http-bounds";

// Agent-first enrollment over HTTP. Intentionally UNauthenticated (an agent connects before its
// owner has an account), but gated by a bootstrap key so the public anon key alone cannot spam
// provisional workspaces. The primary enroll path is `hub connect` (service-role runtime); this
// HTTP route is for remote MCP/agent clients. The token + claim code are returned exactly ONCE.

const ALLOWED_SURFACES = new Set<AgentSurface>([
  "mcp",
  "cli",
  "skill",
  "web",
  "codex",
  "claude-code",
  "chatgpt-desktop",
  "claude-desktop",
  "cursor",
  "hermes",
  "flowly",
  "openclaw",
  "claude-managed-agent"
]);

const ALLOWED_RUNTIME_FAMILIES = new Set<AgentRuntimeFamily>([
  "coding-agent",
  "desktop-agent",
  "automation-runtime",
  "ide-agent",
  "generic-agent"
]);

const ALLOWED_CONNECTION_MODES = new Set<AgentConnectionMode>(["cli", "mcp", "skill", "webhook", "hybrid"]);
const AGENT_ENROLL_BODY_MAX_BYTES = 16 * 1024;

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function titleCase(surface: string): string {
  return surface
    .split("-")
    .map((part) => (part ? part[0]!.toUpperCase() + part.slice(1) : part))
    .join(" ");
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function parseEnumValue<T extends string>(
  value: unknown,
  allowed: ReadonlySet<T>,
  field: string
): T | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new Error(`Unsupported ${field}.`);
  const normalized = optionalString(value);
  if (normalized === undefined) return undefined;
  if (allowed.has(normalized as T)) return normalized as T;
  throw new Error(`Unsupported ${field}.`);
}

export async function POST(request: Request) {
  const bootstrapKey = process.env.SERAI_ENROLL_BOOTSTRAP_KEY;
  if (!bootstrapKey) {
    return NextResponse.json(
      { error: "Agent enrollment over HTTP is disabled. Use `hub connect` from the agent's machine." },
      { status: 503 }
    );
  }
  const provided = request.headers.get("x-serai-enroll-key") ?? "";
  if (!safeEqual(provided, bootstrapKey)) {
    return NextResponse.json({ error: "Invalid enrollment key." }, { status: 401 });
  }

  // Valid JSON can still be null, an array or a scalar. Such a body names no field, so it is refused
  // with a fixed invalid_payload (the owner enroll API's answer) rather than read as the empty body;
  // an absent body is still {} and keeps the default enrollment.
  const parsed = requireJsonObjectBody(await readBoundedJsonBody(request, { maxBytes: AGENT_ENROLL_BODY_MAX_BYTES }));
  if (parsed.error) return parsed.error;
  const body = parsed.body as {
    surface?: unknown;
    label?: unknown;
    displayName?: unknown;
    runtimeFamily?: unknown;
    connectionMode?: unknown;
  };

  let surface: AgentSurface;
  let runtimeFamily: AgentRuntimeFamily | undefined;
  let connectionMode: AgentConnectionMode | undefined;
  try {
    surface = parseEnumValue(body.surface, ALLOWED_SURFACES, "surface") ?? "cli";
    runtimeFamily = parseEnumValue(body.runtimeFamily, ALLOWED_RUNTIME_FAMILIES, "runtime family");
    connectionMode = parseEnumValue(body.connectionMode, ALLOWED_CONNECTION_MODES, "connection mode");
  } catch (error) {
    return NextResponse.json({ error: (error as Error).message }, { status: 400 });
  }
  const label = optionalString(body.label) ?? titleCase(surface);
  const displayName = optionalString(body.displayName) ?? label;

  const token = generateAgentToken();
  const code = generateClaimCode();
  const origin = new URL(request.url).origin;
  const claimUrl = buildAgentClaimUrl(process.env.NEXT_PUBLIC_APP_URL ?? origin, code);

  if (!hasSupabaseRuntimeEnv()) {
    // No service-role backend wired — we can hand back a token + code so the UX flows, but the
    // enrollment cannot be persisted. Surface that honestly rather than silently no-op.
    return NextResponse.json(
      { error: "Enrollment backend is not configured (service-role key missing)." },
      { status: 503 }
    );
  }

  const store = createRuntimeStore(demoDataset);
  const result = await store.enrollAgent({
    surface,
    label,
    displayName,
    runtimeFamily,
    connectionMode,
    tokenHash: hashSecret(token),
    tokenPreview: previewToken(token),
    claimCodeHash: hashClaimCode(code),
    claimCodePreview: previewClaimCode(code)
  });

  return NextResponse.json(
    {
      data: {
        agentToken: token,
        claimCode: code,
        claimUrl,
        agentId: result.agentId,
        claimExpiresAt: result.claimExpiresAt ?? claimExpiry(new Date(), 1440)
      }
    },
    { status: 201 }
  );
}
