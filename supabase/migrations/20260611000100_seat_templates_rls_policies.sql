-- T1-18: seat_templates enabled RLS (20260529000500) but defined no policies, so every
-- authenticated session read of owner-defined positions was denied/empty despite the
-- runtime relying on durable workspace state.
--
-- Semantics: positions are workspace governance (they set base roles, risk ceilings, and
-- tool defaults a new seat inherits), so reads are member-level and writes are
-- admin-level — letting editors author positions would let them shape privileges.

create policy "read seat templates" on seat_templates
  for select using (can_read_workspace(workspace_id));

create policy "admin write seat templates" on seat_templates
  for all using (can_admin_workspace(workspace_id)) with check (can_admin_workspace(workspace_id));
