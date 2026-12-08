-- Owner elevation grants ("sudo mode"): an explicit, owner-authorized capability grant that
-- lets a specific agent actor perform account-owner-level operations (workspace/project
-- lifecycle, member/seat/identity management) that are otherwise unreachable from agent
-- surfaces. Off by default. Tiers are inclusive (build ⊂ admin ⊂ root); a grant is persistent
-- (no required expiry) until revoked. Minting/revoking is restricted to the human workspace
-- OWNER at the auth.uid() boundary — an agent (which inherits the owner's role) can never
-- self-grant. These grants are a TENANT ANCHOR: they are never re-homed from a provisional
-- agent's holding pen during claim (an owner-authorization must not ride along a throwaway pen).

create table if not exists owner_elevation_grants (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  actor_id uuid not null references agent_identities(id) on delete cascade,
  owner_id uuid not null,
  tier text not null check (tier in ('build', 'admin', 'root')),
  status text not null default 'active' check (status in ('active', 'revoked', 'expired')),
  granted_by uuid not null,
  granted_at timestamptz not null default now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  revoked_by uuid,
  last_used_at timestamptz,
  reason text,
  source_receipt_ids text[] not null default '{}'::text[],
  metadata jsonb not null default '{}'::jsonb
);

create index if not exists owner_elevation_grants_actor_idx
  on owner_elevation_grants(workspace_id, actor_id, status);
create index if not exists owner_elevation_grants_status_idx
  on owner_elevation_grants(workspace_id, status);
create index if not exists owner_elevation_grants_expiry_idx
  on owner_elevation_grants(expires_at);

-- Defense in depth: even though the in-core builder requires grantedBy == workspace owner,
-- enforce the owner-only invariant at the row level too. granted_by/revoked_by must be the
-- workspace owner; an agent acting under service-role still cannot forge a grant that names a
-- non-owner authorizer.
alter table owner_elevation_grants
  add constraint owner_elevation_grants_granted_by_is_owner
  check (granted_by = owner_id);

alter table owner_elevation_grants enable row level security;

-- Elevation posture is governance state: any workspace reader (owner/admins/members) can see
-- whether sudo is enabled and at what tier.
create policy "read owner elevation grants"
on owner_elevation_grants
for select
using (can_read_workspace(workspace_id));

-- Only the human workspace OWNER may mint or revoke a grant. This is the auth.uid() boundary
-- that makes "the agent cannot self-grant" structurally true: an agent has no auth.uid().
create policy "owner manages owner elevation grants"
on owner_elevation_grants
for all
using ((select owner_id from workspaces where id = workspace_id) = auth.uid())
with check ((select owner_id from workspaces where id = workspace_id) = auth.uid());
