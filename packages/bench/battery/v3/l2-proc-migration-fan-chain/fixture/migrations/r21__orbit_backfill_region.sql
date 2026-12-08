-- migration: r21
-- parent: r19
-- branch: orbit
-- PENDING step 2: backfill region from the legacy zone column. This REQUIRES
-- r19's region column to already exist, so r19 must be stamped before r21.
-- After this runs every orbit_nodes row has a non-null region, which is the
-- precondition for the NOT NULL constraint in the final orbit revision.

UPDATE orbit_nodes SET region = zone WHERE region IS NULL;

-- op: backfill orbit_nodes.region FROM orbit_nodes.zone
-- requires: column orbit_nodes.region (from r19)
