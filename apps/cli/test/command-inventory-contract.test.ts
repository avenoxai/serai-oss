import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { buildDelegationBrief, createDemoDataset, InMemoryHubStore, reservedSkillVerbNames } from "@serai/core";
import { commands } from "../src/cli-help.js";
import { cliDispatchHydrationOptionsForLabel, commandVariantFor } from "../src/dispatch/helpers.js";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const indexPath = resolve(cliRoot, "src/index.ts");
const delegationSkillPath = resolve(cliRoot, "../../.agents/skills/serai-delegation/SKILL.md");

/**
 * Commands intentionally handled by an early-return branch in `run()` instead of dispatch(). The
 * cache parent and local repair verbs remain explicit here rather than becoming a broad exception
 * for every cache-family command; lifecycle commands still have to resolve to dispatch cases.
 */
const EXPECTED_EARLY_HANDLERS = new Set([
  "bypass",
  "help",
  "commands",
  "mcp:serve",
  "harness-version",
  "store-backup",
  "store-inspect",
  "store-recovery-identity",
  "store-restore-rehearse",
  "store-backup-policy",
  "store-migrate",
  "cache",
  "cache:doctor",
  "cache:triage-outbox",
  "cache:redrive-dlq",
  "cache:ack-dlq-loss"
]);

/**
 * Top-level switch labels in dispatch() plus early-return handlers in run(). AST bounds matter here:
 * a command name in a comment, diagnostic comparison, or unrelated nested switch must not satisfy
 * the inventory contract. Reading source is the point: this guards inventory↔dispatch wiring.
 */
function dispatchCaseLabels(source: string): Set<string> {
  const sourceFile = ts.createSourceFile("index.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const methods = new Map<string, ts.MethodDeclaration>();
  function findHubMethods(node: ts.Node): void {
    if (ts.isClassDeclaration(node) && node.name?.text === "Hub") {
      for (const member of node.members) {
        if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name)) methods.set(member.name.text, member);
      }
      return;
    }
    ts.forEachChild(node, findHubMethods);
  }
  findHubMethods(sourceFile);

  const run = methods.get("run")?.body;
  const dispatch = methods.get("dispatch")?.body;
  if (!run || !dispatch) throw new Error("could not locate Hub.run() and Hub.dispatch() in src/index.ts");

  const labels = new Set<string>();
  for (const statement of dispatch.statements) {
    if (!ts.isSwitchStatement(statement) || !ts.isIdentifier(statement.expression) || statement.expression.text !== "command") continue;
    for (const clause of statement.caseBlock.clauses) {
      if (ts.isCaseClause(clause) && ts.isStringLiteral(clause.expression)) labels.add(clause.expression.text);
    }
  }

  function hasBranchReturn(node: ts.Node): boolean {
    // A nested validation return does not make the surrounding branch a command handler.
    const terminal = ts.isBlock(node) ? node.statements.at(-1) : node;
    return terminal !== undefined && ts.isReturnStatement(terminal);
  }
  function earlyCommandNames(node: ts.Node): string[] {
    const names: string[] = [];
    function visit(candidate: ts.Node): void {
      if (ts.isParenthesizedExpression(candidate)) {
        visit(candidate.expression);
        return;
      }
      if (ts.isBinaryExpression(candidate) &&
        (candidate.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
          candidate.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
        visit(candidate.left);
        visit(candidate.right);
        return;
      }
      if (ts.isCallExpression(candidate) && !candidate.questionDotToken &&
        ts.isPropertyAccessExpression(candidate.expression) && !candidate.expression.questionDotToken &&
        candidate.expression.name.text === "includes" && ts.isArrayLiteralExpression(candidate.expression.expression) &&
        candidate.expression.expression.elements.every(ts.isStringLiteral) && candidate.arguments.length === 1) {
        const selector = candidate.arguments[0];
        if (selector && ((ts.isIdentifier(selector) && selector.text === "commandVariant") ||
          (ts.isPropertyAccessExpression(selector) && ts.isIdentifier(selector.expression) &&
            selector.expression.text === "args" && selector.name.text === "command"))) {
          for (const element of candidate.expression.expression.elements) {
            if (ts.isStringLiteral(element)) names.push(element.text);
          }
        }
        return;
      }
      if (
        ts.isBinaryExpression(candidate) && candidate.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
        ts.isStringLiteral(candidate.right) &&
        ((ts.isPropertyAccessExpression(candidate.left) && ts.isIdentifier(candidate.left.expression) &&
          candidate.left.expression.text === "args" && candidate.left.name.text === "command") ||
          (ts.isIdentifier(candidate.left) && candidate.left.text === "commandVariant"))
      ) names.push(candidate.right.text);
    }
    visit(node);
    return names;
  }
  function invokesDispatch(node: ts.Node): boolean {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
      node.expression.expression.kind === ts.SyntaxKind.ThisKeyword && node.expression.name.text === "dispatch") return true;
    let found = false;
    ts.forEachChild(node, (child) => { if (invokesDispatch(child)) found = true; });
    return found;
  }
  for (const statement of run.statements) {
    if (invokesDispatch(statement)) break;
    if (!ts.isIfStatement(statement) || !hasBranchReturn(statement.thenStatement)) continue;
    for (const name of earlyCommandNames(statement.expression)) labels.add(name);
  }
  return labels;
}

function sourceDispatchCaseLabels(): Set<string> {
  return dispatchCaseLabels(readFileSync(indexPath, "utf8"));
}

function renderedDelegationBrief(): string {
  const store = new InMemoryHubStore(createDemoDataset());
  const delegated = store.delegateTask({
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_claude_code",
    surface: "claude-code",
    instructions: "Exercise every command rendered on the paved delegation path.",
    assignedActorId: "agent_codex",
    assignedSurface: "codex",
    laneRole: "executor",
    laneClaims: ["apps/cli/src/handlers/delegation.ts", "apps/cli/test/command-inventory-contract.test.ts"],
    now: "2026-07-12T03:00:00.000Z"
  });
  const task = store.snapshot().workflowTasks.find((candidate) => candidate.id === delegated.task.id);
  if (!task) throw new Error(`delegated fixture task ${delegated.task.id} was not persisted`);
  return buildDelegationBrief({ task, delegation: delegated.delegation });
}

function renderedTaskCommands(markdown: string): string[] {
  return [...markdown.matchAll(/`(hub task(?:-[a-z-]+| [a-z-]+)[^`\n]*)`/g)]
    .map((match) => match[1])
    .filter((command): command is string => Boolean(command));
}

function dispatchLabelForRenderedCommand(rendered: string): string {
  const argv = rendered.split(/\s+/).slice(1);
  const command = argv[0];
  if (!command) throw new Error(`could not parse rendered hub command: ${rendered}`);
  return commandVariantFor(command, argv);
}

const MUTABLE_TASK_COMMANDS = new Set([
  "task:ack",
  "task:advise",
  "task:answer",
  "task:ask",
  "task:note",
  "task-claim",
  "task-complete"
]);

describe("command inventory ↔ dispatch contract", () => {
  const labels = sourceDispatchCaseLabels();

  it("counts only bounded dispatch cases and real early-return handlers", () => {
    const fixture = `
      class Hub {
        async run() {
          // args.command === "comment-only"
          if (args.command === "warning-only") console.warn("not a handler");
          if (args.command === "early") { await handleEarly(); return; }
        }
        private async dispatch(command: string) {
          switch (command) {
            case "real": return handleReal();
            case "nested-host":
              switch (other) { case "unrelated": return false; }
          }
        }
        private async printHuman() {}
      }
    `;
    expect([...dispatchCaseLabels(fixture)].sort()).toEqual(["early", "nested-host", "real"]);
  });

  it.each([
    ['if (args.command === "removed") { if (invalid) return; console.warn("validation"); }', "conditional validation return"],
    ['if (!(args.command === "removed")) { return handleOther(); }', "negated comparison"],
    ['if (checks.some(() => args.command === "removed")) { return handleOther(); }', "callback comparison"],
    ['if (args.command === "removed" ? invalid : false) { return reportProblem(); }', "diagnostic ternary"],
    ['if (args.command === "removed") { const callback = () => { return; }; console.warn(callback); }', "callback return"],
    ['if (["removed"].includes(commandVariant)) console.warn("not a handler");', "literal membership warning"],
    ['if (!["removed"].includes(commandVariant)) { return handleOther(); }', "negated membership"],
    ['if (names.includes(commandVariant)) { return handleOther(); }', "dynamic membership"],
    ['if (["removed", ...names].includes(commandVariant)) { return handleOther(); }', "spread membership"],
    ['if (["removed"].includes(flags.commandVariant)) { return handleOther(); }', "foreign membership selector"],
    ['if (checks.some(() => ["removed"].includes(commandVariant))) { return handleOther(); }', "callback membership"],
    ['if (["removed", other].includes(commandVariant)) { return handleOther(); }', "mixed membership"],
    ['if (["removed"].includes(commandVariant, 0)) { return handleOther(); }', "membership with extra arguments"],
    ['if (["removed"].includes?.(commandVariant)) { return handleOther(); }', "optional membership call"],
    ['if (["removed"]?.includes(commandVariant)) { return handleOther(); }', "optional membership property"],
    ['if (["removed"]["includes"](commandVariant)) { return handleOther(); }', "computed membership access"]
  ])("does not count a removed handler retained only in %s (%s)", (branch) => {
    const fixture = `class Hub {
      async run() { ${branch} }
      private async dispatch(command: string) { switch (command) { case "real": return handleReal(); } }
      private async printHuman() {}
    }`;
    expect(dispatchCaseLabels(fixture).has("removed")).toBe(false);
    expect(dispatchCaseLabels(fixture).has("real")).toBe(true);
  });

  it("accepts positive logical conditions and a direct returned handler", () => {
    const fixture = `class Hub {
      async run() {
        if ((args.command === "early") && !flags.help) return handleEarly();
        if (flags.help || commandVariant === "cache:doctor") { await handleCache(); return; }
      }
      private async dispatch(command: string) { switch (command) { case "real": return handleReal(); } }
      private async printHuman() {}
    }`;
    expect([...dispatchCaseLabels(fixture)].sort()).toEqual(["cache:doctor", "early", "real"]);
  });

  it("recognizes literal membership in real early-return handlers", () => {
    const fixture = `class Hub {
      async run() {
        if (["local-a", "local-b"].includes(commandVariant)) { await handleLocal(); return; }
        if (["local-c"].includes(args.command) && !flags.help) return handleLocal();
      }
      private async dispatch(command: string) { switch (command) { case "real": return handleReal(); } }
      private async printHuman() {}
    }`;
    expect([...dispatchCaseLabels(fixture)].sort()).toEqual(["local-a", "local-b", "local-c", "real"]);
  });

  it("ignores command comparisons after dispatch has started", () => {
    const fixture = `class Hub {
      async run() {
        if (args.command === "early") return handleEarly();
        const payload = await wrap(() => this.dispatch(commandVariant));
        if (args.command === "removed") { reportDiagnostic(payload); return; }
        if (["removed-literal"].includes(commandVariant)) { reportDiagnostic(payload); return; }
      }
      private async dispatch(command: string) { switch (command) { case "real": return handleReal(); } }
      private async printHuman() {}
    }`;
    expect([...dispatchCaseLabels(fixture)].sort()).toEqual(["early", "real"]);
  });

  it.each(["", "class Hub { async run() {} }", "class Other { async run() {} private async dispatch() {} }"])(
    "fails closed when Hub method bounds are missing in %j", (source) => {
      expect(() => dispatchCaseLabels(source)).toThrow(/could not locate Hub\.run\(\) and Hub\.dispatch\(\)/);
    }
  );

  it("parsed a non-trivial set of dispatch case labels (guard against a broken parse)", () => {
    // If the AST bounds ever break, everything below would falsely pass — pin a floor.
    expect(labels.size).toBeGreaterThan(100);
  });

  // F-CLI-ADVERTISED-TOPIC-COMMANDS-UNKNOWN-001: every advertised command must actually dispatch
  // (or be a proven early-return handler). This is the class guard — it catches bare
  // topics (tool/docs/vault/extensions) and dead dashed aliases (tuning-show) that advertised but
  // fell through to the "Unknown command" default.
  it.each(commands)("advertised command %s resolves to a dispatch case or early handler", (command) => {
    const variant = commandVariantFor(command, [command]);
    const dispatchable = labels.has(variant) || labels.has(command);
    expect(dispatchable, `"${command}" (variant "${variant}") is advertised but not dispatchable`).toBe(true);
  });

  it("keeps every intentional early command backed by an early-return handler", () => {
    for (const command of EXPECTED_EARLY_HANDLERS) {
      expect(labels.has(command), `early command "${command}" has no handler that returns`).toBe(true);
    }
  });

  // F-CLI-HIDDEN-SKILL-COMMANDS-001: the three real-but-hidden skill labels are now advertised.
  it.each(["skill-merge", "skill-improvements:list", "skill-improvements:resolve"])(
    "previously-hidden command %s is both dispatchable and advertised",
    (command) => {
      expect(labels.has(command)).toBe(true);
      expect(commands).toContain(command);
    }
  );

  // A14: `skill` is a parent verb over eight RESERVED sub-verbs. Each label must dispatch AND be
  // advertised — an advertised label with no case falls through to "Unknown command", and a
  // dispatch case with no registry entry is invisible to `validateCliCommand`'s subcommand gate,
  // which is the hole `hub skill find deploy` fell through into the durable propose path.
  it.each([...reservedSkillVerbNames])("skill:%s is both dispatchable and advertised", (sub) => {
    expect(labels.has(`skill:${sub}`)).toBe(true);
    expect(commands).toContain(`skill:${sub}`);
  });

  it("keeps the bare `skill` verb dispatchable alongside its sub-verbs", () => {
    // The load form (`hub skill <slug>`) must survive the sub-verb registration.
    expect(labels.has("skill")).toBe(true);
    expect(commands).toContain("skill");
    expect(commandVariantFor("skill", ["skill", "deploy-check"])).toBe("skill");
  });

  // F-CLI-TUNING-DASH-COMMAND-DRIFT-001: the advertised tuning verbs are the colon forms that
  // actually dispatch; the dead dashed aliases are gone from the inventory.
  it("advertises the dispatchable tuning colon forms, not the dead dashed aliases", () => {
    for (const colon of ["tuning:show", "tuning:propose", "tuning:activate", "tuning:revisions"]) {
      expect(commands).toContain(colon);
      expect(labels.has(colon)).toBe(true);
    }
    for (const dash of ["tuning-show", "tuning-propose", "tuning-activate", "tuning-revisions"]) {
      expect(commands).not.toContain(dash);
    }
  });

  it.each([
    ["delegation brief", renderedDelegationBrief()],
    ["serai-delegation skill", readFileSync(delegationSkillPath, "utf8")]
  ])("keeps every rendered task command on the real dispatcher path in the %s", (_source, markdown) => {
    const renderedCommands = renderedTaskCommands(markdown);
    expect(renderedCommands.length).toBeGreaterThanOrEqual(5);
    expect(renderedCommands.some((command) => command.startsWith("hub task note") && command.includes("--note"))).toBe(true);

    for (const rendered of renderedCommands) {
      const label = dispatchLabelForRenderedCommand(rendered);
      expect(labels.has(label), `rendered command \"${rendered}\" resolves to rejected dispatcher label \"${label}\"`).toBe(true);
      if (MUTABLE_TASK_COMMANDS.has(label)) {
        expect(rendered, `mutable rendered command \"${rendered}\" omits its surface-keyed credential scope`).toContain("--surface");
      }
    }
  });
});

describe("dispatch hydration diet contract (F-CLI-DISPATCH-MISSING-HYDRATION-DIETS-001)", () => {
  const labels = sourceDispatchCaseLabels();

  // Every dispatch label must resolve to a BOUNDED facet diet. An undefined/empty `sections` makes
  // the runtime store refresh ALL facets = full-workspace hydration = prod timeout. The CLI-side
  // fallback in cliDispatchHydrationOptionsForLabel guarantees a bounded diet even for subcommand
  // labels (skill-improvements:list, recipes:import, bench-l2:run, tool:register, runs:reap, …) that
  // core's CLI_COMMAND_SECTIONS map does not yet cover.
  it.each([...labels])("dispatch label %s hydrates a bounded (non-empty) facet diet", (label) => {
    const options = cliDispatchHydrationOptionsForLabel(label, {});
    expect(Array.isArray(options.sections)).toBe(true);
    expect((options.sections ?? []).length).toBeGreaterThan(0);
  });

  it("specifically bounds the labels the finding flagged as full-hydration risks", () => {
    for (const label of [
      "skill-improvements:list",
      "skill-improvements:resolve",
      "recipes:list",
      "recipes:import",
      "templates:list",
      "templates:install",
      "bench-l2:run",
      "bench-l2-run",
      "runs:reap",
      "tool:register"
    ]) {
      const sections = cliDispatchHydrationOptionsForLabel(label, {}).sections;
      expect(sections, `${label} must not hydrate the whole workspace`).toBeTruthy();
      expect((sections ?? []).length).toBeGreaterThan(0);
      // `kernel` is the identity/scope facet every command needs — a bounded diet always includes it.
      expect(sections).toContain("kernel");
    }
  });

  it("hydrates the governed-invoke facets for the remote-host fleet verbs", () => {
    // These five verbs route SSH/git spawns through invokeToolThroughHub; a bare `kernel`
    // diet would evaluate policy/approvals/receipts against facets hydrated as empty on
    // the live store (in-memory test stores mask this — they never hydrate).
    for (const label of ["fleet:hosts", "fleet:sync", "fleet:onboard", "fleet:remote", "fleet:collect"]) {
      const sections = cliDispatchHydrationOptionsForLabel(label, {}).sections ?? [];
      expect(sections, `${label} must carry the governed invocation facets`).toEqual(
        expect.arrayContaining(["kernel", "workspace", "capabilities", "policy", "resourceAudience", "receipts"])
      );
    }
  });

  it("uses the explicit health projection diet instead of the generic CLI fallback", () => {
    for (const label of ["health", "hub-health"]) {
      const sections = cliDispatchHydrationOptionsForLabel(label, {}).sections ?? [];
      expect(sections).toEqual(expect.arrayContaining([
        "kernel",
        "retrieval",
        "skills",
        "skillUsage",
        "receipts",
        "executionControl",
        "executionEvents"
      ]));
    }
  });
});
