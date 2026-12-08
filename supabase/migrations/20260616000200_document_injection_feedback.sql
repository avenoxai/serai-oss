-- Document prompt-injection feedback counters.
--
-- These extend the P2.A5 retrieval_usage_records aggregate. Positive direct usage
-- still drives retrieval recall; these counters are consumed only by prompt-injection
-- scoring so injected-but-unused documents are deranked without hiding them from search.

alter table retrieval_usage_records add column if not exists injection_count integer not null default 0;
alter table retrieval_usage_records add column if not exists used_after_injection_count integer not null default 0;
alter table retrieval_usage_records add column if not exists unused_injection_count integer not null default 0;
alter table retrieval_usage_records add column if not exists used_without_injection_count integer not null default 0;
alter table retrieval_usage_records add column if not exists last_injected_at timestamptz;
alter table retrieval_usage_records add column if not exists last_used_after_injection_at timestamptz;
alter table retrieval_usage_records add column if not exists last_unused_injection_at timestamptz;
alter table retrieval_usage_records add column if not exists last_used_without_injection_at timestamptz;
