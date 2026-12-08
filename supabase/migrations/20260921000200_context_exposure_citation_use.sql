-- gptpro-0916 L5 (W-37-10) — citation use gets its own column so it stops consuming the
-- write-once outcome slot on public.context_exposures.
--
-- `recordContextCitationUse` (packages/core/src/context/exposure.ts) used to stamp
-- `outcome = 'unknown'` as its "this item was actually used" marker. `outcome` is write-once at
-- both boundaries — `guard_context_exposure_mutation` raises 23514 on any rewrite and the
-- TypeScript ledger throws the twin error — so the first evidence-backed `helped`/`misled` that
-- arrived after the citation sensor fired would have been permanently refused. Use proves USE,
-- not valence: it now lives on its own monotonic `used_at` marker and `outcome` stays free for a
-- real verdict.
--
-- Forward-only and idempotent: `add column if not exists`, drop-then-add for the CHECK (Postgres
-- has no `add constraint if not exists`), `create index if not exists`, and `create or replace`
-- for the guard. No backfill — the live ledger carries no recorded use and every row has
-- `outcome is null`, so there is nothing to translate; a pre-existing `unknown` would in any case
-- stay a legitimate (if uninformative) verdict rather than become a use marker.
--
-- Deploy ordering is migration-first: the store writer sends `used_at` on every
-- `context_exposures` insert and on the monotonic use patch.

alter table public.context_exposures
  add column if not exists used_at timestamptz;

alter table public.context_exposures
  drop constraint if exists context_exposures_used_rendered_check;
alter table public.context_exposures
  add constraint context_exposures_used_rendered_check check (used_at is null or rendered);

create index if not exists context_exposures_used_idx
  on public.context_exposures(workspace_id, project_id, used_at desc)
  where used_at is not null;

-- Same guard as 20260716124500, with `used_at` promoted out of the immutable decision evidence
-- and given its own monotonic, first-write-wins rule.
create or replace function public.guard_context_exposure_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  -- Citation use is FIRST-WRITE-WINS, mirroring `patchContextExposuresInDataset` exactly: a later
  -- or concurrent use claim silently keeps the first recorded timestamp. Raising here instead
  -- would fail the whole patch statement and take its rendered/outcome evidence down with it,
  -- and the TypeScript boundary never throws on a replayed use. Use can therefore never be
  -- erased or moved, only established once.
  if old.used_at is not null then
    new.used_at := old.used_at;
  end if;

  if to_jsonb(new) = to_jsonb(old) then
    return new;
  end if;

  if (to_jsonb(new) - 'workspace_id' - 'project_id')
     = (to_jsonb(old) - 'workspace_id' - 'project_id')
     and current_setting('serai.allow_version_ledger_rehome', true) = 'on'
     and exists (
       select 1
       from public.agent_enrollments enrollment
       where enrollment.provisional_workspace_id = old.workspace_id
         and enrollment.status = 'pending'
     )
  then
    return new;
  end if;

  if (to_jsonb(new) - 'rendered' - 'used_at' - 'outcome') <> (to_jsonb(old) - 'rendered' - 'used_at' - 'outcome') then
    raise exception using errcode = '23514', message = 'context exposure decision evidence is immutable';
  end if;

  if old.rendered and not new.rendered then
    raise exception using errcode = '23514', message = 'context exposure rendered state cannot be reverted';
  end if;
  if old.outcome is not null and coalesce(new.outcome::text, '') <> old.outcome::text then
    raise exception using errcode = '23514', message = 'context exposure outcome cannot be rewritten';
  end if;
  if new.rendered and not new.selected then
    raise exception using errcode = '23514', message = 'context exposure cannot be rendered unless selected';
  end if;
  if new.used_at is not null and not new.rendered then
    raise exception using errcode = '23514', message = 'context exposure citation use requires rendered evidence';
  end if;
  if new.outcome is not null and not new.rendered then
    raise exception using errcode = '23514', message = 'context exposure outcome requires rendered evidence';
  end if;
  return new;
end;
$$;
