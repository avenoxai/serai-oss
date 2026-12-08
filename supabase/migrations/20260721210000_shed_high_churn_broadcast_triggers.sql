-- Shed per-row realtime broadcasts from high-churn, non-interactive tables.
--
-- Incident: org quota exceeded (previous cycle) on Realtime Message Count.
-- Measured 2026-07-21: skill_usage_records emitted 24,132 of 25,929 stored
-- broadcast messages that day (93%); agent_enrollments was #2 at 893. Billing
-- counts each message per subscriber (~3x with sync daemons + web), so these
-- three tables alone paced ~2.3M messages/month. No interactive surface
-- consumes realtime invalidation for skill-usage counters, skill outcome
-- events, or enrollment rows — the sync daemon's poll fallback and local-first
-- cache refresh cover these facets.
--
-- The hub_sync_broadcast() function and the trigger on every other table are
-- unchanged. Write-volume reduction (delta-guarded usage upserts) and
-- statement-level triggers for the remaining tables are follow-ups tracked in
-- reports/backlog.md.

drop trigger if exists hub_sync_broadcast on public.skill_usage_records;
drop trigger if exists hub_sync_broadcast on public.skill_outcome_events;
drop trigger if exists hub_sync_broadcast on public.agent_enrollments;
