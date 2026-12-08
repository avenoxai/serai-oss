-- migration: r17
-- parent: root
-- branch: orbit
-- Genesis revision for the orbit schema. Already stamped applied (see applied.log).
-- Creates the orbit_nodes base table with the legacy 'zone' column.

CREATE TABLE orbit_nodes (
  id INTEGER PRIMARY KEY,
  zone TEXT NOT NULL
);

-- op: create_table orbit_nodes
-- op: add_column orbit_nodes.id
-- op: add_column orbit_nodes.zone
-- seed: 6 rows, each with a non-null zone value (north/south/core).
