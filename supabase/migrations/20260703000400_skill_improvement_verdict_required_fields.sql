-- ctx-audit-v1 P4c follow-up (F-DB-VERDICT-CHECK-ALLOWS-MISSING-FIELDS-001).
--
-- 20260703000200 shipped `skill_improvements_verdict_shape` with bare nullable predicates:
--
--   and jsonb_typeof(verdict->'reason') = 'string'
--   and jsonb_typeof(verdict->'decidedAt') = 'string'
--
-- When a required KEY IS ABSENT (e.g. `{"kind":"keep"}`), `verdict->'reason'` is SQL NULL,
-- `jsonb_typeof(NULL)` is SQL NULL, and `NULL = 'string'` evaluates to UNKNOWN. A Postgres
-- CHECK constraint accepts a row unless the predicate is explicitly FALSE — it treats
-- UNKNOWN (NULL) as a pass. So a verdict object missing `reason` and/or `decidedAt` (and
-- likewise a verdict missing `kind`, whose `verdict->>'kind' in (...)` is also UNKNOWN)
-- slipped past the guard, even though the app-layer type + Supabase mapper require all
-- three fields. That silent gap let a malformed verdict persist and read back as null.
--
-- Re-tighten the shape so every required predicate coalesces to FALSE on a missing field:
-- the object branch now REJECTS (not accepts) any verdict that omits kind, reason, or
-- decidedAt. Null verdicts are still admitted (verdict recording stays optional). Forward-
-- only, idempotent (drop-if-exists + add), single-lane per docs/DB_PLAN.md.

alter table public.skill_improvements
  drop constraint if exists skill_improvements_verdict_shape;

alter table public.skill_improvements
  add constraint skill_improvements_verdict_shape check (
    verdict is null
    or (
      jsonb_typeof(verdict) = 'object'
      and coalesce(verdict->>'kind' in ('keep', 'split', 'deprecate', 'merge'), false)
      and coalesce(jsonb_typeof(verdict->'reason') = 'string', false)
      and coalesce(jsonb_typeof(verdict->'decidedAt') = 'string', false)
    )
  );
