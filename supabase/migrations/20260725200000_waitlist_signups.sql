-- Pre-launch waitlist capture (SERAI_ACCESS_MODE=closed).
--
-- Durable system of record for launch signups. Serai owns the list; Resend is a downstream
-- sync target, not the source of truth — so a Resend outage, a missing audience id, or a
-- key rotation can never lose an address.
--
-- Scoping: deliberately NOT workspace-scoped. A signup exists before any workspace does; it
-- is global, operator-owned data. That makes it one of the few tables with no tenant column.

create table if not exists public.waitlist_signups (
  id uuid primary key default gen_random_uuid(),
  -- Stored already normalized (trimmed + lowercased) by the route handler, so the unique
  -- constraint does real dedupe work without depending on the citext extension.
  email text not null unique,
  -- Which surface captured it: 'apex' (serai.run) or 'hub' (app.serai.run).
  source text not null default 'apex',
  -- Populated once the address has been mirrored into the Resend audience.
  resend_contact_id text,
  resend_synced_at timestamptz,
  created_at timestamptz not null default now()
);

comment on table public.waitlist_signups is
  'Pre-launch waitlist. Service-role only: written by /api/waitlist, read by operator tooling.';

alter table public.waitlist_signups enable row level security;

-- Deny-all by design (registered in schema-contract.test.ts DENY_ALL_BY_DESIGN). No anon or
-- authenticated policy is declared on purpose: the launch list must never be enumerable from
-- a browser session, and the only writer is the service-role route handler. Adding a policy
-- here would expose every subscriber address to any logged-in visitor.

-- Operator review of recent signups.
create index if not exists waitlist_signups_created_at_idx
  on public.waitlist_signups (created_at desc);

-- Backfill lane: find addresses captured while Resend was unconfigured or failing.
create index if not exists waitlist_signups_pending_sync_idx
  on public.waitlist_signups (created_at)
  where resend_synced_at is null;
