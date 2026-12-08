import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { requireExportedPath } from "./helpers/public-export-absent.js";

import { auditRouteForPolicyDecision } from "../src/policy.js";
import {
  DATA_LIFECYCLE_POLICY_HASH,
  DATA_LIFECYCLE_POLICY_VERSION,
  evidenceGuarantees,
  getLifecycleRelationPolicy,
  lifecycleClasses,
  lifecycleDurableRelations,
  lifecycleMutationKinds,
  lifecycleMutationGuards,
  lifecycleMutationContracts,
  lifecycleTrustedEvidenceCapability,
  normalizeLifecycleRpcSignature,
  resolveLifecycleMutationContract,
  serializeDataLifecyclePolicy,
  type LifecycleMutationContract,
  type ResolveLifecycleMutationInput
} from "../src/data-lifecycle/policy.js";

function resolve(
  contract: LifecycleMutationContract,
  overrides: Partial<ResolveLifecycleMutationInput> = {}
) {
  const directDmlOwner = contract.directDmlOwner ?? contract.rpcSignature;
  return resolveLifecycleMutationContract({
    rpcSignature: directDmlOwner,
    directDmlOwner,
    operation: contract.operation,
    mutation: contract.mutation,
    targetRelation: contract.targetRelation,
    selector: contract.selector,
    providedGuards: contract.requiredGuards,
    evidenceCapability: contract.requiredEvidenceGuarantee
      ? {
          guarantee: contract.requiredEvidenceGuarantee,
          mechanicallyProven: true,
          schemaCoverageHash: "a".repeat(64),
          restoreVerificationHash: "b".repeat(64)
        }
      : undefined,
    ...overrides
  });
}

describe("canonical data lifecycle policy", () => {
  it("binds versioned policy bytes to a deterministic SHA-256", () => {
    expect(DATA_LIFECYCLE_POLICY_VERSION).toBe("data-lifecycle.v2");
    // W-36-17 adds retrieval_maintenance_state to the durable relation inventory. Like DB02,
    // this changes policy content without changing the v2 format, class rules or mutation
    // contracts. The runtime derives this hash; SQL does not mirror a policy hash/version.
    // Existing plan identities must fail closed and be regenerated with the new relation.
    // Previous value: 0bf2cb01079ffd8449dd93ebfefbeffbd679286a47b0e3e909c7a4c73cb65066
    expect(DATA_LIFECYCLE_POLICY_HASH)
      .toBe("fe9493c4c3324cb7c79e6e5f27901451262dbaa6931cec66eb3b2cae53f07232");
    expect(createHash("sha256").update(serializeDataLifecyclePolicy(), "utf8").digest("hex"))
      .toBe(DATA_LIFECYCLE_POLICY_HASH);
    expect(serializeDataLifecyclePolicy()).toBe(serializeDataLifecyclePolicy());
    expect(JSON.parse(serializeDataLifecyclePolicy())).toMatchObject({
      mutationKinds: ["delete", "truncate"],
      trustedEvidenceCapability: {
        available: false,
        dependency: "M8",
        dependencyTitle: "Exact receipt segments and header/payload split",
        dependencySource: "docs/adr-0021-m8-exact-receipt-evidence.md",
        reason: "trusted-evidence-capability-unavailable"
      }
    });
  });

  it("freezes exported canonical collections so policy bytes cannot drift after hashing", () => {
    const serialized = serializeDataLifecyclePolicy();
    for (const collection of [
      lifecycleClasses,
      evidenceGuarantees,
      lifecycleDurableRelations,
      lifecycleMutationKinds,
      lifecycleMutationGuards,
      lifecycleMutationContracts
    ]) {
      expect(Object.isFrozen(collection)).toBe(true);
    }
    for (const mutationContract of lifecycleMutationContracts) {
      expect(Object.isFrozen(mutationContract)).toBe(true);
      expect(Object.isFrozen(mutationContract.transitiveEntrypoints)).toBe(true);
      expect(Object.isFrozen(mutationContract.protectedCascadeEffects)).toBe(true);
      for (const effect of mutationContract.protectedCascadeEffects) {
        expect(Object.isFrozen(effect)).toBe(true);
      }
    }
    expect(Object.isFrozen(lifecycleTrustedEvidenceCapability)).toBe(true);
    expect(() => (lifecycleClasses as unknown as string[]).push("mutable-policy"))
      .toThrow(TypeError);
    expect(serializeDataLifecyclePolicy()).toBe(serialized);
    expect(createHash("sha256").update(serialized, "utf8").digest("hex"))
      .toBe(DATA_LIFECYCLE_POLICY_HASH);
  });

  it("normalizes equivalent RPC signatures before contract lookup", () => {
    expect(normalizeLifecycleRpcSignature(
      '"public"."apply_frozen_policy_retention"(p_before timestamp with time zone, p_observed_through timestamptz, p_hash text)'
    )).toBe("public.apply_frozen_policy_retention(timestamptz,timestamptz,text)");
    expect(normalizeLifecycleRpcSignature("purge_expired_hub_events(p_days integer default 90)"))
      .toBe("public.purge_expired_hub_events(integer)");
  });

  it("reserves guarantee labels without assigning one to legacy retrieval receipts", () => {
    expect(evidenceGuarantees).toEqual([
      "exact",
      "safe-projection",
      "search-header",
      "derived"
    ]);
    expect(getLifecycleRelationPolicy("retrieval_receipts")).toEqual({
      relation: "retrieval_receipts",
      lifecycleClass: "immutable-evidence",
      genericDeletion: "forbidden"
    });
    expect(lifecycleMutationContracts.some((contract) =>
      contract.targetRelation === "retrieval_receipts"
    )).toBe(false);
  });

  it("resolves the M8 evidence dependency to a checked-in ADR, not an opaque label", (context) => {
    // `dependency: "M8"` used to be the whole forward reference, and its only definition lived
    // in a gitignored reports/ file — unresolvable from a clean checkout. The label stays
    // (it is load-bearing); what changed is that it now carries a title and a path.
    expect(lifecycleTrustedEvidenceCapability.dependency).toBe("M8");
    expect(lifecycleTrustedEvidenceCapability.dependencyTitle)
      .toBe("Exact receipt segments and header/payload split");

    // The dependency travels with the serialized policy, so a future reader of a persisted
    // plan artifact can resolve it without the source tree's help beyond this path.
    const serialized = JSON.parse(serializeDataLifecyclePolicy()) as {
      trustedEvidenceCapability: Record<string, unknown>;
    };
    expect(serialized.trustedEvidenceCapability).toMatchObject({
      dependency: "M8",
      dependencySource: "docs/adr-0021-m8-exact-receipt-evidence.md"
    });

    // The ADR is a private doc: everything above runs in every tree, the on-disk and git-tracked
    // checks below keep their full force wherever the file exists.
    requireExportedPath(context, lifecycleTrustedEvidenceCapability.dependencySource);

    // Presence on disk is NOT the invariant. `adrs/` is gitignored (.gitignore:75) with zero
    // tracked files, so an `existsSync` against a path there passes on the author's laptop and
    // fails in CI, a fresh clone, and for any external reviewer — which is precisely the
    // "unresolvable forward reference" defect this change closes. Assert GIT-TRACKED.
    const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
    const source = join(repoRoot, lifecycleTrustedEvidenceCapability.dependencySource);
    expect(existsSync(source), `${lifecycleTrustedEvidenceCapability.dependencySource} must exist`)
      .toBe(true);
    const tracked = spawnSync(
      "git",
      ["ls-files", "--error-unmatch", lifecycleTrustedEvidenceCapability.dependencySource],
      { cwd: repoRoot, encoding: "utf8" }
    );
    expect(
      tracked.status,
      `${lifecycleTrustedEvidenceCapability.dependencySource} must be git-tracked, not merely ` +
      "present on disk — an ignored path resolves for the author and for nobody else"
    ).toBe(0);
    // Guard the guard: the same probe must reject a path that exists but is ignored, so a
    // future git that always exits 0 cannot turn this into a no-op.
    expect(spawnSync("git", ["ls-files", "--error-unmatch", "packages/core/dist"], {
      cwd: repoRoot,
      encoding: "utf8"
    }).status).not.toBe(0);
    // Non-vacuity: the file has to actually be about M8, not just occupy the path.
    expect(readFileSync(source, "utf8")).toContain("M8");
  });

  it("carries no mutation contract that can remove war-room rows, at any status", () => {
    // Operator ruling 2026-08-24. This is stricter than "no ACTIVE contract": a
    // `legacy-disabled` contract still asserts that some effective function CAN delete these
    // rows, and `janitor-worm-guard` holds declared == observed, so a lingering legacy entry
    // would mean live SQL still deletes them. Before the DBG-9 split there were exactly two
    // such contracts (`frozen-live-projection-expiry:war_room_events`,
    // `legacy-live-projection-expiry:war_room_events`) and this assertion failed.
    expect(lifecycleMutationContracts.filter((contract) =>
      contract.targetRelation === "war_room_events"
    )).toEqual([]);

    // The two survivors of the split still exist and still target hook_events, so the
    // assertion above cannot pass by the whole family having been deleted.
    expect(lifecycleMutationContracts
      .filter((contract) => contract.operation === "purge-live-projections")
      .map((contract) => `${contract.id}|${contract.status}|${contract.targetRelation}`)
      .sort()
    ).toEqual([
      "frozen-live-projection-expiry:hook_events|active|hook_events"
    ]);

    expect(lifecycleMutationContracts.some((contract) =>
      contract.rpcSignature === "public.purge_expired_hub_events(integer)"
    )).toBe(false);

    // war_room_events remains a durable relation with a canonical class; it was retained,
    // not dropped from the policy.
    expect(getLifecycleRelationPolicy("war_room_events")).toBeDefined();
  });

  it("models pure-allow events as a 90-day projection and keeps other decisions in receipts", () => {
    expect(getLifecycleRelationPolicy("policy_decision_events")).toEqual({
      relation: "policy_decision_events",
      lifecycleClass: "live-projection",
      genericDeletion: "allowed"
    });
    expect(auditRouteForPolicyDecision({
      decision: "allow",
      now: new Date("2026-05-20T00:00:00.000Z")
    })).toMatchObject({
      route: "policy_decision_event",
      expiresAt: "2026-08-18T00:00:00.000Z"
    });
    for (const decision of ["block", "needs_approval"] as const) {
      expect(auditRouteForPolicyDecision({ decision }).route).toBe("receipt");
    }
  });

  it("keeps generic deletion separate from exact guarded subset operations", () => {
    expect(getLifecycleRelationPolicy("workspaces")?.genericDeletion).toBe("forbidden");
    const activeWorkspaceContracts = lifecycleMutationContracts.filter((contract) =>
      contract.targetRelation === "workspaces" && contract.status === "active"
    );
    expect(activeWorkspaceContracts.map((contract) => contract.rpcSignature).sort()).toEqual([
      "public.apply_frozen_agent_enrollment_retention(timestamptz,timestamptz,text)",
      "public.claim_agent(text,uuid,uuid,uuid)",
      "public.claim_agent_with_invitation_as_invitee(text,text,uuid,text,timestamptz)",
      "public.revoke_agent_enrollment_by_token(text)",
      "public.revoke_pending_agent_enrollment(uuid,uuid)"
    ]);
    expect(activeWorkspaceContracts.every((contract) =>
      contract.selector.includes("provisional-enrollment-workspace")
    )).toBe(true);
    const workspaceContract = lifecycleMutationContracts.find((contract) =>
      contract.id === "frozen-agent-enrollment-expiry:workspaces"
    )!;
    expect(resolve(workspaceContract)).toMatchObject({ allowed: true, contract: workspaceContract });
    expect(resolve(workspaceContract, { selector: "whole-table" })).toMatchObject({
      allowed: false,
      reason: "selector-mismatch"
    });
    expect(resolve(workspaceContract, {
      providedGuards: workspaceContract.requiredGuards.filter((guard) =>
        guard !== "provisional-workspace-reference"
      )
    })).toMatchObject({
      allowed: false,
      reason: "missing-required-guards",
      missingGuards: ["provisional-workspace-reference"]
    });
  });

  it("binds each contract to one direct DML owner and only declared transitive entrypoints", () => {
    const claimContract = lifecycleMutationContracts.find((contract) =>
      contract.id === "claim-agent-provisional-workspace"
    )!;
    expect(claimContract.directDmlOwner).toBe(
      "public.claim_agent(text,uuid,uuid,uuid)"
    );
    expect(claimContract.transitiveEntrypoints).toEqual([
      "public.claim_agent_with_invitation(text,text,uuid,text,timestamptz)"
    ]);
    expect(resolve(claimContract, {
      rpcSignature:
        '"public"."claim_agent_with_invitation"(p_claim text, p_invite text, p_user uuid, p_email text, p_now timestamp with time zone)'
    })).toMatchObject({ allowed: true, contract: claimContract });
    expect(resolve(claimContract, {
      rpcSignature: "public.unknown_claim_wrapper(text)",
      directDmlOwner: claimContract.directDmlOwner
    })).toMatchObject({
      allowed: false,
      reason: "unknown-transitive-entrypoint"
    });
    expect(resolve(claimContract, {
      directDmlOwner: "public.unknown_direct_owner()"
    })).toMatchObject({
      allowed: false,
      reason: "unknown-direct-dml-owner"
    });
  });

  it("records protected workspace cascades without turning them into direct mutation authority", () => {
    const workspaceContracts = lifecycleMutationContracts.filter((contract) =>
      contract.targetRelation === "workspaces"
    );
    expect(workspaceContracts).toHaveLength(6);
    for (const mutationContract of workspaceContracts) {
      expect(mutationContract.protectedCascadeEffects).toEqual([
        {
          sourceRelation: "workspaces",
          targetRelation: "retrieval_receipts",
          mutation: "delete",
          handling: mutationContract.operation === "claim-provisional-enrollment"
            ? "rehome-required-before-delete"
            : "observed-provisional-discard",
          authorizesDirectMutation: false
        },
        {
          sourceRelation: "workspaces",
          targetRelation: "tool_call_receipts",
          mutation: "delete",
          handling: mutationContract.operation === "claim-provisional-enrollment"
            ? "rehome-required-before-delete"
            : "observed-provisional-discard",
          authorizesDirectMutation: false
        }
      ]);
      for (const effect of mutationContract.protectedCascadeEffects) {
        expect(resolve(mutationContract, {
          targetRelation: effect.targetRelation
        })).toMatchObject({
          allowed: false,
          reason: "unknown-contract"
        });
      }
    }
    expect(lifecycleMutationContracts.some((contract) =>
      contract.targetRelation === "retrieval_receipts"
    )).toBe(false);
  });

  it("requires mechanically exact evidence for conditional tool-receipt retirement", () => {
    expect(getLifecycleRelationPolicy("tool_call_receipts")?.genericDeletion).toBe("forbidden");
    const receiptContract = lifecycleMutationContracts.find((contract) =>
      contract.id === "conditional-exact-tool-receipt-retirement"
    )!;
    expect(receiptContract).toMatchObject({
      status: "conditional",
      requiredEvidenceGuarantee: "exact"
    });
    expect(resolve(receiptContract, { evidenceCapability: undefined })).toMatchObject({
      allowed: false,
      reason: "evidence-capability-required"
    });
    expect(resolve(receiptContract, {
      evidenceCapability: {
        guarantee: "safe-projection",
        mechanicallyProven: true,
        schemaCoverageHash: "a".repeat(64),
        restoreVerificationHash: "b".repeat(64)
      }
    })).toMatchObject({
      allowed: false,
      reason: "evidence-guarantee-mismatch"
    });
    expect(resolve(receiptContract, {
      evidenceCapability: {
        guarantee: "exact",
        mechanicallyProven: false,
        schemaCoverageHash: "exact-is-only-a-label",
        restoreVerificationHash: "not-a-mechanical-proof"
      }
    })).toMatchObject({
      allowed: false,
      reason: "evidence-capability-unproven"
    });
    expect(resolve(receiptContract)).toMatchObject({
      allowed: false,
      reason: "trusted-evidence-capability-unavailable"
    });
  });

  it("distinguishes mutation kinds and fails closed on mismatched or unknown kinds", () => {
    const activeContract = lifecycleMutationContracts.find((contract) =>
      contract.id === "frozen-policy-expiry"
    )!;
    expect(resolve(activeContract, { mutation: "truncate" })).toMatchObject({
      allowed: false,
      reason: "mutation-kind-mismatch"
    });
    expect(resolve(activeContract, {
      mutation: "merge" as ResolveLifecycleMutationInput["mutation"]
    })).toMatchObject({
      allowed: false,
      reason: "unknown-mutation-kind"
    });
  });

  it("fails closed for legacy, unknown operation, target, selector, and guard inputs", () => {
    const activeContract = lifecycleMutationContracts.find((contract) =>
      contract.id === "frozen-policy-expiry"
    )!;
    const legacyContract = lifecycleMutationContracts.find((contract) =>
      contract.id === "legacy-policy-expiry"
    )!;
    expect(resolve(legacyContract)).toMatchObject({ allowed: false, reason: "legacy-disabled" });
    expect(resolve(activeContract, { operation: "unknown-operation" })).toEqual({
      allowed: false,
      reason: "unknown-contract"
    });
    expect(resolve(activeContract, { targetRelation: "retrieval_receipts" })).toEqual({
      allowed: false,
      reason: "unknown-contract"
    });
    expect(resolve(activeContract, { selector: "unknown-selector" })).toMatchObject({
      allowed: false,
      reason: "selector-mismatch"
    });
    expect(resolve(activeContract, {
      providedGuards: [...activeContract.requiredGuards, "misspelled-guard"]
    })).toMatchObject({
      allowed: false,
      reason: "unknown-guards",
      unknownGuards: ["misspelled-guard"]
    });
    expect(resolve(activeContract, { providedGuards: ["misspelled-guard"] })).toMatchObject({
      allowed: false,
      reason: "unknown-guards"
    });
  });

  it("has one unique exact key for every declared mutation contract", () => {
    const keys = lifecycleMutationContracts.map((contract) => [
      contract.directDmlOwner,
      contract.operation,
      contract.mutation,
      contract.targetRelation,
      contract.selector,
      [...contract.requiredGuards].sort().join(",")
    ].join("|"));
    expect(new Set(keys).size).toBe(keys.length);
  });
});
