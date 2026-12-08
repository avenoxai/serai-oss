import { z } from "zod";

export const publicInvocationIdentitySchema = {
  toolName: z.string().optional(),
  connectionRef: z.string().optional(),
  providerToolName: z.string().optional(),
  resumeHandle: z.string().optional(),
  hostTransport: z.literal("offer").optional(),
  hostTransportTtlMs: z.number().finite().optional()
};

export type PublicInvocationIdentity =
  | { kind: "resume"; resumeHandle: string }
  | {
      kind: "catalog";
      toolName: string;
      hostTransport?: "offer";
      hostTransportTtlMs?: number;
    }
  | {
      kind: "passthrough";
      connectionRef?: string;
      providerToolName: string;
      hostTransport?: "offer";
      hostTransportTtlMs?: number;
    };

function optionalString(input: Record<string, unknown>, field: string): string | undefined {
  const value = input[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`hub_invoke_tool requires ${field} to be a non-empty string.`);
  }
  return value.trim();
}

export function normalizePublicInvocationIdentity(input: Record<string, unknown>): PublicInvocationIdentity {
  const toolName = optionalString(input, "toolName");
  const connectionRef = optionalString(input, "connectionRef");
  const providerToolName = optionalString(input, "providerToolName");
  const resumeHandle = optionalString(input, "resumeHandle");
  const hostTransport = input.hostTransport;
  const hostTransportTtlMs = input.hostTransportTtlMs;

  if (hostTransport !== undefined && hostTransport !== "offer") {
    throw new Error(`Unsupported hostTransport: ${String(hostTransport)}.`);
  }
  if (hostTransportTtlMs !== undefined && (typeof hostTransportTtlMs !== "number" || !Number.isFinite(hostTransportTtlMs))) {
    throw new Error("Unsupported hostTransportTtlMs: expected a finite number.");
  }
  if (hostTransportTtlMs !== undefined && hostTransport !== "offer") {
    throw new Error('hostTransportTtlMs without hostTransport:"offer" is not accepted.');
  }

  if (resumeHandle) {
    const conflicting = [
      "toolName",
      "connectionRef",
      "providerToolName",
      "toolInput",
      "approvalId",
      "idempotencyKey",
      "hostTransport",
      "hostTransportTtlMs",
      "enrichment"
    ].filter((field) => input[field] !== undefined);
    if (conflicting.length > 0) {
      throw new Error(`resumeHandle combined with ${conflicting.join(", ")} is not accepted.`);
    }
    return { kind: "resume", resumeHandle };
  }

  if (toolName && (connectionRef || providerToolName)) {
    throw new Error("toolName combined with connectionRef or providerToolName is not accepted.");
  }
  if (connectionRef && !providerToolName) {
    throw new Error("hub_invoke_tool requires both connectionRef and providerToolName for passthrough.");
  }

  const transport: { hostTransport?: "offer"; hostTransportTtlMs?: number } = {
    ...(hostTransport === "offer" ? { hostTransport } : {}),
    ...(typeof hostTransportTtlMs === "number" ? { hostTransportTtlMs } : {})
  };
  if (toolName) return { kind: "catalog", toolName, ...transport };
  if (providerToolName) {
    return {
      kind: "passthrough",
      ...(connectionRef ? { connectionRef } : {}),
      providerToolName,
      ...transport
    };
  }
  throw new Error("hub_invoke_tool requires toolName, connectionRef/providerToolName, or resumeHandle.");
}
