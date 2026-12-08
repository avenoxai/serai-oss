import { describe, expect, it, vi } from "vitest";

import {
  asCliProblem,
  renderCliProblem,
  renderRecoveredWriteWarning,
  renderWarmupHydrationWarning
} from "../src/cli-problem.js";
import { renderHarnessInternalError } from "../src/harness-hook-core.js";
import { serializeJsonPayload } from "../src/output-scrub.js";

const SENTINEL = ["sk", "FAKE_G04_CLI_xxxxxxxxxxxxxxxxxxxxx"].join("-");
const BENIGN_ID = "gptpro-0912-g04-secret-boundary-executor:item-0";

describe("G04 CLI complete output boundary", () => {
  it("scrubs prose and structured fields before on-wire serialization and measurement", () => {
    const payload = {
      title: `title ${SENTINEL}`,
      body: `body ${SENTINEL}`,
      path: `/private/${SENTINEL}`,
      sourceUri: `https://example.test/${SENTINEL}`,
      metadata: { citation: SENTINEL },
      reason: `reason ${SENTINEL}`,
      warning: `warning ${SENTINEL}`,
      diagnostics: { providerError: SENTINEL, nested: [{ value: SENTINEL }] }
    };
    const wire = serializeJsonPayload(payload);
    expect(wire).not.toContain(SENTINEL);
    expect(wire).toContain("REDACTED:openai-key");
    const parsed = JSON.parse(wire);
    expect(parsed.diagnostics.wireBytes).toBeTypeOf("number");
    expect(parsed.diagnostics.wireTokens).toBeTypeOf("number");
  });

  it("does not invoke getters or toJSON and safely terminates cycles", () => {
    const getter = vi.fn(() => SENTINEL);
    const toJSON = vi.fn(() => ({ leaked: SENTINEL }));
    const unsafe = Object.defineProperty({ toJSON }, "value", { enumerable: true, get: getter });
    const payload: Record<string, unknown> = { unsafe, diagnostics: {} };
    payload.self = payload;
    const wire = serializeJsonPayload(payload);
    expect(getter).not.toHaveBeenCalled();
    expect(toJSON).not.toHaveBeenCalled();
    expect(wire).not.toContain(SENTINEL);
    expect(wire).toContain("unserializable");
  });

  it.each([true, false])(
    "scrubs the non-retryable CLI problem boundary while preserving its contract (json=%s)",
    (json) => {
      const exits: number[] = [];
      const writes: string[] = [];
      const diagnostics: Record<string, unknown> = { nested: [{ providerError: SENTINEL }] };
      diagnostics.self = diagnostics;
      const output = renderCliProblem({
        code: "provider_rejected",
        message: `Provider rejected ${SENTINEL}; inspect the request.`,
        hint: `Remove the invalid field and keep ${BENIGN_ID}; diagnostic ${SENTINEL}.`,
        retryable: false,
        requestId: BENIGN_ID,
        metadata: { apiKey: SENTINEL, requestId: BENIGN_ID },
        diagnostics
      }, {
        json,
        write: (value) => writes.push(value),
        setExitCode: (code) => exits.push(code)
      });

      expect(output).not.toContain(SENTINEL);
      expect(writes).toEqual([output]);
      expect(exits).toEqual([1]);
      expect(output).toContain(BENIGN_ID);
      if (json) {
        expect(output).toContain("unserializable");
        const parsed = JSON.parse(output) as { error: Record<string, unknown> };
        expect(parsed.error.code).toBe("provider_rejected");
        expect(parsed.error.retryable).toBe(false);
        expect(parsed.error.message).toContain("Provider rejected");
      } else {
        expect(output).toContain("Provider rejected");
        expect(output).toContain("fix: Remove the invalid field");
      }
    }
  );

  it("scrubs transient CLI failures without changing retryability or exit semantics", () => {
    const error = Object.assign(new Error(`socket reset by provider ${SENTINEL}`), { code: "ECONNRESET" });
    const exits: number[] = [];
    const output = renderCliProblem(asCliProblem(error), {
      json: true,
      write: () => undefined,
      setExitCode: (code) => exits.push(code)
    });
    const parsed = JSON.parse(output) as { error: Record<string, unknown> };

    expect(output).not.toContain(SENTINEL);
    expect(parsed.error.code).toBe("backend_unavailable");
    expect(parsed.error.retryable).toBe(true);
    expect(parsed.error.hint).toContain("hub doctor");
    expect(exits).toEqual([1]);
  });

  it("does not evaluate accessor messages or toJSON while rendering unsupported CLI errors", () => {
    const message = vi.fn(() => `provider failed ${SENTINEL}`);
    const toJSON = vi.fn(() => ({ leaked: SENTINEL }));
    const unsupported = Object.defineProperties({ toJSON }, {
      message: { enumerable: true, get: message },
      code: { enumerable: true, value: "provider_error" }
    });
    const problem = asCliProblem(unsupported);
    const output = renderCliProblem(problem, {
      json: true,
      write: () => undefined,
      setExitCode: () => undefined
    });

    expect(message).not.toHaveBeenCalled();
    expect(toJSON).not.toHaveBeenCalled();
    expect(output).not.toContain(SENTINEL);
    expect((JSON.parse(output) as { error: Record<string, unknown> }).error.retryable).toBe(false);
  });

  it("scrubs both exact CLI warning exits without evaluating accessors", () => {
    const warmup = renderWarmupHydrationWarning(
      new Error(`provider hydration failed ${SENTINEL}`),
      `/tmp/${SENTINEL}`
    );
    const warningGetter = vi.fn(() => `recovered ${SENTINEL}`);
    const unsafePayload = Object.defineProperty({ requestId: BENIGN_ID }, "warning", {
      enumerable: true,
      get: warningGetter
    });
    const recoveredUnsafe = renderRecoveredWriteWarning(unsafePayload);
    const recovered = renderRecoveredWriteWarning({ warning: `Recovered ${BENIGN_ID} after ${SENTINEL}` });

    expect(warmup).not.toContain(SENTINEL);
    expect(warmup).toContain("warm-up hydrate skipped");
    expect(warmup).toContain("hub connect");
    expect(warningGetter).not.toHaveBeenCalled();
    expect(recoveredUnsafe).not.toContain(SENTINEL);
    expect(recoveredUnsafe).toContain("durable write survived");
    expect(recovered).not.toContain(SENTINEL);
    expect(recovered).toContain(BENIGN_ID);
  });

  it.each([
    ["hook-start", "codex", 1, undefined],
    ["hook-pretool", "codex", 2, "block"],
    ["hook-permission-request", "codex", 0, "deny"],
    ["hook-stop", "claude-code", 1, undefined]
  ] as const)(
    "scrubs internal hook failures and preserves %s/%s control flow",
    (command, surface, exitCode, decision) => {
      const output = renderHarnessInternalError(command, surface, new Error(`provider failed ${SENTINEL}`));
      const wire = JSON.stringify(output);

      expect(wire).not.toContain(SENTINEL);
      expect(output.exitCode).toBe(exitCode);
      if (decision) expect(output.stdout).toContain(decision);
    }
  );

  it("uses a fixed hook fallback without evaluating an accessor message", () => {
    const message = vi.fn(() => `provider failed ${SENTINEL}`);
    const unsupported = Object.defineProperty({}, "message", { enumerable: true, get: message });
    const output = renderHarnessInternalError("hook-start", "codex", unsupported);

    expect(message).not.toHaveBeenCalled();
    expect(JSON.stringify(output)).not.toContain(SENTINEL);
    expect(output.stderr).toContain("internal failure");
    expect(output.exitCode).toBe(1);
  });
});
