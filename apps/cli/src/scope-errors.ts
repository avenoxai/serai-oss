// Dogfood F2: stale scope references (a .serai/config.json binding pointing at a
// wiped or provisional workspace) used to surface as deep store errors with no
// recovery path ("Workspace not found for SupabaseHubStore: <uuid>"). These
// helpers recognize that failure shape and attach the actionable remedy so the
// operator is told how to self-heal instead of staring at a bare UUID.
import { staleBindingProblem, type CliProblem } from "./cli-problem.js";

const SCOPE_NOT_FOUND = /^(Workspace|Project) not found for SupabaseHubStore: /;

export function scopeLookupMismatch(error: unknown): { source: "scope-lookup"; field: "workspace" | "project"; observed: string } | undefined {
  const message = error instanceof Error ? error.message : String(error);
  const match = /^(Workspace|Project) not found for SupabaseHubStore: ([^\s.]+)/.exec(message);
  if (!match) return undefined;
  return { source: "scope-lookup", field: match[1] === "Workspace" ? "workspace" : "project", observed: match[2]! };
}

export function dispatchScopeLookupProblem(error: unknown, preDispatchValidated = false): CliProblem {
  const mismatch = scopeLookupMismatch(error);
  return {
    ...staleBindingProblem(mismatch),
    ...(mismatch ? { message: `Supabase store ${mismatch.field} lookup for ${mismatch.observed} failed${preDispatchValidated ? " after repository binding validation" : ""}.` } : {}),
    hint: preDispatchValidated
      ? "Pre-dispatch binding validation completed, but the later Supabase store lookup disagreed. Check backend hydration and scope availability before reconnecting."
      : "The Supabase store could not resolve this scope; pre-dispatch binding validation did not complete. Check the binding and backend scope, then run 'hub connect' if the binding is stale."
  };
}

export function isScopeNotFoundError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return SCOPE_NOT_FOUND.test(message);
}

export function staleScopeHint(bindingPath?: string): string {
  const source = bindingPath ? `the repo binding at ${bindingPath}` : "the repo/home binding (.serai/config.json)";
  return `The scope likely comes from ${source} pointing at a workspace that no longer exists on the hub (wiped, or a provisional enrollment workspace that was re-homed on claim). Run "hub connect" to re-enroll this machine, or "hub init" to rewrite the binding.`;
}

export function withStaleScopeHint(error: unknown, bindingPath?: string): Error {
  if (!isScopeNotFoundError(error)) return error instanceof Error ? error : new Error(String(error));
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`${message}. ${staleScopeHint(bindingPath)}`);
}
