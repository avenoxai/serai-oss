import { canonicalGitPushUrl, isInputBoundApprovalTool } from "./path-guards.js";
import { GATE_GRANT_TTL_MAX_MINUTES, GATE_GRANT_TTL_MIN_MINUTES } from "./tuning/knobs/policy-ttl.js";
import type { ApprovalRequest } from "./types.js";

export { isInputBoundApprovalTool } from "./path-guards.js";

const fields = ["repoPath", "remote", "branch", "expectedSha", "pushUrl"] as const;

type DisplayApproval = Pick<ApprovalRequest, "toolName" | "inputHash" | "metadata">;

type DeadlineDisplayApproval = Pick<ApprovalRequest, "expiresAt" | "metadata"> & { status: string };

export interface ApprovalDeadlineDisplay {
  label: "Expires" | "Decision deadline" | "Request deadline (approval upper bound)";
  value: string;
}

/**
 * Name `expiresAt` without implying that it is a granted gate's effective expiry.
 *
 * The marker is accepted under the same rule as `gateApprovalLifetimeMarker` (kind, finite
 * number, knob bounds): a marker that validator rejects leaves `expiresAt` as the only deadline
 * `approvalLifetimeState` applies, so the label must stay "Expires" rather than describe a grant
 * window that does not exist. Display only: nothing here decides whether an approval is usable.
 */
export function approvalDeadlineDisplay(approval: DeadlineDisplayApproval): ApprovalDeadlineDisplay | undefined {
  if (typeof approval.expiresAt !== "string" || !Number.isFinite(Date.parse(approval.expiresAt))) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(approval.metadata ?? {}, "lifetime");
  const lifetime = descriptor && "value" in descriptor ? descriptor.value : undefined;
  const grantTtlMinutes: unknown = lifetime && typeof lifetime === "object" && !Array.isArray(lifetime)
    && Object.getOwnPropertyDescriptor(lifetime, "kind")?.value === "gate"
    ? Object.getOwnPropertyDescriptor(lifetime, "grantTtlMinutes")?.value
    : undefined;
  const gate = typeof grantTtlMinutes === "number" && Number.isFinite(grantTtlMinutes)
    && grantTtlMinutes >= GATE_GRANT_TTL_MIN_MINUTES && grantTtlMinutes <= GATE_GRANT_TTL_MAX_MINUTES;
  return {
    label: gate
      ? approval.status === "approved" ? "Request deadline (approval upper bound)" : "Decision deadline"
      : "Expires",
    value: approval.expiresAt
  };
}

/** Read only a complete plain data record; never invoke metadata or input accessors. */
export function boundInputForVerification(approval: DisplayApproval): Record<string, string> | undefined {
  if (!isInputBoundApprovalTool(approval.toolName) || !approval.inputHash) return undefined;
  const raw = Object.getOwnPropertyDescriptor(approval.metadata ?? {}, "boundInput");
  const input = raw && "value" in raw ? raw.value : undefined;
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const keys = Reflect.ownKeys(input);
  if (keys.length !== fields.length || keys.some((key) => typeof key !== "string" || !fields.includes(key as typeof fields[number]))) return undefined;
  const display: Record<string, string> = {};
  for (const field of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(input, field);
    if (!descriptor?.enumerable || !("value" in descriptor) || typeof descriptor.value !== "string") return undefined;
    display[field] = descriptor.value;
  }
  if (canonicalGitPushUrl(display.pushUrl!) !== display.pushUrl) return undefined;
  return display;
}

/** Flat string fields serialize exactly like stableJson, without a Node dependency in the browser. */
export function boundInputVerificationJson(input: Record<string, string>): string {
  return JSON.stringify(Object.fromEntries(Object.entries(input).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)));
}

export function verifiedBoundInput(approval: DisplayApproval, hash: (input: Record<string, string>) => string): Record<string, string> | undefined;
export function verifiedBoundInput(approval: DisplayApproval, hash: (input: Record<string, string>) => Promise<string>): Promise<Record<string, string> | undefined> | undefined;
export function verifiedBoundInput(approval: DisplayApproval, hash: (input: Record<string, string>) => string | Promise<string>): Record<string, string> | Promise<Record<string, string> | undefined> | undefined {
  const display = boundInputForVerification(approval);
  if (!display) return undefined;
  const digest = hash(display);
  const expected = approval.inputHash;
  return typeof digest === "string" ? (digest === expected ? display : undefined)
    : digest.then((value) => value === expected ? display : undefined);
}

/** Keep bidirectional text and terminal controls visible rather than interpreting them. */
export function escapeApprovalDisplayValue(value: string): string {
  return Array.from(value, (point) => {
    const code = point.codePointAt(0)!;
    return code >= 0x20 && code <= 0x7e ? point : `\\u{${code.toString(16)}}`;
  }).join("");
}
