alter table public.bench_experiment_events
  add column if not exists completed_at timestamptz,
  add column if not exists run_id text,
  add column if not exists adapter text,
  add column if not exists battery text,
  add column if not exists code_version text,
  add column if not exists tuning_version text,
  add column if not exists run_status text,
  add column if not exists expected_arm_cells integer;

update public.bench_experiment_events
set
  completed_at = coalesce(completed_at, at),
  run_id = coalesce(nullif(run_id, ''), nullif(baseline_ref, ''), id::text),
  code_version = coalesce(nullif(code_version, ''), nullif(metadata ->> 'codeVersion', ''), 'unknown'),
  tuning_version = coalesce(nullif(tuning_version, ''), nullif(metadata ->> 'tuningVersion', ''), 'unknown'),
  run_status = coalesce(nullif(run_status, ''), 'legacy');

update public.bench_experiment_events as event
set
  adapter = coalesce(nullif(event.adapter, ''), nullif(event.metadata ->> 'adapter', ''), 'unknown'),
  battery = coalesce(nullif(event.battery, ''), nullif(event.metadata ->> 'battery', ''), 'unknown');

with arm_counts as (
  select workspace_id, project_id, run_id, arm, count(*)::integer as cell_count
  from public.bench_experiment_events
  group by workspace_id, project_id, run_id, arm
)
update public.bench_experiment_events as event
set expected_arm_cells = coalesce(event.expected_arm_cells, arm_counts.cell_count)
from arm_counts
where arm_counts.workspace_id = event.workspace_id
  and arm_counts.project_id is not distinct from event.project_id
  and arm_counts.run_id = event.run_id
  and arm_counts.arm = event.arm;

alter table public.bench_experiment_events
  alter column completed_at set not null,
  alter column run_id set not null,
  alter column adapter set not null,
  alter column battery set not null,
  alter column code_version set not null,
  alter column tuning_version set not null,
  alter column run_status set not null,
  alter column expected_arm_cells set not null;

alter table public.bench_experiment_events
  drop constraint if exists bench_experiment_events_run_status_check,
  add constraint bench_experiment_events_run_status_check
    check (run_status in ('completed', 'legacy')),
  drop constraint if exists bench_experiment_events_expected_arm_cells_check,
  add constraint bench_experiment_events_expected_arm_cells_check
    check (expected_arm_cells > 0);

create or replace function public.normalize_bench_experiment_event_lineage()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.completed_at := coalesce(new.completed_at, new.at, now());
  new.run_id := coalesce(nullif(new.run_id, ''), nullif(new.baseline_ref, ''), new.id::text);
  new.adapter := coalesce(nullif(new.adapter, ''), nullif(new.metadata ->> 'adapter', ''), 'unknown');
  new.battery := coalesce(nullif(new.battery, ''), nullif(new.metadata ->> 'battery', ''), 'unknown');
  new.code_version := coalesce(nullif(new.code_version, ''), nullif(new.metadata ->> 'codeVersion', ''), 'unknown');
  new.tuning_version := coalesce(nullif(new.tuning_version, ''), nullif(new.metadata ->> 'tuningVersion', ''), 'unknown');
  new.run_status := coalesce(nullif(new.run_status, ''), 'legacy');
  new.expected_arm_cells := coalesce(new.expected_arm_cells, 1);
  return new;
end;
$$;

drop trigger if exists normalize_bench_experiment_event_lineage on public.bench_experiment_events;
create trigger normalize_bench_experiment_event_lineage
before insert on public.bench_experiment_events
for each row execute function public.normalize_bench_experiment_event_lineage();

comment on column public.bench_experiment_events.baseline_ref is
  'Deprecated compatibility input for pre-lineage runtimes. Keep until every deployed writer emits structured lineage; legacy rows never qualify as release evidence.';

create index if not exists bench_experiment_events_workspace_project_run_idx
  on public.bench_experiment_events(workspace_id, project_id, run_id, completed_at desc);

comment on table public.bench_experiment_events is
  'Completed L2 cell outcomes with structured run, adapter, battery, code, tuning, and arm-completeness lineage.';
