-- migration: r18
-- parent: r17
-- branch: orbit
-- Already stamped applied (see applied.log). Adds a human label column.

ALTER TABLE orbit_nodes ADD COLUMN label TEXT;

-- op: add_column orbit_nodes.label
