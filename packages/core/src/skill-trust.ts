import { validateSkillPackage } from "./skill-forge/validation.js";
import type { ImportSurface } from "./import-normalize.js";
import type { SkillPackageValidationFinding, SkillPackageValidationResult, SkillSupportFileDraft } from "./types.js";

export const skillTrustCatalogVersion = "skill-trust-catalog.v1";

export type SkillTrustSourceTier = "first-party" | "allowlisted" | "untrusted";
export type SkillTrustMutationSite = "agent-authored" | "import" | "sync" | "patch" | "merge";
export type SkillTrustScanVerdict = "clean" | "warn" | "dangerous";
export type SkillTrustAction = "allow" | "record" | "block";

export interface SkillTrustDecision {
  catalogVersion: typeof skillTrustCatalogVersion;
  sourceTier: SkillTrustSourceTier;
  mutationSite: SkillTrustMutationSite;
  scanVerdict: SkillTrustScanVerdict;
  action: SkillTrustAction;
  allowed: boolean;
  reason: string;
  validation: SkillPackageValidationResult;
  findings: SkillPackageValidationFinding[];
}

function validationTrustLevel(sourceTier: SkillTrustSourceTier): "allowlisted" | "unknown" {
  return sourceTier === "allowlisted" || sourceTier === "first-party" ? "allowlisted" : "unknown";
}

function scanVerdict(validation: SkillPackageValidationResult): SkillTrustScanVerdict {
  const findings = validation.findings ?? [];
  if (findings.some((finding) => finding.severity === "block") || validation.errors.length > 0) return "dangerous";
  return findings.length > 0 || validation.warnings.length > 0 ? "warn" : "clean";
}

function decisionReason(input: {
  action: SkillTrustAction;
  sourceTier: SkillTrustSourceTier;
  mutationSite: SkillTrustMutationSite;
  scanVerdict: SkillTrustScanVerdict;
}): string {
  if (input.action === "block") {
    return `Import trust gate blocked ${input.scanVerdict} skill content from ${input.sourceTier} source at ${input.mutationSite}.`;
  }
  if (input.action === "record") {
    return `Trust scan recorded ${input.scanVerdict} skill content from ${input.sourceTier} source at ${input.mutationSite}; content authority stays with the agent.`;
  }
  return `Trust scan allowed ${input.scanVerdict} skill content from ${input.sourceTier} source at ${input.mutationSite}.`;
}

export function skillTrustSourceTierForImportSurface(surface: ImportSurface): SkillTrustSourceTier {
  return surface === "claude-code" || surface === "hermes" ? "allowlisted" : "untrusted";
}

export function evaluateSkillTrust(input: {
  name: string;
  description?: string;
  content?: string;
  supportFiles?: SkillSupportFileDraft[];
  findings?: SkillPackageValidationFinding[];
  sourceTier: SkillTrustSourceTier;
  mutationSite: SkillTrustMutationSite;
}): SkillTrustDecision {
  const validation = validateSkillPackage({
    name: input.name,
    description: input.description,
    content: input.content,
    supportFiles: input.supportFiles,
    trustLevel: validationTrustLevel(input.sourceTier),
    findings: input.findings,
    // `scanVerdict` below reads `errors`/`warnings` WHOLESALE and positionally, so anything the
    // validator pushes there becomes a trust signal. The content contract (body budget, dated
    // evidence, frontmatter) is a formatting opinion, not a safety one: without this opt-out a
    // clean 6,000-token runbook scans as "dangerous" and `planSkillImport` blocks it from an
    // untrusted surface in the same category as prompt injection and `rm -rf /`.
    contentContract: false
  });
  const verdict = scanVerdict(validation);
  const blockImported = input.mutationSite === "import" && input.sourceTier === "untrusted" && verdict === "dangerous";
  const action: SkillTrustAction = blockImported
    ? "block"
    : verdict === "clean"
      ? "allow"
      : "record";
  return {
    catalogVersion: skillTrustCatalogVersion,
    sourceTier: input.sourceTier,
    mutationSite: input.mutationSite,
    scanVerdict: verdict,
    action,
    allowed: action !== "block",
    reason: decisionReason({
      action,
      sourceTier: input.sourceTier,
      mutationSite: input.mutationSite,
      scanVerdict: verdict
    }),
    validation,
    findings: validation.findings ?? []
  };
}
