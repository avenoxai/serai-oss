import { hashSecret } from "@serai/core";
import { deleteAgentConfig, purgeAgentConfigStaging, type AgentConfig } from "./agent-config.js";

/** One revoke attempt of `hub disconnect --purge`, as it appears in the command output. */
export interface PurgeRevokeOutcome {
  source: "disk" | "env";
  enrollmentId?: string;
  status?: string;
  error?: string;
}

export interface PurgeIdentityProblem {
  code: "enrollment_revoke_failed";
  message: string;
  hint: string;
  retryable: false;
}

export interface PurgeAgentIdentitiesResult {
  revokedEnrollments: PurgeRevokeOutcome[];
  /** The first successful revoke, else the first attempt (kept for the existing output shape). */
  revoked: PurgeRevokeOutcome | undefined;
  agentConfigRemoved: boolean;
  /** Identity files left on disk because the enrollment behind their token was not revoked. */
  keptIdentityFiles: string[];
  problem?: PurgeIdentityProblem;
}

interface CachedIdentity {
  surface?: string;
  path: string;
  config: Pick<AgentConfig, "token" | "enrollmentId"> & Pick<Partial<AgentConfig>, "localStore">;
}

/**
 * The identity half of `hub disconnect --purge`: revoke every enrollment behind the cached
 * tokens, then remove only the identity files whose enrollment is revoked.
 *
 * The identity file holds the only local copy of the durable token, and the token is the proof a
 * revoke needs. Deleting the file after a failed revoke (store unreachable, wrong store selected,
 * locked database) left an enrollment that was still live on the hub with nothing on this machine
 * able to revoke it. So a file whose revoke did not succeed stays exactly where it is, the
 * command reports which ones and why, and the caller exits non-zero; running the purge again
 * once the store answers finishes the job. Staging orphans are swept only when no on-disk
 * identity was kept, for the same reason: one of them can be the copy a retry needs.
 */
export async function purgeAgentIdentities(input: {
  home: string;
  cached: readonly CachedIdentity[];
  envToken?: string;
  resolveEnrollment: (tokenHash: string) => Promise<{ enrollmentId?: string } | null | undefined>;
  revokeEnrollment: (input: { enrollmentId: string; token: string; tokenHash: string }) => Promise<{ id: string; status: string }>;
}): Promise<PurgeAgentIdentitiesResult> {
  const envToken = input.envToken?.trim();
  const tokenSources: { source: "env" | "disk"; token: string; enrollmentId?: string }[] = [
    ...(envToken ? [{ source: "env" as const, token: envToken }] : []),
    ...input.cached.map((entry) => ({ source: "disk" as const, token: entry.config.token, enrollmentId: entry.config.enrollmentId }))
  ];
  const uniqueTokenSources = tokenSources.filter(
    (candidate, index) => tokenSources.findIndex((item) => item.token === candidate.token) === index
  );

  const revokedEnrollments: PurgeRevokeOutcome[] = [];
  const outcomeByToken = new Map<string, PurgeRevokeOutcome>();
  for (const tokenSource of uniqueTokenSources) {
    const tokenHash = hashSecret(tokenSource.token);
    let outcome: PurgeRevokeOutcome;
    try {
      const resolved = tokenSource.enrollmentId
        ? { enrollmentId: tokenSource.enrollmentId }
        : await input.resolveEnrollment(tokenHash);
      if (!resolved?.enrollmentId) {
        outcome = { source: tokenSource.source, error: "No enrollment resolved for active agent token." };
      } else {
        const result = await input.revokeEnrollment({
          enrollmentId: resolved.enrollmentId,
          token: tokenSource.token,
          tokenHash
        });
        outcome = { source: tokenSource.source, enrollmentId: result.id, status: result.status };
      }
    } catch (error) {
      outcome = {
        source: tokenSource.source,
        enrollmentId: tokenSource.enrollmentId,
        error: (error as Error).message
      };
    }
    revokedEnrollments.push(outcome);
    outcomeByToken.set(tokenSource.token, outcome);
  }

  let agentConfigRemoved = false;
  const keptIdentityFiles: string[] = [];
  for (const entry of input.cached) {
    if (outcomeByToken.get(entry.config.token)?.status === "revoked") {
      agentConfigRemoved = deleteAgentConfig(input.home, entry.surface) || agentConfigRemoved;
    } else {
      keptIdentityFiles.push(entry.path);
    }
  }
  if (keptIdentityFiles.length === 0) {
    agentConfigRemoved = purgeAgentConfigStaging(input.home).length > 0 || agentConfigRemoved;
  }

  const failed = revokedEnrollments.filter((item) => item.status !== "revoked");
  const revoked = revokedEnrollments.find((item) => item.status === "revoked") ?? revokedEnrollments[0];
  if (failed.length === 0) return { revokedEnrollments, revoked, agentConfigRemoved, keptIdentityFiles };

  const reasons = failed
    .map((item) => `${item.enrollmentId ?? `the ${item.source === "env" ? "SERAI_AGENT_TOKEN" : "cached"} token`}: ${item.error ?? `status ${item.status}`}`)
    .join("; ");
  return {
    revokedEnrollments,
    revoked,
    agentConfigRemoved,
    keptIdentityFiles,
    problem: {
      code: "enrollment_revoke_failed",
      message:
        `hub disconnect --purge did not revoke ${failed.length === 1 ? "an enrollment" : `${failed.length} enrollments`} (${reasons}). ` +
        `${PURGE_COMPLETED} ${keptIdentityFiles.length > 0
          ? `only the identity was kept. Kept ${keptIdentityFiles.length === 1 ? "the identity file" : "the identity files"} ${keptIdentityFiles.join(", ")} so the revoke can be retried.`
          : "no identity file was kept."}`,
      hint: keptIdentityFiles.length > 0
        ? `${storeInstruction(input.cached.filter((entry) => keptIdentityFiles.includes(entry.path)))} and re-run \`hub disconnect --purge\`; it needs no repo binding. ` +
          `If that enrollment no longer exists in any store, there is nothing left to revoke: delete ${keptIdentityFiles.join(" and ")} by hand.`
        : "Point the CLI at the store that issued SERAI_AGENT_TOKEN and re-run `hub disconnect --purge`, or unset the variable if that enrollment no longer exists.",
      retryable: false
    }
  };
}

/** What the caller still removes after a failed revoke; the identity is the only thing held back. */
const PURGE_COMPLETED =
  "The rest of the purge completed (repo binding, memory blocks, client MCP entries, global hooks and the harness record are removed);";

/**
 * Which store to point the retry at. The kept identity's own `localStore` record is the store
 * that issued its token, and nothing else tells the user where it is once the binding is gone.
 */
function storeInstruction(kept: readonly CachedIdentity[]): string {
  const stores = new Map<string, string>();
  for (const entry of kept) {
    const store = entry.config.localStore;
    if (!store || typeof store.path !== "string" || !store.path) continue;
    stores.set(
      `${store.mode}:${store.path}`,
      store.mode === "sqlite" ? `SERAI_STORE_MODE=sqlite SERAI_STORE_PATH=${store.path}` : `SERAI_STORE_PATH=${store.path}`
    );
  }
  return stores.size > 0
    ? `The kept identity was issued by a local store: export ${[...stores.values()].join(" or ")}`
    : "Point the CLI at the store that issued the token (SERAI_STORE_PATH / SERAI_STORE_MODE or the hosted hub)";
}
