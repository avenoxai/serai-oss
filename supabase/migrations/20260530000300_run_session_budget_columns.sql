-- Persist P4.R3 session risk budgets on durable runs. Without these columns a
-- Supabase refresh forgets the budget and spend counters that gate write,
-- external, destructive, and approval-consuming tool calls.
alter table runs add column if not exists session_budget jsonb;
alter table runs add column if not exists session_budget_spend jsonb;
