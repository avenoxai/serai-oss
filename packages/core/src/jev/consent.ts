import { randomUUID } from "node:crypto";
import { hasGovernancePrivilege, resolveActorAccess } from "../access.js";
import { createHarnessProfile, findHarnessProfileByNaturalKey } from "../harness.js";
import { readJevConsentRule, workspaceJevConsent, workspaceModeHarnessProfileId } from "../modes.js";
import { createReceipt, isManualReceipt, manualReceiptMetadata, type ReceiptVoidOnFailureCapable } from "../receipt.js";
import { createResourceVersion } from "../versioning.js";
import type { AgentHarnessProfile, HubDataset, JevConsentRule, ResourceVersionRecord, ToolCallReceipt, UUID } from "../types.js";

import { JEV_DISCLOSURE_VERSION } from "./disclosure.js";
export { JEV_DISCLOSURE_VERSION, JEV_CONSENT_DISCLOSURE } from "./disclosure.js";

/** The workspace's Jev master opt-in, as stored under the mode profile's `rules.jev`. */
export type JevConsent = JevConsentRule;
/** The receipt tool name of a consent decision. */
export const JEV_CONSENT_TOOL = "hub_jev_consent";
const CONSENT_PRODUCER = "jev-consent";
export type JevConsentProfile = AgentHarnessProfile & { rules: AgentHarnessProfile["rules"] & { jev: JevConsent } };
export interface JevConsentStore extends ReceiptVoidOnFailureCapable {
  snapshot(): HubDataset;
  appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt;
  appendHarnessProfile(profile: AgentHarnessProfile): AgentHarnessProfile;
  appendResourceVersion(version: ResourceVersionRecord): ResourceVersionRecord;
}

/**
 * Backends whose snapshot() IS the complete ledger (the process holds the whole file or the whole
 * memory), so a scan of it is authoritative: the only backends where consent admission, the daily
 * budget and the listing seam run. Every other backend (Supabase, the warm mirror) hydrates a
 * window of receipts, so a scan there proves nothing and the arm stays closed.
 */
export const JEV_LEDGER_AUTHORITATIVE_BACKENDS: ReadonlySet<string> = new Set(["in-memory", "jsonl", "sqlite"]);

/** Read consent from one profile; only the workspace's global all-surface row can carry it. */
export function readJevConsent(profile: AgentHarnessProfile | undefined, workspaceId: UUID): JevConsent | undefined {
  return readJevConsentRule(profile, workspaceId);
}
/** Read consent from a dataset. Absent, malformed or foreign state is off. */
export function jevConsentFromDataset(dataset: Pick<HubDataset, "harnessProfiles">, workspaceId: UUID): JevConsent | undefined {
  return workspaceJevConsent(dataset, workspaceId);
}

/**
 * The consent decision in force according to the ledger: the last `hub_jev_consent` decision this
 * writer recorded for the workspace, in ledger order, that no later receipt voids. Ledger order is
 * the dataset's receipt order, which is append order on the snapshot-authoritative backends
 * (in-memory, JSONL, SQLite): the only backends where the arm is allowed to run at all.
 */
export function latestJevConsentDecision(dataset: Pick<HubDataset, "receipts">, workspaceId: UUID): ToolCallReceipt | undefined {
  const voided = new Set<string>();
  for (const receipt of dataset.receipts) {
    if (receipt.workspaceId === workspaceId && typeof receipt.metadata?.voids === "string") voided.add(receipt.metadata.voids);
  }
  let latest: ToolCallReceipt | undefined;
  for (const receipt of dataset.receipts) {
    if (receipt.workspaceId !== workspaceId || receipt.toolName !== JEV_CONSENT_TOOL || receipt.status !== "executed") continue;
    if (!isManualReceipt(receipt) || receipt.metadata?.producer !== CONSENT_PRODUCER || voided.has(receipt.id)) continue;
    latest = receipt;
  }
  return latest;
}

/** Why the arm may not run for a workspace whose control row says on (or does not). */
export type JevConsentAdmission =
  | { readonly admitted: true; readonly consent: JevConsent }
  | { readonly admitted: false; readonly reason: "consent-off" | "decision-not-in-ledger" | "decision-superseded"; readonly consent?: JevConsent };

/**
 * Admission, not just the row. The control row is shared with every other whole-row writer (mode,
 * coach, testing-stage, template install), and each of those writes back the `rules.jev` it read.
 * A writer that read the row before an owner turned consent off can therefore put the old "on"
 * decision back, receipt id and all, and nothing in the row itself can tell. The ledger can: the
 * arm is admitted only while the row's decision IS the newest non-voided consent decision, and was
 * an "on". Anything else (a resurrected row, a decision the ledger in hand does not hold) is closed.
 */
export function jevConsentAdmission(dataset: Pick<HubDataset, "harnessProfiles" | "receipts">, workspaceId: UUID): JevConsentAdmission {
  const consent = workspaceJevConsent(dataset, workspaceId);
  if (consent?.enabled !== true) return { admitted: false, reason: "consent-off", ...(consent ? { consent } : {}) };
  const latest = latestJevConsentDecision(dataset, workspaceId);
  if (!latest) return { admitted: false, reason: "decision-not-in-ledger", consent };
  if (latest.id !== consent.receiptId || latest.metadata?.enabled !== true) return { admitted: false, reason: "decision-superseded", consent };
  return { admitted: true, consent };
}

/** The consent the arm may act on, or undefined: what every arm host's `readConsent` returns. */
export function admittedJevConsent(dataset: Pick<HubDataset, "harnessProfiles" | "receipts">, workspaceId: UUID): JevConsent | undefined {
  const admission = jevConsentAdmission(dataset, workspaceId);
  return admission.admitted ? admission.consent : undefined;
}

/** A failed status receipt that voids `receipt`, in the shape the Supabase settlement seam writes. */
function voidReceipt(receipt: ToolCallReceipt, voidReason: string): ToolCallReceipt {
  const now = new Date().toISOString();
  return {
    ...receipt,
    id: randomUUID(),
    status: "failed",
    startedAt: now,
    completedAt: now,
    outputHash: undefined,
    idempotencyKey: undefined,
    sequence: undefined,
    previousReceiptHash: undefined,
    receiptHash: undefined,
    safeSummary: undefined,
    metadata: { ...(receipt.metadata ?? {}), voids: receipt.id, voidReason }
  };
}

/**
 * Tier-B mutation: explicit owner/admin check, independent of router mode, so `yolo` (which never
 * opens an approval gate) cannot suppress it. Enabling requires acknowledging the disclosure.
 *
 * Where the flag lives: `rules.jev` on the workspace's ONE global all-surface harness profile, the
 * row `agent_harness_profiles_global_surface_idx` allows per workspace and modes.ts owns. The write
 * reads, modifies and writes that row by its existing id. When the workspace has no such row yet it
 * is created under `workspaceModeHarnessProfileId` (the id a later `hub mode set` would mint) and
 * DISABLED, so no hook starts resolving a profile it did not have; every writer that later wants an
 * enabled profile on that key adopts the row (`adoptDormantHarnessProfile`) and keeps `rules.jev`.
 *
 * Ordering: the decision receipt is flushed first, so nothing is published without its audit row.
 * The version and the profile then go out under a receipt-void guard: if either durable write fails,
 * the store's settlement seam restores the prior profile in process and appends a failed receipt
 * voiding the decision, and the flush error reaches the caller. A store that throws synchronously
 * gets the same treatment inline. No local or environment enable path exists.
 */
export async function setJevConsentOnStore(store: JevConsentStore, flush: () => Promise<void>, input: {
  workspaceId: UUID; actorId: UUID; enabled: boolean; acknowledgement?: string;
}): Promise<{ consent: JevConsent; receipt: ToolCallReceipt; profile: JevConsentProfile }> {
  if (typeof input.enabled !== "boolean") throw new TypeError("Jev enabled must be a boolean.");
  const dataset = store.snapshot();
  if (!hasGovernancePrivilege(resolveActorAccess(dataset, input.workspaceId, input.actorId).role)) throw new Error("Jev consent requires an owner or admin seat.");
  if (input.enabled && input.acknowledgement !== JEV_DISCLOSURE_VERSION) throw new Error("Read and acknowledge the Jev disclosure before enabling.");
  const existing = findHarnessProfileByNaturalKey(dataset, { workspaceId: input.workspaceId, surface: "all" });
  const profileId = existing?.id ?? workspaceModeHarnessProfileId(input.workspaceId);
  const changedAt = new Date().toISOString();
  const receipt = store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId, actorId: input.actorId,
    toolName: JEV_CONSENT_TOOL, riskLevel: "write", status: "executed",
    input: { enabled: input.enabled, disclosureVersion: JEV_DISCLOSURE_VERSION, profileId },
    metadata: manualReceiptMetadata(CONSENT_PRODUCER, { action: "consent-decision-recorded", enabled: input.enabled, disclosureVersion: JEV_DISCLOSURE_VERSION, profileId })
  }));
  await flush();
  const consent: JevConsent = { version: JEV_DISCLOSURE_VERSION, workspaceId: input.workspaceId, enabled: input.enabled, receiptId: receipt.id, actorId: input.actorId, changedAt };
  const base: AgentHarnessProfile = existing ?? {
    ...createHarnessProfile({ id: profileId, workspaceId: input.workspaceId, surface: "all" }),
    enabled: false,
    createdAt: changedAt
  };
  const profile: JevConsentProfile = { ...base, rules: { ...base.rules, jev: consent }, updatedAt: changedAt };
  // Compensation re-publishes the row as it was (or, for a row this call created, without consent),
  // so a failed durable write can never leave the process believing consent changed.
  const restore = () => {
    if (existing) {
      store.appendHarnessProfile(existing);
      return;
    }
    const rules: AgentHarnessProfile["rules"] = { ...profile.rules };
    delete rules.jev;
    store.appendHarnessProfile({ ...profile, rules });
  };
  const guard = store.beginReceiptVoidGuard?.();
  try {
    store.appendResourceVersion(createResourceVersion({
      dataset: store.snapshot(), workspaceId: input.workspaceId, actorId: input.actorId,
      resourceKind: "harness-profile", resourceId: profile.id, resourceName: "Workspace mode profile (Jev consent)",
      operation: existing ? "update" : "create", snapshot: { profile },
      changeSummary: `Recorded Jev consent ${input.enabled ? "on" : "off"} on the workspace mode profile.`, sourceReceiptIds: [receipt.id]
    }).version);
    store.appendHarnessProfile(profile);
  } catch (error) {
    // A synchronous store refused a write. Undo whatever part of it the process already holds,
    // then void the decision so the ledger does not claim consent that never became durable.
    const held = workspaceJevConsent(store.snapshot(), input.workspaceId);
    if (held?.receiptId === receipt.id) restore();
    store.appendReceipt(voidReceipt(receipt, "jev-consent-write-failed"));
    await flush().catch(() => undefined);
    throw error;
  }
  store.enqueueReceiptVoidOnFailure?.({ receipt, voidReason: "jev-consent-durable-write-failed", guard, compensate: restore });
  await flush();
  return { consent, receipt, profile };
}
