import { createJevClient, type JevClient, type JevClientHost, type JevCredentialSource } from "./client.js";
import { JEV_DISCLOSURE_VERSION } from "./disclosure.js";
import type { JevConsent } from "./consent.js";
import { scorerHash } from "./canonical.js";
import { applyAdvisoryEffects, type AdvisoryEffect, type AdvisoryProjection } from "./effects.js";
import type { PreparedJevRequest, QuestionContributor } from "./privacy.js";
import { JevFailure, type JevFailureReason, type JevResult, type NumericAnswers } from "./protocol.js";
import { assertJevScope, newJevDraw, type JevMode, type JevScope } from "./records.js";
import type { JevJournal, JevObservation } from "./journal.js";

export interface JevArmResult<T> {
  readonly decision: T;
  readonly observation?: JevObservation;
  readonly fallbackReason?: JevFailureReason;
  /**
   * `not-recorded`: consent was on but nothing was claimed, sent or written: no request could be
   * composed (nothing shareable, or a malformed contributor), or the workspace's daily draw budget
   * is spent or cannot be proven unspent from the ledger in hand. `claim-retained`: an earlier
   * claim for this event never received its answer; the event is retired and is not re-asked.
   */
  readonly audit: "disabled" | "stored" | "replayed" | "unavailable" | "not-recorded" | "claim-retained";
  readonly projection?: AdvisoryProjection<unknown>;
}
export interface JevArmInput<T> {
  readonly scope: JevScope;
  readonly surface: "cli" | "mcp" | "web";
  readonly phase: "interactive" | "hook";
  readonly eventId: string;
  readonly incumbentArm: string;
  readonly incumbent: T;
  readonly mode: JevMode;
  /**
   * Lazy: off and replay never read source material or compose a request. With consent on, the
   * request is composed BEFORE anything is claimed, so an event with nothing shareable writes nothing.
   */
  readonly contributors: () => readonly QuestionContributor[];
  readonly replayReceiptId?: string;
  readonly acting?: { readonly items: readonly unknown[]; readonly effects: (answers: NumericAnswers) => readonly AdvisoryEffect[] };
}
export interface JevArmHost {
  /** Must read the dedicated control row authoritatively on EVERY admission, never a session cache. */
  readonly readConsent: (workspaceId: string) => Promise<JevConsent | undefined>;
  readonly journal: JevJournal;
  /**
   * Lazy transport/custody binding. No property of this object is read on the off path. The key is
   * resolved from `secretStore` for the workspace being scored, through the shared vault seam.
   */
  readonly clientHost: () => { readonly fetch: JevClientHost["fetch"]; readonly secretStore: JevCredentialSource["store"] };
}

/**
 * The reason a caught throw is recorded under. A JevFailure keeps its own reason: measurement
 * buckets draws by this field, so rewriting every throw to one bucket would erase why the arm fell
 * back. Only an unexpected throw is an audit outage.
 */
function fallbackReasonOf(error: unknown): JevFailureReason {
  return error instanceof JevFailure ? error.reason : "audit-unavailable";
}

/** How many workspaces one runner keeps a constructed client for before evicting the least recent. */
export const JEV_RUNNER_MAX_BOUND_WORKSPACES = 32;

interface JevWorkspaceBinding { readonly consentReceiptId: string; readonly client: JevClient }

/**
 * One runner per host process. A long-lived host (the MCP server, the web app) serves many
 * workspaces through it, so each workspace gets its own client and consent binding, keyed by
 * workspace id in a bounded least-recently-used map. Eviction only drops a cached client: the next
 * call for that workspace re-reads consent and builds a new one. Workspaces share the process
 * request budget (socket protection), never consent, credentials or answers.
 */
export function createJevArmRunner(host: JevArmHost, options: { readonly maxBoundWorkspaces?: number } = {}) {
  const maxBound = Math.max(1, Math.floor(options.maxBoundWorkspaces ?? JEV_RUNNER_MAX_BOUND_WORKSPACES));
  const bindings = new Map<string, JevWorkspaceBinding>();
  const running = new Set<string>();
  const bindClient = (workspaceId: string, consentReceiptId: string): JevClient => {
    const bound = bindings.get(workspaceId);
    bindings.delete(workspaceId);
    if (bound && bound.consentReceiptId === consentReceiptId) {
      bindings.set(workspaceId, bound);
      return bound.client;
    }
    // A new consent decision (or a first call) never reuses a client bound to an older one.
    const binding = host.clientHost();
    const client = createJevClient({
      fetch: binding.fetch,
      credentials: { store: binding.secretStore, workspaceId },
      confirmConsent: async (signal) => {
        if (signal.aborted) return false;
        try {
          const current = await host.readConsent(workspaceId);
          return current?.enabled === true && current.workspaceId === workspaceId && current.receiptId === consentReceiptId && current.version === JEV_DISCLOSURE_VERSION;
        } catch { return false; }
      }
    });
    bindings.set(workspaceId, { consentReceiptId, client });
    while (bindings.size > maxBound) bindings.delete(bindings.keys().next().value!);
    return client;
  };
  return async function runJevArm<T>(input: JevArmInput<T>): Promise<JevArmResult<T>> {
    // A hook is not an asynchronous egress opportunity, even when consent is on.
    if (input.phase === "hook") return { decision: input.incumbent, audit: "disabled" };
    assertJevScope(input.scope);
    // No model draw or scorer provenance is included in this incumbent-only digest.
    const eventScope = () => ({ ...input.scope, eventId: input.eventId, incumbentArm: input.incumbentArm, incumbentHash: scorerHash(input.incumbent) });
    if (input.replayReceiptId !== undefined) {
      try { return { decision: input.incumbent, observation: await host.journal.replay(eventScope(), input.replayReceiptId), audit: "replayed" }; }
      catch (error) { return { decision: input.incumbent, fallbackReason: fallbackReasonOf(error), audit: "unavailable" }; }
    }
    let consent: JevConsent | undefined;
    try { consent = await host.readConsent(input.scope.workspaceId); }
    catch { return { decision: input.incumbent, fallbackReason: "consent-unavailable", audit: "unavailable" }; }
    if (!consent?.enabled || consent.workspaceId !== input.scope.workspaceId || consent.version !== JEV_DISCLOSURE_VERSION) {
      bindings.delete(input.scope.workspaceId);
      return { decision: input.incumbent, audit: "disabled" };
    }
    if (!["shadow", "acting"].includes(input.mode) || !["cli", "mcp", "web"].includes(input.surface) || input.phase !== "interactive" || !/^[0-9a-f-]{36}$/.test(input.eventId) || !/^[a-z][a-z0-9.-]{0,63}$/.test(input.incumbentArm)) return { decision: input.incumbent, fallbackReason: "invalid-request", audit: "unavailable" };
    let scope: ReturnType<typeof eventScope>;
    try { scope = eventScope(); }
    catch { return { decision: input.incumbent, fallbackReason: "invalid-request", audit: "unavailable" }; }
    const eventKey = scorerHash({ ...scope, incumbentHash: null });
    if (running.has(eventKey)) return { decision: input.incumbent, fallbackReason: "interrupted", audit: "unavailable" };
    running.add(eventKey);
    let result: JevResult | undefined;
    let fallback: JevFailure | undefined;
    let projection: AdvisoryProjection<unknown> | undefined;
    try {
      // Compose first: composition is pure and cheap, and an event with nothing shareable (or a
      // malformed contributor) must write nothing at all rather than burn a durable claim.
      let request: PreparedJevRequest;
      try {
        const { prepareJevRequest } = await import("./privacy.js");
        request = prepareJevRequest(input.contributors());
      } catch (error) {
        return { decision: input.incumbent, fallbackReason: error instanceof JevFailure ? error.reason : "invalid-request", audit: "not-recorded" };
      }
      const startedAt = new Date().toISOString();
      let reservation;
      try { reservation = await host.journal.claim(scope, input.mode, request.inputHash); }
      catch (error) { return { decision: input.incumbent, fallbackReason: fallbackReasonOf(error), audit: "unavailable" }; }
      if (reservation.kind === "replayed") return { decision: input.incumbent, observation: reservation.observation, audit: "replayed" };
      if (reservation.kind === "interrupted") return { decision: input.incumbent, fallbackReason: "interrupted", audit: "claim-retained" };
      if (reservation.kind === "over-budget") return { decision: input.incumbent, fallbackReason: reservation.reason, audit: "not-recorded" };
      try {
        // Recheck after the durable claim, before constructing a client or touching custody.
        const fresh = await host.readConsent(input.scope.workspaceId);
        if (!fresh?.enabled || fresh.receiptId !== consent.receiptId || fresh.workspaceId !== scope.workspaceId) throw new JevFailure("consent-unavailable");
        result = await bindClient(scope.workspaceId, consent.receiptId).evaluate(request);
        if (input.mode === "acting" && input.acting) projection = applyAdvisoryEffects(input.acting.items, input.acting.effects(result.answers));
      } catch (error) {
        fallback = error instanceof JevFailure ? error : new JevFailure(fallbackReasonOf(error));
        result = undefined;
      }
      const finishedAt = new Date(Math.max(Date.now(), Date.parse(startedAt))).toISOString();
      try {
        const answer = newJevDraw({
        workspaceId: scope.workspaceId, projectId: scope.projectId ?? null, actorId: scope.actorId,
        eventId: input.eventId, incumbentArm: input.incumbentArm, mode: input.mode,
        inputHash: request.inputHash, incumbentHash: scope.incumbentHash, contributorIds: request.contributors, startedAt, finishedAt, answers: result?.answers ?? null, usage: result?.usage ?? null,
        fallbackReason: fallback?.reason ?? null, retryAfterMs: fallback?.retryAfterMs ?? null
      });
        const observation = await host.journal.append(scope, answer);
        return { decision: input.incumbent, observation, audit: "stored", ...(fallback ? { fallbackReason: fallback.reason } : {}), ...(projection && !fallback ? { projection } : {}) };
      } catch (error) {
        // An audit outage cannot become a successful draw or a reason to re-ask the model.
        return { decision: input.incumbent, fallbackReason: fallbackReasonOf(error), audit: "unavailable" };
      }
    } finally { running.delete(eventKey); }
  };
}
