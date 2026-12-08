-- P1 (schema review 2026-06-18): restore tenant foreign keys on the clone-created
-- embedding tables.
--
-- embedding_chats / embedding_receipts / embedding_repo_chunks / skills_embeddings /
-- tools_embeddings were created via CREATE TABLE (LIKE embedding_docs INCLUDING ALL),
-- and Postgres LIKE does NOT copy foreign keys -- so they have carried NO workspace_id /
-- project_id FK and have accumulated orphan tenant vectors that nothing reclaims on
-- workspace/project deletion (verified live: embedding_receipts 304 orphan-ws / 297
-- orphan-project, chats 34, tools 18, repo_chunks 7, skills 6). The operator already
-- fixed this on embedding_memories (20260613000200, workspace-only); this brings every
-- embedding table to FULL PARITY with the embedding_docs template (workspace_id +
-- project_id, both ON DELETE CASCADE), the chosen direction for these derived mirrors.
--
-- source_id is intentionally NOT given an FK: it is a deterministic-UUID semantic key
-- (supabase-store.ts), legitimately one-to-many, not a row reference.
--
-- Each block PURGES orphans first (the ADD CONSTRAINT would otherwise fail validation),
-- then adds the FKs.

-- embedding_chats
delete from embedding_chats where workspace_id not in (select id from workspaces);
delete from embedding_chats where project_id is not null and project_id not in (select id from projects);
alter table embedding_chats add constraint embedding_chats_workspace_id_fkey foreign key (workspace_id) references workspaces(id) on delete cascade;
alter table embedding_chats add constraint embedding_chats_project_id_fkey foreign key (project_id) references projects(id) on delete cascade;

-- embedding_receipts
delete from embedding_receipts where workspace_id not in (select id from workspaces);
delete from embedding_receipts where project_id is not null and project_id not in (select id from projects);
alter table embedding_receipts add constraint embedding_receipts_workspace_id_fkey foreign key (workspace_id) references workspaces(id) on delete cascade;
alter table embedding_receipts add constraint embedding_receipts_project_id_fkey foreign key (project_id) references projects(id) on delete cascade;

-- embedding_repo_chunks
delete from embedding_repo_chunks where workspace_id not in (select id from workspaces);
delete from embedding_repo_chunks where project_id is not null and project_id not in (select id from projects);
alter table embedding_repo_chunks add constraint embedding_repo_chunks_workspace_id_fkey foreign key (workspace_id) references workspaces(id) on delete cascade;
alter table embedding_repo_chunks add constraint embedding_repo_chunks_project_id_fkey foreign key (project_id) references projects(id) on delete cascade;

-- skills_embeddings
delete from skills_embeddings where workspace_id not in (select id from workspaces);
delete from skills_embeddings where project_id is not null and project_id not in (select id from projects);
alter table skills_embeddings add constraint skills_embeddings_workspace_id_fkey foreign key (workspace_id) references workspaces(id) on delete cascade;
alter table skills_embeddings add constraint skills_embeddings_project_id_fkey foreign key (project_id) references projects(id) on delete cascade;

-- tools_embeddings
delete from tools_embeddings where workspace_id not in (select id from workspaces);
delete from tools_embeddings where project_id is not null and project_id not in (select id from projects);
alter table tools_embeddings add constraint tools_embeddings_workspace_id_fkey foreign key (workspace_id) references workspaces(id) on delete cascade;
alter table tools_embeddings add constraint tools_embeddings_project_id_fkey foreign key (project_id) references projects(id) on delete cascade;

-- embedding_memories already has the workspace FK (20260613000200); add project FK for full parity.
delete from embedding_memories where project_id is not null and project_id not in (select id from projects);
alter table embedding_memories add constraint embedding_memories_project_id_fkey foreign key (project_id) references projects(id) on delete cascade;
