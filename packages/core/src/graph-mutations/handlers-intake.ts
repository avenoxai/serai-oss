import { randomUUID } from "node:crypto";
import { resolveActorAccess } from "../access.js";
import { mergeContextSourceExcludeGlobs } from "../context-sources.js";
import { createReceipt, sha256 } from "../receipt.js";
import { evaluateSkillBodyGate, resolveSkillBodyGateRefusal } from "../skill-save-gate.js";
import {
  ADD_SKILL_HUB_COMPUTED_EVIDENCE,
  reservedSkillVerbClaimedBy,
  reservedSkillVerbNames,
  stripHubComputedSkillEvidence
} from "../skill-save.js";
import { skillContentDigest } from "../skill-sync/content-digest.js";
import { slugifySkillName } from "../skills.js";
import type { InMemoryHubStore } from "../store.js";
import type { AgentSurface, ContextSource, ContextSourceType, SkillCandidate, ToolCallReceipt, UUID } from "../types.js";
import { GraphMutationValidationError } from "./errors.js";
import { decisionGatedOutcome, param, requireWriteSeat, safeParams, validatedRedactedBrief, type GraphMutationHandler } from "./shared.js";

/**
 * Caller params `add_skill` never forwards. The native `hub.add_skill` executor builds the
 * `addAgentSkill` input field by field and names none of these as top-level params; the graph
 * envelope used to spread `params` verbatim, so a caller could label a row `origin: "imported"`
 * (exempt from curation), name `promotionSourceSkillIds` to borrow another skill's promotion
 * evidence, hand in its own `prepared*` embeddings to steer the dedup gate, or set `now`, which
 * stamps the attribution event and feeds the forced-read recency clock. The clock is the
 * envelope's (`input.now`), never a param. (Evidence KEYS are a separate list, below, and both
 * callers apply it through the same helper.)
 */
const ADD_SKILL_HUB_OWNED_PARAMS = [
  "origin",
  "promotionSourceSkillIds",
  "preparedQueryEmbedding",
  "preparedSkillEmbeddings",
  "preparedEmbeddingsLowConfidence",
  "body",
  "now"
] as const;

// The six hub-computed evidence keys and their strip helper live beside `saveSkillBody` (this
// module imports that one, not the reverse); re-exported so existing imports keep working.
export { ADD_SKILL_HUB_COMPUTED_EVIDENCE, stripHubComputedSkillEvidence };

function plainRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export interface AddSkillRefusal {
  slug: string;
  code: string;
  reason: string;
  kinds: string[];
}

/**
 * The reserved-slug rung of an `add_skill` insert, body or no body: the refusal for a name whose
 * slug a `hub skill` sub-verb owns, or `undefined`. A name is also judged by what it displays as
 * (`reservedSkillVerbClaimedBy`): one that carries a character a renderer does not show and reads
 * as a sub-verb is refused with the same sentence, as `saveSkillBody`, `mergeSkills` and skill
 * sync refuse it. The caller decides whether the seat may be told (a seat without `write` is
 * answered by `addAgentSkill` itself).
 */
export function reservedAddSkillSlugRefusal(name: string): AddSkillRefusal | undefined {
  const slug = reservedSkillVerbClaimedBy(name);
  if (!slug) return undefined;
  return {
    slug,
    code: "reserved_slug",
    reason: `"${slug}" is a reserved skill sub-verb (${reservedSkillVerbNames.join(", ")}); a skill cannot claim that slug.`,
    kinds: ["reserved-slug"]
  };
}

/** The store's canonical-key guard sentence (`appendSkillCandidate`, in-memory and Supabase alike). */
const SKILL_CANONICAL_KEY_COLLISION = /^Skill candidate canonical-key collision:/;

/**
 * The held-slug answer of a BODYLESS `add_skill` insert (rev-skill A-9). A request for a slug a
 * live candidate already holds, with text the dedup handshake does not catch, reaches the store's
 * canonical-key guard, which throws a sentence naming both candidate ids. The guard runs before
 * the row and the receipt, so nothing was written. Returns the typed `slug_taken` refusal for that
 * sentence — fixed copy naming the requested slug, no id — and `undefined` for any other error,
 * which the caller rethrows. Same code and receipt kinds as the CLI door (`hub add-skill`).
 */
export function heldAddSkillSlugRefusal(error: unknown, name: string): AddSkillRefusal | undefined {
  if (!(error instanceof Error) || !SKILL_CANONICAL_KEY_COLLISION.test(error.message)) return undefined;
  const slug = name.trim() ? slugifySkillName(name) : "";
  return {
    slug,
    code: "slug_taken",
    reason: `add_skill cannot add "${slug}": that slug is already taken in this scope. Revise the existing skill with \`hub skill save\`.`,
    kinds: ["slug-taken"]
  };
}

/**
 * The one blocked `hub_add_skill` receipt a refused add writes. It carries the name, the slug, the
 * refusal code and finding KINDS only, never the body or a matched fragment.
 */
export function appendAddSkillRefusalReceipt(
  store: Pick<InMemoryHubStore, "appendReceipt">,
  scope: { workspaceId: UUID; projectId?: UUID; actorId: UUID },
  refusal: { name: string; slug: string; code: string; kinds: string[] }
): ToolCallReceipt {
  return store.appendReceipt(createReceipt({
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId: scope.actorId,
    toolName: "hub_add_skill",
    riskLevel: "write",
    status: "blocked",
    input: { name: refusal.name, slug: refusal.slug },
    metadata: { refusal: refusal.code, kinds: refusal.kinds }
  }));
}

/**
 * The `add_skill` graph mutation runs the gates `saveSkillBody` (`skill-save.ts`) runs before a
 * body may become a durable row: reserved slug, slug identity, then the shared byte gate
 * (`evaluateSkillBodyGate`: secret scan, trust scan, package validation), and the hub stamps the
 * evidence it computed (`generatedBy`, `contentSha`, `bodyless`, `trust`) over anything the caller
 * sent. The same hole was closed for the native `hub.add_skill` executor by routing it through
 * `saveSkillBody`; this handler is synchronous (`applyGraphMutation` is), so it runs the same
 * synchronous rungs itself and then takes the create branch's own insert. It never revises an
 * existing row: the update branch needs the async version ledger, so a body for a slug that is
 * already held is refused and pointed at `hub skill save`.
 *
 * A refusal writes one blocked `hub_add_skill` receipt and nothing else. The receipt carries the
 * refusal code and finding KINDS only, never the body or a matched fragment.
 */
export const handleAddSkill: GraphMutationHandler = (store, input, scope) => {
  const params = safeParams(input);
  const rawEvidence = plainRecord(params.evidence);
  // Typed here, before any gate or store call reads it: the store would answer a non-string name
  // with a raw TypeError.
  if (typeof params.name !== "string") {
    throw new GraphMutationValidationError("name", ["a skill name must be a string."]);
  }
  for (const carrier of ["draftContent", "body"] as const) {
    if (params[carrier] !== undefined && params[carrier] !== null && typeof params[carrier] !== "string") {
      throw new GraphMutationValidationError(carrier, ["a skill body must be a string."]);
    }
  }
  // The same carrier resolution the native executor performs: an explicit draft (even a blank
  // one) wins over the legacy evidence copy.
  const draft = typeof params.draftContent === "string"
    ? params.draftContent
    : typeof params.body === "string"
      ? params.body
      : typeof rawEvidence?.draftContent === "string" ? rawEvidence.draftContent : undefined;
  const body = draft?.trim() ? draft : undefined;
  const name = params.name;
  const slug = name.trim() ? slugifySkillName(name) : "";
  for (const key of ADD_SKILL_HUB_OWNED_PARAMS) delete params[key];
  const evidence = stripHubComputedSkillEvidence(rawEvidence);

  const outcome = (result: { receipt: ToolCallReceipt; decision: string; reason: string; resource?: SkillCandidate }) =>
    decisionGatedOutcome(input, {
      result,
      resource: result.resource,
      kind: "skill",
      name: result.resource?.name ?? String(param(input, "name") ?? "Skill"),
      snapshot: { name: result.resource?.name, status: result.resource?.status, origin: result.resource?.origin },
      title: `Added skill ${result.resource?.name ?? ""}`
    });
  const refuse = (code: string, reason: string, kinds: string[]) =>
    outcome({
      decision: "block",
      reason,
      receipt: appendAddSkillRefusalReceipt(store, input, { name, slug, code, kinds })
    });

  // A seat without `write` is answered by `addAgentSkill` itself, before any body is read: the
  // gates below must not become an oracle about a body the seat may not submit.
  const mayWrite = resolveActorAccess(scope.dataset, input.workspaceId, input.actorId).permissions.includes("write");
  const reserved = mayWrite ? reservedAddSkillSlugRefusal(name) : undefined;
  if (reserved) return refuse(reserved.code, reserved.reason, reserved.kinds);

  let hubEvidence: Record<string, unknown> = { bodyless: true };
  if (mayWrite && body !== undefined) {
    const description = typeof params.description === "string" ? params.description : "";
    const triggerReason = typeof params.triggerReason === "string" ? params.triggerReason : "";
    const scoped = scope.dataset.skills.filter(
      (skill) => skill.workspaceId === input.workspaceId && (skill.scope === "global" || skill.projectId === input.projectId)
    );
    const held = scoped.some(
      (skill) => skill.status !== "archived" && skill.status !== "deprecated" && slugifySkillName(skill.name) === slug
    );
    if (held) {
      return refuse(
        "slug_taken",
        `add_skill cannot write a body for "${slug}": that slug is already taken in this scope. Revise an existing skill with \`hub skill save\`.`,
        ["slug-taken"]
      );
    }
    const gate = evaluateSkillBodyGate({
      name,
      description,
      triggerReason,
      body,
      sourceTier: "first-party",
      mutationSite: "agent-authored",
      storedSkills: scoped
    });
    if (!gate.allowed) {
      const refused = resolveSkillBodyGateRefusal(gate);
      // Validation errors are the validator's own sentences (the reason `addAgentSkill` already
      // returned for them). Secret and trust refusals use the gate's summary, which names
      // families and kinds and never quotes the body.
      const reason = refused.code === "validation_failed" && refused.findings.length > 0
        ? `Skill package validation failed: ${refused.findings.join(" ")}`
        : refused.message;
      return refuse(refused.code, reason, [...refused.kinds]);
    }
    hubEvidence = {
      generatedBy: "hub graph add_skill",
      contentSha: skillContentDigest(body),
      bodyless: false,
      trust: gate.trust
    };
  }

  let result: ReturnType<InMemoryHubStore["addAgentSkill"]>;
  try {
    result = store.addAgentSkill({
      ...scope,
      ...params,
      now: input.now,
      draftContent: body,
      evidence: { ...evidence, ...hubEvidence }
    } as Parameters<InMemoryHubStore["addAgentSkill"]>[0]);
  } catch (error) {
    // Only the store's canonical-key guard is answered here; anything else propagates. A body for
    // a held slug was refused above, so this is the bodyless case.
    const held = heldAddSkillSlugRefusal(error, name);
    if (!held) throw error;
    return refuse(held.code, held.reason, held.kinds);
  }
  return outcome(result);
};

export const handleRegisterContextSource: GraphMutationHandler = (store, input, scope) => {
  const { workspaceId, projectId, actorId } = input;
  // Context sources are a self-service write. Require a write-capable seat (mirrors
  // add_skill's "write" permission); an under-privileged seat (operator/viewer) must
  // not be able to create governed context-source nodes. A denied attempt records a
  // blocked receipt only — governed state does not change (LG3 denied-path).
  const id = (input.target?.id as UUID) ?? randomUUID();
  const access = resolveActorAccess(scope.dataset, workspaceId, actorId);
  if (!access.permissions.includes("write")) {
    const deniedName = String(param(input, "name") ?? "Context source");
    const blocked = store.appendReceipt(
      createReceipt({
        workspaceId,
        projectId,
        actorId,
        toolName: "hub_register_context_source",
        riskLevel: "write",
        status: "blocked",
        input: { name: deniedName, type: param<ContextSourceType>(input, "type") }
      })
    );
    return {
      receipt: blocked,
      applied: false,
      decisionReason: "Registering context sources requires an editor-capable agent identity.",
      resourceKind: "context-source",
      resourceId: id,
      resourceName: deniedName,
      snapshot: { name: deniedName },
      eventType: "workflow_state_changed",
      eventTitle: `Registered context source ${deniedName}`
    };
  }
  const source: ContextSource = {
    id,
    workspaceId,
    projectId,
    scope: "project",
    type: (param<ContextSourceType>(input, "type")) ?? "manual-upload",
    name: String(param(input, "name") ?? "Context source"),
    rootUri: String(param(input, "rootUri") ?? `memory://${projectId}/${id}`),
    alias: param<string>(input, "alias"),
    includeGlobs: param<string[]>(input, "includeGlobs") ?? [],
    excludeGlobs: mergeContextSourceExcludeGlobs(param<string[]>(input, "excludeGlobs")),
    indexStrategy: param<"watch" | "manual" | "scheduled">(input, "indexStrategy") ?? "manual",
    enabled: true,
    metadata: param<Record<string, unknown>>(input, "metadata") ?? {}
  };
  store.appendContextSource(source);
  const receipt = store.appendReceipt(
    createReceipt({
      workspaceId,
      projectId,
      actorId,
      toolName: "hub_register_context_source",
      riskLevel: "write",
      status: "executed",
      outputHash: sha256(source),
      input: { name: source.name, type: source.type, alias: source.alias }
    })
  );
  return {
    receipt,
    applied: true,
    resourceKind: "context-source",
    resourceId: source.id,
    resourceName: source.name,
    snapshot: { name: source.name, type: source.type, rootUri: source.rootUri, alias: source.alias },
    eventType: "workflow_state_changed",
    eventTitle: `Registered context source ${source.name}`
  };
};

// Non-coder intake valve (Gap 1, ORG_MIND_STRATEGY §3). A web human ORIGINATES governed
// work: enqueue_task mints a PENDING delegation/task that any connected coding agent can
// claim via the heartbeat pull-inbox. The hub ONLY enqueues and serves context — it runs no
// model on this path (redactSecretsForEmbedding / normalizeSessionIntent are deterministic,
// no model SDK is imported) and decides no truth (the task sits in waiting_agent until an
// out-of-hub runner claims it). Identity/scope come from the ENVELOPE, never from params;
// the raw params object is never spread into the store call — only the whitelisted
// brief/assignedActorId/assignedSurface/targetToolName are read, so an actorId can never be
// smuggled through params. The brief is redacted BEFORE it becomes durable state or is
// hashed into any receipt.
export const handleEnqueueTask: GraphMutationHandler = (store, input) => {
  const { workspaceId, projectId, actorId } = input;
  // Seat gate: origination requires a write-capable seat (editor/admin/owner). operator and
  // viewer are read-only → 403. We enforce in core (not just the web requireWrite wall, which
  // does not run in demo mode) so the boundary holds on every surface and in every mode.
  requireWriteSeat(store, input);
  const { redactedBrief, intent } = validatedRedactedBrief(String(param(input, "brief") ?? ""), "Task");

  const result = store.delegateTask({
    workspaceId,
    projectId,
    actorId,
    surface: "web",
    instructions: redactedBrief,
    source: "web-task-composer",
    assignedActorId: param<UUID>(input, "assignedActorId"),
    assignedSurface: param<AgentSurface>(input, "assignedSurface"),
    targetToolName: param<string>(input, "targetToolName"),
    context: { intentHash: intent.hash, intentTokens: intent.tokensPreview, briefRedacted: intent.redacted },
    now: input.now
  });

  const task = result.task;
  return {
    receipt: result.delegationReceipt,
    applied: true,
    resourceKind: "workflow-task",
    resourceId: task.id,
    resourceName: task.title,
    snapshot: {
      status: task.status,
      kind: task.kind,
      runId: result.run.id,
      assignedActorId: task.assignedActorId,
      assignedSurface: task.assignedSurface,
      targetToolName: task.targetToolName,
      intentTokens: intent.tokensPreview
    },
    eventType: "workflow_state_changed",
    eventTitle: "Enqueued web task",
    eventSafePayload: { taskStatus: task.status, runId: result.run.id }
  };
};

// Non-coder intake valve (Gap 1). start_run originates a PENDING run from a free-form brief.
// startRunOnStore mints no receipt (it produces a RunRecord + RunStarted event only), so the
// arm mints its own hub_start_run receipt — the envelope attaches exactly one resource_version
// to that single receipt. Same invariants as enqueue_task: write-seat gated, redact-before-
// persist, identity/scope from the envelope.
export const handleStartRun: GraphMutationHandler = (store, input) => {
  const { workspaceId, projectId, actorId } = input;
  requireWriteSeat(store, input);
  const { redactedBrief, intent } = validatedRedactedBrief(String(param(input, "brief") ?? param(input, "title") ?? ""), "Run");

  const receipt = store.appendReceipt(
    createReceipt({
      workspaceId,
      projectId,
      actorId,
      toolName: "hub_start_run",
      riskLevel: "read",
      status: "planned",
      outputHash: sha256({ intentHash: intent.hash }),
      input: { source: "web-task-composer", intentHash: intent.hash }
    })
  );

  const result = store.startRun({
    workspaceId,
    projectId,
    actorId,
    surface: "web",
    title: intent.text ?? redactedBrief.slice(0, 80),
    task: redactedBrief,
    safeSummary: { source: "web-task-composer", intentTokens: intent.tokensPreview },
    now: input.now
  });

  return {
    receipt,
    applied: true,
    resourceKind: "workflow-state",
    resourceId: result.run.id,
    resourceName: result.run.title ?? "Run",
    snapshot: { status: result.run.status, runId: result.run.id, intentTokens: intent.tokensPreview },
    eventType: "workflow_state_changed",
    eventTitle: `Started run ${result.run.title ?? result.run.id}`
  };
};
