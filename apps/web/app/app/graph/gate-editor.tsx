"use client";

import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { ShieldCheck } from "lucide-react";

export interface CedarValidation {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

function isValidation(value: unknown): value is CedarValidation {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<CedarValidation>;
  return (
    typeof candidate.valid === "boolean" &&
    Array.isArray(candidate.errors) &&
    candidate.errors.every((item) => typeof item === "string") &&
    Array.isArray(candidate.warnings) &&
    candidate.warnings.every((item) => typeof item === "string")
  );
}

export async function requestGatePolicyValidation(
  policyText: string,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch
): Promise<{ ok: true; validation: CedarValidation } | { ok: false; error: string }> {
  const fetch = fetchImpl;
  try {
    const response = await fetch("/api/graph/policy/validate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ policyText })
    });
    if (!response.ok) return { ok: false, error: "Validation request failed." };
    const body = (await response.json().catch(() => undefined)) as { validation?: unknown } | undefined;
    if (!isValidation(body?.validation)) {
      return { ok: false, error: "Validation response was incomplete." };
    }
    return { ok: true, validation: body.validation };
  } catch {
    return { ok: false, error: "Validation request failed. Check the connection and retry." };
  }
}

// Cedar gate-node editor (Batch 11, LG7). A thin UI wrapper over the server-side
// PolicyEngine.validateDraft + simulate (Cedar runs in Node, so we call /api/graph/policy/
// validate). An invalid draft is blocked before commit; committing routes the rule through
// the unified envelope as an `upsert_policy_rule` mutation — no freeform policy DSL.
export function GateEditor({
  projectId,
  actorId,
  busy,
  onSaved,
  onError
}: {
  projectId: string;
  actorId?: string;
  busy: boolean;
  onSaved: () => void | Promise<void>;
  onError: (message: string | null) => void;
}) {
  const [name, setName] = useState("");
  const [policyText, setPolicyText] = useState("permit(principal, action, resource);");
  const [validation, setValidation] = useState<CedarValidation | null>(null);
  const [working, setWorking] = useState(false);
  const saveTarget = useMemo(() => ({ projectId, actorId }), [projectId, actorId]);
  const currentSaveTarget = useRef<typeof saveTarget | null>(null);
  // Commit ownership without letting an abandoned render invalidate current work.
  // Returning A after B is a fresh incarnation; dispatched server writes still run.
  useLayoutEffect(() => {
    currentSaveTarget.current = saveTarget;
    setValidation(null);
    setWorking(false);
    return () => { currentSaveTarget.current = null; };
  }, [saveTarget]);
  const isCurrent = () => currentSaveTarget.current === saveTarget;

  const validate = async (): Promise<CedarValidation | null> => {
    if (!isCurrent()) return null;
    onError(null);
    const result = await requestGatePolicyValidation(policyText);
    if (!isCurrent()) return null;
    if (!result.ok) {
      onError(result.error);
      return null;
    }
    const body = { validation: result.validation };
    setValidation(body.validation);
    return body.validation;
  };

  const save = async () => {
    if (!isCurrent()) return;
    setWorking(true);
    onError(null);
    try {
      // Validate first (defense in depth; the mutation also validates server-side).
      const result = await validate();
      if (!isCurrent() || !result) return;
      if (!result.valid) {
        onError("Fix the Cedar errors before saving the gate.");
        return;
      }
      const res = await fetch("/api/graph/mutations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectId,
          actorId,
          mutationType: "upsert_policy_rule",
          params: { name: name.trim() || "gate rule", policyText }
        })
      });
      if (!isCurrent()) return;
      if (!res.ok) {
        const body = await res.json();
        if (isCurrent()) onError(body.error ?? "Saving the gate rule failed.");
        return;
      }
      await onSaved();
    } catch (e) {
      if (isCurrent()) onError((e as Error).message);
    } finally {
      if (isCurrent()) setWorking(false);
    }
  };

  const disabled = busy || working;

  return (
    <div className="space-y-2 border-t border-border pt-3">
      <label className="flex items-center gap-1 text-xs font-medium text-foreground">
        <ShieldCheck className="h-3.5 w-3.5" /> Gate rule (Cedar)
      </label>
      <input
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="rule name"
        className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs"
      />
      <textarea
        value={policyText}
        onChange={(e) => {
          setPolicyText(e.target.value);
          setValidation(null);
        }}
        rows={4}
        spellCheck={false}
        className="w-full rounded-md border border-border bg-background px-2 py-1.5 font-mono text-[11px]"
      />
      <div className="flex gap-2">
        <button
          type="button"
          disabled={disabled}
          onClick={() => void validate()}
          className="rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
        >
          Validate
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={() => void save()}
          className="rounded-md border border-border bg-foreground px-3 py-1.5 text-xs font-medium text-background hover:opacity-90 disabled:opacity-50"
        >
          Save gate
        </button>
      </div>
      {validation && (
        <div className="text-[11px]">
          {validation.valid ? (
            <p className="text-emerald-600">Valid Cedar{validation.warnings.length > 0 ? ` (${validation.warnings.length} warning${validation.warnings.length === 1 ? "" : "s"})` : ""}.</p>
          ) : (
            <ul className="list-disc space-y-0.5 pl-4 text-red-600">
              {validation.errors.slice(0, 4).map((err, i) => (
                <li key={i}>{err}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
