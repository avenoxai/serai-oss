-- Tool-catalog recovery must find an attempt that aged beyond bounded receipt hydration.
-- Keep both pre-CAS planHash and post-CAS postPlanHash lookups tenant-scoped, ordered, and
-- index-backed without indexing unrelated receipt metadata.

create index if not exists tool_call_receipts_catalog_recovery_plan_hash_idx
  on public.tool_call_receipts(
    workspace_id,
    project_id,
    actor_id,
    (metadata ->> 'planHash'),
    started_at desc,
    id asc
  )
  where tool_name = 'hub.reconcile_tool_catalog'
    and status = 'planned'
    and (metadata ->> 'operation') = 'tool_catalog_reconcile'
    and (metadata ->> 'phase') = 'attempt';

create index if not exists tool_call_receipts_catalog_recovery_post_plan_hash_idx
  on public.tool_call_receipts(
    workspace_id,
    project_id,
    actor_id,
    (metadata ->> 'postPlanHash'),
    started_at desc,
    id asc
  )
  where tool_name = 'hub.reconcile_tool_catalog'
    and status = 'planned'
    and (metadata ->> 'operation') = 'tool_catalog_reconcile'
    and (metadata ->> 'phase') = 'attempt';
