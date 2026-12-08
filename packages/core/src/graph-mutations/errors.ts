import type { UUID } from "../types.js";

export class GraphMutationConflictError extends Error {
  constructor(
    readonly resourceId: UUID | undefined,
    readonly expectedParentVersionId: UUID | undefined,
    readonly actualHeadVersionId: UUID | undefined
  ) {
    super(
      `Stale parentVersionId for resource ${resourceId ?? "(unknown)"}: client expected ${expectedParentVersionId ?? "(none)"}, current head is ${actualHeadVersionId ?? "(none)"}.`
    );
    this.name = "GraphMutationConflictError";
  }
}

// Thrown when a mutation's payload fails validation before any write — e.g. an invalid
// Cedar policy draft in upsert_policy_rule. Batch 11 maps this to HTTP 400.
export class GraphMutationValidationError extends Error {
  constructor(
    readonly field: string,
    readonly errors: string[]
  ) {
    super(`Invalid ${field}: ${errors.join("; ")}`);
    this.name = "GraphMutationValidationError";
  }
}

// Thrown when the actor lacks the role to perform a governance-sensitive mutation
// (e.g. deciding an approval or editing a policy gate). The route maps this to HTTP 403.
export class GraphMutationAccessError extends Error {
  constructor(
    readonly mutationType: string,
    readonly role: string | undefined
  ) {
    super(`Role ${role ?? "(none)"} may not perform ${mutationType}.`);
    this.name = "GraphMutationAccessError";
  }
}
