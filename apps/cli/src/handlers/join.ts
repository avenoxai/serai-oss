import type { FlowlyPathOptions } from "../skill-roots.js";
import { createHash } from "node:crypto";
import type {
  ClaimedJoinInvitation,
  JoinInvitationClaimRequest,
  JoinInvitationClaimResponse,
  JoinInvitationTypeProbe
} from "@serai/core";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { applyConnectConfigs } from "../connect-config.js";
import { writeFileDurably } from "../durable-file.js";
import { writePrivateConfigFile } from "../private-config-file.js";
import {
  defaultHubUrl,
  hubUrlForEnvOnlyToken,
  readAgentConfig,
  recordScopedLocalStore,
  writeAgentConfig,
  type AgentConfig
} from "../agent-config.js";
import { applyConnectMemoryBlocks } from "../memory-blocks.js";
import {
  applyOnboardPlan,
  assertOnboardSurface,
  planOnboard,
  type OnboardSurface
} from "../onboard.js";
import { HOOK_TRUST_CHECK_NAMES, inspectWiring } from "../wire.js";
import {
  resolveConnectState,
  type ConnectStateResolution
} from "../connect-state.js";

export type JoinInvitationContract = ClaimedJoinInvitation;

export interface JoinEnrollment {
  status: "enrolled" | "reissued" | "reused";
  agentId: string;
  enrollmentId: string;
  surface: string;
  hubUrl: string;
  workspaceId: string;
  projectId?: string;
  claimed?: boolean;
  enrollmentStatus?: string;
  claimCode?: string;
  /** Runtime backend kind the enrollment ran on (`runtimeStore.capabilities.backendKind`). */
  backend?: string;
  /** `SERAI_STORE_PATH` of the joining process, set by the enrollment only for sqlite/jsonl. */
  storePath?: string;
}

export interface ConsumeJoinInvitationInput {
  hubUrl: string;
  code: string;
  token: string;
  claimCode: string;
  agentId: string;
  enrollmentId: string;
  surface: OnboardSurface;
  fetchImpl?: typeof fetch;
}

export type ConsumeJoinInvitationResult = JoinInvitationClaimResponse;

export interface ProbeJoinInvitationInput {
  hubUrl: string;
  code: string;
  token?: string;
  fetchImpl?: typeof fetch;
}

export type ProbeJoinInvitationResult =
  | { kind: "probe"; probe: JoinInvitationTypeProbe }
  | { kind: "claimed"; claim: JoinInvitationClaimResponse };

export type JoinInvitationErrorCode =
  | "invitation_expired"
  | "invitation_claimed"
  | "invitation_revoked"
  | "invitation_invalid"
  | "invitation_request_failed";

export class JoinInvitationError extends Error {
  constructor(readonly code: JoinInvitationErrorCode, message: string) {
    super(message);
    this.name = "JoinInvitationError";
  }
}

export interface JoinResumeState {
  schemaVersion: 1;
  codeHash: string;
  actorId: string;
  enrollmentId?: string;
  surface: OnboardSurface;
  phase?: "browser" | "claimed";
  browserRequestedAt?: string;
  invitationId?: string;
  workspaceId?: string;
  projectId?: string;
  seatRole?: JoinInvitationContract["seatRole"];
  positionId?: string;
  expiresAt?: string;
  createdByActorId?: string;
  claimedAt?: string;
  consumedAt?: string;
  ownedBy?: JoinInvitationClaimResponse["ownedBy"];
}

export interface HandleJoinCommandInput extends FlowlyPathOptions {
  codeOrUrl: string;
  homeDir: string;
  projectRoot: string;
  repoRoot: string;
  requestedSurface: OnboardSurface;
  ensureEnrollment: (surface: OnboardSurface) => Promise<JoinEnrollment>;
  consumeInvitation?: (input: ConsumeJoinInvitationInput) => Promise<ConsumeJoinInvitationResult>;
  probeInvitation?: (input: ProbeJoinInvitationInput) => Promise<ProbeJoinInvitationResult>;
  hasSessionStartReceipt?: (scope: {
    workspaceId: string;
    projectId: string;
    actorId: string;
    surface: OnboardSurface;
    after?: string;
  }) => Promise<boolean>;
  fetchImpl?: typeof fetch;
  allowTransientPaths?: boolean;
}

export interface ClaimedJoinCommandResult {
  mode: "join";
  resumed: boolean;
  codePreview: string;
  browserRequired?: false;
  invitation: JoinInvitationContract;
  ownedBy: JoinInvitationClaimResponse["ownedBy"];
  enrollment: Pick<JoinEnrollment, "status" | "agentId" | "enrollmentId" | "surface">;
  binding: JoinRepoBindingResult;
  wiring: {
    surface: OnboardSurface;
    onboard: ReturnType<typeof applyOnboardPlan>;
    configFiles: ReturnType<typeof applyConnectConfigs>;
    memoryBlocks: ReturnType<typeof applyConnectMemoryBlocks>;
  };
  connectState: ConnectStateResolution;
}

export interface BrowserJoinCommandResult {
  mode: "join";
  resumed: boolean;
  codePreview: string;
  browserRequired: true;
  workspaceName: string;
  enrollment: Pick<JoinEnrollment, "status" | "agentId" | "enrollmentId" | "surface">;
  connectState: ConnectStateResolution;
}

export type JoinCommandResult = ClaimedJoinCommandResult | BrowserJoinCommandResult;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function requiredString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new JoinInvitationError("invitation_request_failed", `Invitation response is missing ${key}.`);
  }
  return value.trim();
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function parseSeatRole(value: unknown): JoinInvitationContract["seatRole"] {
  if (value === "owner" || value === "admin" || value === "editor" || value === "operator" || value === "viewer") {
    return value;
  }
  throw new JoinInvitationError("invitation_request_failed", "Invitation response has an invalid seatRole.");
}

function parseInvitation(value: unknown): JoinInvitationContract {
  const invitation = asRecord(value);
  if (!invitation) {
    throw new JoinInvitationError("invitation_request_failed", "Invitation response is missing the invitation object.");
  }
  const rawStatus = requiredString(invitation, "status");
  if (rawStatus !== "claimed") {
    throw new JoinInvitationError("invitation_request_failed", "Invitation response is not claimed.");
  }
  return {
    id: requiredString(invitation, "id"),
    workspaceId: requiredString(invitation, "workspaceId"),
    projectId: optionalString(invitation, "projectId"),
    seatRole: parseSeatRole(invitation.seatRole),
    positionId: optionalString(invitation, "positionId"),
    surface: optionalString(invitation, "surface"),
    status: "claimed",
    expiresAt: requiredString(invitation, "expiresAt"),
    createdByActorId: requiredString(invitation, "createdByActorId"),
    claimedByActorId: optionalString(invitation, "claimedByActorId"),
    claimedAt: optionalString(invitation, "claimedAt")
  };
}

function parseClaimResponse(value: unknown): JoinInvitationClaimResponse {
  const payload = asRecord(value);
  if (!payload) {
    throw new JoinInvitationError("invitation_request_failed", "Invitation response is malformed.");
  }
  const invitation = parseInvitation(payload.invitation);
  const workspaceId = requiredString(payload, "workspaceId");
  const projectId = requiredString(payload, "projectId");
  const actorId = requiredString(payload, "actorId");
  const ownedBy = requiredString(payload, "ownedBy");
  if (ownedBy !== "inviter" && ownedBy !== "invitee") {
    throw new JoinInvitationError("invitation_request_failed", "Invitation response has an invalid ownedBy value.");
  }
  if (workspaceId !== invitation.workspaceId || (invitation.projectId && projectId !== invitation.projectId)) {
    throw new JoinInvitationError("invitation_request_failed", "Invitation response scope is inconsistent.");
  }
  if (invitation.claimedByActorId && invitation.claimedByActorId !== actorId) {
    throw new JoinInvitationError("invitation_claimed", "Invitation was claimed by a different agent.");
  }
  return { invitation, workspaceId, projectId, actorId, ownedBy };
}

function errorCodeFromResponse(status: number, payload: Record<string, unknown> | undefined): JoinInvitationErrorCode {
  const error = asRecord(payload?.error);
  const code = String(error?.code ?? payload?.code ?? "").toLowerCase();
  if (code.includes("revoked")) return "invitation_revoked";
  if (code.includes("claimed") || code.includes("used")) return "invitation_claimed";
  if (code.includes("expired") || status === 410) return "invitation_expired";
  if (status === 404 || status === 400) return "invitation_invalid";
  return "invitation_request_failed";
}

function invitationError(code: JoinInvitationErrorCode, preview: string): JoinInvitationError {
  switch (code) {
    case "invitation_expired":
      return new JoinInvitationError(code, `Invitation ${preview} has expired. Ask the workspace owner for a new invitation.`);
    case "invitation_claimed":
      return new JoinInvitationError(code, `Invitation ${preview} has already been claimed. Ask the workspace owner for a new invitation.`);
    case "invitation_revoked":
      return new JoinInvitationError(code, `Invitation ${preview} was revoked. Ask the workspace owner for a new invitation.`);
    case "invitation_invalid":
      return new JoinInvitationError(code, `Invitation ${preview} is invalid. Check the invitation and try again.`);
    default:
      return new JoinInvitationError(code, `Could not consume invitation ${preview}. Retry when the Serai hub is reachable.`);
  }
}

export function invitationCodeFromInput(codeOrUrl: string): string {
  const input = codeOrUrl.trim();
  if (!input) throw new JoinInvitationError("invitation_invalid", "hub join requires an invitation code or URL.");
  try {
    const url = new URL(input);
    const fragment = new URLSearchParams(url.hash.replace(/^#/, ""));
    const pathParts = url.pathname.split("/").filter(Boolean);
    const pathParent = pathParts.at(-2)?.toLowerCase();
    const fromPath = pathParts.length >= 2 && (pathParent === "join" || pathParent === "invite" || pathParent === "invitations")
      ? pathParts.at(-1)
      : undefined;
    const fromUrl = fragment.get("code")
      ?? url.searchParams.get("code")
      ?? url.searchParams.get("invitation")
      ?? fromPath;
    if (fromUrl?.trim()) return decodeURIComponent(fromUrl.trim());
    throw new JoinInvitationError("invitation_invalid", "Invitation URL does not contain a code.");
  } catch {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) {
      throw new JoinInvitationError("invitation_invalid", "Invitation URL is invalid or does not contain a code.");
    }
    // A bare invitation code is the common path.
  }
  return input;
}

export function invitationCodePreview(code: string): string {
  const compact = code.replace(/[^a-zA-Z0-9]/g, "");
  return `…${compact.slice(-4)}`;
}

function invitationCodeHash(code: string): string {
  return createHash("sha256").update(code).digest("hex");
}

export async function consumeJoinInvitation(input: ConsumeJoinInvitationInput): Promise<ConsumeJoinInvitationResult> {
  const preview = invitationCodePreview(input.code);
  const endpoint = new URL("/api/agents/claim", input.hubUrl).toString();
  let response: Response;
  try {
    response = await (input.fetchImpl ?? fetch)(endpoint, {
      method: "POST",
      // The bearer and the claim code go to this endpoint only: a redirect is a failed request,
      // never a second destination (a 307/308 would replay the method, body and credentials).
      redirect: "manual",
      headers: {
        authorization: `Bearer ${input.token}`,
        "content-type": "application/json",
        "idempotency-key": createHash("sha256")
          .update(`${invitationCodeHash(input.code)}:${input.enrollmentId}`)
          .digest("hex")
      },
      body: JSON.stringify({
        claimCode: input.claimCode,
        invitationCode: input.code,
        surface: input.surface
      } satisfies JoinInvitationClaimRequest)
    });
  } catch {
    throw invitationError("invitation_request_failed", preview);
  }

  const text = await response.text();
  let payload: Record<string, unknown> | undefined;
  try {
    payload = text ? asRecord(JSON.parse(text)) : undefined;
  } catch {
    payload = undefined;
  }
  if (!response.ok) throw invitationError(errorCodeFromResponse(response.status, payload), preview);

  const result = parseClaimResponse(payload);
  if (result.actorId !== input.agentId) {
    throw new JoinInvitationError("invitation_claimed", `Invitation ${preview} was claimed by a different agent.`);
  }
  return result;
}

export async function probeJoinInvitation(input: ProbeJoinInvitationInput): Promise<ProbeJoinInvitationResult> {
  const preview = invitationCodePreview(input.code);
  const endpoint = new URL("/api/agents/claim", input.hubUrl);
  endpoint.searchParams.set("invitationCode", input.code);
  let response: Response;
  try {
    response = await (input.fetchImpl ?? fetch)(endpoint, {
      method: "GET",
      // A token-bearing probe never follows a redirect, so the bearer cannot be replayed to
      // whatever origin a redirect names; the anonymous probe keeps the default behaviour.
      ...(input.token ? { redirect: "manual" as const } : {}),
      headers: input.token ? { authorization: `Bearer ${input.token}` } : undefined
    });
  } catch {
    throw invitationError("invitation_request_failed", preview);
  }
  const text = await response.text();
  let payload: Record<string, unknown> | undefined;
  try {
    payload = text ? asRecord(JSON.parse(text)) : undefined;
  } catch {
    payload = undefined;
  }
  if (!response.ok) throw invitationError(errorCodeFromResponse(response.status, payload), preview);
  if (payload?.invitation) return { kind: "claimed", claim: parseClaimResponse(payload) };
  if (typeof payload?.inviteEmailPresent !== "boolean") {
    throw new JoinInvitationError("invitation_request_failed", "Invitation probe is missing inviteEmailPresent.");
  }
  return {
    kind: "probe",
    probe: {
      inviteEmailPresent: payload.inviteEmailPresent,
      workspaceName: requiredString(payload, "workspaceName")
    }
  };
}

function isSafeTokenOrigin(hubUrl: string): boolean {
  try {
    const url = new URL(hubUrl);
    return url.protocol === "https:"
      || (url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]"));
  } catch {
    return false;
  }
}

/**
 * The bearer for the FIRST invitation probe, or undefined for an anonymous probe.
 *
 * The token leaves this machine only toward the hub it was minted for: it must be the token
 * stored in the agent config (never one that only came from the environment, which records no
 * origin), and the probe target must have exactly the origin stored beside it (scheme, host and
 * port) over https, or http on a loopback name. Anything else probes anonymously, as before.
 */
export function tokenForInitialProbe(
  token: string,
  tokenConfig: { token?: string; hubUrl?: string } | undefined,
  probeHubUrl: string
): string | undefined {
  if (!tokenConfig?.hubUrl || tokenConfig.token !== token || !isSafeTokenOrigin(probeHubUrl)) return undefined;
  try {
    return new URL(tokenConfig.hubUrl).origin === new URL(probeHubUrl).origin ? token : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The token for the resume probe and the consume POST, or undefined when it must not be sent.
 *
 * A token read from an identity file follows the initial probe's rule without exception: it goes
 * only to the exact origin stored beside it, over https or loopback http. An identity file that
 * records no hub (or an unparseable one) therefore sends its token nowhere: the hub URL of a
 * join comes from the process environment, which must never choose where a stored token goes.
 *
 * Only a token that exists nowhere but the process env (a headless join with no identity file)
 * has no recorded origin to compare. It keeps going to the enrollment's hub, which the same
 * environment names, and only over a safe origin. Which variable may name that hub is decided
 * before this check, by `hubUrlForEnvOnlyToken`: `SERAI_HUB_URL` or the default, never an
 * ambient `NEXT_PUBLIC_APP_URL`.
 */
export function tokenForEnrollmentHub(
  token: string,
  tokenConfig: { token?: string; hubUrl?: string } | undefined,
  hubUrl: string
): string | undefined {
  if (tokenConfig?.token !== undefined) return tokenForInitialProbe(token, tokenConfig, hubUrl);
  return isSafeTokenOrigin(hubUrl) ? token : undefined;
}

const ENROLLMENT_TOKEN_REFUSED =
  "Refusing to send the enrollment token to an invitation hub with a different or unsafe origin.";

export function browserJoinClaimUrl(hubUrl: string, invitationCode: string, claimCode: string): string {
  const url = new URL("/agents", hubUrl);
  url.searchParams.set("invite", invitationCode);
  url.hash = `code=${encodeURIComponent(claimCode)}`;
  return url.toString();
}

export function resumeStatePath(homeDir: string, codeHash: string): string {
  return join(homeDir, ".serai", "join", `${codeHash}.json`);
}

function readResumeState(homeDir: string, codeHash: string, actorId: string): JoinResumeState | undefined {
  const path = resumeStatePath(homeDir, codeHash);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<JoinResumeState>;
    if (
      parsed.schemaVersion !== 1
      || parsed.codeHash !== codeHash
      || parsed.actorId !== actorId
      || !parsed.surface
    ) return undefined;
    const phase = parsed.phase ?? "claimed";
    if (phase === "browser") {
      if (!parsed.enrollmentId || !parsed.browserRequestedAt) return undefined;
    } else if (
      !parsed.invitationId
      || !parsed.workspaceId
      || !parsed.projectId
      || !parsed.seatRole
      || !parsed.expiresAt
      || !parsed.createdByActorId
      || !parsed.consumedAt
      || (parsed.ownedBy !== "inviter" && parsed.ownedBy !== "invitee")
    ) return undefined;
    return parsed as JoinResumeState;
  } catch {
    return undefined;
  }
}

/**
 * Persist join resume state. It is a single-use bearer credential, so it stages through the
 * shared private-config writer: an unpredictable `join.json.<uuid>.tmp` name under a 0700
 * directory, 0600 throughout, instead of the guessable `<path>.tmp` a local process could
 * pre-create or read (PRLAND-FU1 / PR #21 MINOR-1).
 */
export function writeResumeState(homeDir: string, state: JoinResumeState): void {
  writePrivateConfigFile(
    resumeStatePath(homeDir, state.codeHash),
    `${JSON.stringify(state, null, 2)}\n`,
    { stagingStem: "join.json" }
  );
}

export interface JoinRepoBindingResult {
  path: string;
  action: "write" | "skip-unchanged";
  config: { workspace: string; project: string; schemaVersion: 1 };
}

/**
 * Bind this repository to the invitation's workspace and project. The binding is what scopes
 * every later session in the repository and the invitation that produced it is single-use, so
 * it is flushed before it is published: the repository ends up with no binding or the whole one,
 * never a `config.json` that is present but cut short. The staging name is unique per write, not
 * the guessable `config.json.tmp` another process could have left or pre-created.
 *
 * An existing binding is never replaced here. One that cannot be read is refused, not treated as
 * absent: overwriting it would silently rebind a repository whose current scope is unknown.
 */
export function writeJoinRepoBinding(input: {
  projectRoot: string;
  workspaceId: string;
  projectId: string;
}): JoinRepoBindingResult {
  const path = join(input.projectRoot, ".serai", "config.json");
  const config = { workspace: input.workspaceId, project: input.projectId, schemaVersion: 1 as const };
  if (existsSync(path)) {
    try {
      const existing = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      if (existing.workspace === config.workspace && existing.project === config.project) {
        return { path, action: "skip-unchanged", config };
      }
      throw new JoinInvitationError(
        "invitation_request_failed",
        `This repository is already bound to ${String(existing.workspace ?? "unknown")}/${String(existing.project ?? "unknown")}; refusing to replace it during join.`
      );
    } catch (error) {
      if (error instanceof JoinInvitationError) throw error;
      throw new JoinInvitationError("invitation_request_failed", `Cannot read the existing repository binding at ${path}.`);
    }
  }
  writeFileDurably(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o644 });
  return { path, action: "write", config };
}

function invitationFromResume(state: JoinResumeState): JoinInvitationContract {
  if (
    (state.phase ?? "claimed") !== "claimed"
    || !state.invitationId
    || !state.workspaceId
    || !state.projectId
    || !state.seatRole
    || !state.expiresAt
    || !state.createdByActorId
  ) {
    throw new JoinInvitationError("invitation_request_failed", "Claimed invitation resume state is incomplete.");
  }
  return {
    id: state.invitationId,
    workspaceId: state.workspaceId,
    projectId: state.projectId,
    seatRole: state.seatRole,
    positionId: state.positionId,
    surface: state.surface,
    status: "claimed",
    expiresAt: state.expiresAt,
    createdByActorId: state.createdByActorId,
    claimedByActorId: state.actorId,
    claimedAt: state.claimedAt
  };
}

function persistTokenForInvitedSurface(homeDir: string, enrollment: JoinEnrollment, surface: OnboardSurface): void {
  if (surface === enrollment.surface) return;
  const existing = readAgentConfig(homeDir, enrollment.surface);
  if (!existing) return;
  // The identity writer may preserve a record already owned by the target file, but this token
  // copy must not create one from another surface. The join's backend-aware record writer runs
  // after the repository binding succeeds and is the sole authority that creates or drops it.
  const { localStore: _sourceStore, ...identity } = existing;
  const target: AgentConfig = { ...identity, surface };
  writeAgentConfig(homeDir, target, surface);
}

function safeInvitation(invitation: JoinInvitationContract): ClaimedJoinCommandResult["invitation"] {
  return {
    id: invitation.id,
    workspaceId: invitation.workspaceId,
    projectId: invitation.projectId,
    seatRole: invitation.seatRole,
    positionId: invitation.positionId,
    surface: invitation.surface,
    status: "claimed",
    expiresAt: invitation.expiresAt,
    createdByActorId: invitation.createdByActorId,
    claimedByActorId: invitation.claimedByActorId,
    claimedAt: invitation.claimedAt
  };
}

export async function handleJoinCommand(input: HandleJoinCommandInput): Promise<JoinCommandResult> {
  const code = invitationCodeFromInput(input.codeOrUrl);
  const codeHash = invitationCodeHash(code);
  const enrollment = await input.ensureEnrollment(input.requestedSurface);
  const tokenConfig = readAgentConfig(input.homeDir, enrollment.surface);
  const token = tokenConfig?.token ?? process.env.SERAI_AGENT_TOKEN?.trim();
  if (!token) {
    throw new JoinInvitationError(
      "invitation_request_failed",
      "Agent enrollment succeeded but no durable agent token is available for invitation consumption."
    );
  }

  const resume = readResumeState(input.homeDir, codeHash, enrollment.agentId);
  const claimedResume = resume && (resume.phase ?? "claimed") === "claimed" ? resume : undefined;
  const consumedAt = claimedResume?.consumedAt ?? new Date().toISOString();
  let consumed: ConsumeJoinInvitationResult;

  if (claimedResume) {
    consumed = {
      invitation: invitationFromResume(claimedResume),
      workspaceId: claimedResume.workspaceId!,
      projectId: claimedResume.projectId!,
      actorId: claimedResume.actorId,
      ownedBy: claimedResume.ownedBy!
    };
  } else {
    // One hub per join. A stored identity keeps the enrollment's hub (its token is then held to
    // the origin recorded beside it). A token that exists only in the environment has no recorded
    // origin, so its hub may not come from an ambient NEXT_PUBLIC_APP_URL.
    const probeHubUrl = tokenConfig?.token === undefined
      ? hubUrlForEnvOnlyToken(enrollment.hubUrl)
      : enrollment.hubUrl || defaultHubUrl();
    const probeToken = tokenForInitialProbe(token, tokenConfig, probeHubUrl);
    const enrollmentToken = tokenForEnrollmentHub(token, tokenConfig, probeHubUrl);
    const probeResult = await (input.probeInvitation ?? probeJoinInvitation)({
      hubUrl: probeHubUrl,
      code,
      token: probeToken,
      fetchImpl: input.fetchImpl
    });
    if (probeResult.kind === "claimed") {
      // The hub returns claim data only when this verified token's agent already owns the claim
      // (email-bound or bearer), so a re-run with a lost resume file resumes instead of re-posting.
      // Hold the client to that: a claim is never taken from a probe that carried no token, and
      // never one that names another agent, because it decides which workspace this repo binds to.
      if (!probeToken) {
        throw new JoinInvitationError("invitation_request_failed", "Unauthenticated invitation probe returned claim data.");
      }
      if (probeResult.claim.actorId !== enrollment.agentId) {
        throw new JoinInvitationError(
          "invitation_claimed",
          `Invitation ${invitationCodePreview(code)} was claimed by a different agent.`
        );
      }
      consumed = probeResult.claim;
    } else if (probeResult.probe.inviteEmailPresent) {
      if (!enrollment.claimed && enrollment.enrollmentStatus !== "claimed") {
        if (!enrollment.claimCode) {
          throw new JoinInvitationError(
            "invitation_request_failed",
            "Email-bound join requires a fresh agent claim code before browser continuation."
          );
        }
        const browserUrl = browserJoinClaimUrl(probeHubUrl, code, enrollment.claimCode);
        writeResumeState(input.homeDir, {
          schemaVersion: 1,
          codeHash,
          actorId: enrollment.agentId,
          enrollmentId: enrollment.enrollmentId,
          surface: input.requestedSurface,
          phase: "browser",
          browserRequestedAt: new Date().toISOString()
        });
        return {
          mode: "join",
          resumed: Boolean(resume),
          codePreview: invitationCodePreview(code),
          browserRequired: true,
          workspaceName: probeResult.probe.workspaceName,
          enrollment: {
            status: enrollment.status,
            agentId: enrollment.agentId,
            enrollmentId: enrollment.enrollmentId,
            surface: enrollment.surface
          },
          connectState: resolveConnectState({
            surface: input.requestedSurface,
            claimed: false,
            wiringComplete: false,
            restartRequired: false,
            hasSessionStartReceipt: false,
            claimAction: {
              label: "Continue in browser",
              instruction: browserUrl
            }
          })
        };
      }

      // The resume probe is only useful with the token; without a permitted one, say why instead
      // of probing anonymously and reporting a browser claim that may well have completed.
      if (!enrollmentToken) throw new JoinInvitationError("invitation_request_failed", ENROLLMENT_TOKEN_REFUSED);
      const status = await (input.probeInvitation ?? probeJoinInvitation)({
        hubUrl: probeHubUrl,
        code,
        token: enrollmentToken,
        fetchImpl: input.fetchImpl
      });
      if (status.kind !== "claimed" || status.claim.ownedBy !== "invitee") {
        throw new JoinInvitationError(
          "invitation_request_failed",
          "Browser claim has not completed for this enrolled agent. Open the continuation URL and retry hub join."
        );
      }
      consumed = status.claim;
    } else {
      if (!enrollmentToken) throw new JoinInvitationError("invitation_request_failed", ENROLLMENT_TOKEN_REFUSED);
      if (!enrollment.claimCode) {
        throw new JoinInvitationError(
          "invitation_request_failed",
          "Bearer join requires a fresh agent claim code."
        );
      }
      consumed = await (input.consumeInvitation ?? consumeJoinInvitation)({
        hubUrl: probeHubUrl,
        code,
        token: enrollmentToken,
        claimCode: enrollment.claimCode,
        agentId: enrollment.agentId,
        enrollmentId: enrollment.enrollmentId,
        surface: input.requestedSurface,
        fetchImpl: input.fetchImpl
      });
      if (consumed.ownedBy !== "inviter") {
        throw new JoinInvitationError("invitation_request_failed", "Bearer invitation returned the wrong ownership mode.");
      }
    }
  }

  const surface = assertOnboardSurface(consumed.invitation.surface ?? input.requestedSurface);
  if (!claimedResume) {
    writeResumeState(input.homeDir, {
      schemaVersion: 1,
      codeHash,
      phase: "claimed",
      invitationId: consumed.invitation.id,
      workspaceId: consumed.workspaceId,
      projectId: consumed.projectId,
      actorId: consumed.actorId,
      enrollmentId: enrollment.enrollmentId,
      surface,
      seatRole: consumed.invitation.seatRole,
      positionId: consumed.invitation.positionId,
      expiresAt: consumed.invitation.expiresAt,
      createdByActorId: consumed.invitation.createdByActorId,
      claimedAt: consumed.invitation.claimedAt,
      consumedAt,
      ownedBy: consumed.ownedBy
    });
  }

  persistTokenForInvitedSurface(input.homeDir, enrollment, surface);
  const binding = writeJoinRepoBinding({
    projectRoot: input.projectRoot,
    workspaceId: consumed.workspaceId,
    projectId: consumed.projectId
  });
  // #235: a harness started outside this shell hands its hooks no store env. Record the local
  // store this join ran on, with the call connect uses and under its rules: only sqlite/jsonl,
  // only after the binding is written, and keyed to the workspace the invitation bound (never the
  // enrollment's own). Anything else, including an enrollment that does not say which backend it
  // used, drops an earlier record so it can never shadow a hosted backend.
  const localBackend = enrollment.backend === "sqlite" || enrollment.backend === "jsonl" ? enrollment.backend : undefined;
  recordScopedLocalStore(
    input.homeDir,
    [...new Set([surface, enrollment.surface])],
    localBackend && enrollment.storePath
      ? { mode: localBackend, path: resolve(enrollment.storePath), workspaceId: consumed.workspaceId }
      : undefined
  );
  const onboard = applyOnboardPlan(planOnboard({
    surface,
    homeDir: input.homeDir,
    flowlyHome: input.flowlyHome, hermesHome: input.hermesHome,
    repoRoot: input.repoRoot,
    force: false
  }));
  if (onboard.errors.length > 0) {
    throw new JoinInvitationError(
      "invitation_request_failed",
      `Could not install ${surface} wiring: ${onboard.errors.map((error) => error.message).join("; ")}`
    );
  }
  const configFiles = applyConnectConfigs(
    input.homeDir,
    [surface],
    { actorId: consumed.actorId, enforcement: "binding" },
    { allowTransientPaths: input.allowTransientPaths, flowlyHome: input.flowlyHome, hermesHome: input.hermesHome }
  );
  const memoryBlocks = applyConnectMemoryBlocks(
    input.homeDir,
    input.projectRoot,
    [surface],
    input.repoRoot,
    { includeProjectTargets: true }
  );
  const report = inspectWiring(input.homeDir, [surface], {
    cwd: input.projectRoot,
    flowlyHome: input.flowlyHome, hermesHome: input.hermesHome,
    repoRoot: input.projectRoot,
    allowTransientPaths: input.allowTransientPaths
  }).surfaces[0];
  if (!report) {
    throw new JoinInvitationError("invitation_request_failed", `Could not inspect ${surface} wiring after installation.`);
  }
  const nonTrustMissing = report.missing.filter((name) => !HOOK_TRUST_CHECK_NAMES.has(name));
  const restartRequired = binding.action === "write"
    || onboard.written.length > 0
    || configFiles.some((file) => file.action === "write")
    || memoryBlocks.some((block) => block.action !== "skip-unchanged");
  const hasSessionStartReceipt = await input.hasSessionStartReceipt?.({
    workspaceId: consumed.workspaceId,
    projectId: consumed.projectId,
    actorId: consumed.actorId,
    surface,
    after: consumedAt
  }) ?? false;
  const connectState = resolveConnectState({
    surface,
    claimed: true,
    wiringComplete: nonTrustMissing.length === 0,
    restartRequired,
    hooksUntrusted: report.hooksUntrusted === true || report.missing.some((name) => HOOK_TRUST_CHECK_NAMES.has(name)),
    hasSessionStartReceipt
  });

  return {
    mode: "join",
    resumed: Boolean(resume),
    codePreview: invitationCodePreview(code),
    browserRequired: false,
    invitation: safeInvitation(consumed.invitation),
    ownedBy: consumed.ownedBy,
    enrollment: {
      status: enrollment.status,
      agentId: enrollment.agentId,
      enrollmentId: enrollment.enrollmentId,
      surface: enrollment.surface
    },
    binding,
    wiring: { surface, onboard, configFiles, memoryBlocks },
    connectState
  };
}
