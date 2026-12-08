-- migration: m_5514__noise_partition
-- parent: root
-- A third unrelated root (partitioning experiment). Separate component, not on
-- the gold line. Distractor only.
CREATE TABLE ledger_partitions (
  shard TEXT
);
