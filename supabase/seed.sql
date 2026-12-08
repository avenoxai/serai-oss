-- Minimal Serai seed data — idempotent.
-- Applied to local dev via `supabase db reset`; applied to remote via `pnpm db:seed`.
-- The intent is to give the live runtime one workspace + projects so that
-- /api/workspaces and /api/db/ping return rows instead of empty results.

-- Stable system actor UUID — used until we wire real Supabase auth users.
-- Generated once and kept constant so seeds are idempotent.
do $$
declare
  system_owner uuid := '00000000-0000-4000-8000-000000000001';
  northwind_id  uuid;
  serai_id    uuid;
  codex_id     uuid := '00000000-0000-4000-8000-000000000101';
  hermes_id    uuid := '00000000-0000-4000-8000-000000000102';
  session_id   uuid := '00000000-0000-4000-8000-000000000201';
  receipt_context_id uuid := '00000000-0000-4000-8000-000000000211';
  receipt_approval_id uuid := '00000000-0000-4000-8000-000000000212';
  skill_bootstrap_id uuid := '00000000-0000-4000-8000-000000000301';
  skill_forge_id uuid := '00000000-0000-4000-8000-000000000302';
  skill_repo_id uuid := '00000000-0000-4000-8000-000000000303';
  forge_review_id uuid := '00000000-0000-4000-8000-000000000401';
  support_file_id uuid := '00000000-0000-4000-8000-000000000501';
  curation_run_id uuid := '00000000-0000-4000-8000-000000000601';
begin
  -- Local/dev seed owner. This keeps auth.users FKs valid after the auth-backed
  -- member lifecycle migration while remaining an obvious non-production account.
  insert into auth.users (
    id,
    instance_id,
    aud,
    role,
    email,
    encrypted_password,
    email_confirmed_at,
    raw_app_meta_data,
    raw_user_meta_data,
    created_at,
    updated_at
  )
  values (
    system_owner,
    '00000000-0000-0000-0000-000000000000',
    'authenticated',
    'authenticated',
    'serai-seed-owner@example.invalid',
    '',
    now(),
    '{"provider": "email", "providers": ["email"]}'::jsonb,
    '{"name": "Serai Seed Owner", "seeded": true}'::jsonb,
    now(),
    now()
  )
  on conflict (id) do update set
    email = excluded.email,
    updated_at = now();

  -- Workspace: Northwind
  insert into workspaces (owner_id, slug, name)
  values (system_owner, 'northwind', 'Northwind')
  on conflict (owner_id, slug) do update set name = excluded.name
  returning id into northwind_id;

  if northwind_id is null then
    select id into northwind_id from workspaces where owner_id = system_owner and slug = 'northwind';
  end if;

  -- Projects under Northwind
  insert into projects (workspace_id, owner_id, slug, name)
  values
    (northwind_id, system_owner, 'serai', 'Serai Agent Hub'),
    (northwind_id, system_owner, 'avenoxos', 'AvenoxOS Vault Pattern')
  on conflict (workspace_id, slug) do update set name = excluded.name;

  select id into serai_id from projects where workspace_id = northwind_id and slug = 'serai';

  -- Workspace membership: founder seat (owner role, active)
  insert into workspace_members (workspace_id, user_id, role, status, invited_by)
  values (northwind_id, system_owner, 'owner', 'active', system_owner)
  on conflict (workspace_id, user_id) do update set role = excluded.role, status = excluded.status;

  -- Agent identities and a bootstrap session for dashboard-backed Skill Forge rows.
  insert into agent_identities (
    id, workspace_id, project_id, owner_id, scope, surface, label, runtime_family,
    connection_mode, capabilities, display_name, external_subject, metadata
  )
  values
    (
      codex_id, northwind_id, serai_id, system_owner, 'project', 'codex', 'Codex',
      'coding-agent', 'cli',
      array['context-read','tool-routing','receipt-write','memory-write','skill-forge','approval-request','heartbeat'],
      'Codex', 'codex', '{"seeded": true}'::jsonb
    ),
    (
      hermes_id, northwind_id, serai_id, system_owner, 'project', 'hermes', 'Hermes',
      'automation-runtime', 'hybrid',
      array['context-read','tool-routing','receipt-write','memory-write','skill-forge','approval-request','heartbeat','webhook-events'],
      'Hermes', 'hermes', '{"seeded": true}'::jsonb
    )
  on conflict (id) do update set
    project_id = excluded.project_id,
    capabilities = excluded.capabilities,
    display_name = excluded.display_name,
    metadata = excluded.metadata;

  insert into sessions (id, workspace_id, project_id, owner_id, scope, agent_id, title, state)
  values (
    session_id, northwind_id, serai_id, system_owner, 'project', codex_id,
    'Skill Forge dashboard seed', '{"phase": "supabase-backed-runtime"}'::jsonb
  )
  on conflict (id) do update set
    project_id = excluded.project_id,
    title = excluded.title,
    state = excluded.state,
    updated_at = now();

  -- tool_call_receipts is a WORM ledger: the chain guard (assert_tool_call_receipt_chain)
  -- requires `sequence` and validates predecessor hashes, so these two rows must form a
  -- valid chain (seq 1 genesis with null previous, seq 2 pointing at seq 1's receipt_hash;
  -- same workspace/project/actor/session ledger boundary). on conflict DO NOTHING because
  -- the rows are append-only -- the prior do-update path tripped the append-only UPDATE
  -- guard on re-run, breaking `supabase db reset`.
  insert into tool_call_receipts (
    id, workspace_id, project_id, owner_id, scope, actor_id, session_id, tool_name,
    risk, input_hash, output_hash, status, sequence, previous_receipt_hash, receipt_hash, metadata, started_at, completed_at
  )
  values
    (
      receipt_context_id, northwind_id, serai_id, system_owner, 'project', codex_id, session_id,
      'hub_get_context', 'read', 'seed_input_context', 'seed_output_context', 'executed',
      1, null, 'seed_receipt_context', '{"seeded": true}'::jsonb, now(), now()
    ),
    (
      receipt_approval_id, northwind_id, serai_id, system_owner, 'project', codex_id, session_id,
      'hub_request_approval', 'write', 'seed_input_approval', 'seed_output_approval', 'blocked',
      2, 'seed_receipt_context', 'seed_receipt_approval', '{"seeded": true}'::jsonb, now(), null
    )
  on conflict (id) do nothing;

  insert into skill_candidates (
    id, workspace_id, project_id, owner_id, scope, session_id, actor_id, name,
    description, trigger_reason, status, origin, source_receipt_ids, evidence,
    draft_manifest, draft_content, canonical_key
  )
  values
    (
      skill_bootstrap_id, northwind_id, serai_id, system_owner, 'project', session_id, codex_id,
      'serai-agent-bootstrap',
      'Start any Serai-governed agent session by fetching scoped context, evaluating hooks, routing tools through policy, recording receipts, and entering the skill-forge closeout loop.',
      'Every agent connection to the Serai hub needs a first-session operating contract.',
      'active', 'human', array[receipt_context_id]::uuid[],
      '{"sourcePath": ".agents/skills/serai-agent-bootstrap/SKILL.md"}'::jsonb,
      '{"name": "serai-agent-bootstrap", "compatibility": ["codex", "claude-code", "hermes", "flowly", "openclaw", "mcp"]}'::jsonb,
      'Fetch context at session start, run pre/post tool hooks, keep secrets behind Serai, record receipts, and close with Skill Forge.',
      concat(northwind_id::text, ':', serai_id::text, ':', 'serai-agent-bootstrap')
    ),
    (
      skill_forge_id, northwind_id, serai_id, system_owner, 'project', session_id, codex_id,
      'serai-skill-forge',
      'Create or update receipt-backed Serai skills from durable agent workflows, or record no_skill_reason when no reusable procedure was learned.',
      'Every meaningful Serai-governed session must either preserve reusable procedural memory or leave an auditable reason why it did not.',
      'active', 'human', array[receipt_context_id, receipt_approval_id]::uuid[],
      '{"sourcePath": ".agents/skills/serai-skill-forge/SKILL.md"}'::jsonb,
      '{"name": "serai-skill-forge", "requiredTools": ["hub_propose_skill", "hub_record_receipt"]}'::jsonb,
      'At closeout, create/update a skill candidate when durable workflow knowledge exists.',
      concat(northwind_id::text, ':', serai_id::text, ':', 'serai-skill-forge')
    ),
    (
      skill_repo_id, northwind_id, serai_id, system_owner, 'project', session_id, codex_id,
      'repo workflow operations',
      'Create an umbrella skill for repeatable codex work that requires context, hub hooks, receipts, verification, and publish hygiene.',
      'Human explicitly requested durable skill generation or a Skill Forge upgrade.',
      'candidate', 'background-review', array[receipt_context_id, receipt_approval_id]::uuid[],
      '{
        "skillForge": {
          "action": "create-umbrella-skill",
          "confidence": 0.92,
          "signals": [
            {"kind": "explicit-human-request", "description": "Human requested Skill Forge completion."},
            {"kind": "repo-convention", "description": "Repo work must finish with pnpm test, typecheck, build, commit, and push."}
          ],
          "supportFiles": [{"path": "references/repo-workflow-notes.md", "kind": "reference", "purpose": "Preserve verification and publish evidence."}]
        }
      }'::jsonb,
      '{"name": "repo-workflow-operations", "lifecycle": "candidate -> draft -> testing -> approved -> active"}'::jsonb,
      '# repo workflow operations',
      concat(northwind_id::text, ':', serai_id::text, ':', 'repo-workflow-operations')
    )
  on conflict (id) do update set
    description = excluded.description,
    trigger_reason = excluded.trigger_reason,
    status = excluded.status,
    origin = excluded.origin,
    source_receipt_ids = excluded.source_receipt_ids,
    evidence = excluded.evidence,
    draft_manifest = excluded.draft_manifest,
    draft_content = excluded.draft_content,
    updated_at = now();

  insert into skill_usage_records (
    workspace_id, project_id, owner_id, scope, skill_id, name, origin,
    lifecycle_state, agent_created, pinned, view_count, use_count, patch_count,
    last_viewed_at, last_used_at, metadata
  )
  values
    (northwind_id, serai_id, system_owner, 'project', skill_bootstrap_id, 'serai-agent-bootstrap', 'human', 'pinned', false, true, 4, 4, 1, now(), now(), '{"seeded": true}'::jsonb),
    (northwind_id, serai_id, system_owner, 'project', skill_forge_id, 'serai-skill-forge', 'human', 'pinned', false, true, 5, 5, 2, now(), now(), '{"seeded": true}'::jsonb),
    (northwind_id, serai_id, system_owner, 'project', skill_repo_id, 'repo workflow operations', 'background-review', 'active', true, false, 2, 1, 0, now(), now(), '{"seeded": true}'::jsonb)
  on conflict (workspace_id, skill_id) do update set
    name = excluded.name,
    lifecycle_state = excluded.lifecycle_state,
    view_count = excluded.view_count,
    use_count = excluded.use_count,
    patch_count = excluded.patch_count,
    updated_at = now();

  insert into skill_forge_reviews (
    id, workspace_id, project_id, owner_id, scope, session_id, actor_id, surface,
    task, action, target_skill_id, candidate_id, confidence, rationale,
    source_receipt_ids, signals, support_files, evidence, validation
  )
  values (
    forge_review_id, northwind_id, serai_id, system_owner, 'project', session_id, codex_id, 'codex',
    'Complete end-to-end Supabase-backed Skill Forge system',
    'create-umbrella-skill', skill_forge_id, skill_repo_id, 0.92,
    'Durable procedural knowledge was detected. Serai should preserve it as a candidate and keep human approval before activation.',
    array[receipt_context_id, receipt_approval_id]::uuid[],
    '[{"kind": "explicit-human-request", "weight": 0.4, "description": "Human explicitly requested durable skill system completion."}]'::jsonb,
    '[{"path": "references/repo-workflow-notes.md", "kind": "reference", "purpose": "Verification and publish evidence."}]'::jsonb,
    '{"surface": "codex", "targetSkillName": "serai-skill-forge"}'::jsonb,
    '{"valid": true, "normalizedName": "repo-workflow-operations"}'::jsonb
  )
  on conflict (id) do update set
    candidate_id = excluded.candidate_id,
    confidence = excluded.confidence,
    signals = excluded.signals,
    support_files = excluded.support_files,
    evidence = excluded.evidence;

  insert into skill_support_files (
    id, workspace_id, project_id, owner_id, scope, candidate_id, path, kind,
    purpose, source_receipt_ids
  )
  values (
    support_file_id, northwind_id, serai_id, system_owner, 'project', skill_repo_id,
    'references/repo-workflow-notes.md', 'reference',
    'Preserve verification and publish evidence outside the compact skill body.',
    array[receipt_context_id, receipt_approval_id]::uuid[]
  )
  on conflict (id) do update set
    candidate_id = excluded.candidate_id,
    purpose = excluded.purpose,
    source_receipt_ids = excluded.source_receipt_ids;

  insert into skill_curation_runs (
    id, workspace_id, project_id, owner_id, scope, actor_id, actions, summary,
    policy, dry_run
  )
  values (
    curation_run_id, northwind_id, serai_id, system_owner, 'project', codex_id,
    '[{"type": "keep", "skillId": "00000000-0000-4000-8000-000000000301", "skillName": "serai-agent-bootstrap", "reason": "Pinned human-authored operating contract.", "requiresApproval": false}]'::jsonb,
    '{"agentCreated": 1, "pinned": 2, "stale": 0, "archive": 0, "mergeCandidates": 0}'::jsonb,
    '{"humanAuthoredSkillsUntouched": true, "pinnedUntouched": true, "deleteNeverAutomatic": true, "staleAfterDays": 30, "archiveAfterDays": 90}'::jsonb,
    true
  )
  on conflict (id) do update set
    actions = excluded.actions,
    summary = excluded.summary,
    policy = excluded.policy;
end $$;
