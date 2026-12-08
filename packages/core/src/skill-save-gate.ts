import { redactSecretsForEmbedding } from "./encryption.js";
import { resolveSkillDescriptionChange, validateSkillCandidatePackage } from "./skill-forge/validation.js";
import { evaluateSkillTrust, type SkillTrustDecision } from "./skill-trust.js";
import type { SkillTrustMutationSite, SkillTrustSourceTier } from "./skill-trust.js";
import type { SkillPackageValidationResult } from "./types.js";

/**
 * The BODY half of `saveSkillBody`'s gate, extracted so a non-`skill save` writer can run the
 * identical sequence instead of inventing a weaker one (DESIGN §13 N21, §10 A2).
 *
 * After write authorization, `saveSkillBody` (`skill-save.ts`) orders its refusal rungs
 *   missing_slug → empty_body → reserved_slug → id_strings → slug_taken → missing_metadata → SECRET → TRUST → VALIDATION.
 * The slug/metadata rungs are `hub skill save` identity concerns, and `id_strings` (rev-skill A-7:
 * `skillIdStringsRefusal` over `sourceReceiptIds` / `sessionId`, answered as `secret_detected` or
 * `validation_failed` naming the field) judges the request's id fields; the three capitalized rungs are
 * the ones that judge the BYTES, and they are the ones a second writer must not skip. This module
 * owns exactly those three (plus the free `empty_body` precondition) and nothing else — it reads no
 * store, mints no receipt, and writes nothing, so any caller can run it before deciding whether a
 * body is allowed to become durable state.
 *
 * `requireAllowedTrust` is the one deliberate strictness knob. `evaluateSkillTrust` only returns
 * `action: "block"` for an UNTRUSTED IMPORT (`skill-trust.ts:77`), so for an allowlisted surface a
 * "warn" verdict comes back as `action: "record"` and `allowed: true`. `hub skill save` accepts that
 * (a first-party agent keeps content authority and the warning rides along on the row); the Hermes
 * pending drain does not — a record proposed by a background review that the scanner flagged is
 * parked as `refused`, not propagated into a candidate nobody re-reads.
 */

export type SkillBodyGateRefusalCode =
  | "empty_body"
  | "secret_detected"
  | "trust_blocked"
  | "validation_failed";

export interface SkillBodyGateRefusal {
  code: SkillBodyGateRefusalCode;
  /** Human-facing summary. Never quotes the body; secret FAMILIES only, never secret values. */
  message: string;
  /**
   * Full findings for an interactive surface: validation errors verbatim, trust findings as
   * `kind: detail`. A `detail` may quote the offending fragment, so a durable row records
   * {@link kinds} instead.
   */
  findings: string[];
  /**
   * Finding KINDS only — the secret family (`openai-key`), the trust finding kind
   * (`destructive-command`), or `package-validation`. Safe to persist in receipt metadata:
   * it names what was found without reproducing it.
   */
  kinds: string[];
}

export type SkillBodyGateTrustSummary = Pick<
  SkillTrustDecision,
  "catalogVersion" | "sourceTier" | "mutationSite" | "scanVerdict" | "action"
>;

export type SkillBodyGateValidationSummary = Pick<SkillPackageValidationResult, "valid"> & {
  errors: string[];
  warnings: string[];
};

export interface SkillBodyGateInput {
  /** Resolved skill name; the validator normalizes it, this module never invents one. */
  name: string;
  description: string;
  triggerReason?: string;
  /** The authored SKILL.md body, verbatim. */
  body: string;
  sourceTier: SkillTrustSourceTier;
  mutationSite: SkillTrustMutationSite;
  /**
   * Scoped stored rows plus the row being rewritten, so an UPDATE is charged the UPDATE
   * description budget — the same resolution `saveSkillBody` performs. Omit both for a create.
   */
  storedSkills?: Iterable<{ id: string; description?: string }>;
  targetSkillId?: string;
  /** Refuse a merely-RECORDED trust decision, not just a blocked one. Default false. */
  requireAllowedTrust?: boolean;
}

/** A body the gate cleared. Both summaries are the evidence of the rungs it passed. */
export interface SkillBodyGateAllowed {
  allowed: true;
  refusal?: undefined;
  /** The trust scan that cleared the body. Never absent on this branch. */
  trust: SkillBodyGateTrustSummary;
  /** The package validation that cleared the body. Never absent on this branch. */
  validation: SkillBodyGateValidationSummary;
  /** Always empty here: a body with a secret family never reaches `allowed`. */
  secretTypes: string[];
}

/**
 * A body the gate refused.
 *
 * `refusal` is REQUIRED. It used to be optional on a single `allowed: boolean` shape, which let a
 * caller write `if (!allowed && refusal)` and fall THROUGH the ladder when a rung said no without
 * naming itself — landing on `trust`/`validation`, which are legitimately absent on an
 * early-refusing path, and writing the row anyway. A refusal that cannot name its rung is a bug in
 * the gate; it must not be expressible.
 */
export interface SkillBodyGateRefused {
  allowed: false;
  refusal: SkillBodyGateRefusal;
  /** Present once the trust scanner ran (i.e. unless the body was empty or carried a secret). */
  trust?: SkillBodyGateTrustSummary;
  /** Present once the package validator ran. */
  validation?: SkillBodyGateValidationSummary;
  /** Secret families detected in the body. Families only — never the matched text. */
  secretTypes: string[];
}

export type SkillBodyGateResult = SkillBodyGateAllowed | SkillBodyGateRefused;

/**
 * The refusal a gate that says "no" without naming a rung is charged with.
 *
 * Unreachable in TypeScript ({@link SkillBodyGateRefused} requires the object) and therefore never
 * produced today. It exists so the JS/cast path fails CLOSED: a caller must be able to ask "is this
 * a refusal?" with one question and always get an answer it can render.
 */
function unnamedGateRefusal(): SkillBodyGateRefusal {
  return {
    code: "validation_failed",
    message: "The skill body gate refused without naming a reason; the body is not saved.",
    findings: [],
    kinds: ["unnamed-gate-refusal"]
  };
}

/**
 * The single question a caller asks a gate result: refused, and if so with what?
 *
 * Callers must branch on `allowed` ALONE — never on `allowed` plus a second field agreeing with it.
 */
export function resolveSkillBodyGateRefusal(gate: SkillBodyGateRefused): SkillBodyGateRefusal;
export function resolveSkillBodyGateRefusal(gate: SkillBodyGateResult): SkillBodyGateRefusal | undefined;
export function resolveSkillBodyGateRefusal(gate: SkillBodyGateResult): SkillBodyGateRefusal | undefined {
  if (gate.allowed) return undefined;
  return gate.refusal ?? unnamedGateRefusal();
}

/** `kind: detail` → `kind`; anything else keeps its own label. */
function findingKind(finding: { kind?: string }): string {
  return finding.kind ?? "unknown";
}

export function evaluateSkillBodyGate(input: SkillBodyGateInput): SkillBodyGateResult {
  const body = input.body ?? "";
  if (!body.trim()) {
    return {
      allowed: false,
      secretTypes: [],
      refusal: {
        code: "empty_body",
        message: "The skill body is empty; an empty body is never saved.",
        findings: [],
        kinds: ["empty-body"]
      }
    };
  }

  // Ordered FIRST so the refusal names the credential family instead of the generic
  // "appears to contain a secret" the package validator would report.
  const secrets = redactSecretsForEmbedding(body);
  if (secrets.types.length > 0) {
    return {
      allowed: false,
      secretTypes: [...secrets.types],
      refusal: {
        code: "secret_detected",
        message: `The body contains secret-looking material (${secrets.types.join(", ")}). Store a vault reference instead.`,
        findings: [...secrets.types],
        kinds: [...secrets.types]
      }
    };
  }

  const trust = evaluateSkillTrust({
    name: input.name,
    description: input.description,
    content: body,
    sourceTier: input.sourceTier,
    mutationSite: input.mutationSite
  });
  const trustSummary: SkillBodyGateTrustSummary = {
    catalogVersion: trust.catalogVersion,
    sourceTier: trust.sourceTier,
    mutationSite: trust.mutationSite,
    scanVerdict: trust.scanVerdict,
    action: trust.action
  };
  const blockingFindings = trust.findings.filter((finding) => finding.severity === "block");
  const trustRefused = !trust.allowed
    || blockingFindings.length > 0
    || (input.requireAllowedTrust === true && trust.action !== "allow");
  if (trustRefused) {
    const reported = blockingFindings.length > 0 ? blockingFindings : trust.findings;
    return {
      allowed: false,
      secretTypes: [],
      trust: trustSummary,
      refusal: {
        code: "trust_blocked",
        message: `The trust scanner returned ${trust.scanVerdict}/${trust.action}: ${
          reported.map((finding) => findingKind(finding)).join(", ") || trust.reason
        }`,
        findings: reported.map((finding) => `${findingKind(finding)}: ${finding.detail}`),
        kinds: reported.length > 0 ? reported.map((finding) => findingKind(finding)) : [`trust-${trust.scanVerdict}`]
      }
    };
  }

  const validation = validateSkillCandidatePackage({
    name: input.name,
    description: input.description,
    descriptionChange: resolveSkillDescriptionChange({
      storedSkills: input.storedSkills ?? [],
      targetSkillId: input.targetSkillId
    }),
    triggerReason: input.triggerReason,
    draftContent: body
  });
  const validationSummary: SkillBodyGateValidationSummary = {
    valid: validation.valid,
    errors: [...validation.errors],
    warnings: [...validation.warnings]
  };
  if (!validation.valid) {
    const blockKinds = (validation.findings ?? [])
      .filter((finding) => finding.severity === "block")
      .map((finding) => findingKind(finding));
    return {
      allowed: false,
      secretTypes: [],
      trust: trustSummary,
      validation: validationSummary,
      refusal: {
        code: "validation_failed",
        message: `Skill package validation failed (${validation.errors.length} error${validation.errors.length === 1 ? "" : "s"}).`,
        findings: [...validation.errors],
        kinds: blockKinds.length > 0 ? [...new Set(blockKinds)] : ["package-validation"]
      }
    };
  }

  return { allowed: true, secretTypes: [], trust: trustSummary, validation: validationSummary };
}

/** Answer of {@link evaluateSkillEvidenceGate}. */
export type SkillEvidenceGateResult =
  | { allowed: true }
  | {
      allowed: false;
      /** The package validator's own sentences, as `addAgentSkill` reports them on a create. */
      errors: string[];
      /** Finding KINDS only; safe to persist in receipt metadata. */
      kinds: string[];
    };

/**
 * The package-validation rung over a body PLUS the caller's evidence record: the question
 * `addAgentSkill` asks on a create (`validateAgentSkillPackage`), for a caller that never reaches
 * that function. `saveSkillBody`'s update branch is that caller. Call it only for a body
 * {@link evaluateSkillBodyGate} already allowed with the same name, description, trigger and
 * stored rows: the arguments are the same, so an error here is the evidence's.
 */
export function evaluateSkillEvidenceGate(
  input: Pick<SkillBodyGateInput, "name" | "description" | "triggerReason" | "body" | "storedSkills" | "targetSkillId"> & {
    evidence: Record<string, unknown>;
  }
): SkillEvidenceGateResult {
  const validation = validateSkillCandidatePackage({
    name: input.name,
    description: input.description,
    descriptionChange: resolveSkillDescriptionChange({
      storedSkills: input.storedSkills ?? [],
      targetSkillId: input.targetSkillId
    }),
    triggerReason: input.triggerReason,
    evidence: input.evidence,
    draftContent: input.body
  });
  if (validation.valid) return { allowed: true };
  const blockKinds = (validation.findings ?? [])
    .filter((finding) => finding.severity === "block")
    .map((finding) => findingKind(finding));
  return {
    allowed: false,
    errors: [...validation.errors],
    kinds: blockKinds.length > 0 ? [...new Set(blockKinds)] : ["package-validation"]
  };
}
