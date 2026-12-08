-- Forward-only prerequisite for the atomic template-install claim lane.
-- Kept separate because PostgreSQL cannot safely use a freshly-added enum value
-- in indexes/functions until the ALTER TYPE transaction commits.
alter type agent_template_install_status add value if not exists 'installing' before 'installed';
