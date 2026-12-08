import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import ts from "typescript";

import { SPAWN_CHILD_WATCHDOG_MS, SPAWN_SUITE_TIMEOUT_MS } from "./spawn-suite-timeouts.js";

const testDir = dirname(fileURLToPath(import.meta.url));
const cliRoot = join(testDir, "..");

/**
 * Spawn suites that do NOT go through `cli-subprocess-helpers` and therefore have to opt
 * into the raised ceiling themselves. Each one spawns a real `node`/`tsx` child per case
 * (see the `spawn`/`spawnSync` import at the top of every file below).
 */
const STANDALONE_SPAWN_SUITES = [
  "bench-host-command-script.test.ts",
  "bench-run.test.ts",
  "bridge-wait.test.ts",
  "cli-contract-drift.test.ts",
  "hermes-host-capabilities.test.ts",
  "scratchpad-cli.test.ts",
  "secret-cli.test.ts"
] as const;

const OPT_IN_CALL = "useSpawnSuiteTimeouts()";

interface Span {
  readonly start: number;
  readonly end: number;
  readonly delay: string;
}

/**
 * Every `setTimeout(…)` call in a file, paren-balanced, with the text of its final argument.
 *
 * KNOWN LIMITS — this is a static text scanner, not a parser, and the rules below lean on it:
 * the paren balance counts parens inside strings and template literals, so a timeout message with
 * an unbalanced `(` or `)` in it would mis-span; a `setTimeout` written with a non-literal callee
 * (`globalThis.setTimeout`, a destructured alias) is still found only because the substring
 * `setTimeout(` appears. Both are acceptable for a guard over one directory of test files, but a
 * future failure here is far more likely to be a scanning artefact than a real ordering defect —
 * check the span before believing the assertion.
 */
function callSpans(source: string): Span[] {
  const spans: Span[] = [];
  const needle = "setTimeout(";
  for (let index = source.indexOf(needle); index !== -1; index = source.indexOf(needle, index + 1)) {
    let depth = 0;
    let end = -1;
    for (let cursor = index + needle.length - 1; cursor < source.length; cursor += 1) {
      const char = source[cursor];
      if (char === "(") depth += 1;
      else if (char === ")") {
        depth -= 1;
        if (depth === 0) {
          end = cursor;
          break;
        }
      }
    }
    if (end === -1) continue;
    const call = source.slice(index + needle.length, end);
    const lastComma = call.lastIndexOf(",");
    spans.push({ start: index, end, delay: lastComma === -1 ? "" : call.slice(lastComma + 1).trim() });
  }
  return spans;
}

/**
 * Every per-child SIGKILL watchdog in a file, keyed on the CONSTRUCT rather than on the name the
 * suite happened to give its constant.
 *
 * The first cut of this guard matched `^const (RUN_HUB_TIMEOUT_MS|RUN_TIMEOUT_MS) = …`, which sees
 * a suite only once it has already been swept onto a named constant — the ten suites still holding
 * an inline `}, 25_000);` were invisible to it, and were miscounted as "declares no watchdog".
 * A `setTimeout(…)` whose callback calls `child.kill("SIGKILL")` IS the watchdog, whatever the
 * delay is spelled as, so that is what we look for.
 */
function watchdogSpans(source: string): Span[] {
  return callSpans(source).filter(
    (span) => source.slice(span.start, span.end).includes('.kill("SIGKILL")') && span.delay !== ""
  );
}

interface CaseTimeoutScan {
  readonly resolved: number[];
  readonly unresolved: string[];
}

type ModuleResolver = (specifier: string) => string | undefined;

/** Resolve only numeric literals and const/import identifier chains; never evaluate expressions. */
function scanCaseTimeouts(source: string, resolveModule: ModuleResolver = () => undefined): CaseTimeoutScan {
  const files = new Map<string, ts.SourceFile>();
  const parsed = (text: string, name: string): ts.SourceFile => {
    const key = `${name}\0${text}`;
    const cached = files.get(key);
    if (cached) return cached;
    const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    files.set(key, file);
    return file;
  };

  function resolveIdentifier(
    file: ts.SourceFile,
    name: string,
    location: ts.Node,
    seen: Set<ts.Node>
  ): number | undefined {
    // Walk from the reference outwards: a suite-local binding shadows a module constant.
    for (let scope: ts.Node | undefined = location; scope; scope = scope.parent) {
      if (!ts.isSourceFile(scope) && !ts.isBlock(scope)) continue;
      for (const statement of scope.statements) {
        if (ts.isVariableStatement(statement)) {
          for (const declaration of statement.declarationList.declarations) {
            if (!ts.isIdentifier(declaration.name) || declaration.name.text !== name) continue;
            if (!(statement.declarationList.flags & ts.NodeFlags.Const) || !declaration.initializer) {
              return undefined;
            }
            if (seen.has(declaration)) return undefined;
            seen.add(declaration);
            return resolveExpression(file, declaration.initializer, seen);
          }
        }
        if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
          const bindings = statement.importClause?.namedBindings;
          if (!bindings || !ts.isNamedImports(bindings)) continue;
          const imported = bindings.elements.find((element) => element.name.text === name);
          if (!imported) continue;
          if (seen.has(imported)) return undefined;
          seen.add(imported);
          const importedSource = resolveModule(statement.moduleSpecifier.text);
          if (importedSource === undefined) return undefined;
          const importedName = imported.propertyName?.text ?? imported.name.text;
          const importedFile = parsed(importedSource, statement.moduleSpecifier.text);
          return resolveIdentifier(importedFile, importedName, importedFile, seen);
        }
      }
    }
    return undefined;
  }

  function resolveExpression(
    file: ts.SourceFile,
    expression: ts.Expression,
    seen: Set<ts.Node>
  ): number | undefined {
    if (ts.isNumericLiteral(expression)) return Number(expression.text.replace(/_/g, ""));
    if (ts.isIdentifier(expression)) return resolveIdentifier(file, expression.text, expression, seen);
    return undefined;
  }

  /** Strip wrappers that change the type or grouping of an expression but not what it evaluates to. */
  const unwrapTransparent = (expression: ts.Expression): ts.Expression => {
    let current = expression;
    while (
      ts.isParenthesizedExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      ts.isSatisfiesExpression(current)
    ) {
      current = current.expression;
    }
    return current;
  };

  // Rooted at a registration function through any chain of modifiers (`.only`, `.concurrent`),
  // modifier calls (`.skipIf(…)`), array `each([...])` calls and tagged-template ``each`…` ``
  // registrations. `describe`/`suite` count too: vitest turns a numeric third argument into the
  // suite's `{ timeout }`, which every case inside inherits ahead of `vi.setConfig`.
  const registrationRoot = (expression: ts.Expression): "case" | "suite" | undefined => {
    const callee = unwrapTransparent(expression);
    if (ts.isIdentifier(callee)) {
      if (callee.text === "it" || callee.text === "test") return "case";
      if (callee.text === "describe" || callee.text === "suite") return "suite";
      return undefined;
    }
    if (ts.isPropertyAccessExpression(callee)) return registrationRoot(callee.expression);
    if (ts.isCallExpression(callee)) return registrationRoot(callee.expression);
    if (ts.isTaggedTemplateExpression(callee)) return registrationRoot(callee.tag);
    return undefined;
  };

  // `describe("name", { concurrent: true }, () => {…})` puts the factory third; that is not a budget.
  const isSuiteFactory = (expression: ts.Expression): boolean => {
    const value = unwrapTransparent(expression);
    return ts.isArrowFunction(value) || ts.isFunctionExpression(value);
  };

  const file = parsed(source, "suite.ts");
  const resolved: number[] = [];
  const unresolved: string[] = [];
  const optionsTimeout = (expression: ts.Expression): ts.Expression | undefined => {
    const value = unwrapTransparent(expression);
    if (!ts.isObjectLiteralExpression(value)) return undefined;
    for (const property of value.properties) {
      if (ts.isPropertyAssignment(property)) {
        const name = property.name;
        if (
          (ts.isIdentifier(name) && name.text === "timeout") ||
          (ts.isStringLiteral(name) && name.text === "timeout")
        ) return property.initializer;
      }
      if (ts.isShorthandPropertyAssignment(property) && property.name.text === "timeout") {
        return property.name;
      }
    }
    return undefined;
  };
  const visit = (node: ts.Node): void => {
    const root = ts.isCallExpression(node) && node.arguments.length >= 3 ? registrationRoot(node.expression) : undefined;
    if (ts.isCallExpression(node) && root) {
      const options = unwrapTransparent(node.arguments[1]!);
      // A spread or a computed key may carry a `timeout` this scan cannot read: report the whole
      // object rather than trust the properties that are spelled out.
      if (ts.isObjectLiteralExpression(options) && options.properties.some((property) =>
        ts.isSpreadAssignment(property) || (property.name !== undefined && ts.isComputedPropertyName(property.name)))) {
        unresolved.push(options.getText(file));
        ts.forEachChild(node, visit);
        return;
      }
      // `describe("name", OPTIONS, () => {…})`: the options are not spelled out here, so a
      // `timeout` inside them is as unreadable as one behind a spread.
      if (root === "suite" && !ts.isObjectLiteralExpression(options) && !isSuiteFactory(options) &&
        isSuiteFactory(node.arguments[2]!)) {
        unresolved.push(options.getText(file));
        ts.forEachChild(node, visit);
        return;
      }
      const budget = optionsTimeout(options) ??
        (!ts.isObjectLiteralExpression(options) && !(root === "suite" && isSuiteFactory(node.arguments[2]!))
          ? node.arguments[2]
          : undefined);
      if (!budget) {
        ts.forEachChild(node, visit);
        return;
      }
      const value = resolveExpression(file, budget, new Set());
      if (value === undefined) unresolved.push(budget.getText(file));
      else resolved.push(value);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return { resolved, unresolved };
}

/**
 * Resolve a watchdog delay to the text that actually decides the budget: a numeric literal stays
 * as-is, an identifier is followed once through the file's own `const <name> = …;` declaration so
 * `}, RUN_HUB_TIMEOUT_MS)` is judged by what that constant is bound to.
 */
function resolveDelay(source: string, delay: string): string {
  if (/^\d/.test(delay)) return delay;
  const declaration = new RegExp(`^const ${delay} = ([^;]+);`, "m").exec(source);
  return declaration?.[1]?.trim() ?? delay;
}

function readTestFile(name: string): string {
  return readFileSync(join(testDir, name), "utf8");
}

function resolveTestModule(specifier: string): string | undefined {
  if (!specifier.startsWith("./")) return undefined;
  const name = specifier.slice(2).replace(/\.js$/, ".ts");
  try {
    return readTestFile(name);
  } catch {
    return undefined;
  }
}

describe("spawn-suite timeout opt-in", () => {
  const config = readFileSync(join(cliRoot, "vitest.config.ts"), "utf8");

  it("leaves the package-wide default at the shared 30s ceiling", () => {
    // CLI-TIMEOUT is explicit that the global default must NOT move: a pure unit suite that
    // needs more than 30s is a hang, and raising the default everywhere would hide it.
    // 30_000 is also the shared ceiling in apps/web, apps/mcp-server and packages/bench.
    expect(config).toMatch(/\btestTimeout:\s*30_000\b/);
    expect(config).toMatch(/\bhookTimeout:\s*30_000\b/);
    expect(config).not.toMatch(/\btestTimeout:\s*(?!30_000)\d/);
  });

  it("raises the spawn-suite ceiling strictly above the package default", () => {
    expect(SPAWN_SUITE_TIMEOUT_MS).toBeGreaterThan(30_000);
  });

  it("keeps the per-child watchdog first, with room to report and attribute the hang", () => {
    // The hang detector is the child-level SIGKILL in `runHub`, not vitest's clock. As long as
    // it fires well before the file ceiling, raising that ceiling buys headroom for multi-spawn
    // cases without letting a genuinely wedged child sit until the test timeout — and the error
    // still names the child and carries its stdout/stderr.
    expect(SPAWN_CHILD_WATCHDOG_MS).toBeLessThanOrEqual(SPAWN_SUITE_TIMEOUT_MS / 2);
  });

  it("resolves numeric, local alias, and imported per-test budgets on one or many lines", () => {
    const source = `
      import { SHARED as IMPORTED } from "./budgets.js";
      const LOCAL = IMPORTED;
      it("inline", () => {}, 61_000);
      test(
        "alias",
        async () => {},
        LOCAL
      );
      setTimeout(() => {}, LOCAL);
    `;
    const scan = scanCaseTimeouts(source, (specifier) =>
      specifier === "./budgets.js" ? "export const SHARED = 75_000;" : undefined
    );
    expect(scan).toEqual({ resolved: [61_000, 75_000], unresolved: [] });
  });

  it("diagnoses unsupported explicit budgets instead of silently ignoring them", () => {
    const scan = scanCaseTimeouts(`
      const BASE = 60_000;
      it("computed", () => {}, BASE + 1_000);
      test("missing", () => {}, UNKNOWN_TIMEOUT);
    `);
    expect(scan).toEqual({ resolved: [], unresolved: ["BASE + 1_000", "UNKNOWN_TIMEOUT"] });
  });

  it.each([
    ["numeric below", "it('case', () => {}, 59_999);", 59_999, false],
    ["numeric tied", "it('case', () => {}, 60_000);", 60_000, false],
    ["numeric above", "test('case', () => {}, 60_001);", 60_001, true],
    ["named tied", "const BUDGET = 60_000; it('case', () => {}, BUDGET);", 60_000, false],
    ["named above", "const BUDGET = 75_000; test('case', () => {}, BUDGET);", 75_000, true],
    ["imported tied", "import { TIED as BUDGET } from './budgets.js'; it('case', () => {}, BUDGET);", 60_000, false],
    ["imported above", "import { HIGHER as BUDGET } from './budgets.js'; test('case', () => {}, BUDGET);", 75_000, true]
  ] as const)("applies the strict watchdog boundary to %s budgets", (_label, source, value, passes) => {
    const scan = scanCaseTimeouts(source, (specifier) =>
      specifier === "./budgets.js" ? "export const TIED = 60_000; export const HIGHER = 75_000;" : undefined
    );
    expect(scan).toEqual({ resolved: [value], unresolved: [] });
    expect(scan.resolved.every((budget) => budget > SPAWN_CHILD_WATCHDOG_MS)).toBe(passes);
  });

  it("excludes multiline timer callbacks, comments, and string contents", () => {
    const scan = scanCaseTimeouts(`
      // it("comment", () => {}, 1);
      const text = 'test("string", () => {}, 2)';
      setTimeout(() => {
        doSomething();
      }, 3);
      globalThis.setTimeout(() => {}, 4);
      it.only("actual", () => {}, 75_000);
      test.each([1, 2])("actual parameterized", () => {}, 80_000);
    `);
    expect(scan).toEqual({ resolved: [75_000, 80_000], unresolved: [] });
  });

  // PR #213. ``it.each`…`("name", fn, budget)`` registers through a TaggedTemplateExpression,
  // and `(it as typeof it)(…)` / `test!(…)` hide the callee behind a transparent TypeScript wrapper.
  // The callee walk only followed identifiers, property accesses and calls, so every budget below
  // was invisible: a tie or an undercut in that form passed the ordering rule unexamined.
  it.each([
    ["tagged it.each", "it.each`value\n${1}`"],
    ["tagged test.each", "test.each`value\n${1}`"],
    ["tagged each behind a modifier", "it.concurrent.each`value\n${1}`"],
    ["tagged each on a chained modifier call", "test.skipIf(false).each`value\n${1}`"],
    ["parenthesized callee", "(it)"],
    ["non-null callee", "test!"],
    ["as-asserted callee", "(it as typeof it)"],
    ["angle-asserted callee", "(<typeof test>test)"],
    ["satisfies callee", "(it satisfies typeof it)"],
    ["wrapped modifier", "(it as typeof it).only"],
    ["wrapped tagged each", "((test.each`value\n${1}`)!)"]
  ] as const)("sees a tied budget registered through a %s", (_label, callee) => {
    const scan = scanCaseTimeouts(`
      import { SPAWN_CHILD_WATCHDOG_MS as TIED } from "./spawn-suite-timeouts.js";
      ${callee}("spawn $value", async () => {
        await runHub();
      }, TIED);
    `, resolveTestModule);
    expect(scan).toEqual({ resolved: [SPAWN_CHILD_WATCHDOG_MS], unresolved: [] });
    // A tie is exactly what the ordering rule rejects, so this registration is now a red.
    expect(scan.resolved.every((budget) => budget > SPAWN_CHILD_WATCHDOG_MS)).toBe(false);
  });

  it.each([
    ["numeric below", "59_999", { resolved: [59_999], unresolved: [] }],
    ["numeric above", "75_000", { resolved: [75_000], unresolved: [] }],
    ["local alias", "LOCAL", { resolved: [80_000], unresolved: [] }],
    ["computed", "LOCAL + 1", { resolved: [], unresolved: ["LOCAL + 1"] }],
    ["unbound", "MISSING", { resolved: [], unresolved: ["MISSING"] }]
  ] as const)("resolves a %s budget on a tagged each exactly as on a plain case", (_label, budget, expected) => {
    const scan = scanCaseTimeouts(`
      const LOCAL = 80_000;
      it.each\`
        name   | value
        \${"a"} | \${1}
      \`("case $name", () => {}, ${budget});
    `);
    expect(scan).toEqual(expected);
  });

  it.each([
    ["plain describe", 'describe("group", () => {}, TIED);'],
    ["array describe.each", 'describe.each([1, 2])("group %s", () => {}, TIED);'],
    ["tagged describe.each", 'describe.each`value\n${1}`("group $value", () => {}, TIED);'],
    ["describe behind a modifier", 'describe.sequential("group", () => {}, TIED);'],
    ["suite alias", 'suite.each`value\n${1}`("group $value", () => {}, TIED);']
  ] as const)("sees a tied suite-level budget on a %s, which every case inside inherits", (_label, registration) => {
    const scan = scanCaseTimeouts(`
      import { SPAWN_CHILD_WATCHDOG_MS as TIED } from "./spawn-suite-timeouts.js";
      ${registration}
    `, resolveTestModule);
    expect(scan).toEqual({ resolved: [SPAWN_CHILD_WATCHDOG_MS], unresolved: [] });
    expect(scan.resolved.every((budget) => budget > SPAWN_CHILD_WATCHDOG_MS)).toBe(false);
  });

  it("does not mistake a suite factory in third position for a budget", () => {
    const scan = scanCaseTimeouts(`
      describe("options first", { concurrent: true }, () => {
        it("inner", () => {}, 75_000);
      });
      describe.each\`value\n\${1}\`("tagged options first", { retry: 1 }, function () {});
      describe("no budget", () => {});
    `);
    expect(scan).toEqual({ resolved: [75_000], unresolved: [] });
  });

  it.each([
    ["case numeric", 'it("case", { timeout: 75_000 }, () => {});', { resolved: [75_000], unresolved: [] }],
    ["case alias", 'const BUDGET = 80_000; test("case", { timeout: BUDGET }, () => {});', { resolved: [80_000], unresolved: [] }],
    ["suite string key", 'describe("group", { "timeout": 90_000 }, () => {});', { resolved: [90_000], unresolved: [] }],
    ["suite shorthand", 'const timeout = 95_000; suite("group", { timeout }, () => {});', { resolved: [95_000], unresolved: [] }],
    ["computed", 'it("case", { timeout: 70_000 + 1 }, () => {});', { resolved: [], unresolved: ["70_000 + 1"] }],
    ["unbound", 'describe("group", { timeout: MISSING }, () => {});', { resolved: [], unresolved: ["MISSING"] }],
    ["no timeout", 'it("case", { retry: 1 }, () => {});', { resolved: [], unresolved: [] }],
    ["empty options", 'it("case", {}, () => {});', { resolved: [], unresolved: [] }],
    ["spread", 'it("case", { ...SHARED }, () => {});', { resolved: [], unresolved: ["{ ...SHARED }"] }],
    ["spread after a literal", 'it("case", { timeout: 75_000, ...SHARED }, () => {});', { resolved: [], unresolved: ["{ timeout: 75_000, ...SHARED }"] }],
    ["computed key", 'describe("group", { [KEY]: 1 }, () => {});', { resolved: [], unresolved: ["{ [KEY]: 1 }"] }],
    ["positional budget kept", 'it("case", () => {}, 75_000);', { resolved: [75_000], unresolved: [] }],
    ["suite factory third", 'describe("group", { concurrent: true }, () => {});', { resolved: [], unresolved: [] }],
    ["suite options behind a name", 'describe("group", OPTIONS, () => {});', { resolved: [], unresolved: ["OPTIONS"] }],
    ["suite options behind a call", 'suite("group", options(), function () {});', { resolved: [], unresolved: ["options()"] }],
    ["case options behind a name", 'it("case", OPTIONS, () => {});', { resolved: [], unresolved: ["() => {}"] }],
    ["positional suite budget kept", 'describe("group", () => {}, 75_000);', { resolved: [75_000], unresolved: [] }],
    ["options after the case body", 'it("case", () => {}, { timeout: 75_000 });', { resolved: [], unresolved: ["{ timeout: 75_000 }"] }]
  ] as const)("reads the options-object timeout for a %s registration", (_label, source, expected) => {
    expect(scanCaseTimeouts(source)).toEqual(expected);
  });

  it("keeps tagged and wrapped registrations that are not test cases out of the scan", () => {
    const scan = scanCaseTimeouts(`
      other.each\`value\n\${1}\`("not a case", () => {}, 1);
      sql\`select 1\`("still not a case", () => {}, 2);
      (helper as typeof it)("aliased helper", () => {}, 3);
      const text = 'it.each\`value\`("string", () => {}, 4)';
      // it.each\`value\`("comment", () => {}, 5);
      it.each\`value\n\${1}\`("two arguments carry no budget", () => {});
    `);
    expect(scan).toEqual({ resolved: [], unresolved: [] });
  });

  it("diagnoses cycles and unavailable imports without executing budget expressions", () => {
    const scan = scanCaseTimeouts(`
      import { MISSING } from "./missing.js";
      const A = B;
      const B = A;
      it("cycle", () => {}, A);
      it("import", () => {}, MISSING);
      it("call", () => {}, computeBudget());
    `);
    expect(scan).toEqual({ resolved: [], unresolved: ["A", "MISSING", "computeBudget()"] });
  });

  it("resolves aliases in the case's lexical scope rather than an outer namesake", () => {
    const scan = scanCaseTimeouts(`
      const BUDGET = 75_000;
      describe("inner", () => {
        const BUDGET = 60_000;
        const LOCAL = BUDGET;
        it("tied", () => {}, LOCAL);
        test("shadowed", () => {}, BUDGET);
      });
      it("outer", () => {}, BUDGET);
    `);
    expect(scan).toEqual({ resolved: [60_000, 60_000, 75_000], unresolved: [] });
  });

  it("diagnoses mutable budgets instead of treating their initial values as constants", () => {
    const scan = scanCaseTimeouts(`
      let BUDGET = 75_000;
      BUDGET = 60_000;
      it("mutable", () => {}, BUDGET);
    `);
    expect(scan).toEqual({ resolved: [], unresolved: ["BUDGET"] });
  });

  it.each([
    "cli-subprocess-helpers.ts",
    "bridge-wait.test.ts",
    "bench-run.test.ts"
  ])("keeps %s on the shared watchdog instead of a hand-copied literal", (name) => {
    const source = readTestFile(name);
    expect(source).toContain("RUN_HUB_TIMEOUT_MS = SPAWN_CHILD_WATCHDOG_MS");
    expect(source).not.toMatch(/RUN_HUB_TIMEOUT_MS = \d/);
  });

  it("opts the shared subprocess helper in once, covering every suite that imports it", () => {
    const helpers = readTestFile("cli-subprocess-helpers.ts");
    expect(helpers).toContain(OPT_IN_CALL);
    // Non-vacuous: the helper is the single opt-in point for a large set of suites.
    const importers = readdirSync(testDir)
      .filter((name) => name.endsWith(".test.ts"))
      .filter((name) => readTestFile(name).includes("cli-subprocess-helpers.js"));
    expect(importers.length).toBeGreaterThan(20);
  });

  it.each(STANDALONE_SPAWN_SUITES)("opts %s in explicitly", (name) => {
    const source = readTestFile(name);
    expect(source).toMatch(/from "node:child_process"/);
    expect(source).toContain(OPT_IN_CALL);
  });

  // Discovered, never listed: a suite that arms a per-child SIGKILL watchdog is a spawn suite by
  // construction, and hand-copied numbers are exactly how this row's false reds survived the first
  // pass (bench-l2 still blew a 25s watchdog AND the 30s file default in the 2026-09-22
  // full-package run, after the five named suites were already fixed).
  const ownWatchdogSuites = readdirSync(testDir)
    .filter((name) => name.endsWith(".test.ts"))
    // This guard is a static reader, not a spawn suite: its own scanner source mentions both
    // `setTimeout(` and `.kill("SIGKILL")` as string literals.
    .filter((name) => name !== "spawn-suite-timeouts.test.ts")
    .map((name) => ({ name, source: readTestFile(name) }))
    .map((entry) => ({ ...entry, spans: watchdogSpans(entry.source) }))
    .filter((entry) => entry.spans.length > 0);

  /**
   * Suites that spawn through `cli-subprocess-helpers` arm no watchdog of their own — the helper
   * arms it for them — so they fall outside `ownWatchdogSuites` and every rule keyed on it. They
   * are governed by the SAME watchdog (`RUN_HUB_TIMEOUT_MS = SPAWN_CHILD_WATCHDOG_MS`), so a
   * per-test timeout argument at or below that floor loses the helper's rich
   * `runHub timed out after …: hub … --- stdout --- … --- stderr ---` message exactly as it does in
   * a standalone suite. Raising the shared floor from 25s to 60s is precisely what turned four such
   * cases from correct ordering into a tie, and no rule here could see them.
   */
  const helperSpawnSuites = readdirSync(testDir)
    .filter((name) => name.endsWith(".test.ts"))
    .filter((name) => name !== "spawn-suite-timeouts.test.ts")
    .map((name) => ({ name, source: readTestFile(name) }))
    .filter((entry) => entry.source.includes("cli-subprocess-helpers.js"))
    // A helper consumer that ALSO arms its own watchdog is already covered by the rules above.
    .filter((entry) => !ownWatchdogSuites.some((own) => own.name === entry.name))
    .map((entry) => ({ ...entry, spans: watchdogSpans(entry.source) }));

  /** Every suite whose children are killed by the shared floor, however it is armed. */
  const watchdogGovernedSuites = [...ownWatchdogSuites, ...helperSpawnSuites];

  it("discovers the suites that arm a per-child watchdog, so the rules below are not vacuous", () => {
    // Floor pinned AT the current population (26), not comfortably under it: a suite that adds a
    // watchdog only pushes the count up, so this never rots upward — but a suite that silently
    // LOSES its watchdog (and with it every rule below) goes red on the first one, instead of
    // going unnoticed until a third of them are gone.
    expect(ownWatchdogSuites.length).toBeGreaterThanOrEqual(26);
    expect(ownWatchdogSuites.map((entry) => entry.name)).toContain("bench-l2.test.ts");
    // The ones the named-constant regex used to miss entirely, and therefore miscounted as
    // "declares no watchdog" — they all carried an inline `}, 25_000);`.
    expect(ownWatchdogSuites.map((entry) => entry.name)).toEqual(
      expect.arrayContaining(["secret-cli.test.ts", "scratchpad-cli.test.ts", "join.test.ts"])
    );
  });

  it("also discovers the suites the shared helper arms, which own no watchdog of their own", () => {
    // The helper is the single opt-in point for the large majority of spawn suites; if this list
    // ever collapses, the per-test rule below silently stops covering them. Floor at the current
    // population (64; one of the 65 importers also arms its own timer and is counted above) for the same reason as the watchdog list above.
    expect(helperSpawnSuites.length).toBeGreaterThanOrEqual(64);
    expect(helperSpawnSuites.every((entry) => entry.spans.length === 0)).toBe(true);
    expect(watchdogGovernedSuites.length).toBe(
      ownWatchdogSuites.length + helperSpawnSuites.length
    );
  });

  it.each(
    ownWatchdogSuites.flatMap((entry) =>
      entry.spans.map((span) => [entry.name, resolveDelay(entry.source, span.delay)] as const)
    )
  )("%s keeps its per-child watchdog at or above the shared floor", (_name, delay) => {
    // Either the shared constant, or a deliberately LARGER budget the suite justifies itself
    // (a suite that needs more than 60s per child is allowed; one that silently needs less is
    // the false-red generator this row is about).
    const literal = Number(delay.replace(/_/g, ""));
    if (Number.isNaN(literal)) expect(delay).toBe("SPAWN_CHILD_WATCHDOG_MS");
    else expect(literal).toBeGreaterThanOrEqual(SPAWN_CHILD_WATCHDOG_MS);
  });

  it.each(ownWatchdogSuites.map((entry) => entry.name))(
    "%s raises its file ceiling above its own watchdog instead of leaving the 30s default",
    (name) => {
      // A per-child watchdog is only the hang detector while it fires FIRST. Left on the 30s
      // package default, vitest's clock beats every one of these and the child's output is lost.
      expect(readTestFile(name)).toContain(OPT_IN_CALL);
    }
  );

  it.each(
    watchdogGovernedSuites.map((entry) => [
      entry.name,
      scanCaseTimeouts(entry.source, resolveTestModule)
    ] as const)
  )("%s lets no PER-TEST timeout argument undercut the watchdog", (_name, scan) => {
    // The file ceiling is only half of the ordering: an explicit `it(…, 30_000)` argument beats
    // `vi.setConfig`, so a swept file whose cases still carry the old literal reports a bare
    // `Test timed out in 30000ms` and the watchdog — which carries the child's stdout/stderr —
    // fires 30s AFTER the failure is already recorded. Strictly greater, not >=: a literal equal
    // to the watchdog is a tie the watchdog cannot be relied on to win: the vitest case clock
    // starts at test entry while the watchdog starts when the child is spawned, so on a tie the
    // case is already reported failed by the time the SIGKILL timer fires.
    expect(scan.unresolved).toEqual([]);
    for (const timeout of scan.resolved) expect(timeout).toBeGreaterThan(SPAWN_CHILD_WATCHDOG_MS);
  });

  it("depends on per-file module isolation, so the config must not disable it", () => {
    // `useSpawnSuiteTimeouts()` runs at module scope in `cli-subprocess-helpers`. That only
    // re-runs for every test file while vitest keeps each file's module graph isolated.
    expect(config).not.toMatch(/isolate:\s*false/);
  });
});
