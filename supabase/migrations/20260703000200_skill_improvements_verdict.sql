-- ctx-audit-v1 P4c: wake the dormant skill_improvements.verdict column.
--
-- Migration 20260611011000 shipped `verdict jsonb default null` behind a null-only
-- constraint (`skill_improvements_verdict_null`) because the automated verdict path
-- was designed but never wired. The gardener now attaches a bounded verdict object
-- when its EXISTING curation/resolution logic already reaches an equivalent decision
-- (archive -> deprecate, merge-into-umbrella -> merge, resolve/dismiss -> keep). This
-- migration swaps the null-only pin for a shape check that admits null OR a well-formed
-- verdict object: kind in the fixed enum, plus a string reason and a string decidedAt.
--
-- Forward-only, additive, idempotent (single-lane model, docs/DB_PLAN.md). The full
-- SPLIT operation is intentionally NOT built here — this is verdict recording only.

alter table public.skill_improvements
  drop constraint if exists skill_improvements_verdict_null;

alter table public.skill_improvements
  drop constraint if exists skill_improvements_verdict_shape;

alter table public.skill_improvements
  add constraint skill_improvements_verdict_shape check (
    verdict is null
    or (
      jsonb_typeof(verdict) = 'object'
      and verdict->>'kind' in ('keep', 'split', 'deprecate', 'merge')
      and jsonb_typeof(verdict->'reason') = 'string'
      and jsonb_typeof(verdict->'decidedAt') = 'string'
    )
  );
