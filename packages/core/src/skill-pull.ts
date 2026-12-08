import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import type { ImportedSkillCandidate, ImportSurface } from "./import-normalize.js";
import { createReceipt, sha256 } from "./receipt.js";
import { renderSkillMarkdown, slugifySkillName } from "./skills.js";
import { skillContentDigest } from "./skill-sync/content-digest.js";
import { MATERIALIZABLE_SKILL_STATUSES } from "./skill-sync/reconcile.js";
import type { HubStore } from "./store.js";
import type { HubDataset, SkillCandidate, SkillSyncState, ToolCallReceipt, UUID } from "./types.js";

// Lifecycle states whose skills are activated and may be written to local agent surfaces.
// Everything else — candidate/draft/testing (not active yet, e.g. manual-review output)
// and deprecated (superseded) — must never be materialized, or pull would push
// unapproved or stale procedural knowledge to Codex/Claude/Hermes roots.
//
// autoskill-0912 W1: the list itself now lives on the reconciler, which enforces the same rule for
// `materialize`. Two copies of "may this body reach a disk" is how the two planners drift.

export type SkillPullAction = "materialize-new" | "update-local" | "conflict" | "noop";

export interface SkillPullSurfaceRoot {
  surface: ImportSurface;
  rootPath: string;
}

export interface SkillPullPlanItem {
  action: SkillPullAction;
  slug: string;
  name: string;
  surface: ImportSurface;
  rootPath: string;
  sourcePath: string;
  contentSha: string;
  hubSkillId: UUID;
  hubRevision?: number;
  ledger?: SkillSyncState;
  reason?: string;
  hubBody?: string;
  localBody?: string;
  bothBodies?: { local: string; hub: string };
}

export interface SkillPullPlan {
  workspaceId: UUID;
  projectId?: UUID;
  now: string;
  items: SkillPullPlanItem[];
  summary: {
    total: number;
    materializeNew: number;
    updateLocal: number;
    conflicts: number;
    noop: number;
  };
}

export interface SkillPullApplyResult {
  ledger: SkillSyncState[];
  writes: Array<{ slug: string; surface: ImportSurface; sourcePath: string; contentSha: string }>;
  receipts: ToolCallReceipt[];
  conflicts: SkillPullPlanItem[];
  noop: SkillPullPlanItem[];
}

function inScope(skill: SkillCandidate, workspaceId: UUID, projectId?: UUID): boolean {
  return skill.workspaceId === workspaceId && (skill.scope === "global" || skill.projectId === projectId);
}

function hubRevision(skill: SkillCandidate): number | undefined {
  const version = skill.draftManifest?.version;
  if (typeof version === "number" && Number.isFinite(version)) return version;
  const parsed = typeof version === "string" ? Number.parseInt(version, 10) : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

function ledgerId(input: { workspaceId: UUID; projectId?: UUID; surface: string; rootPath: string; slug: string }): UUID {
  return `pull_${sha256(`${input.workspaceId}:${input.projectId ?? "global"}:${input.surface}:${input.rootPath}:${input.slug}`).slice(0, 24)}`;
}

function summarize(plan: Omit<SkillPullPlan, "summary">): SkillPullPlan["summary"] {
  return {
    total: plan.items.length,
    materializeNew: plan.items.filter((item) => item.action === "materialize-new").length,
    updateLocal: plan.items.filter((item) => item.action === "update-local").length,
    conflicts: plan.items.filter((item) => item.action === "conflict").length,
    noop: plan.items.filter((item) => item.action === "noop").length
  };
}

function localRootPath(skill: ImportedSkillCandidate): string {
  return dirname(skill.sourcePath);
}

function localKey(surface: string, slug: string): string {
  return `${surface}:${slug}`;
}

function findLedger(input: {
  states: SkillSyncState[];
  surface: ImportSurface;
  slug: string;
  rootPath?: string;
  hubSkillId: UUID;
}): SkillSyncState | undefined {
  return input.states.find((state) =>
    state.surface === input.surface &&
    (
      Boolean(input.rootPath && state.rootPath === input.rootPath && state.slug === input.slug) ||
      state.hubSkillId === input.hubSkillId ||
      state.slug === input.slug
    )
  );
}

/**
 * @deprecated autoskill-0912 W1 (N2). `skill-sync/reconcile.ts` `planReconcile` absorbs this
 * planner's `materialize-new` / `update-local` / `conflict` / `noop` verdicts as `materialize` /
 * `converge-local` / `escalate` / `noop`, with a per-install base and a trust-gated hub write.
 * Kept exported and green for ONE release: `packages/core/test/skill-pull.test.ts` and the CLI
 * `sync-skills` output shape pin it. New callers use `planReconcile`.
 */
export function planSkillPull(input: {
  dataset: HubDataset;
  scanned: ImportedSkillCandidate[];
  surfaceRoots: SkillPullSurfaceRoot[];
  workspaceId?: UUID;
  projectId?: UUID;
  now: string;
}): SkillPullPlan {
  const workspaceId = input.workspaceId ?? "ws_demo";
  const states = input.dataset.skillSyncStates.filter((state) =>
    state.workspaceId === workspaceId &&
    (state.scope === "global" || state.projectId === input.projectId)
  );
  const localBySurfaceSlug = new Map<string, ImportedSkillCandidate>();
  for (const skill of input.scanned) {
    localBySurfaceSlug.set(localKey(skill.surface, skill.slug), skill);
  }

  const items: SkillPullPlanItem[] = [];
  const hubSkills = input.dataset.skills
    .filter((skill) => inScope(skill, workspaceId, input.projectId))
    .sort((left, right) => slugifySkillName(left.name).localeCompare(slugifySkillName(right.name)));

  for (const hub of hubSkills) {
    const slug = slugifySkillName(hub.name);
    const hubBody = renderSkillMarkdown(hub);
    // Canonical digest (stamp-stripped), so the ledger value matches what a rescan of the
    // provenance-stamped file the CLI writes will compute. Identical to `sha256(hubBody)` for any
    // hub body that carries no stamp, which is every hub body the forge authors.
    const hubContentSha = skillContentDigest(hubBody);
    const revision = hubRevision(hub);
    for (const surfaceRoot of input.surfaceRoots) {
      const local = localBySurfaceSlug.get(localKey(surfaceRoot.surface, slug));
      const rootPath = local ? localRootPath(local) : join(surfaceRoot.rootPath, slug);
      const sourcePath = local?.sourcePath ?? join(rootPath, "SKILL.md");
      const ledger = findLedger({
        states,
        surface: surfaceRoot.surface,
        slug,
        rootPath,
        hubSkillId: hub.id
      });
      const base = {
        slug,
        name: hub.name,
        surface: surfaceRoot.surface,
        rootPath,
        sourcePath,
        contentSha: hubContentSha,
        hubSkillId: hub.id,
        hubRevision: revision,
        ledger
      };

      if (!MATERIALIZABLE_SKILL_STATUSES.includes(hub.status)) {
        items.push({
          ...base,
          action: "noop",
          reason:
            hub.status === "archived"
              ? "hub skill archived; deletion propagation out of scope"
              : `hub skill not activated (status=${hub.status}); pull skips non-activated lifecycle states`,
          localBody: local?.rawBody
        });
        continue;
      }

      if (!local) {
        items.push({
          ...base,
          action: "materialize-new",
          reason: ledger ? "local file missing" : "no local file or sync ledger for this surface",
          hubBody
        });
        continue;
      }

      if (!ledger) {
        items.push({
          ...base,
          action: "conflict",
          reason: "local skill exists without sync ledger",
          bothBodies: { local: local.rawBody, hub: hubBody },
          localBody: local.rawBody,
          hubBody
        });
        continue;
      }

      // A layout migration (or identical independent edits) can move both digests off
      // the baseline without diverging. Keep the file untouched and reconcile its ledger.
      if (local.contentSha === hubContentSha) {
        items.push({ ...base, action: "noop", reason: "already synced", localBody: local.rawBody, hubBody });
        continue;
      }

      const localChanged = local.contentSha !== ledger.contentSha;
      const hubChanged = hubContentSha !== ledger.contentSha;
      if (localChanged && hubChanged) {
        items.push({
          ...base,
          action: "conflict",
          reason: "both local and hub changed",
          bothBodies: { local: local.rawBody, hub: hubBody },
          localBody: local.rawBody,
          hubBody
        });
        continue;
      }
      if (!localChanged && hubChanged) {
        items.push({
          ...base,
          action: "update-local",
          reason: "hub content changed",
          localBody: local.rawBody,
          hubBody
        });
        continue;
      }
      items.push({
        ...base,
        action: "noop",
        reason: "already synced",
        localBody: local.rawBody
      });
    }
  }

  const base = { workspaceId, projectId: input.projectId, now: input.now, items };
  return { ...base, summary: summarize(base) };
}

/**
 * @deprecated autoskill-0912 W1 (N2). Paired with `planSkillPull`; see its note. `applyReconcile`
 * is the applier that carries the governed write path.
 */
export function applySkillPull(store: HubStore, plan: SkillPullPlan, input: {
  actorId: UUID;
  now?: string;
  writeSkillFile: (write: { sourcePath: string; body: string; slug: string; surface: ImportSurface }) => void;
}): SkillPullApplyResult {
  const now = input.now ?? plan.now;
  const ledger: SkillSyncState[] = [];
  const writes: SkillPullApplyResult["writes"] = [];
  const receipts: ToolCallReceipt[] = [];
  const conflicts: SkillPullPlanItem[] = [];
  const noop: SkillPullPlanItem[] = [];

  for (const item of plan.items) {
    if (item.action === "conflict") {
      conflicts.push(item);
      continue;
    }
    if (item.action === "noop") {
      // Only an existing ledger and equal canonical bodies establish a new baseline.
      // Lifecycle skips/local-only edits lack hubBody and must never advance history.
      if (item.ledger && item.localBody !== undefined && item.hubBody !== undefined &&
          skillContentDigest(item.localBody) === item.contentSha &&
          skillContentDigest(item.hubBody) === item.contentSha &&
          (item.ledger.contentSha !== item.contentSha || item.ledger.rootPath !== item.rootPath)) {
        ledger.push(store.upsertSkillSyncState({
          ...item.ledger, rootPath: item.rootPath, contentSha: item.contentSha,
          hubRevision: item.hubRevision, lastSyncedAt: now, updatedAt: now
        }));
      }
      noop.push(item);
      continue;
    }
    if (!item.hubBody) {
      conflicts.push({ ...item, action: "conflict", reason: "missing hub body" });
      continue;
    }

    input.writeSkillFile({
      sourcePath: item.sourcePath,
      body: item.hubBody,
      slug: item.slug,
      surface: item.surface
    });

    const state: SkillSyncState = {
      id: item.ledger?.id ?? ledgerId({
        workspaceId: plan.workspaceId,
        projectId: plan.projectId,
        surface: item.surface,
        rootPath: item.rootPath,
        slug: item.slug
      }),
      workspaceId: plan.workspaceId,
      projectId: plan.projectId,
      scope: plan.projectId ? "project" : "global",
      surface: item.surface,
      rootPath: item.rootPath,
      slug: item.slug,
      contentSha: item.contentSha,
      hubSkillId: item.hubSkillId,
      hubRevision: item.hubRevision,
      lastSyncedAt: now,
      status: "synced",
      createdAt: item.ledger?.createdAt ?? now,
      updatedAt: now
    };
    ledger.push(store.upsertSkillSyncState(state));
    writes.push({
      slug: item.slug,
      surface: item.surface,
      sourcePath: item.sourcePath,
      contentSha: item.contentSha
    });
    receipts.push(store.appendReceipt(createReceipt({
      id: randomUUID(),
      workspaceId: plan.workspaceId,
      projectId: plan.projectId,
      actorId: input.actorId,
      toolName: "hub_pull_skill",
      riskLevel: "write",
      status: "executed",
      completedAt: now,
      input: {
        slug: item.slug,
        skillId: item.hubSkillId,
        surface: item.surface,
        rootPath: item.rootPath,
        sourcePath: item.sourcePath,
        contentSha: item.contentSha,
        hubRevision: item.hubRevision,
        action: item.action
      },
      outputHash: sha256({
        skillId: item.hubSkillId,
        contentSha: item.contentSha,
        hubRevision: item.hubRevision
      })
    })));
  }

  return { ledger, writes, receipts, conflicts, noop };
}
