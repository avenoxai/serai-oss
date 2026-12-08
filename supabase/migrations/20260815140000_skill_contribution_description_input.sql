-- S4 description budget — governed-route reach.
--
-- `hub.record_skill_contribution` is a native tool whose catalog `input_schema` is a CLOSED
-- compact schema: `validateCatalogToolInput` fails any field the row does not advertise. The
-- description budget is enforced inside `recordSkillContributionOnStore`, but a governed
-- MCP/native caller could not reach it, because the live row advertises no `description`
-- field — so the governed route silently skipped a check the direct CLI route applies.
--
-- The seeded catalog (`packages/core/src/fixtures/tools-seed.ts`) now advertises
-- `description: "string?"`. This migration brings LIVE rows to the same shape. Only the NEW
-- description ever travels through the tool input; the PREVIOUS description is read from the
-- stored skill row inside the orchestrator, so widening this schema cannot let a caller
-- fabricate a grandfathered "previous" length.
--
-- Forward-only and idempotent: the `not (input_schema ? 'description')` guard makes a re-run a
-- no-op, and rows that already carry the field (or workspaces with no native contribution row
-- provisioned) are left untouched. Additive only — no advertised field is removed or retyped,
-- so every input shape that validated before this migration still validates after it.

update public.tool_catalog_entries
   set input_schema = input_schema || jsonb_build_object('description', 'string?')
 where name = 'hub.record_skill_contribution'
   and provider = 'native'
   and jsonb_typeof(input_schema) = 'object'
   and not (input_schema ? 'description');
