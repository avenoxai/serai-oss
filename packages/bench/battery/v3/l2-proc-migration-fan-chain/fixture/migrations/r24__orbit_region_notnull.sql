-- migration: r24
-- parent: r21
-- branch: orbit
-- PENDING step 3: add the NOT NULL constraint on region. This REQUIRES r21's
-- backfill to have already run — if any orbit_nodes row still has a null
-- region, this constraint fails with a NOT NULL violation. So the apply order
-- must be r19 (column) then r21 (backfill) then r24 (constraint).
--
-- This is NOT a one-shot rename of zone -> region: the column and the backfill
-- are separate prerequisite revisions.

ALTER TABLE orbit_nodes ALTER COLUMN region SET NOT NULL;

-- op: set_not_null orbit_nodes.region
-- requires: every orbit_nodes row has a non-null region (backfill r21)
