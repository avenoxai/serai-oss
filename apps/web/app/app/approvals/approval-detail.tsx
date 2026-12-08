import { Suspense, use } from "react";
// This browser-compatible core leaf is also used by the server/CLI with the router's SHA-256.
import { approvalDeadlineDisplay, boundInputForVerification, boundInputVerificationJson, escapeApprovalDisplayValue, isInputBoundApprovalTool, verifiedBoundInput } from "@serai/core/approval-display";
import type { ApprovalDashboardRow } from "@/lib/dao/dashboard";

export type ApprovalDetailRow = Omit<ApprovalDashboardRow, "inspectionReasons"> & {
  inspectionReasons: Array<ApprovalDashboardRow["inspectionReasons"][number] & {
    confidence?: number;
    remediationHint?: string;
  }>;
};

function recorded(value?: string) {
  return value ?? "Not recorded";
}

function activeModeFromApproval(approval: ApprovalDetailRow): string | undefined {
  const context = [approval.reason, approval.policyReason].filter(Boolean).join(" ");
  return /\(active mode:\s*([^)]+)\)/i.exec(context)?.[1]?.trim();
}

function confidenceLabel(confidence?: number) {
  if (confidence === undefined) return "Not recorded";
  return `${confidence} (${Math.round(confidence * 100)}%)`;
}

function inspectionSummary(approval: ApprovalDetailRow) {
  if (!approval.inspectionSummary) return "No inspection trace";
  return `${approval.inspectionSummary.resultCount} signal${approval.inspectionSummary.resultCount === 1 ? "" : "s"} · ${approval.inspectionSummary.recommendedAction} · ${approval.inspectionSummary.maxSeverity}`;
}

export function ApprovalDetail({ approval }: { approval: ApprovalDetailRow }) {
  const activeMode = activeModeFromApproval(approval);
  const requiresBoundInput = isInputBoundApprovalTool(approval.toolName);
  // The row's `metadata` is the bound-input projection; the gate marker arrives as `lifetime`.
  const deadline = approvalDeadlineDisplay({
    status: approval.status,
    expiresAt: approval.expiresAt,
    metadata: approval.lifetime ? { lifetime: approval.lifetime } : undefined
  });
  const receiptTrail = [
    ["Request", approval.requestReceiptId],
    ["Decision", approval.decisionReceiptId],
    ["Consumed", approval.consumedReceiptId]
  ] as const;

  return (
    <details className="group min-w-[230px] text-left">
      <summary className="cursor-pointer list-none rounded-md border border-border px-3 py-2 text-xs font-medium text-foreground marker:hidden hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring">
        <span className="flex items-center justify-between gap-3">
          <span>Inspect full trace</span>
          <span className="font-normal text-muted-foreground">{inspectionSummary(approval)}</span>
        </span>
      </summary>

      <div className="mt-3 w-[min(720px,calc(100vw-5rem))] space-y-5 rounded-lg border border-border bg-background p-4 text-xs shadow-sm">
        {requiresBoundInput ? (
          <section className="space-y-2">
            <h3 className="font-semibold text-foreground">This approval authorizes exactly</h3>
            <Suspense fallback={<UnverifiedBoundInput />}>
              <VerifiedBoundInput approval={approval} />
            </Suspense>
          </section>
        ) : null}

        <section className="space-y-2">
          <h3 className="font-semibold text-foreground">Request context</h3>
          <dl className="grid grid-cols-[120px_1fr] gap-x-3 gap-y-1.5">
            <dt className="text-muted-foreground">Surface</dt>
            <dd className="font-mono">{recorded(approval.surface)}</dd>
            <dt className="text-muted-foreground">Session / run</dt>
            <dd className="break-all font-mono">
              {recorded(approval.sessionId)} / {recorded(approval.runId)}
            </dd>
            <dt className="text-muted-foreground">Input hash</dt>
            <dd className="break-all font-mono">{recorded(approval.inputHash)}</dd>
            <dt className="text-muted-foreground">Request hash</dt>
            <dd className="break-all font-mono">{recorded(approval.requestHash)}</dd>
            <dt className="text-muted-foreground">Requested</dt>
            <dd><time dateTime={approval.requestedAt}>{approval.requestedAt}</time></dd>
            {deadline ? (
              <>
                <dt className="text-muted-foreground">{deadline.label}</dt>
                <dd><time dateTime={deadline.value}>{deadline.value}</time></dd>
              </>
            ) : null}
          </dl>
        </section>

        <section className="space-y-2">
          <h3 className="font-semibold text-foreground">Policy and mode</h3>
          <dl className="grid grid-cols-[120px_1fr] gap-x-3 gap-y-1.5">
            <dt className="text-muted-foreground">Decision event</dt>
            <dd className="break-all font-mono">{recorded(approval.policyDecisionEventId)}</dd>
            <dt className="text-muted-foreground">Policy context</dt>
            <dd>{recorded(approval.policyReason)}</dd>
            <dt className="text-muted-foreground">Active mode</dt>
            <dd>{activeMode ?? "No pinned mode recorded on this approval"}</dd>
            <dt className="text-muted-foreground">Gate reason</dt>
            <dd>{approval.reason}</dd>
          </dl>
        </section>

        <section className="space-y-2">
          <h3 className="font-semibold text-foreground">Receipt trail</h3>
          <div className="flex flex-wrap items-center gap-2">
            {receiptTrail.map(([label, id], index) => (
              <div key={label} className="contents">
                {index > 0 ? <span aria-hidden="true" className="text-muted-foreground">→</span> : null}
                <span className="rounded border border-border bg-muted/30 px-2 py-1">
                  <span className="text-muted-foreground">{label}: </span>
                  <span className="break-all font-mono">{recorded(id)}</span>
                </span>
              </div>
            ))}
          </div>
        </section>

        <section className="space-y-3">
          <div>
            <h3 className="font-semibold text-foreground">Inspection trace</h3>
            <p className="text-muted-foreground">{inspectionSummary(approval)}</p>
          </div>
          {approval.inspectionReasons.length > 0 ? (
            <ol className="space-y-3">
              {approval.inspectionReasons.map((item, index) => (
                <li
                  key={`${approval.id}-${item.inspector}-${item.signal}-${index}`}
                  className="space-y-2 rounded-md border border-border p-3"
                >
                  <dl className="grid grid-cols-[120px_1fr] gap-x-3 gap-y-1.5">
                    <dt className="text-muted-foreground">Inspector</dt>
                    <dd className="font-mono">{item.inspector}</dd>
                    <dt className="text-muted-foreground">Signal</dt>
                    <dd>{item.signal}</dd>
                    <dt className="text-muted-foreground">Severity</dt>
                    <dd>{item.severity}</dd>
                    <dt className="text-muted-foreground">Confidence</dt>
                    <dd>{confidenceLabel(item.confidence)}</dd>
                    <dt className="text-muted-foreground">Reason</dt>
                    <dd>{item.reason}</dd>
                    <dt className="text-muted-foreground">Remediation</dt>
                    <dd>{item.remediationHint ?? "Not recorded"}</dd>
                    <dt className="text-muted-foreground">Redacted evidence</dt>
                    <dd>
                      {item.redactedEvidence.length > 0 ? (
                        <ul className="space-y-1">
                          {item.redactedEvidence.map((evidence, evidenceIndex) => (
                            <li
                              key={`${approval.id}-${item.inspector}-${index}-evidence-${evidenceIndex}`}
                              className="break-all font-mono"
                            >
                              {evidence}
                            </li>
                          ))}
                        </ul>
                      ) : (
                        "None recorded"
                      )}
                    </dd>
                  </dl>
                </li>
              ))}
            </ol>
          ) : (
            <p className="rounded-md border border-dashed border-border p-3 text-muted-foreground">
              No inspection signals were recorded for this approval.
            </p>
          )}
        </section>
      </div>
    </details>
  );
}

function UnverifiedBoundInput() {
  return <p role="alert" className="font-semibold text-destructive">bound input could not be verified</p>;
}

const verifications = new WeakMap<ApprovalDetailRow, {
  json: string;
  inputHash: string;
  result: Promise<Record<string, string> | undefined>;
}>();

function VerifiedBoundInput({ approval }: { approval: ApprovalDetailRow }) {
  const candidate = boundInputForVerification(approval);
  if (!candidate) return <UnverifiedBoundInput />;
  const json = boundInputVerificationJson(candidate);
  let cached = verifications.get(approval);
  if (!cached || cached.json !== json || cached.inputHash !== approval.inputHash) {
    const result = verifiedBoundInput(approval, async (input) => {
      const bytes = new TextEncoder().encode(boundInputVerificationJson(input));
      const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
      return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    })!.catch(() => undefined);
    cached = { json, inputHash: approval.inputHash!, result };
    verifications.set(approval, cached);
  }
  const boundInput = use(cached.result);
  if (!boundInput) return <UnverifiedBoundInput />;
  return (
    <dl className="grid grid-cols-[120px_1fr] gap-x-3 gap-y-1.5">
      {Object.entries(boundInput).map(([field, value]) => (
        <div key={field} className="contents">
          <dt className="text-muted-foreground">{field}</dt>
          <dd className="break-all font-mono"><bdi dir="ltr">{escapeApprovalDisplayValue(value)}</bdi></dd>
        </div>
      ))}
    </dl>
  );
}
