import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  lifecycleMutationContracts,
  normalizeLifecycleRpcSignature
} from "../src/data-lifecycle/policy.js";

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = join(here, "..", "..", "..", "supabase", "migrations");

interface EffectiveFunction {
  migration: string;
  migrationSql: string;
  name: string;
  signature: string;
  body: string;
}

interface SqlEvent {
  position: number;
  kind: "create" | "drop";
  signature: string;
  definition?: EffectiveFunction;
}

function stripSqlComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");
}

function functionName(signature: string): string {
  return signature.slice(signature.indexOf(".") + 1, signature.indexOf("("));
}

function parseSqlEvents(migration: string, rawSql: string): SqlEvent[] {
  const sql = stripSqlComments(rawSql);
  const events: SqlEvent[] = [];
  const createHeader = /\bcreate\s+(?:or\s+replace\s+)?function\s+((?:public\.)?[a-z_][a-z0-9_]*)\s*\(([^)]*)\)/gi;
  let createMatch: RegExpExecArray | null;
  while ((createMatch = createHeader.exec(sql))) {
    const rest = sql.slice(createHeader.lastIndex);
    const bodyStart = /\bas\s+(\$(?:[a-z_][a-z0-9_]*)?\$)/i.exec(rest);
    if (!bodyStart) throw new Error(`${migration}: missing body for ${createMatch[1]}`);
    const delimiter = bodyStart[1]!;
    const start = createHeader.lastIndex + bodyStart.index + bodyStart[0].length;
    const end = sql.indexOf(delimiter, start);
    if (end < 0) throw new Error(`${migration}: unterminated body for ${createMatch[1]}`);
    const signature = normalizeLifecycleRpcSignature(`${createMatch[1]}(${createMatch[2]})`);
    events.push({
      position: createMatch.index,
      kind: "create",
      signature,
      definition: {
        migration,
        migrationSql: rawSql,
        name: functionName(signature),
        signature,
        body: sql.slice(start, end).toLowerCase()
      }
    });
    createHeader.lastIndex = end + delimiter.length;
  }

  const dropFunction = /\bdrop\s+function\s+(?:if\s+exists\s+)?((?:public\.)?[a-z_][a-z0-9_]*)\s*\(([^)]*)\)/gi;
  let dropMatch: RegExpExecArray | null;
  while ((dropMatch = dropFunction.exec(sql))) {
    events.push({
      position: dropMatch.index,
      kind: "drop",
      signature: normalizeLifecycleRpcSignature(`${dropMatch[1]}(${dropMatch[2]})`)
    });
  }
  return events.sort((left, right) => left.position - right.position);
}

function resolveEffectiveFunctions(
  migrations: readonly { name: string; sql: string }[]
): Map<string, EffectiveFunction> {
  const effective = new Map<string, EffectiveFunction>();
  for (const migration of migrations) {
    for (const event of parseSqlEvents(migration.name, migration.sql)) {
      if (event.kind === "drop") effective.delete(event.signature);
      else effective.set(event.signature, event.definition!);
    }
  }
  return effective;
}

interface DirectMutation {
  mutation: "delete" | "truncate";
  targetRelation: string;
}

function directMutations(body: string): DirectMutation[] {
  const mutations: DirectMutation[] = [];
  const deleteTarget =
    /\bdelete\s+from\s+(?:only\s+)?(?:(?:public\.)?)"?([a-z_][a-z0-9_]*)"?\b/gi;
  let deleteMatch: RegExpExecArray | null;
  while ((deleteMatch = deleteTarget.exec(body))) {
    mutations.push({ mutation: "delete", targetRelation: deleteMatch[1]!.toLowerCase() });
  }

  const truncateStatement = /\btruncate\s+(?:table\s+)?([\s\S]*?)(?:;|$)/gi;
  let truncateMatch: RegExpExecArray | null;
  while ((truncateMatch = truncateStatement.exec(body))) {
    const tableList = truncateMatch[1]!.split(
      /\b(?:restart|continue)\s+identity\b|\b(?:cascade|restrict)\b/i
    )[0]!;
    for (const table of tableList.split(",")) {
      const target = /^\s*(?:only\s+)?(?:(?:public\.)?)"?([a-z_][a-z0-9_]*)"?\b/i.exec(table);
      if (target) {
        mutations.push({ mutation: "truncate", targetRelation: target[1]!.toLowerCase() });
      }
    }
  }
  return mutations.sort((left, right) => {
    const leftKey = `${left.mutation}|${left.targetRelation}`;
    const rightKey = `${right.mutation}|${right.targetRelation}`;
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
}

function operationForLifecycleFunction(name: string): string {
  if (name === "claim_agent" || name === "claim_agent_with_invitation_as_invitee") {
    return "claim-provisional-enrollment";
  }
  if (name === "revoke_agent_enrollment_by_token" || name === "revoke_pending_agent_enrollment") {
    return "revoke-provisional-enrollment";
  }
  if (name.includes("policy")) return "purge-expired-policy-events";
  if (name.includes("hub_event")) return "purge-live-projections";
  if (name.includes("agent_enrollment") || name === "expire_stale_agent_enrollments") {
    return "expire-stale-enrollments";
  }
  if (name.includes("bench")) return "compact-raw-bench";
  if (name === "drop_frozen_tool_receipt_partition") return "retire-closed-tool-receipt-tier";
  throw new Error(`Lifecycle deletion function ${name} has no operation mapping.`);
}

const migrationSources = readdirSync(migrationsDir)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => ({ name, sql: readFileSync(join(migrationsDir, name), "utf8") }));
const effectiveFunctions = resolveEffectiveFunctions(migrationSources);
const effectiveLifecycleMutations = [...effectiveFunctions.values()]
  .flatMap((definition) => directMutations(definition.body).map((mutation) => ({
    definition,
    operation: operationForLifecycleFunction(definition.name),
    ...mutation
  })));

describe("operation-aware lifecycle deletion guard", () => {
  it("resolves CREATE OR REPLACE and DROP FUNCTION before judging effective semantics", () => {
    const fixture = resolveEffectiveFunctions([
      {
        name: "001.sql",
        sql: "create function public.fixture(p_days integer default 30) returns void language plpgsql as $$ begin delete from public.old_rows; end; $$;"
      },
      {
        name: "002.sql",
        sql: "create or replace function public.fixture(p_days integer default 30) returns void language plpgsql as $$ begin delete from public.new_rows; end; $$;"
      }
    ]);
    expect(directMutations(fixture.get("public.fixture(integer)")!.body))
      .toEqual([{ mutation: "delete", targetRelation: "new_rows" }]);

    const dropped = resolveEffectiveFunctions([
      ...[
        {
          name: "001.sql",
          sql: "create function public.fixture(p_days integer default 30) returns void language plpgsql as $$ begin delete from public.old_rows; end; $$;"
        },
        {
          name: "002.sql",
          sql: "drop function if exists public.fixture(integer);"
        }
      ]
    ]);
    expect(dropped.has("public.fixture(integer)")).toBe(false);
  });

  it("keeps DELETE and TRUNCATE as distinct direct mutation kinds", () => {
    const fixture = resolveEffectiveFunctions([{
      name: "001.sql",
      sql: `create function public.fixture() returns void language plpgsql as $$
        begin
          delete from public.deleted_rows;
          truncate table public.truncated_rows, public.other_truncated_rows restart identity cascade;
        end;
      $$;`
    }]);
    expect(directMutations(fixture.get("public.fixture()")!.body)).toEqual([
      { mutation: "delete", targetRelation: "deleted_rows" },
      { mutation: "truncate", targetRelation: "other_truncated_rows" },
      { mutation: "truncate", targetRelation: "truncated_rows" }
    ]);
  });

  it("gives every effective DELETE/TRUNCATE target exactly one exact contract", () => {
    const unresolved = [...effectiveFunctions.values()]
      .filter((definition) =>
        /\bdelete\s+from\s+(?:only\s+)?(?:(?:public\.)?)"?[a-z_]/.test(definition.body) ||
        /\btruncate\s+(?:table\s+)?(?:only\s+)?(?:(?:public\.)?)"?[a-z_]/.test(definition.body)
      )
      .filter((definition) => directMutations(definition.body).length === 0)
      .map((definition) => definition.signature)
      .sort();
    expect(unresolved, "effective mutations whose target parser failed closed").toEqual([]);

    const observed = effectiveLifecycleMutations.map(({
      definition,
      operation,
      mutation,
      targetRelation
    }) =>
      `${definition.signature}|${operation}|${mutation}|${targetRelation}`
    ).sort();
    const declared = lifecycleMutationContracts.map((contract) =>
      `${contract.directDmlOwner}|${contract.operation}|${contract.mutation}|${contract.targetRelation}`
    ).sort();

    // 11 after G03 disables the final unfrozen purge (12 after the 2026-08-25 split):
    // `purge_expired_hub_events` and
    // `apply_frozen_hub_event_retention` each lost their `delete from public.war_room_events`,
    // and policy.ts lost the two matching contracts in the same change. The length pin is what
    // stops a narrowing on one side from being "absorbed" by an equally wrong other side.
    expect(observed).toHaveLength(11);
    expect(observed).toEqual(declared);
    for (const key of observed) {
      expect(declared.filter((candidate) => candidate === key), key).toHaveLength(1);
    }
  });

  it("declares every effective transitive entrypoint to a direct DML owner", () => {
    const observed = lifecycleMutationContracts.flatMap((contract) => {
      const directDmlOwner = contract.directDmlOwner ?? contract.rpcSignature;
      const ownerName = functionName(directDmlOwner);
      const call = new RegExp(`\\b(?:public\\.)?${ownerName}\\s*\\(`);
      return [...effectiveFunctions.values()]
        .filter((definition) => definition.signature !== directDmlOwner && call.test(definition.body))
        .map((definition) => `${definition.signature}->${directDmlOwner}`);
    }).sort();
    const declared = lifecycleMutationContracts.flatMap((contract) =>
      (contract.transitiveEntrypoints ?? []).map((entrypoint) =>
        `${entrypoint}->${contract.directDmlOwner}`
      )
    ).sort();
    expect(observed).toEqual([
      "public.claim_agent_with_invitation(text,text,uuid,text,timestamptz)->public.claim_agent(text,uuid,uuid,uuid)"
    ]);
    expect(declared).toEqual(observed);
  });

  it("pins effective frozen selectors and guards instead of trusting a table allowlist", () => {
    const expectedBodyMarkers: Readonly<Record<string, readonly string[]>> = {
      "frozen-policy-expiry": [
        "expires_at < p_before",
        "created_at <= p_observed_through",
        "assert_no_active_global_lifecycle_holds()",
        "policy retention coverage changed after planning"
      ],
      "frozen-live-projection-expiry:hook_events": [
        "from public.hook_events",
        "event.created_at < p_before",
        "event.created_at <= p_observed_through",
        "public.hook_event_retention_fingerprint(event)",
        "assert_no_active_global_lifecycle_holds()",
        "hub event retention coverage changed after planning",
        // `closeout-checkpoint-exclusion`: hook_closeout_checkpoints.hook_event_id is
        // ON DELETE RESTRICT, so a checkpointed hook event must leave the candidate set or
        // the whole step aborts with SQLSTATE 23503.
        "from public.hook_closeout_checkpoints checkpoint",
        "where checkpoint.hook_event_id = event.id"
      ],
      "frozen-agent-enrollment-expiry:workspaces": [
        "status = 'pending'",
        "last_used_at is null",
        "claim_expires_at < p_before",
        "created_at <= p_observed_through",
        "assert_no_active_global_lifecycle_holds()",
        "agent enrollment retention coverage changed after planning",
        "delete from public.workspaces where id = v_enrollment.provisional_workspace_id"
      ],
      "claim-agent-provisional-workspace": [
        "where claim_code_hash = p_claim_code_hash and status = 'pending'",
        "m.status = 'active' and m.role in ('owner', 'admin')",
        "v_provisional := v_enroll.provisional_workspace_id",
        "perform set_config('serai.allow_version_ledger_rehome', 'off', true)",
        "delete from workspaces where id = v_provisional"
      ],
      "claim-agent-with-invitation-provisional-workspace": [
        "where claim_code_hash = p_agent_claim_code_hash and status = 'pending'",
        "email_confirmed_at is not null",
        "v_verified_email <> lower(v_invitation.invite_email)",
        "v_provisional_workspace := v_enrollment.provisional_workspace_id",
        "perform set_config('serai.allow_version_ledger_rehome', 'off', true)",
        "delete from public.workspaces where id = v_provisional_workspace"
      ],
      "revoke-agent-token-provisional-workspace": [
        "v_token_hash := encode(digest(btrim(p_token), 'sha256'), 'hex')",
        "where token_hash = v_token_hash",
        "v_provisional := v_enroll.provisional_workspace_id",
        "delete from workspaces where id = v_provisional"
      ],
      "revoke-pending-agent-provisional-workspace": [
        "coalesce(v_enroll.metadata->>'enrolledby', '') <> p_owner_id::text",
        "if v_enroll.status <> 'pending' then",
        "v_enroll.provisional_workspace_id is not null",
        "delete from workspaces w where w.id = v_enroll.provisional_workspace_id"
      ],
      "frozen-bench-compaction:bench_latency_spans": [
        "assert_no_active_global_lifecycle_holds()",
        "select public.plan_bench_telemetry_compaction(p_before, p_observed_through) into v_plan",
        "bench compaction coverage changed after planning",
        "bench compaction is missing % hourly/day rollup metric row(s)",
        "select count(*) into v_expected_deletes from pg_temp.serai_bench_deletable_candidates",
        "using pg_temp.serai_bench_deletable_candidates candidate",
        "bench compaction deleted % of % frozen candidates"
      ],
      "conditional-exact-tool-receipt-retirement": [
        "receipt.workspace_id = p_workspace_id",
        "receipt.project_id is not distinct from p_project_id",
        "receipt.started_at >= v_start",
        "receipt.started_at < v_end",
        "assert_no_active_scoped_lifecycle_holds",
        "p_expected_row_ids_hash",
        "p_manifest_hash",
        "cold-tier hot receipt set does not match the restore-verified manifest",
        "cold-tier hot receipt drop is blocked by % dependent row(s)"
      ]
    };

    const benchPlanner = effectiveFunctions.get(
      "public.plan_bench_telemetry_compaction(timestamptz,timestamptz)"
    );
    expect(benchPlanner, "bench compaction planner").toBeDefined();
    for (const marker of [
      "span.at < p_before",
      "span.created_at <= p_observed_through",
      "'pinned'",
      "'releaseevidence'",
      "'release-evidence'",
      "public.bench_compaction_row_fingerprint",
      "priced.rollup_row_cost < priced.retired_row_count",
      "order by candidate.at desc, candidate.id asc",
      "where ranked.error_rank <= 5",
      "where error_sample.id is null",
      "'coverage_hash'"
    ]) {
      expect(benchPlanner!.body, `bench compaction planner: ${marker}`).toContain(marker);
    }
    const compactBenchPlannerMigration = benchPlanner!.migrationSql.toLowerCase()
      .replaceAll('"', "").replace(/\s+/g, "");
    expect(compactBenchPlannerMigration, "bench compaction planner: service-role-only execute grant")
      .toContain(
        "grantexecuteonfunctionpublic.plan_bench_telemetry_compaction(timestamptz,timestamptz)toservice_role;"
      );

    const activeContracts = lifecycleMutationContracts.filter((candidate) =>
      candidate.status !== "legacy-disabled"
    );
    expect(Object.keys(expectedBodyMarkers).sort()).toEqual(
      activeContracts.map((contract) => contract.id).sort()
    );
    for (const contract of activeContracts) {
      const definition = effectiveFunctions.get(contract.directDmlOwner);
      expect(definition, contract.directDmlOwner).toBeDefined();
      expect(directMutations(definition!.body)).toContainEqual({
        mutation: contract.mutation,
        targetRelation: contract.targetRelation
      });
      for (const marker of expectedBodyMarkers[contract.id] ?? []) {
        expect(definition!.body, `${contract.id}: ${marker}`).toContain(marker);
      }
      if (
        contract.id.startsWith("frozen-") ||
        contract.id === "conditional-exact-tool-receipt-retirement"
      ) {
        const compactMigration = definition!.migrationSql.toLowerCase().replaceAll('"', "").replace(/\s+/g, "");
        expect(compactMigration, `${contract.id}: service-role-only execute grant`).toContain(
          `grantexecuteonfunction${contract.directDmlOwner}toservice_role;`
        );
      }
    }
  });

  it("pins protected receipt cascades and distinguishes rehome from provisional discard", () => {
    const protectedRelations = ["retrieval_receipts", "tool_call_receipts"] as const;
    const allMigrationSql = migrationSources.map((migration) => migration.sql).join("\n")
      .toLowerCase().replaceAll('"', "").replace(/\s+/g, " ");
    for (const relation of protectedRelations) {
      const table = new RegExp(
        `create table (?:if not exists )?(?:public\\.)?${relation} \\([^;]*?workspace_id uuid not null references workspaces\\(id\\) on delete cascade`
      );
      expect(allMigrationSql, `${relation}: workspace cascade`).toMatch(table);
    }

    const rehomeRegistry = effectiveFunctions.get("public.agent_enrollment_rehome_tables()")!;
    expect(rehomeRegistry).toBeDefined();
    for (const relation of protectedRelations) {
      expect(rehomeRegistry.body, `${relation}: claim rehome registry`).toContain(`'${relation}'`);
    }

    const workspaceContracts = lifecycleMutationContracts.filter((contract) =>
      contract.targetRelation === "workspaces"
    );
    for (const contract of workspaceContracts) {
      const definition = effectiveFunctions.get(contract.directDmlOwner)!;
      const claim = contract.operation === "claim-provisional-enrollment";
      expect(contract.protectedCascadeEffects.map((effect) => effect.targetRelation).sort())
        .toEqual([...protectedRelations].sort());
      expect(contract.protectedCascadeEffects.every((effect) =>
        effect.authorizesDirectMutation === false &&
        effect.handling === (claim
          ? "rehome-required-before-delete"
          : "observed-provisional-discard")
      )).toBe(true);
      if (claim) {
        expect(definition.body).toContain("set_config('serai.allow_version_ledger_rehome', 'on', true)");
        expect(definition.body).toContain("set_config('serai.allow_version_ledger_rehome', 'off', true)");
        expect(definition.body).not.toContain("set_config('serai.allow_receipt_delete', 'on', true)");
      } else {
        expect(definition.body).toContain("set_config('serai.allow_receipt_delete', 'on', true)");
      }
    }
  });

  it("never leaves a RESTRICT-blocked child row inside the hook_events candidate set", () => {
    // Regression for the 2026-08-25 recon finding. `hook_closeout_checkpoints.hook_event_id`
    // is ON DELETE RESTRICT (20260823210100:12) and every Stop closeout writes one, so an
    // unconditional retention DELETE raises SQLSTATE 23503 and aborts the entire `events`
    // step the moment the first checkpoint exists — on the largest reclaimable relation live.
    // The table is empty today only because prod has not deployed the writer yet, so this
    // could not be caught by observing behavior; it has to be pinned structurally.
    const allSql = migrationSources.map((migration) => stripSqlComments(migration.sql))
      .join("\n").toLowerCase();

    // Every declared FK into hook_events, inline or via ALTER TABLE, with its ON DELETE action.
    const referrers = new Map<string, string>();
    for (const table of allSql.matchAll(
      /create table\s+(?:if not exists\s+)?(?:public\.)?([a-z0-9_]+)\s*\(([\s\S]*?)\n\);/g
    )) {
      for (const column of table[2]!.matchAll(
        /references\s+(?:public\.)?hook_events\s*\(\s*id\s*\)\s*(on delete (?:cascade|set null|restrict|no action))?/g
      )) {
        referrers.set(table[1]!, column[1] ?? "no action");
      }
    }
    for (const altered of allSql.matchAll(
      /alter table\s+(?:only\s+)?(?:public\.)?([a-z0-9_]+)[\s\S]{0,400}?references\s+(?:public\.)?hook_events\s*\(\s*id\s*\)\s*(on delete (?:cascade|set null|restrict|no action))?/g
    )) {
      referrers.set(altered[1]!, altered[2] ?? "no action");
    }

    // Non-vacuity in both directions: the parser must see both known referrers, and it must
    // see that exactly one of them blocks the delete.
    expect([...referrers.keys()].sort()).toEqual(["hook_closeout_checkpoints", "run_events"]);
    expect(referrers.get("run_events")).toBe("on delete set null");
    const blocking = [...referrers.entries()]
      .filter(([, action]) => action === "on delete restrict" || action === "no action")
      .map(([relation]) => relation)
      .sort();
    expect(blocking).toEqual(["hook_closeout_checkpoints"]);

    // Every blocking referrer must be excluded by every effective function that deletes
    // hook_events. G03 leaves only the frozen applier; the legacy signature has no DML.
    const hookDeleters = [...effectiveFunctions.values()].filter((definition) =>
      directMutations(definition.body).some((mutation) =>
        mutation.mutation === "delete" && mutation.targetRelation === "hook_events"
      )
    );
    expect(hookDeleters.map((definition) => definition.signature).sort()).toEqual([
      "public.apply_frozen_hub_event_retention(timestamptz,timestamptz,text)"
    ]);
    const planner = effectiveFunctions.get(
      "public.plan_frozen_hub_event_retention(timestamptz,timestamptz)"
    )!;
    expect(planner).toBeDefined();
    for (const definition of [...hookDeleters, planner]) {
      for (const relation of blocking) {
        expect(
          definition.body.replace(/\s+/g, " "),
          `${definition.signature} must exclude ${relation} rows from its candidate set`
        ).toContain(
          `not exists ( select 1 from public.${relation} checkpoint ` +
          "where checkpoint.hook_event_id = event.id )"
        );
      }
    }

    // Plan and apply feed one coverage hash, so their candidate predicates must be identical
    // — a divergence turns every apply into a spurious "coverage changed" refusal instead of
    // a reclaim.
    const frozenPredicate =
      "where event.created_at < p_before and event.created_at <= p_observed_through and not exists " +
      "( select 1 from public.hook_closeout_checkpoints checkpoint " +
      "where checkpoint.hook_event_id = event.id )";
    for (const definition of [
      planner,
      effectiveFunctions.get("public.apply_frozen_hub_event_retention(timestamptz,timestamptz,text)")!
    ]) {
      expect(definition.body.replace(/\s+/g, " "), definition.signature)
        .toContain(frozenPredicate);
    }
  });

  it("keeps legacy retrieval receipts outside every effective lifecycle mutation", () => {
    expect(effectiveLifecycleMutations.some(({ targetRelation }) =>
      targetRelation === "retrieval_receipts"
    )).toBe(false);
    expect(lifecycleMutationContracts.some((contract) =>
      contract.targetRelation === "retrieval_receipts"
    )).toBe(false);
  });

  it("keeps war-room rows outside every effective lifecycle mutation", () => {
    // Operator ruling 2026-08-24. Same shape as the retrieval-receipt guard above: the SQL
    // side and the declared side must BOTH be empty, so neither can drift back alone. Before
    // the 2026-08-25 split this failed on both halves — `purge_expired_hub_events` and
    // `apply_frozen_hub_event_retention` each carried a war-room DELETE, and policy.ts
    // declared a contract for each.
    expect(effectiveLifecycleMutations
      .filter(({ targetRelation }) => targetRelation === "war_room_events")
      .map(({ definition, mutation }) => `${definition.signature}|${mutation}`)
    ).toEqual([]);
    expect(lifecycleMutationContracts.some((contract) =>
      contract.targetRelation === "war_room_events"
    )).toBe(false);

    // Non-vacuity: the frozen hook_events function still deletes, so the assertions above
    // cannot pass by the parser silently failing to see these bodies.
    expect(effectiveLifecycleMutations
      .filter(({ targetRelation }) => targetRelation === "hook_events")
      .map(({ definition }) => definition.signature)
      .sort()
    ).toEqual([
      "public.apply_frozen_hub_event_retention(timestamptz,timestamptz,text)"
    ]);
  });
});
