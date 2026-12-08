-- P0 (schema review 2026-06-18): close a live anon/authenticated EXECUTE hole on
-- provision_workspace_starter_content(uuid, uuid).
--
-- The function is SECURITY DEFINER and does NO caller authorization (only an
-- idempotency guard), so any anon/authenticated JWT reaching it via PostgREST /rpc
-- could inject extension/tool/recipe catalog rows into an unprovisioned foreign
-- workspace. A revoke WAS added to 20260616000600_workspace_starter_content.sql, but
-- it was edited into that file AFTER the version had already been applied, so under
-- the apply-once single-lane model the live ACL never picked it up (verified live:
-- proacl still grants =X/anon/authenticated).
--
-- This re-issues the revoke in a NEW migration so it actually applies. The sole
-- legitimate caller, create_workspace_with_default_project, is itself SECURITY
-- DEFINER (runs as the definer/owner, which retains EXECUTE), so revoking EXECUTE
-- from untrusted roles breaks nothing. Idempotent.

revoke execute on function public.provision_workspace_starter_content(uuid, uuid) from public, anon, authenticated;
grant execute on function public.provision_workspace_starter_content(uuid, uuid) to service_role;
