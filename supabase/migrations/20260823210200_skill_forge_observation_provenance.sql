alter table skill_forge_observations
  add column if not exists embedding_provenance jsonb,
  add column if not exists mint_input_hash text;
