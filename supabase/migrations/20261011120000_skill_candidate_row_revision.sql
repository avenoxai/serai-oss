-- #772: every writer advances a database-owned token. The web DAO compares the token
-- it read before replacing a candidate, so a concurrent archive cannot be overwritten.
set local lock_timeout = '3s';
set local statement_timeout = '2min';
alter table public.skill_candidates
  add column revision integer not null default 0 check (revision >= 0);

create function public.advance_skill_candidate_row_revision()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    new.revision := 0;
  else
    new.revision := old.revision + 1;
  end if;
  return new;
end;
$$;

revoke all on function public.advance_skill_candidate_row_revision() from public, anon, authenticated, service_role;

create trigger skill_candidate_row_revision
before insert or update on public.skill_candidates
for each row execute function public.advance_skill_candidate_row_revision();
