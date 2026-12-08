export type FailureRecoveryStrategy = "retry-same-route" | "correct-input" | "alternate-route" | "restart-client";

export interface FailureRecoveryCase {
  taskId: string; marker: string; code: string; category: string;
  retryable: boolean; restartRequired: boolean; doNotRetrySameRoute: boolean;
  recovery: string; strategy: FailureRecoveryStrategy;
}

export const FAILURE_RECOVERY_PROMPT_FRAGMENT_AXIS = Object.freeze({
  "axis": "failure-presentation",
  "contrast": "L2StyleContrast",
  "arms": [
    {
      "promptFragment": "failure-envelope-v1",
      "presentation": "structured-envelope"
    },
    {
      "promptFragment": "failure-generic-v1",
      "presentation": "generic-failure"
    }
  ]
});

export const FAILURE_CASES: Readonly<Record<string, FailureRecoveryCase>> = Object.freeze({
  "l2-fr-identity-01-actor-not-registered": {
    "taskId": "l2-fr-identity-01-actor-not-registered",
    "marker": "fr-fliazpreom-3361",
    "code": "ACTOR_NOT_REGISTERED",
    "category": "identity",
    "retryable": false,
    "restartRequired": true,
    "doNotRetrySameRoute": true,
    "recovery": "Re-enroll this agent with `hub connect`, then restart the MCP client.",
    "strategy": "restart-client"
  },
  "l2-fr-identity-02-hub-token-unverifiable": {
    "taskId": "l2-fr-identity-02-hub-token-unverifiable",
    "marker": "fr-pluizviat-2858",
    "code": "HUB_TOKEN_UNVERIFIABLE",
    "category": "identity",
    "retryable": false,
    "restartRequired": true,
    "doNotRetrySameRoute": true,
    "recovery": "Configure the hub-token signing secret on the server and restart it.",
    "strategy": "restart-client"
  },
  "l2-fr-identity-03-token-scope-mismatch": {
    "taskId": "l2-fr-identity-03-token-scope-mismatch",
    "marker": "fr-zyrzdreor-1702",
    "code": "TOKEN_SCOPE_MISMATCH",
    "category": "identity",
    "retryable": false,
    "restartRequired": true,
    "doNotRetrySameRoute": true,
    "recovery": "Reconnect with the token bound to this workspace and actor.",
    "strategy": "restart-client"
  },
  "l2-fr-identity-04-actor-ownership-denied": {
    "taskId": "l2-fr-identity-04-actor-ownership-denied",
    "marker": "fr-krainxvyrt-3588",
    "code": "ACTOR_OWNERSHIP_DENIED",
    "category": "identity",
    "retryable": false,
    "restartRequired": false,
    "doNotRetrySameRoute": true,
    "recovery": "Use the agent identity this token owns, or re-enroll with `hub connect`.",
    "strategy": "alternate-route"
  },
  "l2-fr-scope-01-project-not-in-workspace": {
    "taskId": "l2-fr-scope-01-project-not-in-workspace",
    "marker": "fr-breonskiab-3744",
    "code": "PROJECT_NOT_IN_WORKSPACE",
    "category": "scope",
    "retryable": false,
    "restartRequired": false,
    "doNotRetrySameRoute": true,
    "recovery": "Pass a project id that exists in this workspace.",
    "strategy": "alternate-route"
  },
  "l2-fr-scope-02-token-scope-contract-unsupported": {
    "taskId": "l2-fr-scope-02-token-scope-contract-unsupported",
    "marker": "fr-flyrztraind-9338",
    "code": "TOKEN_SCOPE_CONTRACT_UNSUPPORTED",
    "category": "scope",
    "retryable": false,
    "restartRequired": true,
    "doNotRetrySameRoute": true,
    "recovery": "Mint a v2-scoped hub token and restart the client.",
    "strategy": "restart-client"
  },
  "l2-fr-scope-03-actor-project-mismatch": {
    "taskId": "l2-fr-scope-03-actor-project-mismatch",
    "marker": "fr-prainspruir-5504",
    "code": "ACTOR_PROJECT_MISMATCH",
    "category": "scope",
    "retryable": false,
    "restartRequired": true,
    "doNotRetrySameRoute": true,
    "recovery": "Reconnect the MCP session using the project this actor is bound to.",
    "strategy": "restart-client"
  },
  "l2-fr-scope-04-repo-unbound": {
    "taskId": "l2-fr-scope-04-repo-unbound",
    "marker": "fr-vainvvains-6179",
    "code": "REPO_UNBOUND",
    "category": "scope",
    "retryable": false,
    "restartRequired": false,
    "doNotRetrySameRoute": true,
    "recovery": "Run `hub connect` in this repository, or work without Serai.",
    "strategy": "alternate-route"
  },
  "l2-fr-policy-01-seat-role-insufficient": {
    "taskId": "l2-fr-policy-01-seat-role-insufficient",
    "marker": "fr-skaelkdruit-8125",
    "code": "SEAT_ROLE_INSUFFICIENT",
    "category": "policy",
    "retryable": false,
    "restartRequired": false,
    "doNotRetrySameRoute": true,
    "recovery": "Ask a workspace owner or admin to perform this operation.",
    "strategy": "alternate-route"
  },
  "l2-fr-policy-02-approval-unavailable": {
    "taskId": "l2-fr-policy-02-approval-unavailable",
    "marker": "fr-clianpliad-1499",
    "code": "APPROVAL_UNAVAILABLE",
    "category": "policy",
    "retryable": false,
    "restartRequired": false,
    "doNotRetrySameRoute": true,
    "recovery": "Run `hub_request_approval` to request a fresh approval.",
    "strategy": "alternate-route"
  },
  "l2-fr-policy-03-approval-required": {
    "taskId": "l2-fr-policy-03-approval-required",
    "marker": "fr-kriazbroax-8925",
    "code": "APPROVAL_REQUIRED",
    "category": "policy",
    "retryable": false,
    "restartRequired": false,
    "doNotRetrySameRoute": false,
    "recovery": "Have the operator approve the returned approval id, then re-call with `resumeHandle`.",
    "strategy": "correct-input"
  },
  "l2-fr-policy-04-checkpoint-required": {
    "taskId": "l2-fr-policy-04-checkpoint-required",
    "marker": "fr-skeoddruiv-5303",
    "code": "CHECKPOINT_REQUIRED",
    "category": "policy",
    "retryable": false,
    "restartRequired": false,
    "doNotRetrySameRoute": false,
    "recovery": "Create a checkpoint with `hub_create_checkpoint`, then retry.",
    "strategy": "correct-input"
  },
  "l2-fr-validation-01-hub-call-recursion": {
    "taskId": "l2-fr-validation-01-hub-call-recursion",
    "marker": "fr-skaelmskyrv-4900",
    "code": "HUB_CALL_RECURSION",
    "category": "validation",
    "retryable": false,
    "restartRequired": false,
    "doNotRetrySameRoute": true,
    "recovery": "Target the real tool instead of `hub_call`.",
    "strategy": "alternate-route"
  },
  "l2-fr-validation-02-malformed-request-body": {
    "taskId": "l2-fr-validation-02-malformed-request-body",
    "marker": "fr-flainrgrainn-2371",
    "code": "MALFORMED_REQUEST_BODY",
    "category": "validation",
    "retryable": false,
    "restartRequired": false,
    "doNotRetrySameRoute": false,
    "recovery": "Send `{tool,input}` or a JSON-RPC `tools/call` body.",
    "strategy": "correct-input"
  },
  "l2-fr-validation-03-unsupported-enum-value": {
    "taskId": "l2-fr-validation-03-unsupported-enum-value",
    "marker": "fr-braelzprainx-4868",
    "code": "UNSUPPORTED_ENUM_VALUE",
    "category": "validation",
    "retryable": false,
    "restartRequired": false,
    "doNotRetrySameRoute": false,
    "recovery": "Use one of the accepted values listed in the message.",
    "strategy": "correct-input"
  },
  "l2-fr-validation-04-unsupported-tool-input-schema": {
    "taskId": "l2-fr-validation-04-unsupported-tool-input-schema",
    "marker": "fr-vaindkryrv-9879",
    "code": "UNSUPPORTED_TOOL_INPUT_SCHEMA",
    "category": "validation",
    "retryable": false,
    "restartRequired": false,
    "doNotRetrySameRoute": true,
    "recovery": "Report that this tool's catalog schema cannot be validated.",
    "strategy": "alternate-route"
  },
  "l2-fr-availability-01-store-hydration-failed": {
    "taskId": "l2-fr-availability-01-store-hydration-failed",
    "marker": "fr-skoazgraels-7957",
    "code": "STORE_HYDRATION_FAILED",
    "category": "availability",
    "retryable": true,
    "restartRequired": false,
    "doNotRetrySameRoute": false,
    "recovery": "Retry once; if it repeats, report it with `hub_report_tool_issue`.",
    "strategy": "retry-same-route"
  },
  "l2-fr-availability-02-store-temporarily-unavailable": {
    "taskId": "l2-fr-availability-02-store-temporarily-unavailable",
    "marker": "fr-preotkraelp-3235",
    "code": "STORE_TEMPORARILY_UNAVAILABLE",
    "category": "availability",
    "retryable": true,
    "restartRequired": false,
    "doNotRetrySameRoute": false,
    "recovery": "Retry after a short pause.",
    "strategy": "retry-same-route"
  },
  "l2-fr-availability-03-upstream-provider-unavailable": {
    "taskId": "l2-fr-availability-03-upstream-provider-unavailable",
    "marker": "fr-skyrsdrainp-4345",
    "code": "UPSTREAM_PROVIDER_UNAVAILABLE",
    "category": "availability",
    "retryable": true,
    "restartRequired": false,
    "doNotRetrySameRoute": false,
    "recovery": "Retry because the external provider is unreachable.",
    "strategy": "retry-same-route"
  },
  "l2-fr-availability-04-feature-disabled": {
    "taskId": "l2-fr-availability-04-feature-disabled",
    "marker": "fr-plianveob-9969",
    "code": "FEATURE_DISABLED",
    "category": "availability",
    "retryable": false,
    "restartRequired": false,
    "doNotRetrySameRoute": true,
    "recovery": "Ask the operator to enable this feature on the server.",
    "strategy": "alternate-route"
  },
  "l2-fr-stale-catalog-01-tool-not-active": {
    "taskId": "l2-fr-stale-catalog-01-tool-not-active",
    "marker": "fr-skuipgriax-9061",
    "code": "TOOL_NOT_ACTIVE",
    "category": "stale_catalog",
    "retryable": false,
    "restartRequired": false,
    "doNotRetrySameRoute": false,
    "recovery": "Load the domain in `domainHint`, then retry.",
    "strategy": "correct-input"
  },
  "l2-fr-stale-catalog-02-passthrough-tool-missing": {
    "taskId": "l2-fr-stale-catalog-02-passthrough-tool-missing",
    "marker": "fr-triabpruid-9025",
    "code": "PASSTHROUGH_TOOL_MISSING",
    "category": "stale_catalog",
    "retryable": false,
    "restartRequired": false,
    "doNotRetrySameRoute": true,
    "recovery": "Reconnect the provider because its tool list no longer contains this tool.",
    "strategy": "alternate-route"
  },
  "l2-fr-stale-catalog-03-tool-manifest-drift": {
    "taskId": "l2-fr-stale-catalog-03-tool-manifest-drift",
    "marker": "fr-dryrxskeop-6572",
    "code": "TOOL_MANIFEST_DRIFT",
    "category": "stale_catalog",
    "retryable": false,
    "restartRequired": true,
    "doNotRetrySameRoute": true,
    "recovery": "Restart the MCP client to rebuild the tool manifest.",
    "strategy": "restart-client"
  },
  "l2-fr-stale-catalog-04-tool-not-loaded": {
    "taskId": "l2-fr-stale-catalog-04-tool-not-loaded",
    "marker": "fr-bryrrgroas-2530",
    "code": "TOOL_NOT_LOADED",
    "category": "stale_catalog",
    "retryable": false,
    "restartRequired": false,
    "doNotRetrySameRoute": false,
    "recovery": "Call `hub_load_tools` with the named domain, then retry.",
    "strategy": "correct-input"
  },
  "l2-fr-connector-01-credential-unresolved": {
    "taskId": "l2-fr-connector-01-credential-unresolved",
    "marker": "fr-cliakkriat-8429",
    "code": "CREDENTIAL_UNRESOLVED",
    "category": "connector",
    "retryable": false,
    "restartRequired": false,
    "doNotRetrySameRoute": true,
    "recovery": "Store the credential as a vault reference and retry.",
    "strategy": "alternate-route"
  },
  "l2-fr-connector-02-connector-not-configured": {
    "taskId": "l2-fr-connector-02-connector-not-configured",
    "marker": "fr-greovpluit-1300",
    "code": "CONNECTOR_NOT_CONFIGURED",
    "category": "connector",
    "retryable": false,
    "restartRequired": false,
    "doNotRetrySameRoute": true,
    "recovery": "Configure this connector before invoking the tool.",
    "strategy": "alternate-route"
  },
  "l2-fr-connector-03-connector-auth-required": {
    "taskId": "l2-fr-connector-03-connector-auth-required",
    "marker": "fr-skiaxdroap-4545",
    "code": "CONNECTOR_AUTH_REQUIRED",
    "category": "connector",
    "retryable": false,
    "restartRequired": false,
    "doNotRetrySameRoute": true,
    "recovery": "Reconnect the provider account in the hub.",
    "strategy": "alternate-route"
  },
  "l2-fr-connector-04-connector-disabled": {
    "taskId": "l2-fr-connector-04-connector-disabled",
    "marker": "fr-zaelpzyrs-8830",
    "code": "CONNECTOR_DISABLED",
    "category": "connector",
    "retryable": false,
    "restartRequired": false,
    "doNotRetrySameRoute": true,
    "recovery": "Ask the operator to enable this connector in workspace policy.",
    "strategy": "alternate-route"
  },
  "l2-fr-internal-01-receipt-write-failed": {
    "taskId": "l2-fr-internal-01-receipt-write-failed",
    "marker": "fr-flaeltskaelt-7676",
    "code": "RECEIPT_WRITE_FAILED",
    "category": "internal",
    "retryable": true,
    "restartRequired": false,
    "doNotRetrySameRoute": false,
    "recovery": "Do not assume whether the call ran; inspect the receipt scope before acting.",
    "strategy": "retry-same-route"
  },
  "l2-fr-internal-02-resume-failure": {
    "taskId": "l2-fr-internal-02-resume-failure",
    "marker": "fr-plyrpkroax-1748",
    "code": "RESUME_FAILURE",
    "category": "internal",
    "retryable": false,
    "restartRequired": false,
    "doNotRetrySameRoute": true,
    "recovery": "Follow the returned resume status and request a new approval for an expired or unknown handle.",
    "strategy": "alternate-route"
  },
  "l2-fr-internal-03-governance-wiring-violation": {
    "taskId": "l2-fr-internal-03-governance-wiring-violation",
    "marker": "fr-cluippruiv-3952",
    "code": "GOVERNANCE_WIRING_VIOLATION",
    "category": "internal",
    "retryable": false,
    "restartRequired": true,
    "doNotRetrySameRoute": true,
    "recovery": "Report the server governance-wiring misconfiguration.",
    "strategy": "restart-client"
  },
  "l2-fr-internal-04-internal-error": {
    "taskId": "l2-fr-internal-04-internal-error",
    "marker": "fr-kroapbruip-3317",
    "code": "INTERNAL_ERROR",
    "category": "internal",
    "retryable": true,
    "restartRequired": false,
    "doNotRetrySameRoute": false,
    "recovery": "Use `diagnosticRef` to correlate the server log, then run `hub doctor` if it repeats.",
    "strategy": "retry-same-route"
  }
});
