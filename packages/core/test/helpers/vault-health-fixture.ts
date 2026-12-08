// Vault rows for the `vault status --health` visibility suites (PR #214).
//
// Extends the audience-marking seed: seat A's old seat-private document becomes a note of an
// Obsidian vault source, next to one unmarked project note, and the PostgREST double serves both
// as durable rows so a refresh on the verb's own diet decides what each seat may count.
import { OLD, PRIVATE_IDS, PROJECT, SEAT_A_ACTOR, WS, type Row } from "./audience-marking-fixture.js";
import type { DocumentRecord, DocumentRevision, HubDataset } from "../../src/types.js";

export const VAULT_SOURCE_ID = "ctx_vault_health_fixture";
export const VAULT_SOURCE_ALIAS = "vault-health-fixture";
export const SHARED_VAULT_DOCUMENT_ID = "doc_vault_health_shared";
// Assembled so no other fixture or renderer can produce them by accident.
export const CANARY_TITLE = ["CANARY", "TITLE", "seat-a-acquisition"].join("-");
export const CANARY_BODY = ["CANARY", "BODY", "zebra-quartz-shortlist"].join("-");
export const CANARY_PATH = "notes/canary-path-seat-a.md";
export const CANARY_LINK = "Canary Hidden Target";
export const CANARY_SKIP_PATH = "attachments/canary-skip-path.png";
export const CANARY_SKIP_DETAIL = ["CANARY", "SKIP", "detail-free-text"].join("-");
/** Anything that identifies seat A's private note: title, body, path or link target. */
export const DOCUMENT_CANARY_PATTERN = /CANARY-TITLE|CANARY-BODY|canary-path-seat-a|Canary Hidden Target/;
/** The path and free-text detail of a skip entry; the health block carries reason codes only. */
export const SKIP_CANARY_PATTERN = /canary-skip-path|CANARY-SKIP/;

function documentRow(document: DocumentRecord): Row {
  return {
    id: document.id,
    workspace_id: document.workspaceId,
    project_id: document.projectId ?? null,
    scope: document.scope,
    context_source_id: document.contextSourceId ?? null,
    source_uri: document.sourceUri,
    path: document.path,
    title: document.title,
    mime_type: document.mimeType,
    kind: document.kind,
    status: document.status,
    current_revision_id: document.currentRevisionId,
    current_version: document.currentVersion,
    content_hash: document.contentHash,
    metadata: document.metadata ?? {},
    created_by: document.createdBy,
    updated_by: document.updatedBy,
    created_at: document.createdAt,
    updated_at: document.updatedAt,
    last_indexed_at: document.lastIndexedAt ?? null
  };
}

function revisionRow(revision: DocumentRevision): Row {
  return {
    id: revision.id,
    workspace_id: revision.workspaceId,
    project_id: revision.projectId ?? null,
    scope: revision.scope,
    document_id: revision.documentId,
    version: revision.version,
    operation: revision.operation,
    actor_id: revision.actorId,
    source_uri: revision.sourceUri,
    path: revision.path,
    title: revision.title,
    mime_type: revision.mimeType,
    kind: revision.kind,
    extraction_mode: revision.extractionMode,
    content: revision.content,
    content_hash: revision.contentHash,
    byte_length: revision.byteLength,
    metadata: revision.metadata ?? {},
    created_at: revision.createdAt
  };
}

/**
 * Turns the seed's seat-private document into a canary vault note, adds one unmarked project note
 * to the same vault, and returns the durable rows (source, documents, revisions) for the double.
 */
export function vaultHealthRows(seed: HubDataset): Record<string, Row[]> {
  const privateDocument = seed.documents.find((document) => document.id === PRIVATE_IDS.document)!;
  const privateRevision = seed.documentRevisions.find((revision) => revision.id === privateDocument.currentRevisionId)!;
  privateDocument.contextSourceId = VAULT_SOURCE_ID;
  privateDocument.title = CANARY_TITLE;
  privateDocument.path = CANARY_PATH;
  privateDocument.lastIndexedAt = OLD;
  privateRevision.title = CANARY_TITLE;
  privateRevision.path = CANARY_PATH;
  privateRevision.content = `# ${CANARY_TITLE}\n${CANARY_BODY}\n[[${CANARY_LINK}]]\n`;
  privateRevision.byteLength = privateRevision.content.length;

  const sharedDocument: DocumentRecord = {
    ...structuredClone(privateDocument),
    id: SHARED_VAULT_DOCUMENT_ID,
    sourceUri: "serai://test/vault-shared.md",
    path: "notes/shared.md",
    title: "Shared vault note",
    currentRevisionId: "doc_rev_vault_health_shared",
    contentHash: "hash_vault_health_shared"
  };
  const sharedRevision: DocumentRevision = {
    ...structuredClone(privateRevision),
    id: sharedDocument.currentRevisionId,
    documentId: sharedDocument.id,
    sourceUri: sharedDocument.sourceUri,
    path: sharedDocument.path,
    title: sharedDocument.title,
    content: "# Shared vault note\n",
    contentHash: sharedDocument.contentHash,
    byteLength: 20
  };
  seed.documents.push(sharedDocument);
  seed.documentRevisions.push(sharedRevision);

  return {
    context_sources: [{
      id: VAULT_SOURCE_ID,
      workspace_id: WS,
      project_id: PROJECT,
      scope: "project",
      source_type: "obsidian-vault",
      name: "Vault health fixture",
      root_uri: "obsidian://vault-health-fixture",
      alias: VAULT_SOURCE_ALIAS,
      launch_command: null,
      include_globs: ["**/*.md"],
      exclude_globs: [],
      index_strategy: "manual",
      enabled: true,
      // A skip entry keyed by path with a free-text detail: neither may reach the health block.
      metadata: {
        vaultSync: {
          schemaVersion: 1,
          syncMode: "folder",
          manifest: {},
          skipped: {
            [CANARY_SKIP_PATH]: { reason: "attachment", detail: CANARY_SKIP_DETAIL },
            "notes/unknown-reason.md": { reason: CANARY_SKIP_DETAIL }
          },
          lastSyncedAt: OLD
        }
      },
      last_indexed_at: null,
      created_by: SEAT_A_ACTOR,
      created_at: OLD,
      updated_at: OLD
    }],
    documents: [privateDocument, sharedDocument].map(documentRow),
    document_revisions: [privateRevision, sharedRevision].map(revisionRow)
  };
}
