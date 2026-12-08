-- documents.current_revision_id must point at a revision for the same document.

alter table public.document_revisions
  add constraint document_revisions_document_id_id_unique unique (document_id, id);

alter table public.documents
  drop constraint if exists documents_current_revision_id_fkey;

alter table public.documents
  add constraint documents_current_revision_belongs_to_document_fkey
  foreign key (id, current_revision_id)
  references public.document_revisions(document_id, id)
  on delete set null (current_revision_id)
  not valid;

alter table public.documents
  validate constraint documents_current_revision_belongs_to_document_fkey;
