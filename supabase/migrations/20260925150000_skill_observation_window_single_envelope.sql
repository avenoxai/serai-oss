-- REFRESH-TIMEOUT-0925: run the Skill Forge projection envelope once per window row.
--
-- `skill_forge_observation_window_projections` (20260912145623) reads four columns from one lateral
-- `select skill_forge_observation_projection_envelope(observation.id) as envelope`. That one-row
-- subquery has no FROM, LIMIT or volatile call, so the planner pulls it up into the view's target
-- list and copies the call into each of the four expressions that read it. Every returned row then
-- ran the SECURITY DEFINER envelope four times: four primary-key re-reads, four full-row `to_jsonb`
-- serializations (embedding included), four SHA-256 digests and four delivery counts, the last of
-- which grows with every accepted delivery of a hot observation.
--
-- Live evidence (2026-09-25, read-only): the sync daemon's two newest-first 1,000-row pages averaged
-- 1,750 ms and 797 ms (about 55k and 35k shared buffers per read) over 4,370 reads, the envelope's
-- primary-key and delivery-index lookups ran about 4.1 times per window row, and this read lost the
-- refresh's 8 s Supabase budget on 37 daemon cycles since 2026-09-18, half of all facet timeouts.
--
-- `offset 0` makes the lateral subquery an optimization fence: it is planned as its own node and the
-- four columns read its single result, so every row that node sees runs the envelope once. For the
-- dominant project, and for generic plans, the node sits under the ordered (workspace_id, created_at
-- desc) walk and a 1,000-row page runs the envelope about 1,000 times instead of 4,000. For a project
-- holding only a few percent of the workspace's rows, read with a 1,000-row page, the planner prefers a
-- bitmap scan plus a full sort, so the envelope runs once per MATCHING row: still below the previous
-- four per page row while that project is small, but it grows with the project (tracked as
-- REFRESH-TIMEOUT-0925-F6). A count that never reads the projected columns still skips the envelope,
-- because unused subquery outputs are replaced with NULL. Columns, column order,
-- types, security_invoker and grants are unchanged, so CREATE OR REPLACE applies in place and the
-- readers (supabase/refresh.ts) work unchanged before and after this apply.
create or replace view public.skill_forge_observation_window_projections
with (security_invoker = true)
as
select observation.id,
  observation.source_observation_id,
  observation.workspace_id,
  observation.project_id,
  observation.owner_id,
  observation.scope,
  observation.actor_id,
  observation.session_id,
  observation.session_ref,
  observation.session_ref_kind,
  observation.surface,
  observation.event_name,
  observation.workflow_fingerprint,
  observation.correction_hash,
  observation.summary,
  observation.signal_kinds,
  observation.source_receipt_ids,
  observation.embedding_provenance,
  observation.mint_input_hash,
  observation.metadata,
  observation.created_at,
  projection.envelope ->> 'projectionCodec' as projection_codec,
  projection.envelope ->> 'projectionDigest' as projection_digest,
  projection.envelope #>> '{projectionOrder,scheme}' as projection_order_scheme,
  projection.envelope #>> '{projectionOrder,revision}' as projection_revision
from public.skill_forge_observations observation
cross join lateral (
  select public.skill_forge_observation_projection_envelope(observation.id) as envelope
  offset 0
) projection;

-- CREATE OR REPLACE keeps the view's ACL; repeat the intended boundary so this newest definition is
-- reviewable on its own and safe on a drifted catalog.
revoke all on public.skill_forge_observation_window_projections from public, anon, authenticated;

grant select on public.skill_forge_observation_window_projections to service_role;
