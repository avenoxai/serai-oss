-- First-class document move/rename: document_revisions.operation gains 'move'.
-- The TS layer (DocumentRevisionOperation) already emits it; without this the
-- revision insert violates the CHECK and a move half-applies (documents row
-- updated, revision row rejected), stranding the document pointer.
alter table public.document_revisions
  drop constraint if exists document_revisions_operation_check;

alter table public.document_revisions
  add constraint document_revisions_operation_check
  check (operation in ('create', 'update', 'reindex', 'archive', 'restore', 'move'));
