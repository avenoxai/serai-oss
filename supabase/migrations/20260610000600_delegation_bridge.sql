-- The Bridge (delegation dialogue): hub-mediated bidirectional ask/answer + advise/ack
-- between an orchestrator agent and its delegate, bound to the delegation's run + task.
-- A `delegation_messages` row is the stateful half (questions await answers, guidance
-- awaits acknowledgment); progress notes are run_events-only and create no rows here.
-- Lane claims are an advisory file-scope declaration on the delegation surfaces so
-- parallel agents can see each other's working set. ADR: docs/architecture/
-- adr-delegation-bridge-v1.md.

-- ---- enums ----------------------------------------------------------------
create type delegation_message_kind as enum ('question', 'guidance');

-- pending: open (question awaiting answer | guidance awaiting ack)
-- answered: question resolved by a peer answerer (orchestrator agent or human)
-- expired: question hit its TTL; the asker proceeded with its proposed default
-- acknowledged: guidance fetched + acked by the assigned delegate
create type delegation_message_status as enum ('pending', 'answered', 'acknowledged', 'expired');

-- Run-event spine additions (PascalCase — run_event_type convention). The
-- schema-contract test enforces coverage of the runEventKinds runtime array offline;
-- a missing value here would make the live SupabaseHubStore flush reject with
-- "invalid input value for enum" (add-value idiom: 20260530000100).
alter type run_event_type add value if not exists 'DelegationQuestionAsked';
alter type run_event_type add value if not exists 'DelegationQuestionAnswered';
alter type run_event_type add value if not exists 'DelegationGuidanceIssued';
alter type run_event_type add value if not exists 'DelegationGuidanceAcknowledged';
alter type run_event_type add value if not exists 'DelegationProgressNoted';

-- Live-view additions (snake_case — war_room_event_type convention). Guidance-ack is
-- deliberately durable-spine-only: low-signal for the 250-event live window.
alter type war_room_event_type add value if not exists 'delegation_question_asked';
alter type war_room_event_type add value if not exists 'delegation_question_answered';
alter type war_room_event_type add value if not exists 'delegation_guidance_issued';
alter type war_room_event_type add value if not exists 'delegation_progress_noted';

-- Latent drift repair, caught by the new offline war_room_event_type↔warRoomEventTypes
-- parity guard (schema-contract): the coach suggestion event types were added to the TS
-- source of truth (war-room.ts / runtime-state.ts) but never to the Postgres enum, so a
-- live emit would have thrown "invalid input value for enum" — the exact failure class
-- 20260530000100 documents for run_event_type.
alter type war_room_event_type add value if not exists 'coach_suggestion_offered';
alter type war_room_event_type add value if not exists 'coach_suggestion_accepted';
alter type war_room_event_type add value if not exists 'coach_suggestion_dismissed';

-- ---- the table ------------------------------------------------------------
create table delegation_messages (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',

  -- binding: a message is always anchored to the delegation's task + run. The
  -- delegation_records row write can lag in the async persist queue, so that FK is
  -- nullable; task/run always exist before a dialogue can start.
  delegation_id uuid references delegation_records(id) on delete cascade,
  task_id uuid not null references workflow_tasks(id) on delete cascade,
  run_id uuid not null references runs(id) on delete cascade,

  kind delegation_message_kind not null,
  status delegation_message_status not null default 'pending',

  -- author: the delegate for questions, the orchestrator/human for guidance.
  -- author_user_id is set instead of author_actor_id when a human posted via the web.
  author_actor_id uuid references agent_identities(id) on delete set null,
  author_surface agent_surface,
  author_user_id uuid,

  body text not null,
  options jsonb not null default '[]'::jsonb,
  proposed_default text,
  expires_at timestamptz,

  -- resolution: answer for questions (peer answer or TTL default), ack for guidance.
  answer text,
  resolution text,
  resolved_by_actor_id uuid references agent_identities(id) on delete set null,
  resolved_by_user_id uuid,
  resolved_surface agent_surface,
  resolved_at timestamptz,

  request_receipt_id uuid references tool_call_receipts(id) on delete set null,
  resolution_receipt_id uuid references tool_call_receipts(id) on delete set null,
  safe_body jsonb not null default '{}'::jsonb,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb,

  constraint delegation_messages_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  ),
  constraint delegation_messages_resolution_check check (
    resolution is null or resolution in ('answered', 'expired-with-default', 'acknowledged')
  )
);

-- Poll path: open messages for a run, oldest first.
create index delegation_messages_pending_idx
  on delegation_messages(workspace_id, run_id, status, created_at)
  where status = 'pending';

create index delegation_messages_task_idx
  on delegation_messages(task_id);

create index delegation_messages_delegation_idx
  on delegation_messages(delegation_id)
  where delegation_id is not null;

-- TTL sweep helper; expiry is also projected lazily at read time (approvals idiom).
create index delegation_messages_expiry_idx
  on delegation_messages(status, expires_at)
  where status = 'pending' and expires_at is not null;

alter table delegation_messages enable row level security;
create policy "read delegation messages" on delegation_messages for select using (can_read_workspace(workspace_id));
create policy "write delegation messages" on delegation_messages for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));

-- ---- lane claims (advisory; not enforced in v1) -----------------------------
alter table workflow_tasks add column if not exists lane_claims text[] not null default '{}'::text[];
alter table delegation_records add column if not exists lane_claims text[] not null default '{}'::text[];

-- ---- enrollment rehome registry ---------------------------------------------
-- claim_agent / preview_agent_enrollment move every workspace-scoped row out of a
-- provisional holding-pen workspace before deleting it; a workspace-scoped table absent
-- from agent_enrollment_rehome_tables() silently loses its rows on claim. Replace the
-- registry with the same array plus 'delegation_messages' (beside delegation_records,
-- its dialogue sibling). Mirrors REHOME_COLLECTIONS in agent-enrollment.ts; the
-- agent-enrollment-rehome-contract test pins both sides.

create or replace function public.agent_enrollment_rehome_tables()
returns text[]
language sql
stable
security definer
set search_path = public
as $$
  select array[
    'resource_permissions',
    'sessions',
    'runs',
    'run_events',
    'trigger_registrations',
    'inbound_events',
    'mcp_connections',
    'integration_connections',
    'extension_catalog_entries',
    'workspace_extension_installs',
    'project_tool_bindings',
    'session_extension_activations',
    'context_sources',
    'documents',
    'document_revisions',
    'document_chunks',
    'document_index_jobs',
    'tool_catalog_entries',
    'capability_recipes',
    'capability_recipe_versions',
    'recipe_run_plans',
    'workflow_schedules',
    'workflow_tasks',
    'delegation_records',
    'delegation_messages',
    'compaction_artifacts',
    'acp_sessions',
    'acp_capability_snapshots',
    'approval_requests',
    'approval_consumptions',
    'tool_invocation_attempts',
    'tool_trust_presets',
    'tool_call_receipts',
    'memories',
    'memory_provider_connections',
    'memory_offload_candidates',
    'goal_profiles',
    'goal_resource_links',
    'facts',
    'skill_candidates',
    'skill_packages',
    'skill_usage_records',
    'retrieval_usage_records',
    'skill_forge_reviews',
    'skill_support_files',
    'skill_curation_runs',
    'skill_forge_observations',
    'skill_forge_clusters',
    'skill_forge_feedback',
    'tool_enrichment_feedback',
    'soul_profiles',
    'soul_events',
    'seat_profiles',
    'seat_profile_events',
    'agent_registrations',
    'agent_harness_profiles',
    'hook_events',
    'agent_heartbeats',
    'policy_bundles',
    'policy_rules',
    'policy_decision_events',
    'policy_test_cases',
    'policy_simulation_runs',
    'retrieval_receipts',
    'embedding_docs',
    'embedding_chats',
    'embedding_receipts',
    'embedding_repo_chunks',
    'skills_embeddings',
    'tools_embeddings',
    'encryption_key_records',
    'encrypted_payloads',
    'resource_versions',
    'checkpoints',
    'checkpoint_items',
    'audit_events',
    'agent_handoffs',
    'resource_crews',
    'resource_crew_members',
    'resource_scope_bindings',
    'resource_share_grants',
    'resource_promotions',
    'resource_contributors',
    'workflow_live_items',
    'war_room_events'
  ]::text[];
$$;

revoke execute on function public.agent_enrollment_rehome_tables() from public, anon;
grant execute on function public.agent_enrollment_rehome_tables() to authenticated, service_role;
