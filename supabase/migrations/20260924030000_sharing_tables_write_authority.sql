-- wave2-0924 W2-DB (the same class as PRLAND-0923-F18, recorded as W2DB-0924-F1): five sibling
-- sharing tables let any editor write authority-bearing rows through PostgREST.
--
-- Live pg_class.relacl (read-only, 2026-09-24) for resource_crews, resource_crew_members,
-- resource_share_grants, resource_promotions and resource_contributors was Supabase's default
-- `anon=arwdDxtm, authenticated=arwdDxtm, service_role=arwdDxtm`, and each carried one write
-- policy `FOR ALL USING/WITH CHECK (authz.can_write_workspace(workspace_id))` (20260521000100). So
-- any editor's JWT could share any workspace resource with another workspace
-- (resource_share_grants), put itself into another seat's crew and read that crew's seat-crew
-- resources (resource_crew_members), rename or delete a crew (resource_crews), and forge or erase
-- the audit rows behind promotions and contributions (resource_promotions, resource_contributors).
--
-- Every writer was inventoried first (reports/wave2-0924/W2-DB-REPORT.md):
--   * application code writes all five ONLY through the service-role runtime store
--     (packages/core/src/supabase/repositories/sharing.ts persistResourceShareGrant,
--     persistResourcePromotion, persistResourceContributor, persistResourceCrew,
--     persistResourceCrewMember), reached from the sharing orchestrators (grant, revoke, promote,
--     create crew, add crew member), the web routes api/resources/[kind]/[id]/shares and
--     …/promotions (withWebWrite / withWebMutationAuth, receipts first) and the CLI/MCP sharing
--     verbs. No web, CLI or MCP code touches these tables with a user JWT; the MCP native-memory
--     reader only SELECTs three of them.
--   * no database function writes them statically; the only in-database writers are the claim
--     re-home loops of claim_agent / claim_agent_with_invitation(_as_invitee) (all five are in
--     agent_enrollment_rehome_tables()) and FK actions, all running as the table owner. The share
--     grant target trigger assert_resource_share_grant_target is SECURITY DEFINER and only reads.
-- No user-JWT write path exists, so none moves: direct DML is taken away from the API roles
-- (service_role, the governed writer, and SELECT are untouched), MAINTAIN goes with it on a 17+
-- server, and each FOR ALL editor policy is replaced by per-command policies for `authenticated`:
--   * resource_crews: the crew's creator (created_by = auth.uid(), still a writer seat) or a
--     workspace admin/owner;
--   * resource_crew_members: the creator of the member's crew or an admin/owner (a non-admin
--     insert must also record itself in added_by), so nobody can join someone else's crew;
--   * resource_share_grants, resource_promotions, resource_contributors: a workspace admin/owner
--     only. A grantor/requester/contributor arm would re-open the hole (an UPDATE can retarget a
--     grant to another seat's resource, and the two ledgers are evidence), and the finer rules
--     (grantor, target owner or grantee may revoke) live on the governed path.
-- Those policies matter only if a write grant ever comes back; the revoke is the control.
--
-- Shape: plain statements, no identifier ending in the splitter's BEGIN-ATOMIC keyword
-- (scripts/supabase-cli-splitter.test.mjs is the guard). Re-applying the file is a no-op.

-- Part 1: the API roles lose every write privilege on the five tables.
revoke insert, update, delete, truncate, references, trigger
  on table public.resource_crews, public.resource_crew_members, public.resource_share_grants,
    public.resource_promotions, public.resource_contributors
  from public, anon, authenticated;

-- Part 2: PostgreSQL 17 MAINTAIN.
do $maintain$
begin
  if pg_catalog.current_setting('server_version_num')::integer >= 170000 then
    execute 'revoke maintain on table public.resource_crews, public.resource_crew_members, public.resource_share_grants, public.resource_promotions, public.resource_contributors from public, anon, authenticated';
  end if;
end;
$maintain$;

-- Part 3: the second fence. Each editor-wide FOR ALL policy becomes per-command policies for
-- authenticated only, reachable only if a write grant ever comes back.

drop policy if exists "write resource crews" on public.resource_crews;

create policy "insert resource crews as creator or admin"
on public.resource_crews
for insert
to authenticated
with check (
  authz.can_admin_workspace(workspace_id)
  or (authz.can_write_workspace(workspace_id) and created_by = (select auth.uid()))
);

create policy "update resource crews as creator or admin"
on public.resource_crews
for update
to authenticated
using (
  authz.can_admin_workspace(workspace_id)
  or (authz.can_write_workspace(workspace_id) and created_by = (select auth.uid()))
)
with check (
  authz.can_admin_workspace(workspace_id)
  or (authz.can_write_workspace(workspace_id) and created_by = (select auth.uid()))
);

create policy "delete resource crews as creator or admin"
on public.resource_crews
for delete
to authenticated
using (
  authz.can_admin_workspace(workspace_id)
  or (authz.can_write_workspace(workspace_id) and created_by = (select auth.uid()))
);

drop policy if exists "write resource crew members" on public.resource_crew_members;

create policy "insert resource crew members as crew creator or admin"
on public.resource_crew_members
for insert
to authenticated
with check (
  authz.can_admin_workspace(workspace_id)
  or (
    authz.can_write_workspace(resource_crew_members.workspace_id)
    and exists (
      select 1 from public.resource_crews crew
      where crew.id = resource_crew_members.crew_id
        and crew.workspace_id = resource_crew_members.workspace_id
        and crew.created_by = (select auth.uid())
    )
    and resource_crew_members.added_by = (select auth.uid())
  )
);

create policy "update resource crew members as crew creator or admin"
on public.resource_crew_members
for update
to authenticated
using (
  authz.can_admin_workspace(workspace_id)
  or (
    authz.can_write_workspace(resource_crew_members.workspace_id)
    and exists (
      select 1 from public.resource_crews crew
      where crew.id = resource_crew_members.crew_id
        and crew.workspace_id = resource_crew_members.workspace_id
        and crew.created_by = (select auth.uid())
    )
  )
)
with check (
  authz.can_admin_workspace(workspace_id)
  or (
    authz.can_write_workspace(resource_crew_members.workspace_id)
    and exists (
      select 1 from public.resource_crews crew
      where crew.id = resource_crew_members.crew_id
        and crew.workspace_id = resource_crew_members.workspace_id
        and crew.created_by = (select auth.uid())
    )
  )
);

create policy "delete resource crew members as crew creator or admin"
on public.resource_crew_members
for delete
to authenticated
using (
  authz.can_admin_workspace(workspace_id)
  or (
    authz.can_write_workspace(resource_crew_members.workspace_id)
    and exists (
      select 1 from public.resource_crews crew
      where crew.id = resource_crew_members.crew_id
        and crew.workspace_id = resource_crew_members.workspace_id
        and crew.created_by = (select auth.uid())
    )
  )
);

drop policy if exists "write resource share grants" on public.resource_share_grants;

create policy "insert resource share grants as admin"
on public.resource_share_grants
for insert
to authenticated
with check (
  authz.can_admin_workspace(workspace_id)
);

create policy "update resource share grants as admin"
on public.resource_share_grants
for update
to authenticated
using (
  authz.can_admin_workspace(workspace_id)
)
with check (
  authz.can_admin_workspace(workspace_id)
);

create policy "delete resource share grants as admin"
on public.resource_share_grants
for delete
to authenticated
using (
  authz.can_admin_workspace(workspace_id)
);

drop policy if exists "write resource promotions" on public.resource_promotions;

create policy "insert resource promotions as admin"
on public.resource_promotions
for insert
to authenticated
with check (
  authz.can_admin_workspace(workspace_id)
);

create policy "update resource promotions as admin"
on public.resource_promotions
for update
to authenticated
using (
  authz.can_admin_workspace(workspace_id)
)
with check (
  authz.can_admin_workspace(workspace_id)
);

create policy "delete resource promotions as admin"
on public.resource_promotions
for delete
to authenticated
using (
  authz.can_admin_workspace(workspace_id)
);

drop policy if exists "write resource contributors" on public.resource_contributors;

create policy "insert resource contributors as admin"
on public.resource_contributors
for insert
to authenticated
with check (
  authz.can_admin_workspace(workspace_id)
);

create policy "update resource contributors as admin"
on public.resource_contributors
for update
to authenticated
using (
  authz.can_admin_workspace(workspace_id)
)
with check (
  authz.can_admin_workspace(workspace_id)
);

create policy "delete resource contributors as admin"
on public.resource_contributors
for delete
to authenticated
using (
  authz.can_admin_workspace(workspace_id)
);
