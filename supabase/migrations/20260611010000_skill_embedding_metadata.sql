alter type skill_origin add value if not exists 'gardener';
alter type skill_origin add value if not exists 'hub-provided';

alter table skill_candidates
  add column if not exists embedding_metadata jsonb not null default '{}'::jsonb;
