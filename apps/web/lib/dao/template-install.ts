import {
  SECRET_NAME_RE,
  resolveAgentTemplate,
  setWorkspaceSecretOnStore,
  sha256,
  type AgentSurface
} from "@serai/core";
import type { AuthorizedWebActor } from "../actor-auth";
import { loadRuntimeStore } from "../runtime-store";
import type { ResolvedWebScope } from "../scope-resolver";
import {
  publishedAgentTemplateVersion,
  templateCredentialPrompts,
  TemplateNotFoundError
} from "./templates";

type TemplateInstallStore = Awaited<ReturnType<typeof loadRuntimeStore>>;

const MAX_CREDENTIAL_VALUE_BYTES = 16 * 1024;

export class TemplateInstallRequestError extends Error {
  constructor(
    readonly status: 400 | 403 | 409 | 422,
    message: string
  ) {
    super(message);
    this.name = "TemplateInstallRequestError";
  }
}

export type SafeTemplateInstallResult = {
  template: {
    slug: string;
    templateVersion: string;
    versionNumber: number;
  };
  installId: string;
  status: "installed" | "pending_activation" | "failed" | "uninstalled";
  alreadyInstalled: boolean;
  receiptId?: string;
  stepReceiptIds: string[];
  vaultedSlots: string[];
  orphans: Array<{ kind: string; ref: string }>;
  failedStep?: { kind: string; ref: string };
};

export function assertTemplateInstallOwner(auth: AuthorizedWebActor): string {
  if (auth.viewer.role !== "owner" || !auth.ownedSeatId) {
    throw new TemplateInstallRequestError(403, "Template installation requires an owned owner seat.");
  }
  return auth.ownedSeatId;
}

function secretSegment(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "SLOT";
}

export function templateCredentialSecretName(input: {
  workspaceId: string;
  projectId?: string;
  templateSlug: string;
  templateVersion: string;
  slot: string;
}): string {
  const digest = sha256({
    workspaceId: input.workspaceId,
    projectId: input.projectId ?? null,
    templateSlug: input.templateSlug,
    templateVersion: input.templateVersion,
    slot: input.slot
  }).slice(0, 12).toUpperCase();
  const stem = ["TEMPLATE", input.templateSlug, input.slot].map(secretSegment).join("_");
  const name = `${stem.slice(0, 115)}_${digest}`;
  if (!SECRET_NAME_RE.test(name)) {
    throw new Error("Generated template credential name violates the workspace secret contract.");
  }
  return name;
}

function credentialValues(value: unknown, expectedSlots: string[]): Record<string, string> {
  const normalized = value ?? {};
  if (!normalized || typeof normalized !== "object" || Array.isArray(normalized)) {
    throw new TemplateInstallRequestError(400, "credentials must be an object keyed by template credential slot.");
  }
  const entries = Object.entries(normalized as Record<string, unknown>);
  const expected = new Set(expectedSlots);
  const missing = expectedSlots.filter((slot) => !Object.prototype.hasOwnProperty.call(normalized, slot));
  const extra = entries.map(([slot]) => slot).filter((slot) => !expected.has(slot));
  if (missing.length > 0) {
    throw new TemplateInstallRequestError(400, `Missing credential slot${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}.`);
  }
  if (extra.length > 0) {
    throw new TemplateInstallRequestError(400, `Unexpected credential slot${extra.length > 1 ? "s" : ""}: ${extra.join(", ")}.`);
  }
  const credentials: Record<string, string> = {};
  for (const [slot, raw] of entries) {
    if (typeof raw !== "string" || raw.trim().length === 0) {
      throw new TemplateInstallRequestError(400, `Credential slot '${slot}' must be a non-empty string.`);
    }
    if (Buffer.byteLength(raw, "utf8") > MAX_CREDENTIAL_VALUE_BYTES) {
      throw new TemplateInstallRequestError(400, `Credential slot '${slot}' exceeds 16 KiB.`);
    }
    credentials[slot] = raw;
  }
  return credentials;
}

export async function installPublishedTemplateWithCredentials(
  store: TemplateInstallStore,
  input: {
    scope: Pick<ResolvedWebScope, "workspaceId" | "projectId">;
    actorId: string;
    slug: string;
    credentials?: unknown;
    surface?: AgentSurface;
  }
): Promise<SafeTemplateInstallResult> {
  const dataset = store.snapshot();
  const template = resolveAgentTemplate(dataset, { ...input.scope, slug: input.slug });
  if (!template || template.status !== "published") throw new TemplateNotFoundError();
  const version = publishedAgentTemplateVersion(dataset, template);
  if (!version) throw new TemplateNotFoundError();

  const prompts = templateCredentialPrompts(version.manifest);
  const values = credentialValues(input.credentials, prompts.map((prompt) => prompt.slot));
  const refs = Object.fromEntries(prompts.map((prompt) => {
    const name = templateCredentialSecretName({
      ...input.scope,
      templateSlug: template.slug,
      templateVersion: version.manifest.templateVersion,
      slot: prompt.slot
    });
    return [prompt.slot, `vault://workspace-secret/${name}`];
  }));
  const surface = input.surface ?? "web";

  // Plan with references before custody changes. A blocked graph cannot leave
  // encrypted payloads or secret receipts behind.
  const plan = store.planAgentTemplateInstall({
    ...input.scope,
    actorId: input.actorId,
    surface,
    templateId: template.id,
    versionId: version.id,
    credentials: refs
  });
  if (plan.status === "blocked") {
    throw new TemplateInstallRequestError(409, `Template install is blocked by ${plan.blockedRefs.join(", ")}.`);
  }
  if (plan.status !== "ready") {
    throw new TemplateInstallRequestError(409, "Template credentials are not ready for activation.");
  }

  for (const prompt of prompts) {
    const name = refs[prompt.slot]!.slice("vault://workspace-secret/".length);
    setWorkspaceSecretOnStore(store, {
      ...input.scope,
      actorId: input.actorId,
      name,
      value: values[prompt.slot]!
    });
  }

  const installInput = {
    ...input.scope,
    actorId: input.actorId,
    surface,
    templateId: template.id,
    versionId: version.id,
    credentials: refs
  };
  const result = store.installAgentTemplateAtomic
    ? await store.installAgentTemplateAtomic(installInput)
    : store.installAgentTemplate(installInput);
  if (result.install.status === "installing") {
    throw new TemplateInstallRequestError(409, "Template installation is already in progress.");
  }
  return {
    template: {
      slug: template.slug,
      templateVersion: version.manifest.templateVersion,
      versionNumber: version.versionNumber
    },
    installId: result.install.id,
    status: result.install.status,
    alreadyInstalled: result.alreadyInstalled,
    ...(result.receipt ? { receiptId: result.receipt.id } : {}),
    stepReceiptIds: result.stepReceiptIds,
    vaultedSlots: prompts.map((prompt) => prompt.slot),
    orphans: result.orphans,
    ...(result.failedStep ? { failedStep: { kind: result.failedStep.kind, ref: result.failedStep.ref } } : {})
  };
}
