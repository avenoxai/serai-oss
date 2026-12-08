import { randomUUID } from "node:crypto";
import { findHarnessProfileByNaturalKey } from "../harness.js";
import { workspaceJevConsent } from "../modes.js";
import { findSecretPlaceholders, hasWorkspaceSecret } from "../secrets.js";
import type { HubStore } from "../store.js";
import type { HubDataset, ToolCallReceipt, UUID } from "../types.js";
import { JEV_LEDGER_AUTHORITATIVE_BACKENDS, jevConsentAdmission, setJevConsentOnStore, type JevConsentStore } from "./consent.js";
import { JEV_CONSENT_DISCLOSURE, JEV_DISCLOSURE_VERSION } from "./disclosure.js";
import { JEV_CREDENTIAL_REF } from "./protocol.js";

/*
 * issue-42 host bindings, reached only through the `@serai/core/jev` subpath (the package barrel
 * exports no `jev/*` module). Statically this imports the consent reader/writer and the protocol
 * constants; the scorer itself (journal, runner, client, privacy) is loaded with dynamic import()
 * only once a workspace's consent is admitted and the listing seam has somewhere to record. Other
 * commands never load this module: the CLI imports it only for `hub jev-consent` and for a
 * receipt listing whose workspace row says on.
 */

export { JEV_CONSENT_DISCLOSURE, JEV_DISCLOSURE_VERSION };

/** The one credential the scorer reads, by name: a WORKSPACE-scoped secret, never a project one. */
const JEV_KEY_NAME = findSecretPlaceholders(JEV_CREDENTIAL_REF)[0]!;

/** Why nothing can be recorded for a workspace right now, in the order a reader should fix them. */
export type JevRecordingBlocker = "consent-off" | "decision-superseded" | "decision-not-in-ledger" | "backend-not-wired" | "no-workspace-key";

/** Whether the arm can record anything here at all: the flag alone does not say. */
export interface JevRecordingAvailability {
  readonly available: boolean;
  readonly blockers: readonly JevRecordingBlocker[];
  /** One plain sentence per blocker. */
  readonly detail: readonly string[];
}

/** What any seat may read about the master flag: the state, who set it, and what it means. */
export interface JevConsentStatus {
  /** The owner's decision as the control row holds it. See `recording` for whether anything runs. */
  readonly enabled: boolean;
  readonly disclosureVersion: typeof JEV_DISCLOSURE_VERSION;
  readonly disclosure: string;
  /** The workspace control profile carrying `rules.jev`, when the workspace has one. */
  readonly controlProfileId?: string;
  /** The decision currently in force, when one was ever recorded. */
  readonly decision?: { readonly receiptId: string; readonly actorId: string; readonly changedAt: string };
  readonly recording: JevRecordingAvailability;
}

/** A store, or anything that can say what it is and show its dataset. */
export interface JevStatusSource {
  snapshot(): Pick<HubDataset, "harnessProfiles" | "receipts" | "encryptedPayloads">;
  readonly capabilities: { readonly backendKind: string };
}

const BLOCKER_DETAIL: Record<Exclude<JevRecordingBlocker, "backend-not-wired">, string> = {
  "consent-off": "Consent is off: nothing is sent or recorded.",
  "decision-superseded":
    "The control row says on, but it is not the newest consent decision in the ledger (a writer that read the row earlier put an older decision back): the arm stays closed until an owner or admin runs `hub jev-consent on` or `off` again.",
  "decision-not-in-ledger": "The control row says on, but this ledger holds no matching consent decision: the arm stays closed.",
  "no-workspace-key":
    "No workspace-scoped JEV_API_KEY secret, so nothing is sent. `hub secret set` inside a bound repo writes a project-scoped secret, which the scorer does not read."
};

/**
 * Whether this backend, this ledger and this workspace's key let the arm record anything. On a
 * backend whose ledger is only a window (Supabase, the warm mirror) the listing does not read
 * consent and the daily draw budget cannot be counted, so the arm is dark there however the flag is
 * set; the key and ledger checks are skipped because a windowed snapshot cannot prove either.
 */
export function jevRecordingAvailability(source: JevStatusSource, workspaceId: UUID): JevRecordingAvailability {
  const dataset = source.snapshot();
  const blockers: JevRecordingBlocker[] = [];
  const detail: string[] = [];
  const backendKind = source.capabilities.backendKind;
  if (!JEV_LEDGER_AUTHORITATIVE_BACKENDS.has(backendKind)) {
    if (workspaceJevConsent(dataset, workspaceId)?.enabled !== true) {
      blockers.push("consent-off"); detail.push(BLOCKER_DETAIL["consent-off"]);
    }
    blockers.push("backend-not-wired");
    detail.push(`This backend (${backendKind}) hydrates a windowed ledger: the receipt listing does not read consent here and the daily draw budget cannot be counted, so nothing is sent or recorded.`);
    return { available: false, blockers, detail };
  }
  const admission = jevConsentAdmission(dataset, workspaceId);
  if (!admission.admitted) { blockers.push(admission.reason); detail.push(BLOCKER_DETAIL[admission.reason]); }
  if (!hasWorkspaceSecret({ snapshot: () => dataset as HubDataset }, { workspaceId, name: JEV_KEY_NAME })) {
    blockers.push("no-workspace-key"); detail.push(BLOCKER_DETAIL["no-workspace-key"]);
  }
  return { available: blockers.length === 0, blockers, detail };
}

export function jevConsentStatus(source: JevStatusSource, workspaceId: UUID): JevConsentStatus {
  const dataset = source.snapshot();
  const consent = workspaceJevConsent(dataset, workspaceId);
  const control = findHarnessProfileByNaturalKey(dataset, { workspaceId, surface: "all" });
  return {
    enabled: consent?.enabled === true,
    disclosureVersion: JEV_DISCLOSURE_VERSION,
    disclosure: JEV_CONSENT_DISCLOSURE,
    ...(control ? { controlProfileId: control.id } : {}),
    ...(consent ? { decision: { receiptId: consent.receiptId, actorId: consent.actorId, changedAt: consent.changedAt } } : {}),
    recording: jevRecordingAvailability(source, workspaceId)
  };
}

/**
 * Flip the master flag for an owner/admin seat (checked inside, independent of router mode) and
 * report the resulting state. Enabling requires `acknowledgement` to equal the disclosure version.
 * Writes one `hub_jev_consent` receipt and one harness-profile version, voided on durable failure.
 */
export async function changeJevConsent(store: JevConsentStore & Pick<HubStore, "capabilities">, flush: () => Promise<void>, input: {
  workspaceId: UUID;
  actorId: UUID;
  enabled: boolean;
  acknowledgement?: string;
}): Promise<JevConsentStatus & { readonly receiptId: string }> {
  const result = await setJevConsentOnStore(store, flush, input);
  return { ...jevConsentStatus(store, input.workspaceId), receiptId: result.receipt.id };
}

export type JevShadowStore = Pick<HubStore, "snapshot" | "capabilities" | "appendReceipt" | "ensureScopedReceiptLoadedById">;

/** What a caller learns from one shadow read: never a changed decision, only what was recorded. */
export interface JevShadowOutcome {
  readonly audit: "disabled" | "stored" | "replayed" | "unavailable" | "not-recorded" | "claim-retained";
  readonly fallbackReason?: string;
  readonly drawReceiptId?: string;
}

/**
 * The receipt-notability proof seam, wired to the CLI receipt listing: a read path that is neither
 * a hook nor a governance decision. The caller has ALREADY built the listing it will print; this
 * records the scorer's numbers beside the recency digest of the listed receipts and changes nothing
 * the user sees. Before any scorer module loads, and before anything is read from the journal,
 * written, flushed or sent, it returns:
 * - `disabled` with no actor, with consent not on in `store`'s own dataset, or with a row whose
 *   decision is not the ledger's newest (see consent.ts jevConsentAdmission);
 * - `unavailable` / `backend-not-wired` on a backend whose ledger is a window (Supabase, the
 *   read-only warm mirror `hub receipts` may be served from): nothing there can admit or count;
 * - `not-recorded` / `credentials-unavailable` when the workspace holds no workspace-scoped key, so
 *   a keyless workspace does not write a claim and a failed draw on every listing.
 *
 * `fetch` is the host's transport; the key is resolved from `store`'s vault through the one
 * credential seam. Never throws: any failure is the incumbent plus a recorded or reported fallback.
 */
export async function recordReceiptListingShadow(input: {
  readonly store: JevShadowStore;
  readonly flush: () => Promise<void>;
  readonly fetch: typeof globalThis.fetch;
  readonly workspaceId: UUID;
  readonly projectId?: UUID;
  readonly actorId?: UUID;
  readonly receipts: readonly ToolCallReceipt[];
  /** A fresh event per listing unless the caller supplies one (tests; a deliberate replay). */
  readonly eventId?: string;
}): Promise<JevShadowOutcome> {
  if (!input.actorId) return { audit: "disabled" };
  if (workspaceJevConsent(input.store.snapshot(), input.workspaceId)?.enabled !== true) return { audit: "disabled" };
  if (!JEV_LEDGER_AUTHORITATIVE_BACKENDS.has(input.store.capabilities.backendKind)) return { audit: "unavailable", fallbackReason: "backend-not-wired" };
  if (!jevConsentAdmission(input.store.snapshot(), input.workspaceId).admitted) return { audit: "disabled" };
  if (!hasWorkspaceSecret(input.store, { workspaceId: input.workspaceId, name: JEV_KEY_NAME })) return { audit: "not-recorded", fallbackReason: "credentials-unavailable" };
  try {
    const [{ createReceiptNotabilityReader }, { createJevJournal }, { admittedJevConsent }] = await Promise.all([
      import("./receipt-notability.js"),
      import("./journal.js"),
      import("./consent.js")
    ]);
    const read = createReceiptNotabilityReader({
      // Re-read on every admission from the store's own dataset, never a cached decision, and
      // checked against the ledger: a stale whole-row writer can restore an old "on" row, but not
      // make it the newest consent decision (consent.ts jevConsentAdmission). The runner calls
      // this for the first read, the post-claim recheck and the client's pre-send confirmation.
      readConsent: async (workspaceId) => admittedJevConsent(input.store.snapshot(), workspaceId),
      journal: createJevJournal(input.store, input.flush),
      clientHost: () => ({ fetch: input.fetch, secretStore: input.store })
    });
    const result = await read({
      receipts: input.receipts,
      scope: { workspaceId: input.workspaceId, ...(input.projectId ? { projectId: input.projectId } : {}), actorId: input.actorId },
      eventId: input.eventId ?? randomUUID(),
      surface: "cli"
    });
    return {
      audit: result.audit,
      ...(result.fallbackReason ? { fallbackReason: result.fallbackReason } : {}),
      ...(result.observation ? { drawReceiptId: result.observation.receiptId } : {})
    };
  } catch {
    return { audit: "unavailable", fallbackReason: "audit-unavailable" };
  }
}
