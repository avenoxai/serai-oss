-- Soften the sessions FK on the two skill-event audit tables (skills spine, 2026-07-11).
--
-- skill_outcome_events.session_id and skill_attribution_events.session_id referenced
-- sessions(id), but harness session ids never get a sessions row: the two writers
-- (persistSkillOutcomeEvent / persistSkillAttributionEvent) bypass resolveSessionId,
-- so every closeout carrying a real-UUID harness session id failed the insert with
-- <table>_session_id_fkey while non-UUID ids were nulled by the writer guard. Net
-- prod state: outcome/attribution rows 100% session_id NULL — the join identity the
-- runId/sessionId threading (91482d60) depends on was structurally impossible.
--
-- Both tables are append-only audit/trend history (docs/DB_PLAN.md): a dangling
-- session_id is acceptable there, so keep the uuid columns and their indexes and
-- drop only the constraints. Every OTHER sessions FK routes through the
-- resolveSessionId materializer and is untouched.
alter table public.skill_outcome_events drop constraint if exists skill_outcome_events_session_id_fkey;
alter table public.skill_attribution_events drop constraint if exists skill_attribution_events_session_id_fkey;
