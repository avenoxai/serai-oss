import type { CapabilityCard } from "../types.js";

export const DOCUMENTS_CARD: CapabilityCard = {
  slug: "documents",
  title: "Documents",
  domains: ["documents"],
  tools: ["hub_create_document", "hub_patch_document_lines", "hub_search_documents"],
  oneLiner: "Specs, ADRs, and runbooks can live as versioned hub documents instead of drifting through chat history.",
  whenRelevant: {
    tokens: ["document", "spec", "adr", "runbook", "brief", "prd", "writeup"],
    text: "Use hub documents when project knowledge should be searchable, line-editable, versioned, and reusable across sessions."
  },
  agentDo: {
    durablePath: 'hub_load_tools("documents") → hub_create_document',
    cli: "hub document-create",
    tool: "hub_create_document",
    requiredFields: ["title", "content"],
    note: "Create or patch a scoped document so later agents can retrieve exact lines, history, and provenance."
  },
  depth: {
    skillSlug: "serai-documents",
    webPath: "/app/documents"
  },
  utilitySeconds: 90
};
