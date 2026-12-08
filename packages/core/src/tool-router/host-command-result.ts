import type { HubErrorCode } from "../error-envelope.js";
import type { HostCommandExecutionResultV0, NormalizedHostCommandDescriptorV0 } from "../host-commands.js";

export type ClassifiedHostCommandResult = HostCommandExecutionResultV0 & {
  code?: HubErrorCode;
  retryable?: boolean;
  doNotRetrySameRoute?: boolean;
};

export function hostCommandSucceeded(result: HostCommandExecutionResultV0): boolean {
  return result.exitCode === 0 && !result.signal && !result.error && !result.truncated;
}

/**
 * Classify the host's sanitized execution evidence, never provider-authored retry advice.
 * A nonzero process exit says nothing about whether a write committed. Only the resolver's
 * canonical read-only descriptor, or a fixed pre-spawn runtime refusal, proves replay safe.
 */
export function classifyHostCommandResult(
  descriptor: NormalizedHostCommandDescriptorV0,
  result: HostCommandExecutionResultV0
): ClassifiedHostCommandResult {
  // Copy the execution schema explicitly: adapter-supplied extra code/retry fields are not authority.
  const output: HostCommandExecutionResultV0 = {
    durationMs: result.durationMs,
    ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
    ...(result.signal === undefined ? {} : { signal: result.signal }),
    ...(result.stdout === undefined ? {} : { stdout: result.stdout }),
    ...(result.stderr === undefined ? {} : { stderr: result.stderr }),
    ...(result.error === undefined ? {} : { error: result.error }),
    ...(result.truncated === undefined ? {} : { truncated: result.truncated })
  };
  if (hostCommandSucceeded(output)) return output;

  const preSpawnCode: HubErrorCode | undefined = output.exitCode === undefined && !output.signal && !output.stdout && !output.stderr
    ? output.error === "credential_unavailable" ? "CREDENTIAL_UNRESOLVED"
      : output.error === "secret_in_argv" ? "INVALID_TOOL_INPUT"
      : ["spawn_failed", "execution_scope_drift", "host_command_runtime_unavailable"].includes(output.error ?? "")
        ? "HOST_RUNTIME_UNAVAILABLE"
        : undefined
    : undefined;
  if (preSpawnCode) return { ...output, code: preSpawnCode, retryable: false, doNotRetrySameRoute: true };

  // The compiled cost-snapshot resolver predates the readOnly inspection annotation; its
  // pinned statement manifest and read risk carry the same read-only contract.
  const readOnly = descriptor.riskLevel === "read" &&
    (descriptor.inspection.readOnly === true || descriptor.resolverId === "db-cost-snapshot-v1");
  if (!readOnly) return { ...output, code: "DURABLE_WRITE_UNCONFIRMED", retryable: false, doNotRetrySameRoute: true };

  // Process stderr is diagnostic evidence, not a retry instruction. Match only transient
  // transport failures; an arbitrary nonzero exit (including schema/auth errors) stays terminal.
  const diagnostic = `${output.error ?? ""}\n${output.stderr ?? ""}`;
  const timedOut = output.error === "timed_out" || /deadline exceeded|timed? ?out|timeout/i.test(diagnostic);
  const unavailable = /ECONNRESET|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|connection reset|temporary failure in name resolution/i.test(diagnostic);
  const cancelled = output.error === "cancelled";
  const ambiguousRead = output.error === "host_command_execution_ambiguous";
  const code: HubErrorCode = timedOut ? "DEADLINE_EXCEEDED"
    : unavailable ? "UPSTREAM_PROVIDER_UNAVAILABLE"
      : cancelled ? "REQUEST_CANCELLED" : "CONNECTOR_CALL_FAILED";
  const retryable = timedOut || unavailable || cancelled || ambiguousRead;
  return { ...output, code, retryable, doNotRetrySameRoute: !retryable };
}
