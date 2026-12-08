import { describe, expect, it } from "vitest";
import { StoreHydrationError, SupabaseImportRefusalError } from "@serai/core";
import {
  CliProblemError,
  asCliProblem,
  backendUnavailableProblem,
  bindingProblemFromCause,
  cliProblemFromPayload,
  isMutationCommand,
  localOnlyCliProblem,
  missingArgumentValueProblem,
  mutationCommandFor,
  mutationBackendProblem,
  normalizeCliProblem,
  renderCliProblem,
  renderContextSelectionPersistenceWarning,
  staleBindingProblem,
  truncatedIdHint,
  unsetStoreBindingProblem,
  unsetStoreWorkspaceProblem
} from "../src/cli-problem.js";
import { commands as registeredCliCommands } from "../src/cli-help.js";
import { commandVariantFor } from "../src/dispatch/helpers.js";
import { attachCliHydrationDegradedEnvelope } from "../src/dispatch/honest-reads.js";

function parseProblem(stdout: string) {
  return JSON.parse(stdout) as { error: { code: string; message: string; hint?: string; retryable: boolean } };
}

it("redacts secret-shaped text from post-stdout persistence diagnostics", () => {
  const secret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
  const warning = renderContextSelectionPersistenceWarning(new Error(`/tmp/${secret}/journal.jsonl: EISDIR`));
  expect(warning).toContain("Context selection persistence failed after stdout completion");
  expect(warning).not.toContain(secret);
  expect(warning).toContain("[REDACTED:");
});

describe("janitor mutation classification", () => {
  // These three verbs read the caller's replay key (plan/run key the persisted plan on it,
  // cost-snapshot seeds its batch from it), so a failed write may honestly name it as the remedy.
  it.each(["plan", "run", "cost-snapshot"])(
    "classifies janitor %s so a failed write keeps its replay key",
    (verb) => {
      const command = mutationCommandFor("janitor", ["janitor", verb, "--idempotencyKey", "janitor-replay-1"]);

      expect(command).toBe(`janitor:${verb}`);
      expect(isMutationCommand(command)).toBe(true);
      expect(mutationBackendProblem(command, "in-memory", {})).toMatchObject({
        code: "no_durable_backend",
        retryable: false
      });
      expect(mutationBackendProblem(command, "sqlite", {})).toBeUndefined();
    }
  );

  it.each(["inspect", "status", "drop"])("keeps read-only janitor %s out of the mutation path", (verb) => {
    const command = mutationCommandFor("janitor", ["janitor", verb, "--json"]);

    expect(command).toBe(`janitor:${verb}`);
    expect(isMutationCommand(command)).toBe(false);
    expect(mutationBackendProblem(command, "in-memory", {})).toBeUndefined();
  });

  it.each([
    ["no nested verb", ["janitor"]],
    ["a flag where the verb belongs", ["janitor", "--json"]],
    ["a single-dash token where the verb belongs", ["janitor", "-h"]]
  ])("leaves a janitor invocation with %s on the parent label", (_name, argv) => {
    expect(mutationCommandFor("janitor", argv)).toBe("janitor");
    expect(isMutationCommand("janitor")).toBe(false);
  });

  it("does not mint janitor labels for another command that carries the same nested token", () => {
    expect(mutationCommandFor("status", ["status", "plan"])).toBe("status");
  });

  // TODO(suite-author): possible source bug — apply, seal, restore, hold-create and hold-release
  // write durably but never read --idempotencyKey, so they are not in the mutation table and a
  // failed write carries no durable-write envelope.
  it.todo("gives the janitor verbs that drop --idempotencyKey a replay key or a refusal by name");
});

// SKR-15 item 2: the mutation table had drifted in BOTH directions against the W2 skill write
// surface — it named a verb that does not exist and omitted the verbs that do. The table is what
// decides whether a command is refused on an ephemeral backend and whether its Supabase writes are
// tracked, so an omission means the highest-privilege skill writes ran unguarded.
describe("skill write verbs in the mutation table", () => {
  const skillWriteVerbs = ["skill:save", "skill:rate", "skill:forge", "add-skill", "skill-merge"] as const;

  it.each(skillWriteVerbs)("classifies the durable skill write %s as a mutation", (command) => {
    expect(isMutationCommand(command)).toBe(true);
    expect(mutationBackendProblem(command, "in-memory", {})).toMatchObject({
      code: "no_durable_backend",
      retryable: false
    });
  });

  // A mutation label only fires when dispatch actually mints it, so pin the label against the verb
  // registry rather than against a literal: a renamed verb must break here, not silently un-guard.
  it.each(skillWriteVerbs)("%s is a registered dispatch label", (command) => {
    expect(registeredCliCommands).toContain(command);
  });

  it.each([
    ["skill:save", ["skill", "save", "my-slug", "--contentFile", "-"]],
    ["skill:rate", ["skill", "rate", "my-slug", "misled", "--why", "wrong"]],
    ["skill:forge", ["skill", "forge", "--json"]]
  ] as const)("dispatch mints %s for the two-word form, and it classifies as a mutation", (label, argv) => {
    const variant = commandVariantFor("skill", [...argv]);
    expect(variant).toBe(label);
    expect(isMutationCommand(mutationCommandFor(variant, [...argv]))).toBe(true);
  });

  it("drops the phantom skill-contribute verb", () => {
    expect(registeredCliCommands).not.toContain("skill-contribute");
    expect(isMutationCommand("skill-contribute")).toBe(false);
    expect(mutationBackendProblem("skill-contribute", "in-memory", {})).toBeUndefined();
  });

  // `skill-install` IS a registered write verb, but it writes a SKILL.md into a surface's skills
  // root — never a hub row. Listing it would make `hub skill-install` refuse with "No durable store
  // is configured" on a perfectly valid credential-free disk write.
  it("keeps the disk-only skill-install off the hub mutation table", () => {
    expect(registeredCliCommands).toContain("skill-install");
    expect(isMutationCommand("skill-install")).toBe(false);
    expect(mutationBackendProblem("skill-install", "in-memory", {})).toBeUndefined();
  });

  // Review MINOR-7, decided: the load-recording READ verbs stay OFF the table. `skill-get` writes a
  // usage row + a serve-boundary attribution event and `skill-use` writes two usage rows + an
  // attribution event, so they do touch durable rows — but that write is TELEMETRY ABOUT A READ,
  // not the operator's intent, and `mutationBackendProblem` would refuse `hub skill get <slug>`
  // outright on an ephemeral backend, killing the read itself to protect its own bookkeeping. Same
  // argument that excluded `skill-install`: a verb whose product is available without a hub store
  // must not be gated on one. The residual asymmetry the review names — the BARE `skill` label,
  // which delegates to both of these and IS on the table, so the identical load write is guarded
  // under `hub skill <slug>` and unguarded under `hub skill get <slug>` — is a pre-existing
  // over-classification of a read. Resolving it means REMOVING the bare entry, which changes an
  // existing read verb's behaviour and belongs to its own row (see the lane report); this lane does
  // not pin the bare label either way.
  it.each(["skill-get", "skill:get", "skill-use"])(
    "keeps the load-recording read %s off the hub mutation table",
    (command) => {
      expect(registeredCliCommands).toContain(command);
      expect(isMutationCommand(command)).toBe(false);
      expect(mutationBackendProblem(command, "in-memory", {})).toBeUndefined();
    }
  );

  it.each([
    ["skill-rollback", ["skill-rollback", "--skillId", "skill_x", "--apply", "--approvalId", "approval_x"]],
    ["skill:rollback", ["skill", "rollback", "--skillId", "skill_x", "--apply", "--approvalId", "approval_x"]]
  ] as const)("classifies %s --apply as a durable mutation and keeps the plan readable", (variant, argv) => {
    const command = mutationCommandFor(variant, [...argv]);
    expect(command).toBe("skill-rollback:apply");
    expect(isMutationCommand(command)).toBe(true);
    expect(mutationBackendProblem(command, "in-memory", {})).toMatchObject({ code: "no_durable_backend" });
    const plan = mutationCommandFor(variant, argv.filter((arg) => arg !== "--apply"));
    expect(isMutationCommand(plan)).toBe(false);
    expect(mutationBackendProblem(plan, "in-memory", {})).toBeUndefined();
  });

  it.each([
    ["sync-skills", ["sync-skills", "--apply", "--json"]],
    ["skill:sync", ["skill", "sync", "--apply", "--json"]]
  ] as const)("classifies %s --apply as a durable mutation", (variant, argv) => {
    const command = mutationCommandFor(variant, [...argv]);
    expect(command).toBe("sync-skills:apply");
    expect(isMutationCommand(command)).toBe(true);
    expect(mutationBackendProblem(command, "in-memory", {})).toMatchObject({
      code: "no_durable_backend"
    });
  });

  it.each([
    ["sync-skills", ["sync-skills", "--json"]],
    ["sync-skills", ["sync-skills", "--pull", "--json"]],
    ["skill:sync", ["skill", "sync", "--json"]]
  ] as const)("keeps the %s preview on the read-only backend path", (variant, argv) => {
    const command = mutationCommandFor(variant, [...argv]);
    expect(command).toBe(variant);
    expect(isMutationCommand(command)).toBe(false);
    expect(mutationBackendProblem(command, "in-memory", {})).toBeUndefined();
  });
});

// W3-E-F2: `hermes-pending` has TWO durable passes. `--apply` was classified; `--drain`, which
// terminalizes pending records and writes the Hub materialization root, was classified as a read,
// so it skipped the ephemeral-backend refusal and its writes were never tracked.
describe("hermes-pending mutation variants", () => {
  it.each([
    [["hermes-pending", "--drain", "--yes"]],
    [["hermes-pending", "--drain", "--yes", "--limit", "16", "--json"]],
    [["hermes-pending", "--json", "--drain"]]
  ] as const)("classifies %j as the durable drain mutation", (argv) => {
    const command = mutationCommandFor("hermes-pending", [...argv]);
    expect(command).toBe("hermes-pending:drain");
    expect(isMutationCommand(command)).toBe(true);
    expect(mutationBackendProblem(command, "in-memory", {})).toMatchObject({
      code: "no_durable_backend",
      retryable: false
    });
  });

  it("keeps --apply on its own label", () => {
    const command = mutationCommandFor("hermes-pending", ["hermes-pending", "--apply", "--yes", "--planHash", "a".repeat(64)]);
    expect(command).toBe("hermes-pending:apply");
    expect(isMutationCommand(command)).toBe(true);
  });

  it.each([
    [["hermes-pending"]],
    [["hermes-pending", "--json"]],
    [["hermes-pending", "--verbose", "--json"]],
    // A flag VALUE or a look-alike flag is not the drain switch.
    [["hermes-pending", "--limit", "16", "--yes"]],
    [["hermes-pending", "--drained"]]
  ] as const)("keeps the inspection %j on the read-only backend path", (argv) => {
    const command = mutationCommandFor("hermes-pending", [...argv]);
    expect(command).toBe("hermes-pending");
    expect(isMutationCommand(command)).toBe(false);
    expect(mutationBackendProblem(command, "in-memory", {})).toBeUndefined();
  });

  it("does not leak the drain label onto another verb that carries --drain", () => {
    expect(mutationCommandFor("status", ["status", "--drain"])).toBe("status");
  });

  it("is a registered dispatch verb", () => {
    expect(registeredCliCommands).toContain("hermes-pending");
  });
});

// `hub update` refreshes harness files and never touches the store: `mutationCommandFor` rewrites
// EVERY update invocation to `update:local-only` before any table lookup. A bare `update` row in the
// mutation table was therefore unreachable, and it read as if `hub update` needed a durable store.
describe("update is local-only, not a mutation table row", () => {
  it.each([
    [["update"]],
    [["update", "--dryRun"]],
    [["update", "--apply"]],
    [["update", "--surface", "codex"]]
  ] as const)("dispatch never mints the bare label for %j", (argv) => {
    const variant = commandVariantFor("update", [...argv]);
    const command = mutationCommandFor(variant, [...argv]);
    expect(command).toBe("update:local-only");
    expect(isMutationCommand(command)).toBe(false);
    expect(mutationBackendProblem(command, "in-memory", {})).toBeUndefined();
  });

  it("carries no dead bare row", () => {
    expect(isMutationCommand("update")).toBe(false);
    expect(mutationBackendProblem("update", "in-memory", {})).toBeUndefined();
  });

  it("leaves the store-writing template update verb classified", () => {
    expect(isMutationCommand("templates:update")).toBe(true);
  });
});

describe("binding problem classification", () => {
  it.each([
    new StoreHydrationError({ facet: "kernel", table: "projects", cause: new Error("database read failed") }),
    Object.assign(new Error("request stopped"), { name: "TimeoutError" }),
    Object.assign(new Error("socket reset"), { code: "ECONNRESET" })
  ])("classifies typed transient cause %# without parsing its prose", (cause) => {
    expect(bindingProblemFromCause(cause)).toMatchObject({
      code: "backend_unavailable",
      retryable: true,
      hint: expect.not.stringMatching(/hub connect/i)
    });
  });

  it("does not disguise an unclassified binding bug as backend unavailability", () => {
    expect(bindingProblemFromCause(new TypeError("bad binding state"))).toEqual({
      code: "command_error",
      message: "bad binding state",
      retryable: false
    });
  });

  it("makes transient backend failures retryable without prescribing hub connect", () => {
    const problem = backendUnavailableProblem("store_hydration_failed");
    expect(problem).toEqual({
      code: "backend_unavailable",
      message: "The hub backend is temporarily unavailable.",
      hint: "Retry; run 'hub doctor' if it persists.",
      retryable: true,
      diagnosticRef: "store_hydration_failed"
    });
    expect(JSON.stringify(problem)).not.toMatch(/hub connect/i);
  });

  it("reserves the hub connect hint for an authoritative stale binding", () => {
    expect(staleBindingProblem()).toEqual({
      code: "stale_binding",
      message: "The repository binding does not resolve to an available hub scope.",
      hint: "Run 'hub connect' to refresh the repository binding.",
      retryable: false
    });
  });

  // G050: stale_binding used to be a catch-all with one fixed sentence, so a flag/binding
  // conflict, a token-claim conflict, and a vanished scope were indistinguishable and all
  // three advised `hub connect` — which cannot fix the flag case.
  describe("staleBindingProblem(mismatch)", () => {
    it("names the flag and the binding on a repo-binding disagreement, and advises dropping the flag", () => {
      const problem = staleBindingProblem({
        source: "repo-binding",
        field: "workspace",
        observed: "ws_flag",
        expected: "ws_bound"
      });
      expect(problem.code).toBe("stale_binding");
      expect(problem.retryable).toBe(false);
      expect(problem.message).toContain("ws_flag");
      expect(problem.message).toContain("ws_bound");
      expect(problem.message).toMatch(/\.serai\/config\.json/);
      expect(problem.hint).toMatch(/Drop --workspace/);
      expect(problem.hint).toMatch(/hub connect/i);
      expect(problem.mismatch).toEqual({
        source: "repo-binding",
        field: "workspace",
        observed: "ws_flag",
        expected: "ws_bound"
      });
    });

    it("names the binding and the durable token on a token-claim disagreement", () => {
      const problem = staleBindingProblem({
        source: "token-claim",
        field: "workspace",
        observed: "ws_bound",
        expected: "ws_token"
      });
      expect(problem.message).toContain("ws_bound");
      expect(problem.message).toContain("ws_token");
      expect(problem.message).toMatch(/durable agent token/i);
      expect(problem.hint).toMatch(/hub connect/i);
      expect((problem.mismatch as Record<string, unknown>).source).toBe("token-claim");
    });

    it("reports the scope-lookup leg without an expected id and says the scope did not resolve", () => {
      const problem = staleBindingProblem({
        source: "scope-lookup",
        field: "project",
        observed: "proj_gone"
      });
      expect(problem.message).toContain("proj_gone");
      expect(problem.message).toMatch(/does not resolve to an available hub scope/);
      expect(problem.hint).toMatch(/hub connect/i);
      expect(problem.mismatch).toEqual({ source: "scope-lookup", field: "project", observed: "proj_gone" });
      expect(JSON.stringify(problem)).not.toContain("expected");
    });

    it.each([
      ["repo-binding", "project"],
      ["token-claim", "workspace"],
      ["scope-lookup", "workspace"]
    ] as const)("renders <unset> rather than undefined for a missing %s/%s id", (source, field) => {
      const problem = staleBindingProblem({ source, field });
      expect(problem.message).not.toContain("undefined");
      expect(problem.message).toContain("<unset>");
      expect(problem.mismatch).toEqual({ source, field });
    });
  });

  describe("missingArgumentValueProblem", () => {
    it("classifies a blank scope flag as a missing argument, not a stale binding", () => {
      const problem = missingArgumentValueProblem("workspace");
      expect(problem.code).toBe("missing_or_empty_argument");
      expect(problem.flag).toBe("workspace");
      expect(problem.retryable).toBe(false);
      expect(problem.message).toBe("--workspace was passed with an empty value.");
      expect(problem.hint).toMatch(/ONE line expands to empty/);
    });

    it("does not advise hub connect (it cannot fix an empty flag)", () => {
      expect(JSON.stringify(missingArgumentValueProblem("project"))).not.toMatch(/hub connect/i);
    });
  });

  it.each([
    ["timeout", new Error("TimeoutError: The operation was aborted due to timeout"), true],
    ["connection reset", { code: "ECONNRESET", message: "PostgREST request failed" }, true],
    ["PostgREST 503", { status: 503, message: "PostgREST request failed" }, true],
    ["genuine not-found", { status: 404, message: "Workflow task was not found in scope." }, false],
    ["genuine auth failure", { status: 401, message: "Invalid JWT: authentication failed" }, false]
  ])("uses the authoritative retry verdict for %s", (_name, error, retryable) => {
    const problem = bindingProblemFromCause(error);
    expect(problem.retryable).toBe(retryable);
    expect(Boolean(problem.hint?.match(/\bretr(?:y|ies|ied|ying)\b/i))).toBe(retryable);
  });

  it("removes caller-stamped retry prose from a non-retryable error", () => {
    const problem = asCliProblem(new Error("permission denied for table workflow_tasks"), {
      hint: "Retry shortly.",
      retryable: true
    });
    expect(problem.retryable).toBe(false);
    expect(JSON.stringify(problem)).not.toMatch(/\bretr(?:y|ies|ied|ying)\b/i);
  });

  it("surfaces an enrollment-wrapped infrastructure timeout as backend unavailability", () => {
    let caught: unknown;
    try {
      throw new Error("agent token enrollment failed: TimeoutError while resolving workspace");
    } catch (error) {
      caught = error;
    }

    const problem = bindingProblemFromCause(caught);
    expect(problem).toMatchObject({ code: "backend_unavailable", retryable: true });
    expect(`${problem.code} ${problem.message}`).not.toMatch(/identity|enrollment|token/i);
  });

  it("repairs inconsistent handler payloads from the root cause instead of trusting their stamp", () => {
    const problem = cliProblemFromPayload({
      error: {
        code: "identity_enrollment_failed",
        message: "token enrollment failed: PostgREST request returned 503",
        hint: "Run hub connect; do not retry.",
        retryable: false
      }
    });
    expect(problem).toMatchObject({
      code: "backend_unavailable",
      message: "The hub backend is temporarily unavailable.",
      retryable: true
    });
    expect(problem?.hint).toMatch(/^Retry;/);
  });
});

describe("truncated UUID guidance", () => {
  it.each(["5efc3789", "5efc3789-1234", "abcdef12-3456-7890"])(
    "recognizes the truncated id %s",
    (value) => {
      expect(truncatedIdHint(value)).toBe("This looks truncated — pass the full UUID.");
    }
  );

  it.each(["short", "not-an-id", "00000000-0000-4000-8000-000000000000"])(
    "does not label %s as truncated",
    (value) => {
      expect(truncatedIdHint(value)).toBeUndefined();
    }
  );
});

describe("CliProblem renderer", () => {
  it("normalizes directly constructed problems before rendering", () => {
    const outputs: string[] = [];
    renderCliProblem(normalizeCliProblem({
      code: "identity_enrollment_failed",
      message: "token enrollment failed: TimeoutError",
      hint: "Run hub connect; do not retry.",
      retryable: false
    }), {
      json: true,
      write: (output) => outputs.push(output),
      setExitCode: () => undefined
    });
    const rendered = parseProblem(outputs[0] ?? "");
    expect(rendered.error).toMatchObject({ code: "backend_unavailable", retryable: true });
    expect(`${rendered.error.code} ${rendered.error.message}`).not.toMatch(/identity|enrollment|token/i);
  });

  it("normalizes legacy handler errors while preserving structured detail fields", () => {
    // Integration fix (usability-w0w1): flattening handler envelopes dropped sibling
    // contracts' structured fields (completion-contract problems/requiredShape). The
    // normalizer owns the five envelope keys and passes every other field through.
    expect(cliProblemFromPayload({
      error: { message: "Completion failed.", problems: ["diagnostic missing"] }
    })).toEqual({
      code: "command_error",
      message: "Completion failed.",
      retryable: false,
      problems: ["diagnostic missing"]
    });
  });

  it.each([true, false])("sets a non-zero exit in json=%s mode", (json) => {
    const outputs: string[] = [];
    const exits: number[] = [];
    const problem = asCliProblem(new CliProblemError({
      code: "test_problem",
      message: "The test failed.",
      hint: "Run 'hub doctor'.",
      retryable: false
    }));
    renderCliProblem(problem, {
      json,
      write: (output) => outputs.push(output),
      setExitCode: (code) => exits.push(code)
    });
    expect(exits).toEqual([1]);
    expect(outputs).toEqual([
      json
        ? JSON.stringify({ error: problem, failure: {
            ok: false, code: "INTERNAL_ERROR", category: "internal", message: "The test failed.",
            retryable: false, restartRequired: false, recovery: "Run 'hub doctor'.", doNotRetrySameRoute: false
          } })
        : "The test failed.\nfix: Run 'hub doctor'."
    ]);
  });

  it("decorates a structured JSON problem with process hydration degradation", () => {
    const outputs: string[] = [];
    const degraded = {
      facets: ["scratchpad"],
      tables: ["scratchpad_notes"],
      reason: "hydration_budget_exceeded",
      retryHint: "Retry after hub hydration recovers; required identity/policy facets were preserved."
    };
    renderCliProblem({
      code: "command_error",
      message: "The command failed.",
      retryable: false
    }, {
      json: true,
      write: (output) => outputs.push(output),
      setExitCode: () => undefined,
      decorateJsonPayload: (payload) => attachCliHydrationDegradedEnvelope(payload, degraded)
    });

    expect(JSON.parse(outputs[0] ?? "")).toEqual({
      error: {
        code: "command_error",
        message: "The command failed.",
        retryable: false
      },
      failure: {
        ok: false, code: "INTERNAL_ERROR", category: "internal", message: "The command failed.",
        retryable: false, restartRequired: false,
        recovery: "Use `diagnosticRef` to correlate the server log, then run `hub doctor` if it repeats.",
        doNotRetrySameRoute: false
      },
      degraded
    });
  });
});

describe("non-retryable retry-prose scrub", () => {
  it("scrubs retry advice from the message while keeping the factual sentence", () => {
    const problem = normalizeCliProblem(
      { code: "auth_failed", message: "Authentication failed. Retry shortly.", retryable: false },
      new Error("Authentication failed")
    );
    expect(problem.retryable).toBe(false);
    expect(problem.message).toBe("Authentication failed.");
  });

  it("falls back to a prose-free message when every sentence is retry advice", () => {
    const problem = normalizeCliProblem(
      { code: "command_error", message: "Retry shortly.", retryable: false },
      new Error("terminal failure")
    );
    expect(problem.message).toBe("The command failed; this error is not retryable.");
    expect(problem.message).not.toMatch(/\bretr(?:y|ies|ied|ying)\b/i);
  });

  it("scrubs retry prose from structured extras recursively", () => {
    const problem = normalizeCliProblem(
      {
        code: "completion_contract",
        message: "Completion rejected.",
        retryable: false,
        retry: "Retry shortly.",
        problems: ["field missing", "Please retry soon"],
        requiredShape: { note: "resend with diagnostics", advice: "retrying may help" }
      },
      new Error("Completion rejected")
    );
    expect(problem.retry).toBeUndefined();
    expect(problem.problems).toEqual(["field missing"]);
    expect(problem.requiredShape).toEqual({ note: "resend with diagnostics" });
    expect(JSON.stringify(problem)).not.toMatch(/\bretr(?:y|ies|ied|ying)\b/i);
  });

  it("keeps the retryable:true path authoritative — a transient cause overrides the stamp and keeps the retry hint", () => {
    const problem = normalizeCliProblem(
      { code: "command_error", message: "Retry shortly.", retryable: false },
      Object.assign(new Error("socket reset"), { code: "ECONNRESET" })
    );
    expect(problem).toMatchObject({
      code: "backend_unavailable",
      retryable: true,
      hint: "Retry; run 'hub doctor' if it persists."
    });
  });
});

describe("localOnlyCliProblem", () => {
  it("retains typed importer diagnostics without trusting an unexpected error's publicMessage", () => {
    const refusal = new SupabaseImportRefusalError("content_changed", { relation: "timeout", pass: 2, rows: 503 });
    const problem = localOnlyCliProblem(refusal, { code: "store_import_failed" });
    expect(problem).toMatchObject({ code: "store_import_failed", retryable: false, transient: false, message: refusal.publicMessage });
    const rendered = JSON.parse(renderCliProblem(problem, { json: true, setExitCode: () => undefined, write: () => undefined }));
    expect(rendered.error.message).toBe(refusal.publicMessage);
    const unknown = Object.assign(new Error("Unexpected failure; retry."), { publicMessage: "untrusted explanation" });
    expect(localOnlyCliProblem(unknown, { code: "store_import_failed" }).message).toBe("The command failed; this error is not retryable.");
    const unsafe = new SupabaseImportRefusalError("content_changed", { relation: "private row / contents", pass: 2, rows: 3 });
    expect(unsafe.publicMessage).not.toContain("private row");
  });

  // The messages the local cache verbs really throw; each one trips the transient classifier.
  const rollback = [
    "DLQ re-drive failed AND the rollback could not complete. Original failure: lock acquisition timed out",
    "Restored 0 of 1 generation(s) from their pre-redrive snapshots.",
    "Recover each unrestored generation by hand, then re-run the dry run before any further apply:",
    "  cp -p '/cache/outbox.dlq.pre-redrive' '/cache/outbox.dlq.jsonl'"
  ].join("\n");

  it.each([
    ["a method named after a transient word", "Unknown or non-replayable outbox method: timeout"],
    ["a live-daemon refusal whose pid reads as an HTTP status", "Refusing to apply DLQ re-drive while the sync daemon is live (pid 503). Stop the daemon first, or rerun with --force."],
    ["a failed rollback carrying manual recovery steps", rollback]
  ])("keeps %s as a non-retryable problem with the handler's message", (_label, message) => {
    // Control: the generic path does misread these as a backend outage.
    expect(asCliProblem(new Error(message))).toMatchObject({ code: "backend_unavailable", retryable: true });

    const problem = localOnlyCliProblem(new Error(message));

    expect(problem).toMatchObject({ code: "command_error", message, retryable: false, transient: false });
    expect(problem.hint).toBeUndefined();
    // The renderer normalizes once more; the message must survive that too, on both outputs.
    const json = JSON.parse(renderCliProblem(problem, { json: true, setExitCode: () => undefined, write: () => undefined })) as { error: { code: string; message: string; retryable: boolean } };
    expect(json.error).toMatchObject({ code: "command_error", message, retryable: false });
    let exit = 0;
    const human = renderCliProblem(problem, { json: false, setExitCode: (code) => { exit = code; }, write: () => undefined });
    expect(human).toBe(message);
    expect(exit).toBe(1);
  });

  it("returns the ordinary problem unchanged when the failure is not misread as transient", () => {
    const error = new Error("Refusing to drop authoritative outbox method(s): appendReceipt.");
    expect(localOnlyCliProblem(error)).toEqual(asCliProblem(error));
    expect(localOnlyCliProblem(error)).not.toHaveProperty("transient");
  });

  it("keeps a typed problem's own code and hint", () => {
    const error = new CliProblemError({ code: "invalid_arguments", message: "Bad flag.", hint: "Pass --cacheDir.", retryable: false });
    expect(localOnlyCliProblem(error)).toEqual({ code: "invalid_arguments", message: "Bad flag.", hint: "Pass --cacheDir.", retryable: false });
  });

  // A typed refusal is still a local refusal: its message can echo a value such as "timeout" too.
  it.each([
    ["a CliProblemError", (problem: { code: string; message: string; hint: string; retryable: boolean }) => new CliProblemError(problem, { cause: new Error("connection timeout 503") })],
    ["a thrown { problem } record", (problem: { code: string; message: string; hint: string; retryable: boolean }) => ({ problem })]
  ])("keeps %s whose message reads like an outage non-retryable, with its own code and hint", (_label, build) => {
    const typed = { code: "invalid_arguments", message: "--taskId must be a valid UUID (got \"timeout\").", hint: "Pass the full id.", retryable: false };
    // Control: the generic path misreads the same typed refusal as a backend outage.
    expect(asCliProblem(build(typed))).toMatchObject({ code: "backend_unavailable", retryable: true });

    for (const options of [{}, { code: "store_backup_failed" }]) {
      const problem = localOnlyCliProblem(build(typed), options);
      expect(problem).toEqual({ ...typed, transient: false });
      const json = JSON.parse(renderCliProblem(problem, { json: true, setExitCode: () => undefined, write: () => undefined })) as { error: Record<string, unknown> };
      expect(json.error).toMatchObject({ code: "invalid_arguments", message: typed.message, retryable: false });
    }
  });

  it("uses the caller's code and keeps the failure's structured fields when it reads like an outage", () => {
    const error = Object.assign(new Error("Migration source must be a regular, non-symlink file: timeout.jsonl"), {
      status: 503,
      migrationStatus: "failed",
      stages: ["read"]
    });
    expect(asCliProblem(error, { code: "store_migration_failed" })).toMatchObject({ code: "backend_unavailable", retryable: true });

    expect(localOnlyCliProblem(error, { code: "store_migration_failed" })).toEqual({
      status: 503,
      migrationStatus: "failed",
      stages: ["read"],
      transient: false,
      code: "store_migration_failed",
      message: "Migration source must be a regular, non-symlink file: timeout.jsonl",
      retryable: false
    });
    // Without a caller code the rebuilt problem stays the generic one, as before.
    expect(localOnlyCliProblem(error)).toMatchObject({ code: "command_error", retryable: false, stages: ["read"] });
  });

  it("uses the caller's code for an ordinary failure and lets the failure's own flag not override the local verdict", () => {
    expect(localOnlyCliProblem(new Error("Bad flag."), { code: "invalid_arguments" }))
      .toEqual({ code: "invalid_arguments", message: "Bad flag.", retryable: false });
    const flagged = Object.assign(new Error("lock busy"), { transient: true });
    expect(localOnlyCliProblem(flagged, { code: "store_backup_failed" }))
      .toEqual({ transient: false, code: "store_backup_failed", message: "lock busy", retryable: false });
  });

  it("still redacts a credential in the kept message", () => {
    const secret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
    const problem = localOnlyCliProblem(new Error(`Unknown or non-replayable outbox method: timeout ${secret}`));
    expect(problem.retryable).toBe(false);
    expect(JSON.stringify(problem)).not.toContain(secret);
  });

  it.each([[undefined], [null], [42]])("falls back to the generic message for a non-error throw (%s)", (thrown) => {
    expect(localOnlyCliProblem(thrown)).toEqual({ code: "command_error", message: "The command failed.", retryable: false });
  });
});

describe("surface-less store selection problems", () => {
  it.each([
    ["binding lookup", () => unsetStoreBindingProblem(
      { source: "scope-lookup", field: "project", observed: "proj_bound" },
      { noSurfaceSelectedStore: true }
    )],
    ["workspace lookup", () => unsetStoreWorkspaceProblem(
      "ws_bound",
      [],
      { noSurfaceSelectedStore: true }
    )]
  ])("names --surface for a %s without borrowing another surface's store", (_label, makeProblem) => {
    const problem = makeProblem();
    expect(problem.message).toBe("The repository binding cannot be verified because no durable store was selected for this surface-less command.");
    expect(problem.hint).toMatch(/^Pass --surface <surface> to select that surface's recorded local store/);
    expect(`${problem.message} ${problem.hint}`).not.toMatch(/claude-code|codex|another surface/);
    expect(problem.retryable).toBe(false);
  });

  it("keeps the code and fields callers branch on", () => {
    const mismatch = { source: "scope-lookup", field: "project", observed: "proj_bound" } as const;
    expect(unsetStoreBindingProblem(mismatch, { noSurfaceSelectedStore: true })).toMatchObject({
      code: unsetStoreBindingProblem(mismatch).code,
      mismatch
    });
    expect(unsetStoreWorkspaceProblem("ws_bound", ["ws_other"], { noSurfaceSelectedStore: true })).toMatchObject({
      code: "unknown_workspace",
      workspaceId: "ws_bound",
      availableWorkspaces: ["ws_other"]
    });
  });

  it("leaves the configured-surface narrative unchanged without the option", () => {
    const mismatch = { source: "scope-lookup", field: "workspace", observed: "ws_bound" } as const;
    expect(unsetStoreBindingProblem(mismatch, {})).toEqual(unsetStoreBindingProblem(mismatch));
    expect(unsetStoreBindingProblem(mismatch).message).toMatch(/no durable store is configured in this process/);
  });
});
