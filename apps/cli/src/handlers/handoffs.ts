import {
  hasGovernancePrivilege,
  loadAgentHandoff,
  openAgentHandoffOnStore,
  resolveActorAccess,
  type HubStore,
  type UUID
} from "@serai/core";
import { assertSurface, parseCsv, parseMaybeJson } from "../cli-validators.js";

/**
 * G145: `--content` is documented as carrying a handoff PACKAGE (`--content '<packageJson>'`,
 * the CLI twin of hub_open_handoff's `package` argument), but the handler ran it through
 * parseCsv — a literal comma split — straight into `blockers`. A JSON package was therefore
 * shredded into one blocker per comma, and its receiptIds/fileRefs silently vanished because
 * those only ever came from the separate --sourceReceipt/--fileRef flags.
 *
 * Parse it first: an object payload maps onto the envelope fields; anything else keeps the
 * legacy CSV-into-blockers behavior so plain-text callers are unaffected.
 */
function handoffContentPackage(value: unknown): Record<string, unknown> | undefined {
  if (!value) return undefined;
  const parsed = parseMaybeJson(String(value));
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : undefined;
}

/** String entries of a package field, accepting either an array or a comma-separated string. */
function packageStrings(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim());
  }
  if (typeof value === "string") return parseCsv(value) ?? [];
  return [];
}

/** Explicit flag entries first, package entries after; duplicates collapse, order is stable. */
function unionRefs(flagValue: unknown, packageValue: unknown): string[] {
  return [...new Set([...(parseCsv(flagValue) ?? []), ...packageStrings(packageValue)])];
}

export interface HandoffsCommandInput {
  command: string;
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
}

export function handleHandoffsCommand(input: HandoffsCommandInput): unknown {
  const { command, flags, runtimeStore, workspaceId, projectId, actorId } = input;

  if (command === "handoffs") {
    const surface = flags.surface ? assertSurface(String(flags.surface)) : undefined;
    const dataset = runtimeStore.snapshot();
    // A handoff envelope carries the task, summary and file/receipt refs, so the listing shows a
    // row only to someone `handoff-load` would also serve (the addressee, on the addressed
    // surface), to the actor that opened it, and to an actor whose owning member holds the
    // workspace owner or admin seat: oversight of delegated work must not disappear with the
    // narrowing. Listing never marks a handoff loaded; loading stays addressee-only in core.
    const oversight = hasGovernancePrivilege(resolveActorAccess(dataset, workspaceId, actorId).role);
    return {
      handoffs: dataset.handoffs.filter((item) =>
        item.workspaceId === workspaceId
        && (!projectId || item.scope === "global" || item.projectId === projectId)
        && (
          oversight
          || item.sourceActorId === actorId
          || (
            (!item.targetActorId || item.targetActorId === actorId)
            && (!surface || !item.targetSurface || item.targetSurface === surface)
          )
        )
      )
    };
  }

  if (command === "handoff-open") {
    const contentPackage = handoffContentPackage(flags.content);
    return openAgentHandoffOnStore(runtimeStore, {
      workspaceId,
      projectId,
      sourceActorId: actorId,
      sessionId: flags.session ? String(flags.session) : undefined,
      targetActorId: flags.targetActor ? String(flags.targetActor) : undefined,
      targetSurface: flags.targetSurface ? assertSurface(String(flags.targetSurface)) : undefined,
      task: flags.task ? String(flags.task) : "Agent handoff",
      summary: flags.summary ? String(flags.summary) : flags.subject ? String(flags.subject) : flags.description ? String(flags.description) : undefined,
      receiptIds: unionRefs(flags.sourceReceipt, contentPackage?.receiptIds),
      memoryIds: unionRefs(undefined, contentPackage?.memoryIds),
      fileRefs: unionRefs(flags.fileRef, contentPackage?.fileRefs),
      pendingApprovalIds: unionRefs(undefined, contentPackage?.pendingApprovalIds),
      skillIds: unionRefs(undefined, contentPackage?.skillIds),
      // Plain-text --content keeps its legacy CSV-into-blockers meaning; a package payload
      // contributes only its own `blockers` field.
      blockers: unionRefs(flags.blockers, contentPackage ? contentPackage.blockers : flags.content)
    });
  }

  if (command === "handoff-load") {
    const handoffId = flags.resourceId ? String(flags.resourceId) : flags.subject ? String(flags.subject) : undefined;
    if (!handoffId) throw new Error("handoff-load requires --resourceId or --subject with the handoff id.");
    const result = loadAgentHandoff({
      dataset: runtimeStore.snapshot(),
      workspaceId,
      projectId,
      actorId,
      sessionId: flags.session ? String(flags.session) : undefined,
      surface: assertSurface(String(flags.surface)),
      handoffId
    });
    result.receipt = runtimeStore.appendReceipt(result.receipt);
    if (result.handoff && !result.blocked) runtimeStore.markHandoffLoaded(result.handoff.id, actorId);
    return result;
  }

  throw new Error(`Unsupported handoffs command: ${command}`);
}
