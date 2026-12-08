-- migration: r22
-- parent: r20
-- branch: comet
-- Comet-line region model. Depends on the comet fork (r20), not on any orbit
-- revision. Part of the abandoned redesign; never stamp on the orbit chain.

ALTER TABLE comet_nodes ADD COLUMN region TEXT;

-- op: add_column comet_nodes.region
-- branch: comet (do not stamp on the orbit chain)
