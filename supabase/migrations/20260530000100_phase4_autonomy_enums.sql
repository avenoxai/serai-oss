-- Phase 4 (Safe Proactive Autonomy) enum values.
-- P4.R1 trigger ingress materializes a 'triggered-run' workflow task and emits a
-- TriggerFired run event; P4.R6 dead-man liveness emits a RunLivenessEscalated run
-- event plus an agent_liveness_escalated war-room event. These values were added to the
-- TypeScript source of truth (types.ts RunEventKind/WorkflowTaskKind/WarRoomEventType +
-- the parallel run-events.ts/war-room.ts runtime arrays) but not to the Postgres enums,
-- so a live SupabaseHubStore flush would reject them with
-- "invalid input value for enum ...". Follows the add-value idiom from
-- 20260525000900 and 20260529000600. The schema-contract test enforces run_event_type
-- coverage offline (the env-gated Supabase suite would not catch it in CI).
alter type run_event_type add value if not exists 'TriggerFired';
alter type run_event_type add value if not exists 'RunLivenessEscalated';
alter type war_room_event_type add value if not exists 'agent_liveness_escalated';
alter type workflow_task_kind add value if not exists 'triggered-run';
