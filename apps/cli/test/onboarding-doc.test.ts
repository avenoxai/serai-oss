import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Doc gate for `docs/ONBOARDING.md` (gptpro-0916 W-41-3).
 *
 * The onboarding walkthrough is executable prose: a newcomer pastes its blocks in order.
 * Two properties of the CLI make the *order* load-bearing, so they are pinned here rather
 * than left to review:
 *
 *  1. `connect` roots project activation at the nearest git repository of the working
 *     directory (`defaultProjectRoot()` -> `findGitRoot(cwd)` in `apps/cli/src/index.ts`,
 *     consumed by the `connect` case), unless `--projectRoot` overrides it. A `connect`
 *     run from inside the Serai checkout therefore binds the Serai repository itself.
 *  2. The machine-wide shim writer refuses a transient checkout (`assertPersistentRepoRoot`
 *     in `apps/cli/src/hub-shim.ts`) but the rest of the run — hooks, MCP entries, skills,
 *     the repo binding — is already applied and stays applied. The doc must describe that
 *     as a staged operation, not as a run that wrote nothing.
 *
 * The parser below is deliberately tiny and unit-tested on fixtures, so a parser bug can
 * never quietly turn the document assertions green.
 */

const onboardingPath = fileURLToPath(new URL("../../../docs/ONBOARDING.md", import.meta.url));
const onboarding = readFileSync(onboardingPath, "utf8");

/** One command line lifted out of a fenced ```bash block, with its 1-based source line. */
interface BashCommand {
  readonly line: number;
  readonly text: string;
}

/**
 * Collect the executable lines of every fenced ```bash block, in document order.
 * Comment-only lines and blank lines are dropped; every other fence language is ignored.
 */
export function bashCommands(markdown: string): BashCommand[] {
  const commands: BashCommand[] = [];
  let inBash = false;
  const lines = markdown.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] ?? "";
    const fence = /^\s*```(\S*)\s*$/.exec(raw);
    if (fence) {
      if (inBash) inBash = false;
      else inBash = fence[1] === "bash" || fence[1] === "sh" || fence[1] === "shell";
      continue;
    }
    if (!inBash) continue;
    const text = raw.trim();
    if (text.length === 0 || text.startsWith("#")) continue;
    commands.push({ line: index + 1, text });
  }
  return commands;
}

/** Strip one layer of shell quoting from a `cd` target. */
function dequote(token: string): string {
  const trimmed = token.trim();
  const quote = trimmed.charAt(0);
  if (trimmed.length >= 2 && (quote === '"' || quote === "'") && trimmed.endsWith(quote)) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** The directory a `cd` line moves to, or `undefined` when the line is not a `cd`. */
export function cdTarget(command: string): string | undefined {
  const match = /^cd\s+(.+?)\s*$/.exec(command);
  if (!match) return undefined;
  return dequote(match[1] ?? "");
}

/** Does this line invoke the Serai CLI's `connect` verb? */
export function invokesConnect(command: string): boolean {
  if (!/(^|\s)connect(\s|$)/.test(command)) return false;
  return /(^|\/|\s)hub(\s|")/.test(command)
    || /@serai\/cli/.test(command)
    || /apps\/cli\/dist\/index\.js/.test(command);
}

type Cwd = "unknown" | "checkout" | "own-repo";

/** A `connect` invocation, annotated with the working directory the document put it in. */
export interface ConnectSite extends BashCommand {
  readonly cwd: Cwd;
  /** The most recent `cd` target before this invocation, when there was one. */
  readonly lastCd: string | undefined;
}

/**
 * Replay the document's `cd` trail and report where each `connect` runs.
 *
 * "checkout" means the Serai clone: the directory a `git clone … <dir>` created, or
 * anything named by `$SERAI_CHECKOUT`. Every other `cd` target is the newcomer's own
 * working repository.
 */
export function connectSites(markdown: string): ConnectSite[] {
  const checkoutNames = new Set<string>(["$SERAI_CHECKOUT", "${SERAI_CHECKOUT}"]);
  const sites: ConnectSite[] = [];
  let cwd: Cwd = "unknown";
  let lastCd: string | undefined;
  for (const command of bashCommands(markdown)) {
    const clone = /^git\s+clone\s+.*\s(\S+)\s*$/.exec(command.text);
    if (clone?.[1]) checkoutNames.add(dequote(clone[1]));
    const assignment = /^(?:export\s+)?SERAI_CHECKOUT=(.+)$/.exec(command.text);
    if (assignment) cwd = "checkout";
    const target = cdTarget(command.text);
    if (target !== undefined) {
      lastCd = target;
      cwd = checkoutNames.has(target) ? "checkout" : "own-repo";
    }
    if (invokesConnect(command.text)) sites.push({ ...command, cwd, lastCd });
  }
  return sites;
}

describe("bashCommands", () => {
  it("returns the executable lines of bash fences in document order", () => {
    const markdown = ["intro", "```bash", "one", "", "# comment", "two", "```", "outro"].join("\n");
    expect(bashCommands(markdown)).toEqual([
      { line: 3, text: "one" },
      { line: 6, text: "two" }
    ]);
  });

  it.each([
    ["empty document", ""],
    ["prose only", "just words\nand more words\n"],
    ["json fence", "```json\n{\"a\": 1}\n```\n"],
    ["text fence", "```text\nhttps://example.invalid\n```\n"],
    ["unlabelled fence", "```\nsome output\n```\n"]
  ])("returns nothing for %s", (_label, markdown) => {
    expect(bashCommands(markdown)).toEqual([]);
  });

  it("stops collecting at the closing fence and resumes at the next bash fence", () => {
    const markdown = ["```bash", "first", "```", "prose", "```json", "{}", "```", "```bash", "second", "```"].join("\n");
    expect(bashCommands(markdown).map((command) => command.text)).toEqual(["first", "second"]);
  });
});

describe("cdTarget", () => {
  it.each([
    ["cd serai", "serai"],
    ['cd "$SERAI_PROJECT_DIR"', "$SERAI_PROJECT_DIR"],
    ["cd '$SERAI_CHECKOUT'", "$SERAI_CHECKOUT"],
    ["cd /absolute/path", "/absolute/path"]
  ])("reads the target of %s", (command, expected) => {
    expect(cdTarget(command)).toBe(expected);
  });

  it.each(["hub connect --surfaces codex", "pnpm install", "cdr not-a-cd", ""])(
    "returns undefined for %s",
    (command) => {
      expect(cdTarget(command)).toBeUndefined();
    }
  );
});

describe("invokesConnect", () => {
  it.each([
    "hub connect --surfaces codex",
    'node "$SERAI_CHECKOUT/apps/cli/dist/index.js" connect --surfaces codex',
    "corepack pnpm --filter @serai/cli dev connect --surfaces codex"
  ])("recognises %s", (command) => {
    expect(invokesConnect(command)).toBe(true);
  });

  it.each([
    "hub doctor",
    "hub update --surfaces claude-code",
    "pnpm install",
    "git clone git@github.com:avenoxai/serai.git serai"
  ])("does not recognise %s", (command) => {
    expect(invokesConnect(command)).toBe(false);
  });
});

describe("docs/ONBOARDING.md first connect (W-41-3)", () => {
  const sites = connectSites(onboarding);

  it("documents at least one connect invocation", () => {
    expect(sites.length).toBeGreaterThan(0);
  });

  it("runs the first connect from the newcomer's own repository, not the Serai checkout", () => {
    const first = sites[0];
    expect(first).toBeDefined();
    // Red before W-41-3: the first connect at docs/ONBOARDING.md:27 ran straight after
    // `cd serai`, so `findGitRoot(cwd)` bound the Serai checkout itself.
    expect({ line: first?.line, cwd: first?.cwd, lastCd: first?.lastCd })
      .toMatchObject({ cwd: "own-repo" });
  });

  it("never invokes connect while the working directory is the Serai checkout", () => {
    const inCheckout = sites.filter((site) => site.cwd !== "own-repo");
    expect(inCheckout.map((site) => `${site.line}: ${site.text}`)).toEqual([]);
  });

  it("bootstraps the newcomer repository the way QUICKSTART does (mktemp -d + git init)", () => {
    const commands = bashCommands(onboarding).map((command) => command.text);
    const firstConnectIndex = commands.findIndex((command) => invokesConnect(command));
    expect(firstConnectIndex).toBeGreaterThan(-1);
    const before = commands.slice(0, firstConnectIndex);
    expect(before.some((command) => /mktemp -d/.test(command))).toBe(true);
    expect(before.some((command) => /^git init\b/.test(command))).toBe(true);
  });
});

describe("docs/ONBOARDING.md project-scope prose (W-41-3)", () => {
  it("states that project scope comes from the nearest git root", () => {
    // Whitespace-tolerant: the document hard-wraps at 80 columns, so the phrase may
    // straddle a newline. The hyphenated "git-bound repository" at section 3 is a
    // different claim and deliberately does not satisfy this.
    expect(onboarding).toMatch(/nearest\s+git\s+(root|repository)/i);
  });

  it("names --projectRoot as the explicit override", () => {
    expect(onboarding).toMatch(/--projectRoot/);
  });

  it("explains why connecting from the checkout binds the wrong project", () => {
    expect(onboarding).toMatch(/Serai (checkout|repository) itself|binds? the Serai/i);
  });
});

describe("docs/ONBOARDING.md shim-refusal staging (W-41-3)", () => {
  it("does not claim the refused run wrote nothing", () => {
    // Red before W-41-3: ":34-35" said the writers "fail — writing nothing —" and only
    // retracted it five lines later. assertPersistentRepoRoot() withholds the shim alone.
    expect(onboarding).not.toMatch(/writing nothing/i);
  });

  it("scopes the refusal to the machine-wide shim before naming what stays applied", () => {
    const refusal = onboarding.search(/machine-wide (hub )?shim/i);
    const retained = onboarding.search(/stays applied/i);
    expect(refusal).toBeGreaterThan(-1);
    expect(retained).toBeGreaterThan(-1);
    expect(refusal).toBeLessThan(retained);
  });

  it("enumerates the wiring the refused run already applied", () => {
    const retained = onboarding.slice(onboarding.search(/machine-wide (hub )?shim/i));
    for (const applied of ["hooks", "MCP", "skills", "repo binding"]) {
      expect(retained).toContain(applied);
    }
  });
});
