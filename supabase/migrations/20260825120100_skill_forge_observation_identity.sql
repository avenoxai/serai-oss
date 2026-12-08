-- B3 — give skill_forge_observations the identity its writer already assumes.
--
-- The writer has documented a natural identity since 20260520000300 but the schema never enforced
-- it: `isRepeatedSkillForgeObservation` (packages/core/src/skill-forge/observation-ingest.ts) calls
-- two emissions the SAME evidence row when
--
--     workspace_id, project_id, actor_id, session_id, event_name, workflow_fingerprint,
--     correction_hash
--
-- all agree AND the session id is known. `findStoredRepeatedSkillForgeObservation`
-- (packages/core/src/supabase/repositories/skills.ts) reads on exactly that tuple before every
-- insert, and its own docstring called the losing interleaving an "accepted double-insert window".
-- With no unique index behind it, that window is not a rare race — it is the steady state.
--
-- Live evidence (2026-08-25, project <supabase-project-ref>):
--   * 146,630 rows / 169 MB (66 MB heap, 87 MB TOAST, 15 MB indexes), oldest 2026-06-11.
--   * 68,524 rows carry a session id. They collapse to 4,584 distinct identities: 63,947 excess
--     rows (93.3%). Largest single identity: 5,323 rows, one distinct summary, 5,323 distinct
--     source_receipt_ids sets — i.e. the same evidence row re-inserted 5,323 times, each carrying
--     one more receipt pointer.
--   * Duplicate production is ONGOING, not historical: the store-corpus dedupe cut the rate ~10x
--     when it shipped (4,847 duplicate rows on 2026-08-10 vs 5-14/day on 2026-08-20..22) but never
--     to zero, because a read-then-insert with nothing behind it cannot close its own race.
--
-- What this migration does, in order: fold every loser's provenance into its survivor, rescue an
-- embedding the survivor lacks, repoint dependent cluster pointers, delete the losers, then make
-- the identity unenforceable-to-violate.
--
-- TIE-BREAK: newest (created_at, id) wins. That is deliberately the SAME anchor
-- `findStoredRepeatedSkillForgeObservation` picks (`order created_at desc, id desc, limit 1`), so
-- after this migration the surviving row is exactly the row the writer would have folded into. It
-- also keeps each identity's recency, so no cluster silently ages out of a created_at window.
--
-- NULLABILITY: three identity columns are nullable and Postgres does not collide NULLs in a unique
-- index, so a naive `create unique index` on the raw tuple would enforce nothing at all here —
-- correction_hash is NULL on 146,630 of 146,630 live rows. Handled per column, deliberately:
--   * correction_hash — coalesced to '' in the index. NULL means "no correction", which is a value,
--     not an unknown. Without this the index is inert.
--   * project_id      — coalesced to the nil uuid. NULL means global scope (0 live rows today, but
--     the scope check constraint permits it), which is likewise a value.
--   * session_id      — left RAW and therefore NULLS DISTINCT, on purpose. The writer refuses to
--     coalesce an unknown session ("Unknown session provenance is not evidence that two emissions
--     share a session"), so rows without one must keep landing as separate evidence. This index
--     enforces the writer's identity and nothing wider.
--     CONSEQUENCE, stated plainly: 78,106 live rows (53%) have session_id NULL and are 98.6%
--     duplicates among themselves (1,103 distinct identities, largest group 59,077 rows), still
--     produced at ~1,000/day. This index does NOT touch them. Closing that needs a product decision
--     about whether a non-uuid session id is distinct evidence plus a change to
--     `isRepeatedSkillForgeObservation`; it is not this migration's call to make silently.
--
-- CONCURRENCY: the unique index is built WITHOUT `concurrently`, because it cannot be otherwise —
-- `supabase db push` runs each migration file inside one transaction and `CREATE INDEX
-- CONCURRENTLY` is prohibited in a transaction block (no migration in this repo uses it). The build
-- therefore takes a ShareLock that blocks writes to skill_forge_observations until this transaction
-- commits. It is placed LAST so that window covers only the build itself, over the ~82,700 rows
-- that survive the delete above it (~4,600 of them index-bearing key rows plus the NULL-session
-- remainder) — expect well under a second on this table. The DELETE ahead of it takes only
-- RowExclusiveLock and blocks no other writer.
--
-- NOT DONE HERE, on purpose: `skill_forge_clusters.observation_count` / `session_count` are
-- aggregation outputs, not pointers, and are already inconsistent with their arrays (1,488 of 2,755
-- distinct cluster observation pointers were already dangling before this migration). They are
-- recomputed by aggregation; this migration repoints identity, it does not re-derive product
-- counters. Space: the delete marks ~64k rows dead but does not return the file to the OS —
-- autovacuum reclaims it as free space; a REINDEX/VACUUM FULL, if wanted, is an operator decision.

-- 1/5 Fold every loser's provenance into the surviving canonical row.
-- Mirrors mergeRepeatedSkillForgeObservation: receipt ids and signal kinds are UNIONED (never
-- dropped silently), the union is bounded by max(50, the survivor's own array length) so a large
-- durable row is never shrunk, occurrenceCount sums the folded emissions, and every eviction is
-- counted into sourceReceiptIdsDropped.
with ranked as (
  select
    o.id,
    o.created_at,
    o.source_receipt_ids,
    o.signal_kinds,
    o.metadata,
    first_value(o.id) over identity_window as canonical_id
  from public.skill_forge_observations o
  where o.session_id is not null
  window identity_window as (
    partition by
      o.workspace_id,
      o.actor_id,
      o.session_id,
      o.event_name,
      o.workflow_fingerprint,
      coalesce(o.correction_hash, ''),
      coalesce(o.project_id, '00000000-0000-0000-0000-000000000000'::uuid)
    order by o.created_at desc, o.id desc
  )
),
duplicate_group as (
  select canonical_id
  from ranked
  group by canonical_id
  having count(*) > 1
),
member as (
  select r.*
  from ranked r
  join duplicate_group g on g.canonical_id = r.canonical_id
),
cap as (
  select
    m.canonical_id,
    greatest(50, cardinality(coalesce(m.source_receipt_ids, '{}'::uuid[]))) as ceiling
  from member m
  where m.id = m.canonical_id
),
receipt_seen as (
  select m.canonical_id, u.receipt_id, max(m.created_at) as newest_at
  from member m
  cross join lateral unnest(m.source_receipt_ids) as u(receipt_id)
  group by m.canonical_id, u.receipt_id
),
receipt_rank as (
  select
    s.canonical_id,
    s.receipt_id,
    row_number() over (
      partition by s.canonical_id
      order by s.newest_at desc, s.receipt_id desc
    ) as rank_newest
  from receipt_seen s
),
receipt_union as (
  select
    r.canonical_id,
    coalesce(
      array_agg(r.receipt_id order by r.rank_newest desc) filter (where r.rank_newest <= c.ceiling),
      '{}'::uuid[]
    ) as kept,
    count(*) filter (where r.rank_newest > c.ceiling) as evicted
  from receipt_rank r
  join cap c on c.canonical_id = r.canonical_id
  group by r.canonical_id
),
kind_union as (
  select
    m.canonical_id,
    array_agg(distinct u.signal_kind) as kept
  from member m
  cross join lateral unnest(m.signal_kinds) as u(signal_kind)
  group by m.canonical_id
),
folded as (
  select
    m.canonical_id,
    count(*) - 1 as folded_rows,
    max(m.created_at) as last_seen_at,
    sum(
      case
        when jsonb_typeof(m.metadata -> 'occurrenceCount') = 'number'
             and (m.metadata ->> 'occurrenceCount') ~ '^[0-9]+(\.[0-9]+)?$'
        then greatest(1, floor((m.metadata ->> 'occurrenceCount')::numeric)::bigint)
        else 1
      end
    ) as occurrences,
    sum(
      case
        when jsonb_typeof(m.metadata -> 'sourceReceiptIdsDropped') = 'number'
             and (m.metadata ->> 'sourceReceiptIdsDropped') ~ '^[0-9]+(\.[0-9]+)?$'
        then greatest(0, floor((m.metadata ->> 'sourceReceiptIdsDropped')::numeric)::bigint)
        else 0
      end
    ) as evicted_before
  from member m
  group by m.canonical_id
)
update public.skill_forge_observations o
set
  source_receipt_ids = coalesce(ru.kept, o.source_receipt_ids),
  signal_kinds = coalesce(ku.kept, o.signal_kinds),
  metadata = o.metadata
    || jsonb_build_object(
      'occurrenceCount', f.occurrences,
      'lastSeenAt', to_char(f.last_seen_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'identityDedupe', jsonb_build_object(
        'migration', '20260825120100_skill_forge_observation_identity',
        'foldedRows', f.folded_rows
      )
    )
    || case
         when (f.evicted_before + coalesce(ru.evicted, 0)) > 0
         then jsonb_build_object('sourceReceiptIdsDropped', f.evicted_before + coalesce(ru.evicted, 0))
         else '{}'::jsonb
       end
from folded f
left join receipt_union ru on ru.canonical_id = f.canonical_id
left join kind_union ku on ku.canonical_id = f.canonical_id
where o.id = f.canonical_id;

-- 2/5 Never let the dedupe null an indexed vector. A repeat that arrived without an embedding can
-- become the newest row of its group; if that row is the survivor, adopt the newest embedding the
-- group still holds before its owner is deleted. (2 groups live today; the guard is cheap and the
-- alternative is silent vector loss.)
with ranked as (
  select
    o.id,
    first_value(o.id) over identity_window as canonical_id
  from public.skill_forge_observations o
  where o.session_id is not null
  window identity_window as (
    partition by
      o.workspace_id,
      o.actor_id,
      o.session_id,
      o.event_name,
      o.workflow_fingerprint,
      coalesce(o.correction_hash, ''),
      coalesce(o.project_id, '00000000-0000-0000-0000-000000000000'::uuid)
    order by o.created_at desc, o.id desc
  )
),
rescue as (
  select
    r.canonical_id,
    (
      select donor.embedding
      from ranked peer
      join public.skill_forge_observations donor on donor.id = peer.id
      where peer.canonical_id = r.canonical_id
        and donor.embedding is not null
      order by donor.created_at desc, donor.id desc
      limit 1
    ) as adopted
  from ranked r
  join public.skill_forge_observations survivor on survivor.id = r.id
  where r.id = r.canonical_id
    and survivor.embedding is null
)
update public.skill_forge_observations o
set embedding = rescue.adopted
from rescue
where o.id = rescue.canonical_id
  and rescue.adopted is not null;

-- 3/5 Repoint dependent cluster evidence at the survivor before the loser rows disappear.
-- skill_forge_clusters.observation_ids is a plain uuid[] with no FK, and data-lifecycle/compaction
-- only treats a cluster as covered when every pointer resolves to a live row, so leaving 856 newly
-- dangling pointers would quietly widen an already-degraded signal. The array is rebuilt distinct
-- because a cluster may already list both a loser and its survivor.
with ranked as (
  select
    o.id,
    first_value(o.id) over identity_window as canonical_id
  from public.skill_forge_observations o
  where o.session_id is not null
  window identity_window as (
    partition by
      o.workspace_id,
      o.actor_id,
      o.session_id,
      o.event_name,
      o.workflow_fingerprint,
      coalesce(o.correction_hash, ''),
      coalesce(o.project_id, '00000000-0000-0000-0000-000000000000'::uuid)
    order by o.created_at desc, o.id desc
  )
),
loser as (
  select r.id as loser_id, r.canonical_id
  from ranked r
  where r.id <> r.canonical_id
),
repointed as (
  select
    c.id as cluster_id,
    (
      select coalesce(array_agg(distinct coalesce(l.canonical_id, pointer.observation_id)), '{}'::uuid[])
      from unnest(c.observation_ids) as pointer(observation_id)
      left join loser l on l.loser_id = pointer.observation_id
    ) as remapped
  from public.skill_forge_clusters c
  where exists (
    select 1
    from unnest(c.observation_ids) as pointer(observation_id)
    join loser l on l.loser_id = pointer.observation_id
  )
)
update public.skill_forge_clusters c
set observation_ids = r.remapped
from repointed r
where c.id = r.cluster_id;

-- 4/5 Drop the losers. Everything they carried now lives on the survivor.
with ranked as (
  select
    o.id,
    first_value(o.id) over identity_window as canonical_id
  from public.skill_forge_observations o
  where o.session_id is not null
  window identity_window as (
    partition by
      o.workspace_id,
      o.actor_id,
      o.session_id,
      o.event_name,
      o.workflow_fingerprint,
      coalesce(o.correction_hash, ''),
      coalesce(o.project_id, '00000000-0000-0000-0000-000000000000'::uuid)
    order by o.created_at desc, o.id desc
  )
)
delete from public.skill_forge_observations o
using ranked r
where r.id = o.id
  and r.id <> r.canonical_id;

-- 5/5 Make the identity real.
--
-- Column ORDER is chosen so this index also serves the writer's own pre-insert lookup, which
-- filters workspace_id, actor_id, session_id, event_name, workflow_fingerprint by raw equality in
-- exactly that order (supabase/repositories/skills.ts findStoredRepeatedSkillForgeObservation).
-- The two coalesced expressions sit last, where they cost the lookup nothing; uniqueness does not
-- care about column order.
create unique index if not exists skill_forge_observations_identity_idx
  on public.skill_forge_observations (
    workspace_id,
    actor_id,
    session_id,
    event_name,
    workflow_fingerprint,
    (coalesce(correction_hash, '')),
    (coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid))
  );

comment on index public.skill_forge_observations_identity_idx is
  'One row per session-bearing forge observation identity (workspace, actor, session, event, workflow fingerprint, correction hash, project). NULL correction_hash and project_id are coalesced because absence is a value; session_id stays NULLS DISTINCT because the ingest predicate refuses to merge unknown session provenance.';
