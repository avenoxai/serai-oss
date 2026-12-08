import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent } from "../src/harness.js";
import { persistHookEvaluationOnHostStore } from "../src/host-integration.js";
import { createSkillForgeObservation } from "../src/skill-forge.js";
import { MirrorSnapshotStore, readOutboxRecords } from "../src/store/mirror.js";
import {
  SKILL_FORGE_OBSERVATION_ATOMIC_RPC,
  SKILL_FORGE_OBSERVATION_DELIVERY_VERSION,
  SKILL_FORGE_OBSERVATION_MAX_RECEIPTS
} from "../src/supabase/repositories/skills.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const prepare = readFileSync(join(root, "supabase/migrations/20260912145623_expand_skill_observation_delivery_protocol.sql"), "utf8");
const cutover = readFileSync(join(root, "supabase/migrations/20260912145624_cutover_skill_observation_atomic_writes.sql"), "utf8");
const repository = readFileSync(join(root, "packages/core/src/supabase/repositories/skills.ts"), "utf8");

function receiptId(index: number): string {
  return `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;
}

describe("DB02 atomic observation delivery catalog", () => {
  it("adds raw session identity, immutable delivery ledger and both access indexes", () => {
    expect(prepare).toContain("add column if not exists session_ref text");
    expect(prepare).toContain("add column if not exists source_observation_id text");
    expect(prepare).toContain("create table if not exists public.skill_forge_observation_deliveries");
    expect(prepare).toContain("unique (workspace_id, actor_id, source_observation_id)");
    expect(prepare).toContain("skill_forge_observations_opaque_identity_idx");
    expect(prepare).toContain("skill_forge_observations_unknown_capacity_idx");
    expect(prepare).toContain("skill_forge_observation_deliveries_update_guard");
    expect(prepare).toContain("skill_forge_observation_deliveries_truncate_guard");
    expect(prepare).toMatch(/agent_enrollment_rehome_tables\(\)[\s\S]*?'skill_forge_observations',[\s\S]*?'skill_forge_observation_deliveries'/);
  });

  it("keeps claim-agent rehome compatible with WORM guards and post-claim replay", () => {
    for (const source of [prepare, cutover]) {
      expect(source).toContain("current_setting('serai.allow_version_ledger_rehome', true) = 'on'");
      expect(source).toContain("enrollment.provisional_workspace_id = old.workspace_id");
      expect(source).toContain("enrollment.status = 'pending'");
      expect(source).toContain("to_jsonb(new) - 'workspace_id' - 'project_id' - 'owner_id'");
    }
    expect(prepare).toContain("v_existing_delivery.delivery_payload || pg_catalog.jsonb_build_object(");
    expect(prepare).toContain("v_rehomed_identity_hash is distinct from v_identity_hash");
    expect(prepare).toMatch(/from public\.agent_enrollments enrollment[\s\S]*?where enrollment\.agent_id = v_actor_id[\s\S]*?for share;/);
  });

  it("uses one fixed-search-path definer RPC and checks every authority parent", () => {
    expect(SKILL_FORGE_OBSERVATION_ATOMIC_RPC).toBe("merge_skill_forge_observation_atomic");
    expect(SKILL_FORGE_OBSERVATION_DELIVERY_VERSION).toBe("skill-forge-observation-delivery.v1");
    expect(prepare).toMatch(/create or replace function public\.merge_skill_forge_observation_atomic\(p_request jsonb\)[\s\S]*security definer[\s\S]*set search_path = ''/);
    for (const relation of ["workspaces", "projects", "agent_identities", "sessions", "tool_call_receipts"]) {
      expect(prepare).toContain(`public.${relation}`);
    }
    expect(prepare).toContain("r.session_id is distinct from v_session_id");
    expect(prepare).toContain("grant execute on function public.merge_skill_forge_observation_atomic(jsonb) to service_role");
    expect(prepare).toContain("revoke execute on function public.merge_skill_forge_observation_atomic(jsonb) from public, anon, authenticated");
  });

  it("uses one PostgreSQL canonical-text projection encoder for acceptance, replay and refresh", () => {
    expect(prepare).toMatch(/create or replace function public\.skill_forge_observation_projection_envelope\(p_observation_id uuid\)[\s\S]*security definer[\s\S]*set search_path = ''/);
    expect(prepare).toContain("pg_catalog.to_jsonb(observation)::text as canonical_text");
    expect(prepare).toContain("extensions.digest(pg_catalog.convert_to(snapshot.canonical_text, 'UTF8'), 'sha256')");
    expect(prepare).toContain("'scheme', 'accepted-delivery-cardinality.v1'");
    expect(prepare).toContain("'revision', snapshot.delivery_count");
    expect(prepare.match(/skill_forge_observation_projection_envelope\(v_canonical\.id\)/g)).toHaveLength(2);
    expect(prepare).toContain("create or replace view public.skill_forge_observation_projections");
    expect(prepare).toContain("create or replace view public.skill_forge_observation_window_projections");
    expect(prepare).not.toMatch(/skill_forge_observation_window_projections[\s\S]*?select[\s\S]*?observation\.embedding,/);
    expect(prepare).toContain("with (security_invoker = true)");
    expect(prepare).toContain("revoke all on public.skill_forge_observation_projections from public, anon, authenticated");
    expect(prepare).toContain("revoke execute on function public.skill_forge_observation_projection_envelope(uuid)");
    expect(prepare).toContain("grant select on public.skill_forge_observation_projections to service_role");
    expect(prepare).toContain("grant select on public.skill_forge_observation_window_projections to service_role");
  });

  it("checks an exact retry before serialized unknown capacity and contributes zero", () => {
    const deliveryRead = prepare.indexOf("select * into v_existing_delivery");
    const capacityLock = prepare.indexOf("skill-forge-unknown-capacity:");
    expect(deliveryRead).toBeGreaterThan(0);
    expect(deliveryRead).toBeLessThan(capacityLock);
    expect(prepare).toContain("'occurrenceDelta', 0");
    expect(prepare).toContain(">= 2000");
    expect(prepare).toContain("o.session_ref_kind is null and o.session_id is null");
    expect(prepare).toContain("unknown_observation_capacity_exceeded");
    expect(prepare).not.toMatch(/legacy[_-]cumulative|max\s*\(.*cumulative/i);
  });

  it("cuts over table and column mutation and visibly refuses old writers", () => {
    for (const relation of ["skill_forge_observations", "skill_forge_observation_deliveries"]) {
      expect(cutover).toMatch(new RegExp(`revoke insert, update, delete, truncate on public\\.${relation}`));
      expect(cutover).toMatch(new RegExp(`revoke update \\([\\s\\S]*?\\) on public\\.${relation}`));
    }
    expect(cutover).toContain("atomic_merge_required: direct skill observation mutation is disabled");
    expect(cutover).toContain("drop policy if exists \"write skill forge observations\"");
    expect(cutover).toContain("grant execute on function public.merge_skill_forge_observation_atomic(jsonb) to service_role");
  });

  it("contains no direct observation upsert fallback in the repository writer", () => {
    expect(repository).not.toContain('ctx.upsert("skill_forge_observations"');
    expect(repository).toContain("ctx.client.rpc(SKILL_FORGE_OBSERVATION_ATOMIC_RPC");
    expect(repository).toContain("the original delivery remains pending");
  });
});

describe("DB02 producer limits and identity", () => {
  const base = {
    workspaceId: "00000000-0000-4000-8000-000000000001",
    projectId: "00000000-0000-4000-8000-000000000002",
    actorId: "00000000-0000-4000-8000-000000000003",
    sessionId: "opaque-session-byte-for-byte",
    surface: "codex" as const,
    eventName: "PostToolUse" as const,
    summary: "atomic delivery boundary"
  };

  it("mints the source identity before coalescing", () => {
    const observation = createSkillForgeObservation(base);
    expect(observation.sourceObservationId).toBe(observation.id);
    expect(observation.sessionId).toBe(base.sessionId);
  });

  it("accepts exactly 4096 receipt pointers without truncation", () => {
    const ids = Array.from({ length: SKILL_FORGE_OBSERVATION_MAX_RECEIPTS }, (_, index) => receiptId(index + 1));
    const observation = createSkillForgeObservation({ ...base, sourceReceiptIds: ids });
    expect(observation.sourceReceiptIds).toEqual(ids);
  });

  it("refuses 4097 receipt pointers before minting a pending delivery", () => {
    const ids = Array.from({ length: SKILL_FORGE_OBSERVATION_MAX_RECEIPTS + 1 }, (_, index) => receiptId(index + 1));
    expect(() => createSkillForgeObservation({ ...base, sourceReceiptIds: ids })).toThrow(
      /atomic delivery limit is 4096.*not accepted or truncated/i
    );
  });

  it.each(["Stop", "PreCompact"] as const)("surfaces oversized %s provenance as a whole-delivery refusal", (eventName) => {
    const dataset = createDemoDataset();
    const sessionId = "db02-oversized-closeout";
    const template = dataset.receipts[0]!;
    dataset.receipts = Array.from({ length: SKILL_FORGE_OBSERVATION_MAX_RECEIPTS }, (_, index) => ({
      ...template,
      id: receiptId(index + 1),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project" as const,
      actorId: "agent_codex",
      sessionId
    }));

    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId,
      surface: "codex" as const,
      eventName,
      task: "refuse oversized observation provenance",
      noSkillReason: "No reusable skill was learned from this session.",
      closeoutEventId: `db02-oversized-${eventName}`
    };
    const withoutObservations = structuredClone(dataset);
    withoutObservations.harnessProfiles.forEach((profile) => {
      profile.rules.skillReviewMode = "off";
    });
    dataset.skillForgeObservations = [];
    const dir = mkdtempSync(join(tmpdir(), "db02-hook-refusal-"));
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
    try {
      const store = new MirrorSnapshotStore(dataset, dir);
      const result = evaluateHookEvent(store.snapshot(), input);
      const control = evaluateHookEvent(withoutObservations, input);
      const hostOutput = (evaluation: typeof result) => ({
        decision: evaluation.decision,
        reason: evaluation.reason,
        requiredAction: evaluation.requiredAction,
        eventDecision: evaluation.event.decision,
        eventReason: evaluation.event.reason,
        additionalContext: evaluation.event.metadata?.additionalContext
      });

      expect(result.decision).toBe("record");
      expect(hostOutput(result)).toEqual(hostOutput(control));
      expect(result.skillForgeObservation).toBeUndefined();
      expect(result.skillForgeObservation?.sourceReceiptIds).toBeUndefined();
      expect(result.event.metadata?.skillForgeObservationRefusal).toEqual({ reasonCode: "admission_refused" });

      persistHookEvaluationOnHostStore({ store, evaluation: result, ...input });
      const snapshot = store.snapshot();
      const event = snapshot.hookEvents.find((held) => held.id === result.event.id);
      const pending = readOutboxRecords(dir);
      expect(event?.receiptId).toBe(result.receipt?.id);
      expect(event?.metadata?.skillForgeObservationRefusal).toEqual({ reasonCode: "admission_refused" });
      expect(snapshot.skillForgeObservations).toEqual([]);
      expect(result.skillOutcomeSummary?.observations ?? []).toEqual([]);
      // No observation payload exists to carry a shortened receipt-id list or closeout binding.
      expect(pending.filter((record) => record.method === "appendSkillForgeObservation")).toEqual([]);
      expect(pending.find((record) => record.method === "appendHookEvent")?.args).toEqual([event]);
      expect(snapshot.receipts.filter((receipt) => receipt.sessionId === sessionId).map((receipt) => receipt.id)).toEqual([
        ...dataset.receipts.map((receipt) => receipt.id),
        result.receipt!.id
      ]);
    } finally {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
