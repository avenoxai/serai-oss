import { randomUUID } from "node:crypto";
import { actorHasElevationCapability, resolveOwnerElevation, type ResolvedOwnerElevation } from "./owner-elevation.js";
import { createReceipt, sha256 } from "./receipt.js";
import type { HubDataset, OwnerElevationCapability, Project, ToolCallReceipt, UUID } from "./types.js";

// Defense-in-depth guard for account-owner-level operations. The Cedar policy facet gates the
// TOOL call; this gate sits on the STORE operation itself, so even a caller that reaches the
// store directly (bypassing the policy layer) is hard-blocked unless a live grant covers the
// capability. Returns the resolved elevation so callers can attribute the acting tier.
export function requireOwnerElevation(
  dataset: HubDataset,
  workspaceId: UUID,
  actorId: UUID,
  capability: OwnerElevationCapability,
  now: Date = new Date()
): ResolvedOwnerElevation {
  if (!actorHasElevationCapability(dataset, workspaceId, actorId, capability, now)) {
    throw new Error(
      `Owner-level operation "${capability}" requires an active owner-elevation grant (sudo mode is disabled for this agent).`
    );
  }
  return resolveOwnerElevation(dataset, workspaceId, actorId, now);
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
}

// Minimal store surface these operations need. Every backend satisfies it.
export interface OwnerOperationStore {
  snapshot(): HubDataset;
  appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt;
  appendProject(project: Project): Project;
}

export interface CreateProjectWithElevationInput {
  workspaceId: UUID;
  actorId: UUID;
  name: string;
  slug?: string;
  now?: Date;
}

// Create a project on behalf of the workspace owner — an owner-level operation that requires a
// live grant carrying `project.create`. The new project inherits the workspace owner as ownerId;
// an agent never injects its own identity as the project owner.
export function createProjectWithElevationOnStore(
  store: OwnerOperationStore,
  input: CreateProjectWithElevationInput
): { project: Project; receipt: ToolCallReceipt } {
  const dataset = store.snapshot();
  requireOwnerElevation(dataset, input.workspaceId, input.actorId, "project.create", input.now);

  const workspace = dataset.workspaces.find((item) => item.id === input.workspaceId);
  if (!workspace) {
    throw new Error(`Creating a project requires a known workspace: ${input.workspaceId}`);
  }
  const name = input.name.trim();
  if (!name) {
    throw new Error("Creating a project requires a non-empty name.");
  }
  const slug = slugify(input.slug ?? name);
  if (!slug) {
    throw new Error("Creating a project requires a slug derivable from the name.");
  }
  const collision = dataset.projects.find((item) => item.workspaceId === input.workspaceId && item.slug === slug);
  if (collision) {
    throw new Error(`A project with slug "${slug}" already exists in this workspace.`);
  }

  const createdAt = (input.now ?? new Date()).toISOString();
  const project: Project = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    ownerId: workspace.ownerId,
    slug,
    name,
    createdAt
  };

  const receipt = store.appendReceipt(
    createReceipt({
      workspaceId: input.workspaceId,
      projectId: project.id,
      actorId: input.actorId,
      toolName: "hub_create_project",
      riskLevel: "write",
      status: "executed",
      outputHash: sha256(project),
      input: { name, slug }
    })
  );
  store.appendProject(project);
  return { project, receipt };
}

export interface RenameProjectWithElevationInput {
  workspaceId: UUID;
  actorId: UUID;
  projectId: UUID;
  name: string;
  now?: Date;
}

// Rename a project — an owner-level operation requiring `project.rename`. The id and slug are
// stable (matching the web rename path); only the display name changes.
export function renameProjectWithElevationOnStore(
  store: OwnerOperationStore,
  input: RenameProjectWithElevationInput
): { project: Project; receipt: ToolCallReceipt } {
  const dataset = store.snapshot();
  requireOwnerElevation(dataset, input.workspaceId, input.actorId, "project.rename", input.now);

  const existing = dataset.projects.find(
    (item) => item.id === input.projectId && item.workspaceId === input.workspaceId
  );
  if (!existing) {
    throw new Error(`Renaming a project requires a known project: ${input.projectId}`);
  }
  const name = input.name.trim();
  if (!name) {
    throw new Error("Renaming a project requires a non-empty name.");
  }

  const project: Project = { ...existing, name };
  const receipt = store.appendReceipt(
    createReceipt({
      workspaceId: input.workspaceId,
      projectId: project.id,
      actorId: input.actorId,
      toolName: "hub_rename_project",
      riskLevel: "write",
      status: "executed",
      outputHash: sha256(project),
      input: { projectId: input.projectId, name }
    })
  );
  store.appendProject(project);
  return { project, receipt };
}
