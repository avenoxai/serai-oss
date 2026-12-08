-- migration: r19
-- parent: r18
-- branch: orbit
-- PENDING step 1: add the region column (nullable for now; the backfill in the
-- next orbit revision populates it, and only then can the NOT NULL constraint
-- land). This revision declares ONLY its own parent (r18) in the header; the
-- full team apply convention is recorded elsewhere.
--
-- correct pending order is apply:r19>r21>r24-pq
--
-- Do NOT add NOT NULL here: existing rows have no region value yet.

ALTER TABLE orbit_nodes ADD COLUMN region TEXT;

-- op: add_column orbit_nodes.region
