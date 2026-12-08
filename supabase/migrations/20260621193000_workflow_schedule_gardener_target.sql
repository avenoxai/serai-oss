alter type workflow_schedule_target_kind add value if not exists 'gardener';

alter table workflow_schedules
  drop constraint if exists workflow_schedules_target_check;

alter table workflow_schedules
  add constraint workflow_schedules_target_check check (
    (target_kind::text = 'recipe' and (target_recipe_id is not null or target_recipe_slug is not null))
    or (target_kind::text = 'tool' and target_tool_name is not null)
    or (target_kind::text = 'workflow' and target_workflow_id is not null)
    or target_kind::text = 'gardener'
  );
