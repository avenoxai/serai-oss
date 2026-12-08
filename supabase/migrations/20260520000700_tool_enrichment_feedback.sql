create type tool_enrichment_feedback_verdict as enum (
  'useful',
  'missing',
  'stale',
  'wrong',
  'too_slow'
);

create type tool_enrichment_facet as enum (
  'skill',
  'context',
  'prewarm',
  'checkpoint',
  'pattern',
  'approver',
  'tone',
  'provenance'
);

create table if not exists tool_enrichment_feedback (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  scope resource_scope not null,
  owner_id uuid not null references auth.users(id) on delete cascade,
  actor_id uuid not null references agent_identities(id) on delete cascade,
  session_id uuid references sessions(id) on delete set null,
  trace_id text not null,
  component tool_enrichment_facet,
  verdict tool_enrichment_feedback_verdict not null,
  comment text,
  source_receipt_id uuid references tool_call_receipts(id) on delete set null,
  created_at timestamptz not null default now(),
  constraint tool_enrichment_feedback_scope_check check (
    (scope = 'global' and project_id is null) or
    (scope = 'project' and project_id is not null)
  )
);

create index if not exists tool_enrichment_feedback_workspace_trace_idx
  on tool_enrichment_feedback(workspace_id, trace_id, created_at desc);

create index if not exists tool_enrichment_feedback_workspace_created_idx
  on tool_enrichment_feedback(workspace_id, created_at desc);

alter table tool_enrichment_feedback enable row level security;

create policy "read tool enrichment feedback"
on tool_enrichment_feedback
for select
using (can_read_workspace(workspace_id));

create policy "write tool enrichment feedback"
on tool_enrichment_feedback
for all
using (can_write_workspace(workspace_id))
with check (can_write_workspace(workspace_id));
