alter table public.skill_forge_observations
  drop constraint if exists skill_forge_observations_event_name_check;

alter table public.skill_forge_observations
  add constraint skill_forge_observations_event_name_check
  check (event_name in ('UserPromptSubmit', 'PostToolUse', 'Stop', 'PreCompact'));
