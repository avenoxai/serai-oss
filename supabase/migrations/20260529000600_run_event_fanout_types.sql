-- Phase 3 fleet fanout run-event types (P3.G2 / P3.G3).
-- hub_delegate_batch emits a BatchDelegationStarted event and hub_join_fanout emits a
-- FanoutJoined event (run-events.ts `runEventKinds`). Those values were added to the
-- TypeScript source of truth but never to the run_event_type enum, so a live
-- SupabaseHubStore flush of either event would fail with
-- "invalid input value for enum run_event_type". Add the two values, following the
-- add-value idiom established by 20260525000900 (DelegationStarted/DelegationResult/...).
alter type run_event_type add value if not exists 'BatchDelegationStarted';
alter type run_event_type add value if not exists 'FanoutJoined';
