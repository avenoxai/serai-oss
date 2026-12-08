-- Skill Forge now defaults to agent-autonomous activation. Owners can opt a
-- harness/scope back into manual candidate review by setting
-- rules.skillActivationMode = 'manual-review'.

update agent_harness_profiles
set rules = jsonb_set(rules, '{skillActivationMode}', '"autonomous"'::jsonb, true)
where not (rules ? 'skillActivationMode');

alter table agent_harness_profiles
  alter column rules set default '{
    "requireHubForTools": true,
    "requireReceipts": true,
    "blockRawCredentials": true,
    "enforcement": "binding",
    "skillEveryNToolCalls": 8,
    "skillActivationMode": "autonomous"
  }'::jsonb;

alter table agent_harness_profiles
  drop constraint if exists agent_harness_profiles_skill_activation_mode_check;

alter table agent_harness_profiles
  add constraint agent_harness_profiles_skill_activation_mode_check check (
    not (rules ? 'skillActivationMode')
    or rules->>'skillActivationMode' in ('autonomous', 'manual-review')
  );
