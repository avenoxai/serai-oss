-- P2 (schema review 2026-06-18): resolve the 8 auth_rls_initplan advisor warnings.
--
-- These RLS policies call auth.uid() unwrapped, so Postgres re-evaluates it per row
-- instead of once per query. Wrapping in (select auth.uid()) lets the planner cache it
-- as an initplan. Pure performance; identical row-visibility semantics. Each policy is
-- dropped and recreated with the exact same cmd/role/predicate, auth.uid() -> (select
-- auth.uid()). Bodies transcribed verbatim from the live catalog (pg_policies).

-- workspaces
drop policy if exists "create workspaces" on workspaces;
create policy "create workspaces" on workspaces for insert with check ((select auth.uid()) = owner_id);

drop policy if exists "owner delete workspaces" on workspaces;
create policy "owner delete workspaces" on workspaces for delete using ((select auth.uid()) = owner_id);

-- owner_api_keys (service-role-managed, but the owner-self policies are authenticated-facing).
-- Names kept UNQUOTED to match the originals (20260608000100) so the deny-all-by-design
-- schema-contract heuristic continues to classify this credential table the same way.
drop policy if exists owner_api_keys_select_own on public.owner_api_keys;
create policy owner_api_keys_select_own on public.owner_api_keys for select to authenticated using (owner_id = (select auth.uid()));

drop policy if exists owner_api_keys_insert_own on public.owner_api_keys;
create policy owner_api_keys_insert_own on public.owner_api_keys for insert to authenticated with check (owner_id = (select auth.uid()));

drop policy if exists owner_api_keys_update_own on public.owner_api_keys;
create policy owner_api_keys_update_own on public.owner_api_keys for update to authenticated using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));

-- agent_enrollments (claimed-row visibility). Name kept UNQUOTED to match the original (20260525000100).
drop policy if exists agent_enrollments_select_claimed on agent_enrollments;
create policy agent_enrollments_select_claimed on agent_enrollments for select to authenticated using (
  (claimed_by = (select auth.uid()))
  or ((claimed_workspace_id is not null) and exists (
    select 1 from workspaces w
    where w.id = agent_enrollments.claimed_workspace_id and w.owner_id = (select auth.uid())
  ))
  or ((claimed_workspace_id is not null) and exists (
    select 1 from workspace_members m
    where m.workspace_id = agent_enrollments.claimed_workspace_id
      and m.user_id = (select auth.uid())
      and m.status = 'active'::member_status
  ))
);

-- skill_forge_reviews (skill-resource read visibility; only the bare owner_id arm is wrapped)
drop policy if exists "read skill forge reviews" on skill_forge_reviews;
create policy "read skill forge reviews" on skill_forge_reviews for select using (
  ((candidate_id is not null) and can_read_skill_resource(workspace_id, (candidate_id)::text, project_id))
  or ((target_skill_id is not null) and can_read_skill_resource(workspace_id, (target_skill_id)::text, project_id))
  or ((candidate_id is null) and (target_skill_id is null) and ((owner_id = (select auth.uid())) or can_admin_workspace(workspace_id)))
);

-- owner_elevation_grants (workspace-owner-only management)
drop policy if exists "owner manages owner elevation grants" on owner_elevation_grants;
create policy "owner manages owner elevation grants" on owner_elevation_grants for all using (
  (select workspaces.owner_id from workspaces where workspaces.id = owner_elevation_grants.workspace_id) = (select auth.uid())
) with check (
  (select workspaces.owner_id from workspaces where workspaces.id = owner_elevation_grants.workspace_id) = (select auth.uid())
);
