/**
 * Surface-native hook output rendering: the per-host wire formats a hook process prints (Claude
 * Code JSON, Codex exit-2 + stderr block and PermissionRequest answer, the Hermes/OpenClaw
 * envelope, context injection, Stop). Pure functions of a decision; split out of
 * harness-enforcement.ts (A-HENF-1) so a hook-output contract change is reviewed here, apart from
 * classification policy. Imports from harness-enforcement.ts must stay type-only: a runtime edge
 * would be an ESM cycle on the hook hot path (apps/cli/test/hook-import-graph.test.ts pins it).
 */
import { SKILL_REPAIR_CONFIRMATION_LINE_PREFIX } from "./skill-closeout-enforcement.js";
import { countTokens } from "./tokenizer.js";
import type { HarnessPreToolDecision } from "./harness-enforcement.js";
import type { AgentSurface, HookEvaluation, HookEventName } from "./types.js";

export interface HarnessHookOutput {
  /** What to write to stdout (the harness reads this). Empty string = emit nothing. */
  stdout: string;
  /** Process exit code. 0 unless a surface signals a block via exit code. */
  exitCode: number;
  /** Optional stderr feedback (Codex/legacy block channel). */
  stderr?: string;
}

const EMPTY_OUTPUT: HarnessHookOutput = { stdout: "", exitCode: 0 };

/** Maximum JSON characters copied into a human-facing governed call line. */
export const GOVERNED_REWRITE_RENDER_BUDGET = 4_096;

export function renderGovernedRewriteLine(
  rewrite: NonNullable<HarnessPreToolDecision["governedRewrite"]>,
  surface: "mcp" | "codex" = "mcp"
): string {
  if (rewrite.tool === "hub_search_external_memory") {
    const serializedInput = JSON.stringify(rewrite.input);
    const command = `\`hub_search_external_memory(${serializedInput})\``;
    return command.length <= GOVERNED_REWRITE_RENDER_BUDGET
      ? command
      : "`hub_search_external_memory(governedRewrite.input)` — use the structured scoped query.";
  }
  if (rewrite.tool === "hub_record_memory_offload_candidate") {
    const serializedInput = JSON.stringify(rewrite.input);
    if (serializedInput.length <= GOVERNED_REWRITE_RENDER_BUDGET) return `\`${rewrite.tool}(${serializedInput})\``;
    return `\`${rewrite.tool}(governedRewrite.input)\` — use the structured governedRewrite.input.`;
  }
  if (rewrite.tool === "hub_invoke_host_command") {
    const serializedInput = JSON.stringify(rewrite.input);
    const inline = surface === "codex"
      ? `\`hub invoke-host-command --input '${serializedInput.replace(/'/g, `'"'"'`)}' --json\``
      : `\`hub_invoke_host_command(${serializedInput})\``;
    if (inline.length <= GOVERNED_REWRITE_RENDER_BUDGET) return inline;
    const prefix = (
      `\`${surface === "codex" ? "hub invoke-host-command --input '<governedRewrite.input>' --json" : "hub_invoke_host_command(governedRewrite.input)"}\` — request exceeds the ` +
      `${GOVERNED_REWRITE_RENDER_BUDGET}-character rendering budget; use the structured governedRewrite.input. Preview: `
    );
    const previewBudget = Math.max(0, GOVERNED_REWRITE_RENDER_BUDGET - prefix.length - 1);
    return `${prefix}${serializedInput.slice(0, previewBudget)}…`;
  }
  if (surface === "codex") {
    const input = rewrite.input;
    const toolInput = JSON.stringify(input.toolInput ?? {});
    const shellInput = `'${toolInput.replace(/'/g, `'"'"'`)}'`;
    if ("toolName" in input) {
      const command = `\`hub invoke-tool --tool ${input.toolName} --input ${shellInput} --json\``;
      if (command.length <= GOVERNED_REWRITE_RENDER_BUDGET) return command;
    } else {
      return (
        `\`hub invoke-tool --connection ${input.connectionRef} --providerTool ${input.providerToolName} ` +
        `--input ${shellInput} --json\``
      );
    }
  }
  const renderedInput = "toolName" in rewrite.input
    ? rewrite.input
    : {
        connectionRef: rewrite.input.connectionRef,
        providerToolName: rewrite.input.providerToolName,
        arguments: rewrite.input.toolInput
      };
  const serializedInput = JSON.stringify(renderedInput);
  if (serializedInput.length <= GOVERNED_REWRITE_RENDER_BUDGET) {
    return `\`hub_invoke_tool(${serializedInput})\``;
  }
  const preview = serializedInput.slice(0, GOVERNED_REWRITE_RENDER_BUDGET);
  return (
    "`hub_invoke_tool(governedRewrite.input)` — arguments exceed the " +
    `${GOVERNED_REWRITE_RENDER_BUDGET}-character rendering budget; use the structured ` +
    `governedRewrite.input with the original args object. Preview: ${preview}…`
  );
}

function advisoryGovernedTeachBlock(
  decision: HarnessPreToolDecision,
  surface: "mcp" | "codex"
): string | undefined {
  if (
    decision.category !== "advisory-allow" ||
    !decision.governedRewrite ||
    decision.showGovernedTeachBlock !== true
  ) return undefined;
  return [
    "Serai: a governed route exists for this call.",
    renderGovernedRewriteLine(decision.governedRewrite, surface),
    "Advisory mode: proceeding either way; receipt recorded."
  ].join("\n");
}

/**
 * Claude Code PreToolUse output. `allow` deliberately emits NOTHING so we never
 * suppress the user's own permission prompts - Serai only ever *adds* deny/ask.
 */
export function renderClaudeCodePreTool(decision: HarnessPreToolDecision): HarnessHookOutput {
  if (decision.permission === "allow") {
    const additionalContext = advisoryGovernedTeachBlock(decision, "mcp");
    if (!additionalContext) return EMPTY_OUTPUT;
    const body = {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        additionalContext,
        governedRewrite: decision.governedRewrite
      }
    };
    return { stdout: `${JSON.stringify(body)}\n`, exitCode: 0 };
  }
  const permissionDecision = decision.permission === "deny" ? "deny" : "ask";
  const reason = decision.governedRewrite
    ? `${renderGovernedRewriteLine(decision.governedRewrite)}\n${decision.reason}`
    : decision.reason;
  const body = {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision,
      permissionDecisionReason: reason,
      ...(decision.governedRewrite ? { governedRewrite: decision.governedRewrite } : {})
    }
  };
  return { stdout: `${JSON.stringify(body)}\n`, exitCode: 0 };
}

/**
 * Codex PreToolUse output. Codex's JSON contract is less stable across versions,
 * so a block is signalled both as a decision object on stdout AND a non-zero exit
 * with the reason on stderr - the universal "block" channel hook runners honor.
 *
 * Codex PreToolUse has **no binding `ask`** (dogfood-recon R7): an advisory ask
 * (exit 0) lets the session silently continue past a needs_approval gate. So both
 * `deny` and `needs_approval` (ask) map to a binding block here — governed tools
 * fail closed. For needs_approval the message tells the agent to obtain approval
 * through the hub and retry; intercepting Codex's native prompt via a
 * `PermissionRequest` hook is the remaining, separable half of R7.
 */
export function renderCodexPreTool(decision: HarnessPreToolDecision): HarnessHookOutput {
  if (decision.permission === "allow") {
    const teachBlock = advisoryGovernedTeachBlock(decision, "codex");
    return teachBlock ? { stdout: `${teachBlock}\n`, exitCode: 0 } : EMPTY_OUTPUT;
  }
  const reasonText = decision.reason;
  // P2.B5: an approval-class decision (governed needs_approval carries permission "deny"
  // here precisely because Codex has no binding ask) ships its machine-readable recovery —
  // the exact approval command + governed retry — both structurally (stdout JSON) and in
  // the prose reason (the only channel a thin exit-code runner surfaces). A plain deny
  // stays a deny: there is nothing to recover.
  const baseReason = decision.recovery
    ? `${reasonText} — Codex cannot pause for approval inline. Start with \`${decision.recovery.command}\`; when it returns resumeHandle, obtain approval and run \`${decision.recovery.resumeCommand}\`. Compatibility fallback: \`${decision.recovery.retryCommand}\`.`
    : decision.permission === "deny"
      ? reasonText
      : `${reasonText} — Codex cannot pause for approval inline; request approval via the hub, then retry the tool.`;
  const reason = decision.governedRewrite
    ? `${renderGovernedRewriteLine(decision.governedRewrite, "codex")}\n${baseReason}`
    : baseReason;
  const body = {
    decision: "block",
    reason,
    ...(decision.governedRewrite ? { governedRewrite: decision.governedRewrite } : {}),
    ...(decision.recovery ? { recovery: decision.recovery } : {})
  };
  return { stdout: `${JSON.stringify(body)}\n`, exitCode: 2, stderr: reason };
}

/**
 * Hermes (and the OpenClaw automation runtime) PreToolUse output. Hermes is a
 * programmable runtime whose own middleware consumes this envelope and enforces it
 * around its tool dispatcher, so — unlike Codex, which has no binding inline `ask` —
 * it CAN honour a real `ask` by pausing for hub approval instead of collapsing it to
 * a block. The decision is a self-describing `hookSpecificOutput` block: the same
 * hookEventName / permissionDecision shape Claude Code uses, plus the machine-stable
 * `requiredAction` and `category` the Hermes plugin routes on (e.g. request_approval
 * -> open an approval, route_tool_through_hub -> call hub_invoke_tool). A `deny` ALSO
 * exits 2 with the reason on stderr, so a thin runner that only inspects the exit code
 * still fails closed; an `ask` stays exit 0 (a checkpoint, not a brick); an `allow`
 * emits nothing so Serai never suppresses the runtime's own permission prompts.
 */
export function renderHermesPreTool(decision: HarnessPreToolDecision): HarnessHookOutput {
  if (decision.permission === "allow") return EMPTY_OUTPUT;
  const permissionDecision = decision.permission === "deny" ? "deny" : "ask";
  const reason = decision.reason;
  const body = {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision,
      permissionDecisionReason: reason,
      requiredAction: decision.requiredAction,
      category: decision.category,
      // P2.B5: machine-readable approval recovery — the Hermes/OpenClaw middleware can open
      // the approval and schedule the governed retry without parsing prose.
      ...(decision.recovery ? { recovery: decision.recovery } : {})
    }
  };
  const stdout = `${JSON.stringify(body)}\n`;
  return permissionDecision === "deny" ? { stdout, exitCode: 2, stderr: reason } : { stdout, exitCode: 0 };
}

export function renderPreToolOutput(surface: AgentSurface, decision: HarnessPreToolDecision): HarnessHookOutput {
  if (surface === "codex") return renderCodexPreTool(decision);
  // Automation runtimes consume the Hermes envelope (binding deny via exit 2, real ask).
  if (surface === "hermes" || surface === "openclaw") return renderHermesPreTool(decision);
  return renderClaudeCodePreTool(decision);
}

/**
 * Codex PermissionRequest output (dogfood-recon R7). PermissionRequest fires
 * after PreToolUse when Codex's *native* permission system would prompt the
 * user; this hook intercepts that prompt and answers with the hub's own policy
 * decision. A hub-allowed tool returns `behavior: "allow"` so the user is not
 * double-prompted; anything the hub does not allow (deny / needs_approval)
 * returns `behavior: "deny"` so the gate holds even if the tool slipped past
 * PreToolUse. The contract shape is Codex's documented PermissionRequest output.
 *
 * ADVISORY ABSTENTION: an `advisory-allow` is NOT an affirmative authorization —
 * the hub recommended a gate but is not enforcing it under advisory posture. We
 * must ABSTAIN (emit nothing) so Codex's own native permission prompt still fires;
 * advisory means "Serai adds nothing, native permissions apply on top". Answering
 * `behavior: "allow"` here would suppress that native prompt for a tool the hub
 * itself flagged (e.g. a downgraded destructive shell) — the opposite of intent.
 */
export function renderCodexPermissionRequest(decision: HarnessPreToolDecision): HarnessHookOutput {
  if (decision.category === "advisory-allow" || decision.category === "host-native-allow") return EMPTY_OUTPUT;
  if (decision.permission === "allow" && decision.authoritySource === "mirror") return EMPTY_OUTPUT;
  const behavior = decision.permission === "allow" ? "allow" : "deny";
  const reasonText = decision.reason;
  // P2.B5: the PermissionRequest contract shape is Codex's, so recovery rides the message
  // prose — still exact commands, not a vague "request approval" hint. (Approval-class
  // decisions are detected via `recovery`, not permission: governed needs_approval carries
  // permission "deny" on Codex.)
  const message =
    behavior === "deny" && decision.recovery
      ? `${reasonText} — Start with \`${decision.recovery.command}\`; when it returns resumeHandle, obtain approval and run \`${decision.recovery.resumeCommand}\`. Compatibility fallback: \`${decision.recovery.retryCommand}\`.`
      : behavior === "deny" && decision.permission !== "deny"
        ? `${reasonText} — request approval via the hub, then retry.`
        : reasonText;
  const body = { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior, message } } };
  return { stdout: `${JSON.stringify(body)}\n`, exitCode: 0 };
}

/**
 * SessionStart/UserPromptSubmit context injection. Non-empty context is folded
 * into the agent's turn via `hookSpecificOutput.additionalContext`.
 *
 * Both Claude Code and Codex consume this exact shape (dogfood-recon R9), so it
 * is surface-agnostic. Codex SessionStart previously ran the `--json` receipt
 * path, whose blob Codex ignores for context — the model went in blind. Routing
 * Codex through this path is "a capability we had but did not use".
 *
 * Exception: Claude Code's hook-output schema has no PostCompact
 * hookSpecificOutput variant, so a JSON emission fails validation and the
 * harness discards the whole output (live finding, 2026-07-11). The identical
 * restore block already lands via SessionStart source=compact, so on that
 * surface/event the JSON channel is redundant — emit plain text, which stays
 * visible in transcripts without tripping validation. Codex keeps the JSON
 * shape.
 */
export function renderHarnessContext(
  eventName: HookEventName,
  additionalContext: string,
  surface?: AgentSurface
): HarnessHookOutput {
  if (!additionalContext.trim()) return EMPTY_OUTPUT;
  if (surface === "claude-code" && eventName === "PostCompact") {
    return { stdout: `${additionalContext}\n`, exitCode: 0 };
  }
  const body = { hookSpecificOutput: { hookEventName: eventName, additionalContext } };
  return { stdout: `${JSON.stringify(body)}\n`, exitCode: 0 };
}

/**
 * Claude Code Stop output. Default is NON-blocking: the closeout (skill-forge
 * capture) has already run server-side, which is the enforcement. Hard-blocking a
 * Stop risks an infinite stop->block->stop loop, so it is opt-in.
 *
 * The advisory reminder is NOT free. It leaves on Claude Code's
 * `hookSpecificOutput.additionalContext` channel (see {@link renderHarnessContext}),
 * which Claude Code injects into the transcript and CONTINUES THE TURN with — the
 * model answers, that answer ends, and Stop fires again. So one reminder costs one
 * model turn, and a reminder that is still owed on the next Stop costs another, and
 * another: a self-sustaining loop (STOP-REM-1, live 2026-09-18 — 13 Stops in five
 * minutes, ~2 s apart, while the once-per-session marker was never persisted).
 *
 * `stop_hook_active` is Claude Code's own "this Stop is a re-fire" flag. Passing it
 * through `options.stopHookActive` bounds the reminder to ONE turn regardless of
 * whether the marker landed: a re-fired Stop renders nothing at all. It is the same
 * flag `resolveCloseoutBlockDecision` already trusts as guard 1 of the block
 * protocol, so the advisory path now honours the bound the blocking path always had.
 */
export function renderClaudeCodeStop(
  block: boolean,
  reason: string,
  closeout: Pick<HookEvaluation, "skillOutcomesReminder" | "opportunisticSkillForgeAggregation"> = {},
  options: { stopHookActive?: boolean } = {}
): HarnessHookOutput {
  // Blocking is deliberately resolved first and stays byte-identical: advisory
  // context must never change Claude Code's bounded block_once protocol. In practice
  // `block && stopHookActive` cannot happen (the block guard returns unblocked on a
  // re-fire), but if a caller ever passes both, block still wins — do not reorder.
  if (block) return { stdout: `${JSON.stringify({ decision: "block", reason })}\n`, exitCode: 0 };
  // The re-wake bound: this Stop IS the turn a previous reminder bought. Emitting
  // anything here — reminder or aggregation line — buys another one.
  if (options.stopHookActive === true) return EMPTY_OUTPUT;
  if (!closeout.skillOutcomesReminder) return EMPTY_OUTPUT;

  // autoskill-0912 D11: the reminder IS the observed closeout report plus one correction verb
  // (`renderSessionSkillCloseoutLines`), already split and already inside its per-line budget. The
  // old " — " split existed to strip the trailing explanation off the prefilled `--skillOutcomes`
  // command; keep it only as the fallback for a caller that still hands over a single-line form.
  const reminderLines = closeout.skillOutcomesReminder.lines?.length
    ? [...closeout.skillOutcomesReminder.lines]
    : (() => {
        const commandEnd = closeout.skillOutcomesReminder!.howTo.indexOf(" — ");
        return [(commandEnd === -1
          ? closeout.skillOutcomesReminder!.howTo
          : closeout.skillOutcomesReminder!.howTo.slice(0, commandEnd)).trim()];
      })();
  const aggregationLines: string[] = [];
  const aggregation = closeout.opportunisticSkillForgeAggregation;
  if (aggregation) {
    if (aggregation.triggered) {
      const persisted = aggregation.persisted ?? 0;
      aggregationLines.push(
        `Skill Forge aggregation: processed ${aggregation.observationCount} observations and persisted ${persisted} ${persisted === 1 ? "cluster" : "clusters"}; review with hub context-frame --include skillForgeClusters --json.`
      );
    } else if (aggregation.degraded) {
      const detail = (aggregation.error ?? aggregation.reason ?? "aggregation error").replace(/\s+/g, " ").slice(0, 120);
      aggregationLines.push(`Skill Forge aggregation: degraded (${detail}); retry with hub skill-forge --json after rating.`);
    } else if (aggregation.reason === "below-threshold" && aggregation.threshold !== undefined) {
      aggregationLines.push(`Skill Forge aggregation: ${aggregation.observationCount}/${aggregation.threshold} observations; keep recording rated outcomes.`);
    } else if (aggregation.reason === "not-fresh") {
      aggregationLines.push(`Skill Forge aggregation: current for ${aggregation.observationCount} observations; no new aggregation needed.`);
    } else {
      aggregationLines.push(`Skill Forge aggregation: did not run (${aggregation.reason ?? "not eligible"}).`);
    }
  }
  let lines = ["Serai closeout reminder:", ...reminderLines, ...aggregationLines];
  // The ordinary literal JSON is easiest to edit, but grows linearly with both
  // the slug and the four-choice placeholder. For unusually large sessions,
  // keep the rendered block bounded by emitting a copy-pasteable, session-
  // resolving command: its first hook-stop rebuilds the exact reminder from
  // persisted session loads, then the Node step executes that command with a
  // neutral prefill for every loaded slug. This retains complete outcome
  // coverage without trying to encode an unbounded slug list in bounded text.
  const stopReminderTokenCap = 450;
  if (countTokens(lines.join("\n"), "mixed") > stopReminderTokenCap) {
    // An unusually large session: the per-slug rows are what grow, and they are the detail the
    // agent needs least — the correction verb is the part it may act on. Keep the last line (the
    // contract sentence) and collapse the rows to their count, so the block stays bounded without
    // encoding an unbounded slug list or re-introducing an executable prefill.
    const slugRows = reminderLines.filter((line) => line.startsWith("skills: "));
    // Count from the reminder's own loaded set, never from the rows: a caller that handed over a
    // single-line legacy form has no rows, and "0 loaded this session" would be a false claim.
    const loadedCount = closeout.skillOutcomesReminder.loadedSkills.length || slugRows.length;
    // The repair-confirmation ask is short and is the one line here the agent may act on beyond the
    // correction verb, and the hub marks it asked once rendered — so it survives the collapse.
    const askLines = reminderLines.filter((line) => line.startsWith(SKILL_REPAIR_CONFIRMATION_LINE_PREFIX));
    const lastLine = reminderLines[reminderLines.length - 1];
    const contractLine = lastLine && !lastLine.startsWith(SKILL_REPAIR_CONFIRMATION_LINE_PREFIX) ? lastLine : undefined;
    const compactAggregation = aggregation
      ? `Skill Forge: ${aggregation.observationCount} observations; ${aggregation.triggered ? `${aggregation.persisted ?? 0} persisted` : aggregation.degraded ? "degraded" : aggregation.reason ?? "not eligible"}.`
      : undefined;
    lines = [
      "Serai closeout reminder:",
      `skills: ${loadedCount} loaded this session (rows omitted to stay in budget)`,
      ...askLines,
      contractLine && contractLine !== slugRows[slugRows.length - 1] ? contractLine : undefined,
      compactAggregation
    ].filter((line): line is string => Boolean(line));
  }
  return renderHarnessContext("Stop", lines.join("\n"), "claude-code");
}
