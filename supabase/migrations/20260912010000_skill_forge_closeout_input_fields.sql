-- autoskill-0912 W2 (SKR-30) — let the forge verb carry the CALLER's own closeout.
--
-- `hub.evaluate_skill_forge` is a native tool whose catalog `input_schema` is a CLOSED
-- compact schema: `validateCatalogToolInput` (packages/core/src/tool-router/input-validation.ts)
-- fails any field the row does not advertise. `evaluateSkillForge` has always accepted
-- `declaredNoSkillReason` / `declaredCloseoutUnavailable`, and the CLI reaches them through
-- `hub hook-stop`, but the GOVERNED route could not: an MCP caller that sent its own
-- `noSkillReason` got `decision: "failed"` with a router-internal message, so the only
-- no-skill verdict the hub could record from this verb was the evaluator's derived sentence
-- (the exact swallow SKR-19 named).
--
-- The seeded catalog (`packages/core/src/fixtures/tools-seed.ts`) now advertises both fields.
-- This migration brings LIVE rows to the same shape. Both carriers stay validated BEFORE the
-- router sees them — the MCP tool runs `resolveMcpSkillCloseoutDeclaration` (the same two core
-- asserts `hub hook-stop` runs: the ≥20-character honest-reason floor, then the
-- unavailable-code claim), so widening this schema cannot let a caller record a junk verdict.
-- `skillCloseoutUnavailable` remains a governed code, never free text.
--
-- Until this is applied the MCP verb FAILS CLOSED with a public, actionable message naming
-- `hub_hook_event` at Stop (apps/mcp-server/src/tools/skills.ts `catalogAdvertisesField`), so
-- the unapplied state is visible rather than silent.
--
-- Forward-only and idempotent: the `not (input_schema ? 'noSkillReason')` guard makes a re-run
-- a no-op, and workspaces with no native forge row provisioned are left untouched. Additive
-- only — no advertised field is removed or retyped, so every input shape that validated before
-- this migration still validates after it.

update public.tool_catalog_entries
   set input_schema = input_schema
     || jsonb_build_object('noSkillReason', 'string?')
     || jsonb_build_object('skillCloseoutUnavailable', 'string?')
 where name = 'hub.evaluate_skill_forge'
   and provider = 'native'
   and jsonb_typeof(input_schema) = 'object'
   and not (input_schema ? 'noSkillReason');
