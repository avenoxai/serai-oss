-- migration: m_5516__pre_genesis_seed
-- parent: root
-- HISTORICAL: a pre-genesis seed revision that was rolled into m_5517__genesis.
-- Kept for archaeology. It is a second root and therefore NOT part of the live
-- single-head chain (the runner only follows the one true genesis). Distractor.
CREATE TABLE ledger_seed (
  id TEXT
);
