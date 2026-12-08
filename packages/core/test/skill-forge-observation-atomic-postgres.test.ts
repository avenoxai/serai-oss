import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { createSkillForgeObservation } from "../src/skill-forge/evaluate.js";
import { appendOutboxRecord, drainOutbox, readOutboxDeadLetters, readOutboxRecords } from "../src/store/mirror.js";
import { mapSkillForgeObservationProjectionRow } from "../src/supabase/repositories/skills.js";
import { SupabaseHubStore } from "../src/supabase-store.js";

const databaseUrl = process.env.SERAI_DB02_DATABASE_URL;
const dockerContainer = process.env.SERAI_DB02_DOCKER_CONTAINER;
const describePostgres = databaseUrl || dockerContainer ? describe : describe.skip;

function psqlCommand(): { command: string; args: string[] } {
  if (dockerContainer) {
    return { command: "docker", args: ["exec", "-i", dockerContainer, "psql", "-U", "postgres", "-d", "postgres"] };
  }
  if (databaseUrl) return { command: "psql", args: ["--dbname", databaseUrl] };
  throw new Error("SERAI_DB02_DATABASE_URL or SERAI_DB02_DOCKER_CONTAINER is required");
}

function psql(sql: string, expectSuccess = true): string {
  const invocation = psqlCommand();
  const result = spawnSync(invocation.command, [...invocation.args, "-X", "-v", "ON_ERROR_STOP=1", "-Atq"], {
    input: sql,
    encoding: "utf8"
  });
  if (expectSuccess && result.status !== 0) throw new Error(result.stderr || result.stdout);
  if (!expectSuccess && result.status === 0) throw new Error(`Expected PostgreSQL refusal, got success: ${result.stdout}`);
  return expectSuccess ? result.stdout.trim() : result.stderr.trim();
}

function psqlAsync(sql: string): Promise<string> {
  const invocation = psqlCommand();
  return new Promise((resolve, reject) => {
    const child = spawn(invocation.command, [...invocation.args, "-X", "-v", "ON_ERROR_STOP=1", "-Atq"], {
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve(stdout.trim()) : reject(new Error(stderr || stdout)));
    child.stdin.end(sql);
  });
}

function literal(value: unknown): string {
  return `'${JSON.stringify(value).replaceAll("'", "''")}'::jsonb`;
}

const ACTOR_AUTHORITY_MIGRATION = "20260921000300_skill_observation_global_actor_authority.sql";

describePostgres("DB02 atomic observation delivery on disposable PostgreSQL", () => {
  // The disposable database this suite runs against may be built from any prefix of the tracked
  // migration chain, so bring the RPC up to the tree's definition here rather than assuming it.
  // Applied TWICE on purpose: re-applying a forward-only file must be a no-op (the exact-apply
  // wrapper replays one on retry), which stays true whether or not the operator has applied it.
  // Every case below — including the pre-existing replay, ACL-cutover, capacity, contention,
  // claim-rehome and lost-response ones — therefore runs against the replacement definition, which
  // is what pins that it changed only the actor predicate.
  beforeAll(() => {
    const migration = readFileSync(
      join(import.meta.dirname, "..", "..", "..", "supabase", "migrations", ACTOR_AUTHORITY_MIGRATION),
      "utf8"
    );
    psql(migration);
    psql(migration);
  }, 60_000);

  it("proves full-scope authority, immutable replay, ACL cutover, capacity and 32-way contention", async () => {
    const workspaceId = randomUUID();
    const projectId = randomUUID();
    const ownerId = randomUUID();
    const actorId = randomUUID();
    const sessionId = randomUUID();
    const opaqueSessionId = randomUUID();
    const receiptId = randomUUID();
    const hookId = randomUUID();
    const fingerprint = "a".repeat(64);
    const contentionFingerprint = "b".repeat(64);
    const correctionHash = "c".repeat(64);
    const mintHash = "d".repeat(64);

    psql(`
      set session_replication_role = replica;
      insert into public.workspaces(id, owner_id, slug, name)
        values ('${workspaceId}', '${ownerId}', 'db02-${workspaceId}', 'DB02 fixture');
      insert into public.projects(id, workspace_id, owner_id, slug, name)
        values ('${projectId}', '${workspaceId}', '${ownerId}', 'db02-${projectId}', 'DB02 fixture');
      insert into public.agent_identities(
        id, workspace_id, project_id, owner_id, scope, surface, label, display_name
      ) values (
        '${actorId}', '${workspaceId}', '${projectId}', '${ownerId}', 'project', 'codex', 'db02', 'DB02 fixture'
      );
      insert into public.sessions(id, workspace_id, project_id, owner_id, scope, agent_id, title)
      values
        ('${sessionId}', '${workspaceId}', '${projectId}', '${ownerId}', 'project', '${actorId}', 'uuid-session'),
        ('${opaqueSessionId}', '${workspaceId}', '${projectId}', '${ownerId}', 'project', '${actorId}', 'opaque-session');
      insert into public.tool_call_receipts(
        id, workspace_id, project_id, owner_id, scope, actor_id, session_id,
        tool_name, risk, input_hash, status, receipt_hash, sequence, metadata
      ) values (
        '${receiptId}', '${workspaceId}', '${projectId}', '${ownerId}', 'project', '${actorId}', '${sessionId}',
        'db02.fixture', 'read', '${"e".repeat(64)}', 'executed', '${"f".repeat(64)}', 1,
        '{"skillCloseout":{"status":"observed"}}'::jsonb
      );
      insert into public.hook_events(
        id, workspace_id, project_id, owner_id, scope, actor_id, session_id,
        event_name, decision, reason, receipt_id, metadata
      ) values (
        '${hookId}', '${workspaceId}', '${projectId}', '${ownerId}', 'project', '${actorId}', '${sessionId}',
        'Stop', 'record', 'DB02 closeout invariant', '${receiptId}',
        '{"closeoutEnforcement":"satisfied","closeoutBasis":"observed"}'::jsonb
      );
      set session_replication_role = origin;
    `);

    const request = (sourceId: string, overrides: Record<string, unknown> = {}) => ({
      version: "skill-forge-observation-delivery.v1",
      id: randomUUID(),
      source_observation_id: sourceId,
      workspace_id: workspaceId,
      project_id: projectId,
      owner_id: ownerId,
      scope: "project",
      actor_id: actorId,
      session_id: sessionId,
      session_ref: sessionId,
      session_ref_kind: "uuid",
      surface: "codex",
      event_name: "Stop",
      workflow_fingerprint: fingerprint,
      correction_hash: correctionHash,
      summary: "DB02 atomic delivery",
      signal_kinds: ["tool-sequence"],
      source_receipt_ids: [receiptId],
      embedding: new Array(1_536).fill(0),
      embedding_provenance: { provider: "db02-test", model: "zero-vector", inputVersion: "v1", dims: 1_536 },
      mint_input_hash: mintHash,
      metadata: { fixture: "db02" },
      observed_at: "2026-09-12T12:00:00.000Z",
      ...overrides
    });
    const rpcSql = (payload: Record<string, unknown>, prefix = "") =>
      `${prefix} select public.merge_skill_forge_observation_atomic(${literal(payload)})::text;`;

    const firstSource = `native:${randomUUID()}`;
    const firstRequest = request(firstSource);
    const first = JSON.parse(psql(rpcSql(firstRequest, "set role service_role;")));
    expect(first).toMatchObject({ replayed: false, occurrenceDelta: 1, source_observation_id: firstSource });
    expect(first).toMatchObject({
      projectionCodec: "postgres-jsonb-text.v1",
      projectionOrder: { scheme: "accepted-delivery-cardinality.v1", revision: "1" }
    });
    expect(createHash("sha256").update(first.projectionCanonical, "utf8").digest("hex"))
      .toBe(first.projectionDigest);
    expect(JSON.parse(first.projectionCanonical)).toMatchObject({
      id: first.canonical_id,
      metadata: { occurrenceCount: 1 },
      source_receipt_ids: [receiptId]
    });
    const replay = JSON.parse(psql(rpcSql(firstRequest, "set role service_role;")));
    expect(replay).toMatchObject({ replayed: true, occurrenceDelta: 0, provenanceDelta: 0 });
    expect(replay.projectionOrder).toEqual(first.projectionOrder);
    expect(replay.projectionDigest).toBe(first.projectionDigest);
    const mismatch = psql(rpcSql({ ...firstRequest, summary: "changed meaning" }, "set role service_role;"), false);
    expect(mismatch).toContain("source_identity_mismatch");

    const separateSource = `native:${randomUUID()}`;
    expect(JSON.parse(psql(rpcSql(request(separateSource), "set role service_role;")))).toMatchObject({
      replayed: false,
      occurrenceDelta: 1,
      projectionOrder: { scheme: "accepted-delivery-cardinality.v1", revision: "2" }
    });
    expect(psql(`
      select (metadata->>'occurrenceCount') || ':' || count(*) over ()
      from public.skill_forge_observations
      where workspace_id = '${workspaceId}' and actor_id = '${actorId}' and workflow_fingerprint = '${fingerprint}'
    `)).toBe("2:1");
    const refreshedProjection = JSON.parse(psql(`
      select projection_envelope::text
      from public.skill_forge_observation_projections
      where workspace_id = '${workspaceId}' and id = '${first.canonical_id}'
    `));
    expect(refreshedProjection.projectionOrder).toEqual({
      scheme: "accepted-delivery-cardinality.v1",
      revision: "2"
    });
    expect(createHash("sha256").update(refreshedProjection.projectionCanonical, "utf8").digest("hex"))
      .toBe(refreshedProjection.projectionDigest);
    expect(mapSkillForgeObservationProjectionRow({
      id: first.canonical_id,
      workspace_id: workspaceId,
      project_id: projectId,
      created_at: JSON.parse(refreshedProjection.projectionCanonical).created_at,
      projection_envelope: refreshedProjection
    }).acceptedProjection).toMatchObject({ revision: "2", digest: refreshedProjection.projectionDigest });

    expect(psql(rpcSql(request(`surface:${randomUUID()}`, { surface: "claude-code" }), "set role service_role;"), false))
      .toContain("surface_identity_mismatch");
    expect(psql(rpcSql(request(`actor:${randomUUID()}`, { actor_id: randomUUID() }), "set role service_role;"), false))
      .toContain("observation_actor_authority_mismatch");
    expect(psql(rpcSql(request(`session:${randomUUID()}`, { session_id: randomUUID(), session_ref: randomUUID() }), "set role service_role;"), false))
      .toMatch(/observation_session_(?:uuid|authority)_mismatch/);
    expect(psql(rpcSql(request(`receipt:${randomUUID()}`, { source_receipt_ids: [randomUUID()] }), "set role service_role;"), false))
      .toContain("observation_receipt_authority_mismatch");

    const rollbackSource = `rollback:${randomUUID()}`;
    psql(`begin; ${rpcSql(request(rollbackSource))} rollback;`);
    expect(psql(`select count(*) from public.skill_forge_observation_deliveries where source_observation_id = '${rollbackSource}'`)).toBe("0");

    const opaqueSource = `opaque:${randomUUID()}`;
    const opaqueRef = "Opaque:Session/Bytes:Case-Sensitive";
    const opaque = request(opaqueSource, {
      id: randomUUID(),
      session_id: opaqueSessionId,
      session_ref: opaqueRef,
      session_ref_kind: "opaque",
      source_receipt_ids: []
    });
    expect(JSON.parse(psql(rpcSql(opaque, "set role service_role;")))).toMatchObject({ occurrenceDelta: 1 });
    expect(psql(`select session_ref from public.skill_forge_observations where source_observation_id = '${opaqueSource}'`)).toBe(opaqueRef);

    const beforeReceipt = psql(`select metadata::text from public.tool_call_receipts where id = '${receiptId}'`);
    const beforeHook = psql(`select metadata::text from public.hook_events where id = '${hookId}'`);
    expect(beforeReceipt).toContain("skillCloseout");
    expect(beforeHook).toContain("closeoutBasis");
    expect(psql(`select source_receipt_ids::text from public.skill_forge_observation_deliveries where source_observation_id = '${firstSource}'`))
      .toBe(`{${receiptId}}`);

    const exactReceiptIds = Array.from({ length: 4_096 }, (_, index) => {
      const hex = createHash("md5").update(`${workspaceId}:${index + 1}`).digest("hex");
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    });
    psql(`
      set session_replication_role = replica;
      insert into public.tool_call_receipts(
        id, workspace_id, project_id, owner_id, scope, actor_id, session_id,
        tool_name, risk, input_hash, status, receipt_hash, sequence, metadata
      )
      select md5('${workspaceId}' || ':' || n::text)::uuid,
        '${workspaceId}', '${projectId}', '${ownerId}', 'project', '${actorId}', '${sessionId}',
        'db02.bulk.' || n::text, 'read', '${"1".repeat(64)}', 'executed',
        encode(extensions.digest(convert_to('db02-receipt-' || n::text, 'UTF8'), 'sha256'), 'hex'),
        n + 1, '{}'::jsonb
      from generate_series(1, 4096) n;
      set session_replication_role = origin;
    `);
    const exactProvenanceSource = `receipts-4096:${randomUUID()}`;
    const exactProvenance = request(exactProvenanceSource, {
      id: randomUUID(), workflow_fingerprint: "6".repeat(64), source_receipt_ids: exactReceiptIds,
      embedding: null, embedding_provenance: null, mint_input_hash: null
    });
    expect(JSON.parse(psql(rpcSql(exactProvenance, "set role service_role;")))).toMatchObject({ occurrenceDelta: 1 });
    expect(psql(`select cardinality(source_receipt_ids) from public.skill_forge_observation_deliveries where source_observation_id = '${exactProvenanceSource}'`))
      .toBe("4096");

    const legacyCanonicalId = randomUUID();
    const legacyFingerprint = "5".repeat(64);
    psql(`
      set session_replication_role = replica;
      insert into public.skill_forge_observations(
        id, workspace_id, project_id, owner_id, scope, actor_id, session_id, surface,
        event_name, workflow_fingerprint, correction_hash, summary, signal_kinds, source_receipt_ids, metadata, created_at
      ) values (
        '${legacyCanonicalId}', '${workspaceId}', '${projectId}', '${ownerId}', 'project', '${actorId}', '${sessionId}',
        'codex', 'Stop', '${legacyFingerprint}', '${correctionHash}', 'legacy unknown count', '{}'::skill_signal_kind[], '{}'::uuid[],
        '{}'::jsonb, '2026-09-11T00:00:00.000Z'
      );
      set session_replication_role = origin;
    `);
    const legacyAccepted = JSON.parse(psql(rpcSql(request(`legacy:${randomUUID()}`, {
      id: randomUUID(), workflow_fingerprint: legacyFingerprint, source_receipt_ids: [],
      embedding: null, embedding_provenance: null, mint_input_hash: null
    }), "set role service_role;")));
    expect(legacyAccepted).toMatchObject({
      canonical_id: legacyCanonicalId,
      occurrenceDelta: 1,
      projectionOrder: { scheme: "accepted-delivery-cardinality.v1", revision: "1" }
    });
    expect(JSON.parse(legacyAccepted.projectionCanonical).metadata).toEqual({
      occurrenceCountUnknown: true,
      lastSeenAt: "2026-09-12T12:00:00+00:00"
    });

    const contentionRequests = Array.from({ length: 32 }, () => request(`contended:${randomUUID()}`, {
      id: randomUUID(),
      workflow_fingerprint: contentionFingerprint,
      source_receipt_ids: [],
      embedding: null,
      embedding_provenance: null,
      mint_input_hash: null,
      observed_at: "2026-09-12T12:05:00.000Z"
    }));
    const contentionResults = await Promise.all(contentionRequests.map((payload) =>
      psqlAsync(rpcSql(payload, "set role service_role; select pg_sleep(0.5);"))
    ));
    expect(contentionResults.map((value) => JSON.parse(value).occurrenceDelta)).toEqual(new Array(32).fill(1));
    expect(psql(`
      select (metadata->>'occurrenceCount') || ':' || (
        select count(*) from public.skill_forge_observation_deliveries d where d.observation_id = o.id
      ) from public.skill_forge_observations o
      where o.workspace_id = '${workspaceId}' and o.actor_id = '${actorId}'
        and o.workflow_fingerprint = '${contentionFingerprint}'
    `)).toBe("32:32");
    const contentionProjection = JSON.parse(psql(`
      select projection_envelope::text
      from public.skill_forge_observation_projections
      where workspace_id = '${workspaceId}' and id = (
        select id from public.skill_forge_observations
        where workspace_id = '${workspaceId}' and actor_id = '${actorId}'
          and workflow_fingerprint = '${contentionFingerprint}'
      )
    `));
    expect(contentionProjection.projectionOrder.revision).toBe("32");
    expect(JSON.parse(contentionProjection.projectionCanonical).metadata.occurrenceCount).toBe(32);

    psql(`
      set session_replication_role = replica;
      insert into public.skill_forge_observations(
        id, workspace_id, project_id, owner_id, scope, actor_id, session_id, surface,
        event_name, workflow_fingerprint, summary, signal_kinds, source_receipt_ids, metadata, created_at
      )
      select gen_random_uuid(), '${workspaceId}', '${projectId}', '${ownerId}', 'project', '${actorId}', null,
        'codex', 'PostToolUse', encode(extensions.digest(convert_to('historical-' || n::text, 'UTF8'), 'sha256'), 'hex'),
        'historical unknown', '{}'::skill_signal_kind[], '{}'::uuid[], '{}'::jsonb, now()
      from generate_series(1, 1999) n;
      set session_replication_role = origin;
    `);
    const boundarySource = `unknown-boundary:${randomUUID()}`;
    const unknown = request(boundarySource, {
      id: randomUUID(), session_id: null, session_ref: null, session_ref_kind: "unknown",
      workflow_fingerprint: "9".repeat(64), source_receipt_ids: [], embedding: null,
      embedding_provenance: null, mint_input_hash: null
    });
    expect(JSON.parse(psql(rpcSql(unknown, "set role service_role;")))).toMatchObject({ occurrenceDelta: 1 });
    expect(JSON.parse(psql(rpcSql(unknown, "set role service_role;")))).toMatchObject({ replayed: true, occurrenceDelta: 0 });
    const capacityRefusal = psql(rpcSql(request(`unknown-over:${randomUUID()}`, {
      id: randomUUID(), session_id: null, session_ref: null, session_ref_kind: "unknown",
      workflow_fingerprint: "8".repeat(64), source_receipt_ids: [], embedding: null,
      embedding_provenance: null, mint_input_hash: null
    }), "set role service_role;"), false);
    expect(capacityRefusal).toContain("unknown_observation_capacity_exceeded");

    const oversized = request(`oversized:${randomUUID()}`, {
      id: randomUUID(), source_receipt_ids: Array.from({ length: 4_097 }, () => randomUUID()),
      embedding: null, embedding_provenance: null, mint_input_hash: null
    });
    expect(psql(rpcSql(oversized, "set role service_role;"), false)).toContain("observation_receipts_invalid");

    const acl = psql(`
      select concat_ws(':',
        has_table_privilege('service_role', 'public.skill_forge_observations', 'INSERT'),
        has_table_privilege('service_role', 'public.skill_forge_observations', 'UPDATE'),
        has_table_privilege('service_role', 'public.skill_forge_observations', 'DELETE'),
        has_table_privilege('service_role', 'public.skill_forge_observations', 'TRUNCATE'),
        has_column_privilege('service_role', 'public.skill_forge_observations', 'summary', 'UPDATE'),
        has_table_privilege('service_role', 'public.skill_forge_observation_deliveries', 'INSERT'),
        has_table_privilege('service_role', 'public.skill_forge_observation_deliveries', 'UPDATE'),
        has_table_privilege('service_role', 'public.skill_forge_observation_deliveries', 'DELETE'),
        has_table_privilege('service_role', 'public.skill_forge_observation_deliveries', 'TRUNCATE'),
        has_function_privilege('service_role', 'public.merge_skill_forge_observation_atomic(jsonb)', 'EXECUTE'),
        has_function_privilege('service_role', 'public.skill_forge_observation_projection_envelope(uuid)', 'EXECUTE'),
        has_table_privilege('service_role', 'public.skill_forge_observation_projections', 'SELECT'),
        has_function_privilege('authenticated', 'public.skill_forge_observation_projection_envelope(uuid)', 'EXECUTE'),
        has_table_privilege('authenticated', 'public.skill_forge_observation_projections', 'SELECT'),
        has_function_privilege('authenticated', 'public.merge_skill_forge_observation_atomic(jsonb)', 'EXECUTE'),
        has_function_privilege('anon', 'public.merge_skill_forge_observation_atomic(jsonb)', 'EXECUTE')
      )
    `);
    expect(acl).toBe("f:f:f:f:f:f:f:f:f:t:t:t:f:f:f:f");
    expect(psql("set role authenticated; select * from public.skill_forge_observation_projections limit 1", false))
      .toContain("permission denied");
    const direct = psql(`
      set role service_role;
      insert into public.skill_forge_observations(
        id, workspace_id, project_id, owner_id, scope, actor_id, surface, event_name,
        workflow_fingerprint, summary
      ) values (
        gen_random_uuid(), '${workspaceId}', '${projectId}', '${ownerId}', 'project', '${actorId}',
        'codex', 'Stop', '${"7".repeat(64)}', 'legacy direct writer'
      )
    `, false);
    expect(direct).toMatch(/permission denied|atomic_merge_required/i);
    expect(psql(`
      update public.skill_forge_observation_deliveries
      set contribution_count = 2 where source_observation_id = '${firstSource}'
    `, false)).toContain("skill_forge_observation_deliveries rows are immutable");
    expect(psql(`
      delete from public.skill_forge_observation_deliveries
      where source_observation_id = '${firstSource}'
    `, false)).toContain("skill_forge_observation_deliveries rows are immutable");
    expect(psql("truncate public.skill_forge_observation_deliveries", false))
      .toContain("skill_forge_observation_deliveries rows are immutable");
    expect(psql(`
      update public.skill_forge_observations set summary = 'owner bypass attempt'
      where source_observation_id = '${firstSource}'
    `, false)).toContain("atomic_merge_required");

    expect(psql(`select metadata::text from public.tool_call_receipts where id = '${receiptId}'`)).toBe(beforeReceipt);
    expect(psql(`select metadata::text from public.hook_events where id = '${hookId}'`)).toBe(beforeHook);
  }, 120_000);

  it("serializes acceptance with claim, re-homes evidence and retires provisional grants", async () => {
    const ownerId = randomUUID();
    const targetWorkspaceId = randomUUID();
    const targetProjectId = randomUUID();
    const tokenHash = createHash("sha256").update(randomUUID()).digest("hex");
    const claimHash = createHash("sha256").update(randomUUID()).digest("hex");
    const invitationHash = createHash("sha256").update(randomUUID()).digest("hex");
    const sourceId = `preclaim:${randomUUID()}`;
    const fingerprint = "a".repeat(64);
    const systemOwnerId = "00000000-0000-4000-8000-000000000001";

    psql(`
      insert into auth.users(
        id, instance_id, aud, role, email, encrypted_password, email_confirmed_at,
        raw_app_meta_data, raw_user_meta_data, created_at, updated_at
      ) values (
        '${ownerId}', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
        'db02-rehome-${ownerId}@example.invalid', '', now(),
        '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb, now(), now()
      );
      insert into public.workspaces(id, owner_id, slug, name)
        values ('${targetWorkspaceId}', '${ownerId}', 'db02-rehome-${targetWorkspaceId}', 'DB02 rehome target');
      insert into public.projects(id, workspace_id, owner_id, slug, name)
        values ('${targetProjectId}', '${targetWorkspaceId}', '${ownerId}', 'default', 'DB02 rehome target');
    `);

    const enrolled = JSON.parse(psql(`
      set role service_role;
      select row_to_json(enrollment)::text
      from public.enroll_agent(
        'codex', 'db02-rehome', 'DB02 rehome', 'coding-agent', 'cli',
        '${tokenHash}', 'sat_db02', '${claimHash}', 'SERAI-DB02', 60, '{}'::jsonb
      ) enrollment
    `)) as {
      agent_id: string;
      provisional_workspace_id: string;
      provisional_project_id: string;
    };

    const request = {
      version: "skill-forge-observation-delivery.v1",
      id: randomUUID(),
      source_observation_id: sourceId,
      workspace_id: enrolled.provisional_workspace_id,
      project_id: enrolled.provisional_project_id,
      owner_id: systemOwnerId,
      scope: "project",
      actor_id: enrolled.agent_id,
      session_id: null,
      session_ref: null,
      session_ref_kind: "unknown",
      surface: "codex",
      event_name: "PostToolUse",
      workflow_fingerprint: fingerprint,
      correction_hash: null,
      summary: "DB02 delivery accepted before agent claim",
      signal_kinds: ["integration-pattern"],
      source_receipt_ids: [],
      embedding: null,
      embedding_provenance: null,
      mint_input_hash: null,
      metadata: { fixture: "db02-rehome" },
      observed_at: "2026-09-12T12:00:00.000Z"
    };
    const accepted = JSON.parse(psql(`
      set role service_role;
      select public.merge_skill_forge_observation_atomic(${literal(request)})::text
    `));
    expect(accepted).toMatchObject({ replayed: false, occurrenceDelta: 1, source_observation_id: sourceId });

    psql(`
      insert into public.join_invitations(
        workspace_id, project_id, seat_role, code_hash, code_preview, status,
        expires_at, created_by_actor_id
      ) values (
        '${enrolled.provisional_workspace_id}', '${enrolled.provisional_project_id}', 'viewer',
        '${invitationHash}', 'DB02', 'pending', now() + interval '1 hour', '${enrolled.agent_id}'
      )
    `);
    const originalEvidence = psql(`
      select identity_hash || ':' || (delivery_payload->>'workspace_id')
      from public.skill_forge_observation_deliveries
      where source_observation_id = '${sourceId}'
    `);

    const racingSourceId = `preclaim-racing:${randomUUID()}`;
    const racingRequest = {
      ...request,
      id: randomUUID(),
      source_observation_id: racingSourceId,
      workflow_fingerprint: "b".repeat(64)
    };
    const racingMerge = psqlAsync(`
      begin;
      set role service_role;
      select public.merge_skill_forge_observation_atomic(${literal(racingRequest)})::text;
      select pg_sleep(2) /* ${racingSourceId} */;
      commit;
    `);
    let mergeHoldsEnrollmentLock = false;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (psql(`
        select count(*) from pg_catalog.pg_stat_activity
        where pid <> pg_backend_pid()
          and query like '%' || '${racingSourceId}' || '%'
          and wait_event = 'PgSleep'
      `) === "1") {
        mergeHoldsEnrollmentLock = true;
        break;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
    expect(mergeHoldsEnrollmentLock).toBe(true);
    const claiming = psqlAsync(`
      set role service_role;
      select row_to_json(claimed)::text
      from public.claim_agent('${claimHash}', '${targetWorkspaceId}', '${ownerId}', '${targetProjectId}') claimed
    `);
    const [, claimedJson] = await Promise.all([racingMerge, claiming]);
    const claimed = JSON.parse(claimedJson) as { rehomed_counts: Record<string, number> };
    expect(claimed.rehomed_counts).toMatchObject({
      skill_forge_observations: 2,
      skill_forge_observation_deliveries: 2
    });
    expect(psql(`
      select concat_ws(':', workspace_id, project_id, owner_id)
      from public.skill_forge_observations where source_observation_id = '${sourceId}'
    `)).toBe(`${targetWorkspaceId}:${targetProjectId}:${ownerId}`);
    expect(psql(`
      select concat_ws(':', workspace_id, project_id, owner_id)
      from public.skill_forge_observation_deliveries where source_observation_id = '${sourceId}'
    `)).toBe(`${targetWorkspaceId}:${targetProjectId}:${ownerId}`);
    expect(psql(`select count(*) from public.join_invitations where code_hash = '${invitationHash}'`)).toBe("0");
    expect(psql(`
      set role service_role;
      select outcome from public.claim_agent_with_invitation(
        '${"e".repeat(64)}', '${invitationHash}', null, null, now()
      )
    `)).toBe("not_found");
    expect(psql(`
      select identity_hash || ':' || (delivery_payload->>'workspace_id')
      from public.skill_forge_observation_deliveries where source_observation_id = '${sourceId}'
    `)).toBe(originalEvidence);
    expect(psql(`select count(*) from public.workspaces where id = '${enrolled.provisional_workspace_id}'`)).toBe("0");

    const replay = JSON.parse(psql(`
      set role service_role;
      select public.merge_skill_forge_observation_atomic(${literal({
        ...request,
        workspace_id: targetWorkspaceId,
        project_id: targetProjectId,
        owner_id: ownerId
      })})::text
    `));
    expect(replay).toMatchObject({
      replayed: true,
      occurrenceDelta: 0,
      provenanceDelta: 0,
      canonical_id: accepted.canonical_id
    });
    expect(psql(`
      set role service_role;
      select public.merge_skill_forge_observation_atomic(${literal({
        ...request,
        workspace_id: targetWorkspaceId,
        project_id: targetProjectId,
        owner_id: ownerId,
        summary: "changed post-claim delivery body"
      })})::text
    `, false)).toContain("source_identity_mismatch");
    expect(psql(`
      update public.skill_forge_observations set owner_id = '${systemOwnerId}'
      where source_observation_id = '${sourceId}'
    `, false)).toContain("atomic_merge_required");
    expect(psql(`
      update public.skill_forge_observation_deliveries set owner_id = '${systemOwnerId}'
      where source_observation_id = '${sourceId}'
    `, false)).toContain("skill_forge_observation_deliveries rows are immutable");
    expect(psql(`
      begin;
      select set_config('serai.allow_version_ledger_rehome', 'on', true);
      update public.skill_forge_observation_deliveries set owner_id = '${systemOwnerId}'
      where source_observation_id = '${sourceId}';
      commit;
    `, false)).toContain("skill_forge_observation_deliveries rows are immutable");
  }, 30_000);

  it.each([
    ["no remote effect", false],
    ["commit then discarded response", true]
  ] as const)("preserves A through distinct B and retries A against the real RPC after %s", async (_label, commitBeforeLoss) => {
    const workspaceId = randomUUID();
    const projectId = randomUUID();
    const ownerId = randomUUID();
    const actorId = randomUUID();
    const sessionId = randomUUID();
    psql(`
      set session_replication_role = replica;
      insert into public.workspaces(id, owner_id, slug, name) values ('${workspaceId}', '${ownerId}', 'db02-retry-${workspaceId}', 'DB02 retry');
      insert into public.projects(id, workspace_id, owner_id, slug, name) values ('${projectId}', '${workspaceId}', '${ownerId}', 'db02-retry-${projectId}', 'DB02 retry');
      insert into public.agent_identities(id, workspace_id, project_id, owner_id, scope, surface, label, display_name)
        values ('${actorId}', '${workspaceId}', '${projectId}', '${ownerId}', 'project', 'codex', 'db02-retry', 'DB02 retry');
      insert into public.sessions(id, workspace_id, project_id, owner_id, scope, agent_id, title)
        values ('${sessionId}', '${workspaceId}', '${projectId}', '${ownerId}', 'project', '${actorId}', 'DB02 retry');
      set session_replication_role = origin;
    `);

    const sourceA = createSkillForgeObservation({
      workspaceId, projectId, actorId, sessionId, surface: "codex", eventName: "Stop",
      summary: "DB02 real database lost response retry", sourceReceiptIds: []
    });
    const sourceB = {
      ...sourceA,
      id: randomUUID(),
      sourceObservationId: randomUUID(),
      createdAt: "2026-09-12T12:01:00.000Z",
      signalKinds: ["error-recovery" as const]
    };
    let rpcCalls = 0;
    const replayResults: boolean[] = [];
    const rpcSources: string[] = [];
    const rpcPayloads = new Map<string, Record<string, unknown>>();
    const sessions = [{
      id: sessionId, workspace_id: workspaceId, project_id: projectId, owner_id: ownerId,
      scope: "project", agent_id: actorId
    }];
    function makeBuilder(table: string) {
      let single = false;
      const equals = new Map<string, unknown>();
      const result = () => {
        if (table === "workspaces") return { data: single ? { id: workspaceId, owner_id: ownerId } : [{ id: workspaceId, owner_id: ownerId }], error: null };
        if (table === "projects") return { data: single ? { id: projectId, workspace_id: workspaceId, owner_id: ownerId } : [{ id: projectId, workspace_id: workspaceId, owner_id: ownerId }], error: null };
        if (table === "sessions") {
          const rows = sessions.filter((row) => [...equals].every(([key, value]) => row[key as keyof typeof row] === value));
          return { data: single ? rows[0] ?? null : rows, error: null };
        }
        return { data: single ? null : [], error: null };
      };
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: (key: string, value: unknown) => { equals.set(key, value); return builder; },
        or: () => builder,
        order: () => builder,
        limit: () => builder,
        maybeSingle: () => { single = true; return builder; },
        upsert: () => Promise.resolve({ error: null }),
        then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) => Promise.resolve(result()).then(resolve, reject)
      };
      return builder;
    }
    const client = {
      from: (table: string) => makeBuilder(table),
      rpc: async (_name: string, args: { p_request: Record<string, unknown> }) => {
        rpcCalls += 1;
        const sourceId = String(args.p_request.source_observation_id);
        rpcSources.push(sourceId);
        rpcPayloads.set(sourceId, args.p_request);
        if (rpcCalls === 1 && !commitBeforeLoss) {
          return { data: null, error: { code: "", message: "network response lost before commit" } };
        }
        let result: Record<string, unknown>;
        try {
          result = JSON.parse(psql(`
            set role service_role;
            select public.merge_skill_forge_observation_atomic(${literal(args.p_request)})::text
          `)) as Record<string, unknown>;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return {
            data: null,
            error: {
              code: message.includes("source_identity_mismatch") ? "23505" : "XX000",
              message
            }
          };
        }
        replayResults.push(result.replayed === true);
        if (rpcCalls === 1) {
          return { data: null, error: { code: "", message: "network response discarded after real commit" } };
        }
        return { data: result, error: null };
      }
    } as unknown as SupabaseClient;
    const dir = mkdtempSync(join(tmpdir(), "db02-real-retry-"));
    try {
      appendOutboxRecord(dir, "appendSkillForgeObservation", [sourceA]);
      const targetDataset = createDemoDataset();
      targetDataset.skillForgeObservations = [];
      const target = new SupabaseHubStore(targetDataset, {
        url: "http://127.0.0.1:1", serviceRoleKey: "test-key", client
      });
      const first = await drainOutbox(dir, target, () => target.flush(), { maxRecordsPerFlush: 1 });
      target.appendSkillForgeObservation(sourceB);
      await target.flush();
      expect(target.snapshot().skillForgeObservations[0]?.acceptedProjection?.revision)
        .toBe(commitBeforeLoss ? "2" : "1");
      expect(readOutboxRecords(dir)).toHaveLength(1);
      const retryA = await drainOutbox(dir, target, () => target.flush(), { maxRecordsPerFlush: 1 });

      expect(first).toMatchObject({ deferred: true, lastSeq: 0 });
      expect(retryA).toMatchObject({ deferred: false, lastSeq: 1, errors: [] });
      expect(rpcCalls).toBe(3);
      expect(rpcSources).toEqual([sourceA.sourceObservationId, sourceB.sourceObservationId, sourceA.sourceObservationId]);
      expect(replayResults).toEqual(commitBeforeLoss ? [false, false, true] : [false, false]);
      expect(readOutboxRecords(dir)).toHaveLength(0);
      expect(readOutboxDeadLetters(dir)).toHaveLength(0);
      expect(target.snapshot().skillForgeObservations).toHaveLength(1);
      expect(target.snapshot().skillForgeObservations[0]?.metadata).toMatchObject({ occurrenceCount: 2 });
      expect(target.snapshot().skillForgeObservations[0]?.signalKinds).toEqual(["error-recovery"]);
      expect(target.snapshot().skillForgeObservations[0]?.acceptedProjection?.revision).toBe("2");
      expect(psql(`
        select count(*)
        from public.skill_forge_observation_deliveries where workspace_id = '${workspaceId}'
      `)).toBe("2");
      expect(psql(`
        select string_agg(source_observation_id, ',' order by source_observation_id)
        from public.skill_forge_observation_deliveries where workspace_id = '${workspaceId}'
      `)).toBe([sourceA.sourceObservationId, sourceB.sourceObservationId].sort().join(","));
      expect(psql(`
        select string_agg(source_observation_id || ':' || signal_kinds::text, ',' order by source_observation_id)
        from public.skill_forge_observation_deliveries where workspace_id = '${workspaceId}'
      `)).toBe([
        `${sourceA.sourceObservationId}:{}`,
        `${sourceB.sourceObservationId}:{error-recovery}`
      ].sort().join(","));
      const durableCanonical = psql(`
        select id::text || ':' || (metadata->>'occurrenceCount') from public.skill_forge_observations
        where workspace_id = '${workspaceId}' and workflow_fingerprint = '${sourceA.workflowFingerprint}'
      `);
      const [durableCanonicalId, durableCount] = durableCanonical.split(":");
      expect(durableCount).toBe("2");
      expect(target.snapshot().skillForgeObservations[0]?.id).toBe(durableCanonicalId);

      const originalPayload = rpcPayloads.get(sourceA.sourceObservationId!);
      if (!originalPayload) throw new Error("missing original A payload");
      expect(psql(`
        set role service_role;
        select public.merge_skill_forge_observation_atomic(${literal({ ...originalPayload, summary: "changed immutable source body" })})::text
      `, false)).toContain("source_identity_mismatch");
      expect(psql(`select count(*) from public.skill_forge_observation_deliveries where workspace_id = '${workspaceId}'`)).toBe("2");

      const acceptedBeforeRejection = structuredClone(target.snapshot().skillForgeObservations);
      const changedA = { ...sourceA, summary: "changed immutable source body" };
      appendOutboxRecord(dir, "appendSkillForgeObservation", [changedA]);
      const rejected = await drainOutbox(dir, target, () => target.flush(), { maxRecordsPerFlush: 1 });
      expect(rejected).toMatchObject({ deferred: false, skipped: 1, errors: [expect.objectContaining({ method: "flush" })] });
      expect(readOutboxRecords(dir)).toHaveLength(0);
      expect(readOutboxDeadLetters(dir)).toEqual([
        expect.objectContaining({ errorKind: "permanent", record: expect.objectContaining({ method: "appendSkillForgeObservation" }) })
      ]);
      expect(target.snapshot().skillForgeObservations).toEqual(acceptedBeforeRejection);

      const sourceC = {
        ...sourceA,
        id: randomUUID(),
        sourceObservationId: randomUUID(),
        createdAt: "2026-09-12T12:02:00.000Z",
        signalKinds: ["integration-pattern" as const]
      };
      target.appendSkillForgeObservation(sourceC);
      await target.flush();
      expect(target.snapshot().skillForgeObservations).toEqual([
        expect.objectContaining({
          id: durableCanonicalId,
          acceptedProjection: expect.objectContaining({ revision: "3" }),
          metadata: expect.objectContaining({ occurrenceCount: 3 }),
          signalKinds: ["error-recovery", "integration-pattern"]
        })
      ]);
      expect(psql(`select count(*) from public.skill_forge_observation_deliveries where workspace_id = '${workspaceId}'`)).toBe("3");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  // honest-0921 L3. Found live 2026-09-21: every Skill Forge observation drained from the outbox
  // was refused with `observation_actor_authority_mismatch`, classified permanent and dead-lettered
  // (6,435 records, three earlier generations already dropped), and no observation had reached
  // production since 2026-09-13. Agent-first enrollment gives the observing identity
  // `scope = 'global'` / `project_id is null` — a durable token names actor and workspace and never
  // supplies project scope — while the observation carries the bound repo's project, so the single
  // -arm actor predicate could never match. 20260921000300 widens ONLY that predicate; the
  // workspace, project, session and receipt authority checks around it are untouched, which is
  // what the refusal cases below pin.
  it("admits a workspace-global actor into any project of its own workspace and refuses every foreign authority", () => {
    const ownerId = randomUUID();
    const foreignOwnerId = randomUUID();
    const workspaceId = randomUUID();
    const foreignWorkspaceId = randomUUID();
    const projectAId = randomUUID();
    const projectBId = randomUUID();
    const globalActorId = randomUUID();
    const projectActorId = randomUUID();
    const otherGlobalActorId = randomUUID();
    const foreignOwnerActorId = randomUUID();
    const foreignWorkspaceActorId = randomUUID();
    const projectASessionId = randomUUID();
    const projectBSessionId = randomUUID();
    const globalSessionId = randomUUID();
    const otherActorSessionId = randomUUID();

    psql(`
      set session_replication_role = replica;
      insert into public.workspaces(id, owner_id, slug, name) values
        ('${workspaceId}', '${ownerId}', 'db02-ga-${workspaceId}', 'DB02 global-actor fixture'),
        ('${foreignWorkspaceId}', '${foreignOwnerId}', 'db02-ga-${foreignWorkspaceId}', 'DB02 foreign workspace');
      insert into public.projects(id, workspace_id, owner_id, slug, name) values
        ('${projectAId}', '${workspaceId}', '${ownerId}', 'db02-ga-a-${projectAId}', 'DB02 project A'),
        ('${projectBId}', '${workspaceId}', '${ownerId}', 'db02-ga-b-${projectBId}', 'DB02 project B');
      insert into public.agent_identities(
        id, workspace_id, project_id, owner_id, scope, surface, label, display_name
      ) values
        ('${globalActorId}', '${workspaceId}', null, '${ownerId}', 'global', 'codex', 'db02-ga', 'DB02 global actor'),
        ('${otherGlobalActorId}', '${workspaceId}', null, '${ownerId}', 'global', 'codex', 'db02-ga2', 'DB02 second global actor'),
        ('${projectActorId}', '${workspaceId}', '${projectAId}', '${ownerId}', 'project', 'codex', 'db02-pa', 'DB02 project actor'),
        ('${foreignOwnerActorId}', '${workspaceId}', null, '${foreignOwnerId}', 'global', 'codex', 'db02-fo', 'DB02 foreign-owner actor'),
        ('${foreignWorkspaceActorId}', '${foreignWorkspaceId}', null, '${ownerId}', 'global', 'codex', 'db02-fw', 'DB02 foreign-workspace actor');
      insert into public.sessions(id, workspace_id, project_id, owner_id, scope, agent_id, title) values
        ('${projectASessionId}', '${workspaceId}', '${projectAId}', '${ownerId}', 'project', '${globalActorId}', 'global actor in project A'),
        ('${projectBSessionId}', '${workspaceId}', '${projectBId}', '${ownerId}', 'project', '${globalActorId}', 'global actor in project B'),
        ('${globalSessionId}', '${workspaceId}', null, '${ownerId}', 'global', '${globalActorId}', 'global actor workspace-wide'),
        ('${otherActorSessionId}', '${workspaceId}', '${projectAId}', '${ownerId}', 'project', '${otherGlobalActorId}', 'a different actor in project A');
      set session_replication_role = origin;
    `);

    const observation = (overrides: Record<string, unknown> = {}) => ({
      version: "skill-forge-observation-delivery.v1",
      id: randomUUID(),
      source_observation_id: `db02-ga:${randomUUID()}`,
      workspace_id: workspaceId,
      project_id: projectAId,
      owner_id: ownerId,
      scope: "project",
      actor_id: globalActorId,
      // `unknown` skips the session authority check entirely, so a refusal below can only come from
      // the actor predicate. The acceptance cases deliberately carry a real matching session.
      session_id: null,
      session_ref: null,
      session_ref_kind: "unknown",
      surface: "codex",
      event_name: "Stop",
      workflow_fingerprint: "a".repeat(64),
      correction_hash: null,
      summary: "DB02 workspace-global observing authority",
      signal_kinds: [],
      source_receipt_ids: [],
      embedding: null,
      embedding_provenance: null,
      mint_input_hash: null,
      metadata: { fixture: "db02-global-actor" },
      observed_at: "2026-09-21T12:00:00.000Z",
      ...overrides
    });
    const merge = (payload: Record<string, unknown>, expectSuccess = true) => psql(
      `set role service_role; select public.merge_skill_forge_observation_atomic(${literal(payload)})::text;`,
      expectSuccess
    );
    const scopeOf = (canonicalId: string) => psql(`
      select concat_ws(':', scope, coalesce(project_id::text, 'null'), actor_id)
      from public.skill_forge_observations where id = '${canonicalId}'
    `);

    // (a) the production shape: a workspace-global actor delivers a PROJECT-scoped observation.
    const intoProjectA = observation({
      session_id: projectASessionId,
      session_ref: projectASessionId,
      session_ref_kind: "uuid",
      workflow_fingerprint: "1".repeat(64)
    });
    const acceptedA = JSON.parse(merge(intoProjectA));
    expect(acceptedA).toMatchObject({ replayed: false, occurrenceDelta: 1 });
    expect(scopeOf(acceptedA.canonical_id)).toBe(`project:${projectAId}:${globalActorId}`);
    // The delivery ledger stays exact-retry safe for the widened actor too.
    expect(JSON.parse(merge(intoProjectA))).toMatchObject({
      replayed: true, occurrenceDelta: 0, provenanceDelta: 0, canonical_id: acceptedA.canonical_id
    });

    // (a') "any project of that workspace" — the same global actor reaches a second project.
    const acceptedB = JSON.parse(merge(observation({
      project_id: projectBId,
      session_id: projectBSessionId,
      session_ref: projectBSessionId,
      session_ref_kind: "uuid",
      workflow_fingerprint: "2".repeat(64)
    })));
    expect(acceptedB).toMatchObject({ replayed: false, occurrenceDelta: 1 });
    expect(scopeOf(acceptedB.canonical_id)).toBe(`project:${projectBId}:${globalActorId}`);

    // (b) the same global actor delivers a GLOBAL observation. This was ALREADY accepted before the
    // predicate widened — the old single arm read `project_id is not distinct from v_project_id`
    // (NULL ↔ NULL) and `a.scope = v_scope` (global = global), both true. It is a regression pin for
    // arm 2, not evidence of the fix; only (a) and (a′) were refused before.
    const acceptedGlobal = JSON.parse(merge(observation({
      project_id: null,
      scope: "global",
      session_id: globalSessionId,
      session_ref: globalSessionId,
      session_ref_kind: "uuid",
      workflow_fingerprint: "3".repeat(64)
    })));
    expect(acceptedGlobal).toMatchObject({ replayed: false, occurrenceDelta: 1 });
    expect(scopeOf(acceptedGlobal.canonical_id)).toBe(`global:null:${globalActorId}`);

    // (f) a project-scoped actor keeps today's rule inside its own project.
    const acceptedOwnProject = JSON.parse(merge(observation({
      actor_id: projectActorId,
      workflow_fingerprint: "4".repeat(64)
    })));
    expect(acceptedOwnProject).toMatchObject({ replayed: false, occurrenceDelta: 1 });
    expect(scopeOf(acceptedOwnProject.canonical_id)).toBe(`project:${projectAId}:${projectActorId}`);

    // (c) a project-scoped actor of project A may not observe into project B.
    expect(merge(observation({
      actor_id: projectActorId,
      project_id: projectBId,
      workflow_fingerprint: "5".repeat(64)
    }), false)).toContain("observation_actor_authority_mismatch");

    // (d) a project-scoped actor may not observe globally.
    expect(merge(observation({
      actor_id: projectActorId,
      project_id: null,
      scope: "global",
      workflow_fingerprint: "6".repeat(64)
    }), false)).toContain("observation_actor_authority_mismatch");

    // (e) global scope is not a passport: another workspace and another owner stay refused, in both
    // the project and the global observation shapes.
    for (const [label, overrides] of [
      ["foreign workspace, project observation", { actor_id: foreignWorkspaceActorId }],
      ["foreign workspace, global observation", { actor_id: foreignWorkspaceActorId, project_id: null, scope: "global" }],
      ["foreign owner, project observation", { actor_id: foreignOwnerActorId }],
      ["foreign owner, global observation", { actor_id: foreignOwnerActorId, project_id: null, scope: "global" }]
    ] as const) {
      expect(
        merge(observation({ ...overrides, workflow_fingerprint: "7".repeat(64) }), false),
        label
      ).toContain("observation_actor_authority_mismatch");
    }

    // The project authority check in front of the actor predicate is unchanged: a project of
    // another workspace is refused as a PROJECT failure, never admitted by the global arm.
    expect(merge(observation({
      project_id: randomUUID(),
      workflow_fingerprint: "8".repeat(64)
    }), false)).toContain("observation_project_authority_mismatch");

    // The session authority check right behind the actor predicate is unchanged: a global actor
    // still cannot borrow another actor's session.
    expect(merge(observation({
      session_id: otherActorSessionId,
      session_ref: otherActorSessionId,
      session_ref_kind: "uuid",
      workflow_fingerprint: "9".repeat(64)
    }), false)).toContain("observation_session_authority_mismatch");

    // …nor may it present its OWN session from a DIFFERENT project of the same workspace. This is
    // the shape the widened actor arm could plausibly have loosened — the actor now passes for both
    // projects, so the session's `s.project_id is not distinct from v_project_id` term is the only
    // thing keeping the observation and its session in the same project. It still holds.
    expect(merge(observation({
      project_id: projectAId,
      session_id: projectBSessionId,
      session_ref: projectBSessionId,
      session_ref_kind: "uuid",
      workflow_fingerprint: "b".repeat(64)
    }), false)).toContain("observation_session_authority_mismatch");

    // (f, existing shape) an actor row that does not exist at all is still refused.
    expect(merge(observation({
      actor_id: randomUUID(),
      workflow_fingerprint: "0".repeat(64)
    }), false)).toContain("observation_actor_authority_mismatch");

    // Exactly the four acceptances reached the delivery ledger — the exact retry appended nothing
    // and not one refusal left a durable trace.
    expect(psql(`
      select count(*) from public.skill_forge_observation_deliveries where workspace_id = '${workspaceId}'
    `)).toBe("4");
    expect(psql(`
      select count(*) from public.skill_forge_observations where workspace_id = '${workspaceId}'
    `)).toBe("4");
  }, 60_000);
});
