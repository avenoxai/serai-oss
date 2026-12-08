-- New harness profiles should bind governance by default. Existing rows that
-- predate rules.enforcement are pinned to advisory before the default changes,
-- preserving their previous behavior instead of silently tightening them.

update agent_harness_profiles
set rules = jsonb_set(rules, '{enforcement}', '"advisory"'::jsonb, true)
where not (rules ? 'enforcement');

alter table agent_harness_profiles
  alter column rules set default '{
    "requireHubForTools": true,
    "requireReceipts": true,
    "blockRawCredentials": true,
    "enforcement": "binding",
    "skillEveryNToolCalls": 8
  }'::jsonb;

alter table agent_harness_profiles
  drop constraint if exists agent_harness_profiles_enforcement_check;

alter table agent_harness_profiles
  add constraint agent_harness_profiles_enforcement_check check (
    not (rules ? 'enforcement')
    or rules->>'enforcement' in ('advisory', 'binding')
  );
