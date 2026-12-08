// Archive ordinal 449197; original digest 3a124108ed200387acde2055f33e166c5646af5c6d9fc78995d0d8a91123a051. Values redacted; historical encoding shape retained.
export const undefinedReceipt = {
  "row": {
    "actor_id": "00000000-0000-4000-8000-000000000102",
    "approval_id": null,
    "completed_at": null,
    "id": "00000000-0000-4000-8000-000000000104",
    "idempotency_key": null,
    "input_hash": "af36aadafe379db4ffad13cd79963dfd07263af484f009a4a37fa73f54c93868",
    "metadata": {},
    "output_hash": "6623bc27e098aebcb77ded8450ba0171e45bb4ea5aefd510b657c0a1f5305a9a",
    "previous_receipt_hash": null,
    "project_id": null,
    "receipt_hash": "29f3be8799f023ec49f4c6ae35292d2d6df33fe2defd7438a42c09417ec14008",
    "request_hash": "3ef72ecf9e720974628a83ab4c82e87a3e230f3109192dbf372e286cd9f4d4f1",
    "risk": "read",
    "safe_summary": null,
    "sequence": 1,
    "session_id": null,
    "started_at": "2026-06-10T01:23:51.312+00:00",
    "status": "executed",
    "tool_name": "hub_session_start",
    "workspace_id": "00000000-0000-4000-8000-000000000101"
  },
  "session": null,
  "encodingText": "{\"actorId\":\"00000000-0000-4000-8000-000000000102\",\"approvalId\":undefined,\"id\":\"00000000-0000-4000-8000-000000000104\",\"inputHash\":\"af36aadafe379db4ffad13cd79963dfd07263af484f009a4a37fa73f54c93868\",\"outputHash\":\"6623bc27e098aebcb77ded8450ba0171e45bb4ea5aefd510b657c0a1f5305a9a\",\"previousReceiptHash\":undefined,\"projectId\":undefined,\"requestHash\":\"3ef72ecf9e720974628a83ab4c82e87a3e230f3109192dbf372e286cd9f4d4f1\",\"riskLevel\":\"read\",\"sequence\":1,\"sessionId\":undefined,\"startedAt\":\"2026-06-10T01:23:51.312Z\",\"status\":\"executed\",\"toolName\":\"hub_session_start\",\"workspaceId\":\"00000000-0000-4000-8000-000000000101\"}",
  "undefinedFields": [
    "projectId",
    "sessionId",
    "approvalId",
    "previousReceiptHash"
  ]
} as const;
// Archive ordinal 27058; original digest c67b0ea9cbb57e7173905eaf5fb4a869447aea1431d405da957bbf2d87069dc4. Values redacted; historical encoding shape retained.
export const unscopedAliasReceipt = {
  "row": {
    "actor_id": "00000000-0000-4000-8000-000000000102",
    "approval_id": null,
    "completed_at": null,
    "id": "00000000-0000-4000-8000-000000000104",
    "idempotency_key": null,
    "input_hash": "af36aadafe379db4ffad13cd79963dfd07263af484f009a4a37fa73f54c93868",
    "metadata": {
      "sessionProvenance": {
        "actorId": "redacted",
        "actorSurface": "redacted",
        "corrected": false,
        "effectiveSurface": "redacted",
        "observedMedium": "redacted",
        "policySurface": "redacted",
        "requestedSurface": "redacted",
        "requestedSurfaceSource": "redacted",
        "surfaceSource": "redacted"
      },
      "skillHintPlan": {
        "candidateCounts": {
          "ann": 0,
          "suppressed": 0
        },
        "degraded": false,
        "mode": "redacted",
        "provider": "redacted",
        "selectionBasis": [
          "redacted"
        ]
      }
    },
    "output_hash": "6623bc27e098aebcb77ded8450ba0171e45bb4ea5aefd510b657c0a1f5305a9a",
    "previous_receipt_hash": null,
    "project_id": "00000000-0000-4000-8000-000000000103",
    "receipt_hash": "d0b3cbcbcc958e2b71fba3ba63413068e051bb406260daedd67dce009dc8d073",
    "request_hash": "3ef72ecf9e720974628a83ab4c82e87a3e230f3109192dbf372e286cd9f4d4f1",
    "risk": "read",
    "safe_summary": null,
    "sequence": 1,
    "session_id": "1feb38d0-a075-4c67-9da6-5b26075579bc",
    "started_at": "2026-07-14T00:20:39.121+00:00",
    "status": "executed",
    "tool_name": "hub_hook_SessionStart",
    "workspace_id": "00000000-0000-4000-8000-000000000101"
  },
  "session": {
    "id": "1feb38d0-a075-4c67-9da6-5b26075579bc",
    "workspace_id": "00000000-0000-4000-8000-000000000101",
    "project_id": "00000000-0000-4000-8000-000000000103",
    "agent_id": "00000000-0000-4000-8000-000000000102",
    "title": "native-fixture-session",
    "state": {},
    "created_at": "2026-07-14T00:20:39.121+00:00",
    "updated_at": "2026-07-14T00:20:39.121+00:00"
  },
  "encodingText": "{\"actorId\":\"00000000-0000-4000-8000-000000000102\",\"id\":\"00000000-0000-4000-8000-000000000104\",\"inputHash\":\"af36aadafe379db4ffad13cd79963dfd07263af484f009a4a37fa73f54c93868\",\"metadata\":{\"sessionProvenance\":{\"actorId\":\"redacted\",\"actorSurface\":\"redacted\",\"corrected\":false,\"effectiveSurface\":\"redacted\",\"observedMedium\":\"redacted\",\"policySurface\":\"redacted\",\"requestedSurface\":\"redacted\",\"requestedSurfaceSource\":\"redacted\",\"surfaceSource\":\"redacted\"},\"skillHintPlan\":{\"candidateCounts\":{\"ann\":0,\"suppressed\":0},\"degraded\":false,\"mode\":\"redacted\",\"provider\":\"redacted\",\"selectionBasis\":[\"redacted\"]}},\"outputHash\":\"6623bc27e098aebcb77ded8450ba0171e45bb4ea5aefd510b657c0a1f5305a9a\",\"projectId\":\"00000000-0000-4000-8000-000000000103\",\"requestHash\":\"3ef72ecf9e720974628a83ab4c82e87a3e230f3109192dbf372e286cd9f4d4f1\",\"riskLevel\":\"read\",\"sequence\":1,\"sessionId\":\"native-fixture-session\",\"startedAt\":\"2026-07-14T00:20:39.121Z\",\"status\":\"executed\",\"toolName\":\"hub_hook_SessionStart\",\"workspaceId\":\"00000000-0000-4000-8000-000000000101\"}",
  "undefinedFields": []
} as const;
// Archive ordinal 352531; original digest f0f8a08e358793e38db311787d0fa1c3787ea2a7ab249b4f6174da1df22b476d. Values redacted; historical encoding shape retained.
export const scopedAliasReceipt = {
  "row": {
    "actor_id": "00000000-0000-4000-8000-000000000102",
    "approval_id": null,
    "completed_at": null,
    "id": "00000000-0000-4000-8000-000000000104",
    "idempotency_key": "fixture-replay-key",
    "input_hash": "af36aadafe379db4ffad13cd79963dfd07263af484f009a4a37fa73f54c93868",
    "metadata": {
      "bootstrapDiagnostics": {
        "degradedFacets": [],
        "droppedRelevantCount": 1003,
        "hydrationDegraded": false,
        "retrievalTruncated": true
      },
      "sessionProvenance": {
        "actorId": "redacted",
        "actorSurface": "redacted",
        "corrected": false,
        "effectiveSurface": "redacted",
        "observedMedium": "redacted",
        "policySurface": "redacted",
        "requestedSurface": "redacted",
        "requestedSurfaceSource": "redacted",
        "surfaceSource": "redacted"
      },
      "skillHintPlan": {
        "candidateCounts": {
          "ann": 0,
          "suppressed": 0
        },
        "degraded": false,
        "mode": "redacted",
        "provider": "redacted",
        "selectionBasis": [
          "redacted"
        ]
      }
    },
    "output_hash": "6623bc27e098aebcb77ded8450ba0171e45bb4ea5aefd510b657c0a1f5305a9a",
    "previous_receipt_hash": null,
    "project_id": "00000000-0000-4000-8000-000000000103",
    "receipt_hash": "e6aed4d46657f0338d18cdfa7ecf2ab201a35647babc2aaa36242f550c183252",
    "request_hash": "3ef72ecf9e720974628a83ab4c82e87a3e230f3109192dbf372e286cd9f4d4f1",
    "risk": "read",
    "safe_summary": null,
    "sequence": 1,
    "session_id": "ff1cff06-1b9f-43e6-a309-ad5b4900e3bf",
    "started_at": "2026-07-16T14:22:20.376+00:00",
    "status": "executed",
    "tool_name": "hub_hook_SessionStart",
    "workspace_id": "00000000-0000-4000-8000-000000000101"
  },
  "session": {
    "id": "ff1cff06-1b9f-43e6-a309-ad5b4900e3bf",
    "workspace_id": "00000000-0000-4000-8000-000000000101",
    "project_id": "00000000-0000-4000-8000-000000000103",
    "agent_id": "00000000-0000-4000-8000-000000000102",
    "title": "native-fixture-session",
    "state": {},
    "created_at": "2026-07-16T14:22:20.376+00:00",
    "updated_at": "2026-07-16T14:22:20.376+00:00"
  },
  "encodingText": "{\"actorId\":\"00000000-0000-4000-8000-000000000102\",\"id\":\"00000000-0000-4000-8000-000000000104\",\"idempotencyKey\":\"fixture-replay-key\",\"inputHash\":\"af36aadafe379db4ffad13cd79963dfd07263af484f009a4a37fa73f54c93868\",\"metadata\":{\"bootstrapDiagnostics\":{\"degradedFacets\":[],\"droppedRelevantCount\":1003,\"hydrationDegraded\":false,\"retrievalTruncated\":true},\"sessionProvenance\":{\"actorId\":\"redacted\",\"actorSurface\":\"redacted\",\"corrected\":false,\"effectiveSurface\":\"redacted\",\"observedMedium\":\"redacted\",\"policySurface\":\"redacted\",\"requestedSurface\":\"redacted\",\"requestedSurfaceSource\":\"redacted\",\"surfaceSource\":\"redacted\"},\"skillHintPlan\":{\"candidateCounts\":{\"ann\":0,\"suppressed\":0},\"degraded\":false,\"mode\":\"redacted\",\"provider\":\"redacted\",\"selectionBasis\":[\"redacted\"]}},\"outputHash\":\"6623bc27e098aebcb77ded8450ba0171e45bb4ea5aefd510b657c0a1f5305a9a\",\"projectId\":\"00000000-0000-4000-8000-000000000103\",\"requestHash\":\"3ef72ecf9e720974628a83ab4c82e87a3e230f3109192dbf372e286cd9f4d4f1\",\"riskLevel\":\"read\",\"sequence\":1,\"sessionId\":\"native-fixture-session\",\"startedAt\":\"2026-07-16T14:22:20.376Z\",\"status\":\"executed\",\"toolName\":\"hub_hook_SessionStart\",\"workspaceId\":\"00000000-0000-4000-8000-000000000101\"}",
  "undefinedFields": []
} as const;
