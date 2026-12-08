create extension if not exists vector;

alter type skill_forge_action add value if not exists 'merge-into-umbrella';

alter table skill_candidates
  add column if not exists embedding vector(1536),
  add column if not exists duplicate_of uuid references skill_candidates(id) on delete set null,
  add column if not exists model_provider text,
  add column if not exists model_name text,
  add column if not exists draft_prompt_hash text,
  add column if not exists validation_result jsonb not null default '{}'::jsonb;

create table if not exists skill_forge_observations (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  actor_id uuid not null references agent_identities(id) on delete cascade,
  session_id uuid references sessions(id) on delete set null,
  surface agent_surface not null,
  event_name text not null check (event_name in ('UserPromptSubmit', 'PostToolUse', 'Stop')),
  workflow_fingerprint text not null,
  correction_hash text,
  summary text not null,
  signal_kinds skill_signal_kind[] not null default '{}'::skill_signal_kind[],
  source_receipt_ids uuid[] not null default '{}'::uuid[],
  embedding vector(1536),
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint skill_forge_observations_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create table if not exists skill_forge_clusters (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  workflow_fingerprint text not null,
  correction_hash text,
  observation_ids uuid[] not null default '{}'::uuid[],
  observation_count integer not null default 0,
  session_count integer not null default 0,
  actor_ids uuid[] not null default '{}'::uuid[],
  signal_kinds skill_signal_kind[] not null default '{}'::skill_signal_kind[],
  centroid_embedding vector(1536),
  recommended_action skill_forge_action not null default 'record-no-skill',
  recommended_skill_id uuid references skill_candidates(id) on delete set null,
  confidence numeric not null default 0,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint skill_forge_clusters_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create type skill_forge_feedback_verdict as enum (
  'approved',
  'rejected',
  'rejected_duplicate',
  'patched',
  'ignored'
);

create table if not exists skill_forge_feedback (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  cluster_id uuid references skill_forge_clusters(id) on delete set null,
  candidate_id uuid references skill_candidates(id) on delete set null,
  signal_kind skill_signal_kind not null,
  verdict skill_forge_feedback_verdict not null,
  old_weight numeric not null,
  new_weight numeric not null,
  merge_threshold numeric not null,
  reason_code text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint skill_forge_feedback_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

create index if not exists skill_candidates_embedding_idx on skill_candidates using ivfflat (embedding vector_cosine_ops);
create index if not exists skill_forge_observations_workspace_created_idx on skill_forge_observations(workspace_id, created_at desc);
create index if not exists skill_forge_observations_fingerprint_idx on skill_forge_observations(workspace_id, project_id, workflow_fingerprint, correction_hash);
create index if not exists skill_forge_observations_embedding_idx on skill_forge_observations using ivfflat (embedding vector_cosine_ops);
create index if not exists skill_forge_clusters_workspace_updated_idx on skill_forge_clusters(workspace_id, updated_at desc);
create index if not exists skill_forge_feedback_workspace_created_idx on skill_forge_feedback(workspace_id, created_at desc);

alter table skill_forge_observations enable row level security;
alter table skill_forge_clusters enable row level security;
alter table skill_forge_feedback enable row level security;

create policy "read skill forge observations" on skill_forge_observations for select using (can_read_workspace(workspace_id));
create policy "write skill forge observations" on skill_forge_observations for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read skill forge clusters" on skill_forge_clusters for select using (can_read_workspace(workspace_id));
create policy "write skill forge clusters" on skill_forge_clusters for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
create policy "read skill forge feedback" on skill_forge_feedback for select using (can_read_workspace(workspace_id));
create policy "write skill forge feedback" on skill_forge_feedback for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
