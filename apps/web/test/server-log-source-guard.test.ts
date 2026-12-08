import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// w9-web-log-redaction. `lib/server-log.ts` is the one writer of server log lines that carry a
// caught error: fixed tag, error name, redacted and capped text. A raw
// `console.error("tag", error)` prints the whole object (PostgREST `details` / `hint`, the stack,
// any request or upstream text folded into it), and nothing at a call site says so. This guard
// keeps new direct console calls out of the web server tree: a file either logs through the
// helper or sits on the allowlist below with the exact number of calls it may make and why each
// one is safe.

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCANNED_ROOTS = ["lib", "app/api", "app/auth"];
const CLIENT_ROOTS = ["app", "components", "lib"];

// path (relative to apps/web, posix) -> allowed direct console call count + the reason.
const ALLOWLIST: Record<string, { calls: number; reason: string }> = {
  "lib/server-log.ts": {
    calls: 2,
    reason: "The writer itself: console.error / console.warn of the redacted detail object."
  },
  "lib/claim-rate-limiter.ts": {
    calls: 1,
    reason: "One fixed-copy configuration warning; no error object and no request value is interpolated."
  },
  "lib/schedule-due.ts": {
    calls: 1,
    reason: "One line built from the configured target ids and describeScheduleDueFailure, which emits enum reasons, a status, a code and a SAFE_TOKEN-checked error name; never a message."
  },
  "lib/schedule-tick.ts": {
    calls: 2,
    reason: "console.log status lines: counters plus the first error's text through describeServerError, and the fixed 'ticker armed' line."
  },
  "app/api/waitlist/route.ts": {
    calls: 1,
    reason: "Fixed tag plus the numeric HTTP status of the Resend response; the response body is never read into the log."
  }
};

/** Source with comments removed, so prose that mentions `console.error(` is not counted. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
}

/**
 * Direct uses of the console in a server source: a method call or reference
 * (`console.error(`, `?? console.warn`), bracket access, and handing the console object itself
 * to something else (destructuring, aliasing, passing it as an argument).
 */
function findDirectConsoleUses(source: string): string[] {
  const code = stripComments(source);
  const uses: string[] = [];
  for (const match of code.matchAll(/\bconsole\s*(?:\?\.|\.)\s*([A-Za-z_$][\w$]*)/g)) uses.push(`console.${match[1]}`);
  for (const match of code.matchAll(/\bconsole\s*(?:\?\.)?\[/g)) uses.push(`console[...] (${match[0].trim()})`);
  const handedOver = code.match(/(?:=|[(,])\s*console\b(?!\s*(?:\?\.|\.|\[))\s*[;,)\n]/g) ?? [];
  uses.push(...handedOver.map(() => "console object"));
  return uses;
}

function walk(directory: string, files: string[] = []): string[] {
  for (const entry of readdirSync(directory)) {
    if (entry === "node_modules" || entry.startsWith(".")) continue;
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) walk(path, files);
    else if (/\.(ts|tsx)$/.test(entry) && !entry.endsWith(".d.ts")) files.push(path);
  }
  return files;
}

function posix(path: string): string {
  return relative(WEB_ROOT, path).split(sep).join("/");
}

function isClientModule(source: string): boolean {
  return /^\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*["']use client["']/.test(source);
}

describe("findDirectConsoleUses", () => {
  it.each([
    ["a raw error object", 'console.error("x", error);', ["console.error"]],
    ["a raw warning", "console.warn(`[x] ${label}`, result.error);", ["console.warn"]],
    ["an inline message read", 'console.error("x", { message: error.message });', ["console.error"]],
    ["console.log / info / debug", "console.log(error); console.info(error); console.debug(error);", ["console.log", "console.info", "console.debug"]],
    ["a method reference", "(options.warn ?? console.warn)(line);", ["console.warn"]],
    ["optional chaining", "console?.error(error);", ["console.error"]],
    ["bracket access", 'console["error"]("x", error);', ['console[...] (console[)']],
    ["destructuring", "const { error: fail } = console; fail(e);", ["console object"]],
    ["aliasing", "const log = console; log.error(e);", ["console object"]],
    ["passing the console itself", "report(error, console);", ["console object"]],
    ["whitespace before the dot", "console\n  .error(error);", ["console.error"]]
  ])("flags %s", (_label, source, expected) => {
    expect(findDirectConsoleUses(source)).toEqual(expected);
  });

  it.each([
    ["the helper", 'logServerError("x", error);\nlogServerWarning("y", result.error, { status });'],
    ["a line comment", '// A raw `console.error("x", error)` prints the whole object.\nlogServerError("x", error);'],
    ["a block comment", '/** `console.error(tag, detail)` with the redacted detail. */\nlogServerError("x", error);'],
    ["a URL in a string", 'const url = "https://example.test/console";\nlogServerError("x", error);'],
    ["an identifier that merely contains the word", "const consoleSpy = 1; myconsole.error(1);"]
  ])("does not flag %s", (_label, source) => {
    expect(findDirectConsoleUses(source)).toEqual([]);
  });
});

describe("web server sources log through lib/server-log", () => {
  const files = SCANNED_ROOTS.flatMap((root) => walk(join(WEB_ROOT, root)));
  const counts = new Map<string, string[]>();
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    // Browser code is out of scope: it logs to the user's own console, not the server's.
    if (isClientModule(source)) continue;
    const uses = findDirectConsoleUses(source);
    if (uses.length) counts.set(posix(file), uses);
  }

  it("scans a real tree", () => {
    expect(files.length).toBeGreaterThan(200);
    expect(files.map(posix)).toContain("lib/server-log.ts");
    expect(files.map(posix)).toContain("app/api/tools/operating-mode/route.ts");
    expect(files.map(posix)).toContain("app/auth/callback/route.ts");
  });

  it("has no direct console call outside the allowlist", () => {
    const offenders = [...counts.entries()]
      .filter(([file]) => !(file in ALLOWLIST))
      .map(([file, uses]) => `${file}: ${uses.join(", ")}`);
    // Fix: log through logServerError / logServerWarning from lib/server-log, or add the file to
    // ALLOWLIST with the exact call count and the reason each call cannot carry backend text.
    expect(offenders).toEqual([]);
  });

  it.each(Object.entries(ALLOWLIST))("%s makes exactly its allowlisted number of direct console calls", (file, entry) => {
    expect(entry.reason.length).toBeGreaterThan(40);
    // Exact, not a ceiling: a new call needs a new look, and a removed call retires the entry.
    expect(counts.get(file) ?? []).toHaveLength(entry.calls);
  });

  it("would fail on a raw console.error added to a route (fixture, not a source edit)", () => {
    const route = readFileSync(join(WEB_ROOT, "app/api/worklog/route.ts"), "utf8");
    expect(findDirectConsoleUses(route)).toEqual([]);
    const regressed = route.replace('logServerError("[worklog] failed", error);', 'console.error("[worklog] failed", error);');
    expect(regressed).not.toBe(route);
    expect(findDirectConsoleUses(regressed)).toEqual(["console.error"]);
  });
});

describe("lib/server-log stays out of client bundles", () => {
  it("is not imported by any \"use client\" module", () => {
    const importers = CLIENT_ROOTS.flatMap((root) => walk(join(WEB_ROOT, root)))
      .filter((file) => {
        const source = readFileSync(file, "utf8");
        return isClientModule(source) && /from\s+["'][^"']*\/server-log["']/.test(source);
      })
      .map(posix);
    // server-log imports @serai/core's redactor; a client importer would pull core into a
    // first-load bundle.
    expect(importers).toEqual([]);
  });

  it("recognises a client module by its directive", () => {
    expect(isClientModule('"use client";\nimport x from "y";')).toBe(true);
    expect(isClientModule("// header\n'use client'\n")).toBe(true);
    expect(isClientModule('import x from "y";\nconst mode = "use client";')).toBe(false);
  });
});
