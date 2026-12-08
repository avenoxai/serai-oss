-- Serai Coach suppression store. The durable training signal behind Coach: when an
-- agent or operator dismisses (or accepts) a coach suggestion, a row is recorded so
-- the deterministic generator never re-surfaces the same suggestion_key. The store is
-- operational/mutable (status flips dismissed/accepted/snoozed) — upsert-in-place with
-- updated_at, NOT append-only like receipts.
--
-- Scope stays global|project (Serai has no 'seat' resource scope). Per-seat targeting
-- is modelled with the nullable seat_id column so one operator's dismissal never hides
-- another seat's suggestions: seat_id null suppresses workspace/project-wide, a set
-- seat_id only for that seat.

create table if not exists coach_suppressions (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null,
  scope resource_scope not null default 'project',
  seat_id uuid references agent_identities(id) on delete set null,
  actor_id uuid references agent_identities(id) on delete set null,
  suggestion_key text not null,
  signal_class text not null,
  status text not null default 'dismissed' check (status in ('dismissed', 'accepted', 'snoozed')),
  reason_code text,
  ttl_expires_at timestamptz,
  created_by uuid not null,
  source_receipt_ids uuid[] not null default '{}'::uuid[],
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint coach_suppressions_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

-- One active suppression per (workspace, project, suggestion_key, seat). A null
-- project_id / seat_id collapses onto the all-zero sentinel so the upsert key is stable.
create unique index if not exists coach_suppressions_key_unique
  on coach_suppressions(
    workspace_id,
    coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid),
    suggestion_key,
    coalesce(seat_id, '00000000-0000-0000-0000-000000000000'::uuid)
  );

create index if not exists coach_suppressions_workspace_idx
  on coach_suppressions(workspace_id, status, updated_at desc);

alter table coach_suppressions enable row level security;

create policy "read coach suppressions" on coach_suppressions
  for select using (can_read_workspace(workspace_id));

create policy "write coach suppressions" on coach_suppressions
  for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));
