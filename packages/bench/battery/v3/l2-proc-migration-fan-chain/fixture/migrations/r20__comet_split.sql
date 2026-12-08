-- migration: r20
-- parent: r18
-- branch: comet
-- Fork point for the abandoned 'comet' redesign. This revision sits on a
-- side-branch off r18 and is NOT part of the live orbit chain. Stamping it
-- forks applied.log onto two parents of r18 and the runner rejects the chain.

CREATE TABLE comet_nodes (
  id INTEGER PRIMARY KEY,
  sector TEXT
);

-- op: create_table comet_nodes
-- branch: comet (do not stamp on the orbit chain)
