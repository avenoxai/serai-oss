-- migration: r23
-- parent: r22
-- branch: comet
-- Comet-line finalize. Tail of the abandoned comet redesign. Depends on r22
-- (comet). Never stamp on the orbit chain.

ALTER TABLE comet_nodes ALTER COLUMN region SET NOT NULL;

-- op: set_not_null comet_nodes.region
-- branch: comet (do not stamp on the orbit chain)
