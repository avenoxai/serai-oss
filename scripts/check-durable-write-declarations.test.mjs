// Offline proof for the durable-write declaration guard.
//
// The gate's whole value is that it can be trusted to be silent when it should be, so the fixtures
// below pin BOTH directions: it must fire on the four shapes that actually shipped as bugs, and it
// must stay quiet on the declared/derived/flushable sites that make up the rest of the tree.
//
// No filesystem and no database: classifyModule is pure, so every verdict here is reproducible.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  classifyModule,
  classifyTree,
  evaluateRatchet,
  extractFunctionBlocks,
  LOSS_DECLARATIONS,
  DURABILITY_CLAIMS,
  PID_ONLY_STAGING_BASELINE,
  SOURCE_ROOTS,
  UNDECLARED_LOSS_BASELINE
} from "./check-durable-write-declarations.mjs";

const scriptsDir = dirname(fileURLToPath(import.meta.url));

/** A module whose writer publishes a stateful file with no flush and no declaration. */
function undeclaredLossSource(extra = "") {
  return `
import { writeFileSync, renameSync, readFileSync } from "node:fs";

function writeSequence(path: string, value: unknown): void {
  const tmp = \`\${path}.\${process.pid}.tmp\`;
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, path);
}

export function readSequence(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}
${extra}`;
}

describe("extractFunctionBlocks", () => {
  it("pairs a function with the comment directly above it", () => {
    const blocks = extractFunctionBlocks(`
/**
 * Writes the thing durably.
 */
export function writeThing(): void {}
`);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].name, "writeThing");
    assert.match(blocks[0].comment, /Writes the thing durably/);
  });

  it("keeps line indices aligned with the source after comments are stripped", () => {
    // A strip that collapses a comment onto one space shifts every line below it, which silently
    // desynchronises the writer/reader pairing and reads as "fewer violations".
    const source = [
      "// a comment",
      "// spanning two lines",
      "function writeThing(): void {",
      "  const tmp = 1;",
      "}"
    ].join("\n");
    assert.equal(extractFunctionBlocks(source)[0].line, 3);
  });
});

describe("Rule 2 — a comment that claims durability the code does not deliver", () => {
  it("fires when the comment says power loss and the block has no flush", () => {
    const verdict = classifyModule("x.ts", `
import { writeFileSync, renameSync } from "node:fs";

/**
 * Stage a sibling, fsync its data, rename it into place: a power loss cannot leave a torn file.
 */
function writeDurable(path: string, body: string): void {
  const tmp = \`\${path}.tmp\`;
  writeFileSync(tmp, body);
  renameSync(tmp, path);
}
`);
    assert.equal(verdict.violations.length, 1);
    assert.equal(verdict.violations[0].rule, "false-durability-claim");
    assert.match(verdict.violations[0].site, /writeDurable/);
  });

  it("stays quiet when the same comment is backed by an actual flush", () => {
    const verdict = classifyModule("x.ts", `
import { writeFileSync, renameSync, fsyncSync, closeSync, openSync } from "node:fs";

/**
 * Stage a sibling, fsync its data, rename it into place: a power loss cannot leave a torn file.
 */
function writeDurable(path: string, body: string): void {
  const tmp = \`\${path}.tmp\`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeFileSync(fd, body);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}
`);
    assert.deepEqual(verdict.violations, []);
  });

  it("does not treat 'atomic' alone as a durability claim", () => {
    // Every write-then-rename site is atomic in the process-crash sense that is not in question.
    assert.ok(!DURABILITY_CLAIMS.some((re) => re.test("writes atomically")));
  });
});

describe("Rule 1 — undeclared loss on a stateful write", () => {
  it("fires for the shape that shipped twice: a sequence sidecar whose reader answers empty", () => {
    const verdict = classifyModule("store/mirror.ts", undeclaredLossSource());
    assert.equal(verdict.violations.length, 1);
    assert.equal(verdict.violations[0].rule, "undeclared-loss");
  });

  it("stays quiet once the writer declares what losing the file costs", () => {
    const verdict = classifyModule("store/cache.ts", undeclaredLossSource().replace(
      "function writeSequence",
      "/**\n * Advisory cache: missing, corrupt, or unreadable files are silent misses and are re-derived.\n */\nfunction writeSequence"
    ));
    assert.deepEqual(verdict.violations, []);
  });

  it("stays quiet when the writer flushes before the rename", () => {
    const verdict = classifyModule("store/sidecar.ts", `
import { writeFileSync, renameSync, fsyncSync, closeSync, openSync } from "node:fs";

function writeSequence(path: string, value: unknown): void {
  const tmp = \`\${path}.\${process.pid}.\${randomUUID()}.tmp\`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

export function readSequence(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}
`);
    assert.deepEqual(verdict.violations, []);
  });

  it("reads the declaration from the WRITER, not from anywhere in the module", () => {
    // `mirror.ts` contains "the marker is advisory", "derived data, recomputed" and "malformed
    // dataset degrades to". Reading any of those as a declaration silenced the exact site the gate
    // was written for.
    const verdict = classifyModule("store/mirror.ts", `
import { writeFileSync, renameSync, readFileSync } from "node:fs";

// The staleness marker is advisory, so a malformed one is dropped.
// Skill clusters are derived data, recomputed from observations.
// A malformed dataset degrades to the documented cold-cache behaviour.

function writeSequence(path: string, value: unknown): void {
  const tmp = \`\${path}.\${process.pid}.tmp\`;
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, path);
}

export function readSequence(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}
`);
    assert.equal(verdict.violations.length, 1);
  });
});

describe("Rule 3 — pid-only staging is advisory, not a violation", () => {
  it("is reported independently of Rule 1 so a site can be both", () => {
    const verdict = classifyModule("store/mirror.ts", undeclaredLossSource());
    assert.equal(verdict.violations.length, 1, "Rule 1 must still fire");
    assert.equal(verdict.advisories.length, 1, "Rule 3 must be evaluated anyway");
    assert.match(verdict.advisories[0].site, /writeSequence/);
  });

  it("is quiet for a uuid staging path opened with wx", () => {
    const verdict = classifyModule("store/ok.ts", `
import { writeFileSync, renameSync } from "node:fs";

function writeSequence(path: string, value: unknown): void {
  const tmp = \`\${path}.\${process.pid}.\${randomUUID()}.tmp\`;
  writeFileSync(tmp, JSON.stringify(value), { flag: "wx" });
  renameSync(tmp, path);
}
`);
    assert.deepEqual(verdict.advisories, []);
  });

  it("is quiet for a pid-only path that is opened exclusively", () => {
    const verdict = classifyModule("store/ok.ts", `
import { writeFileSync, renameSync } from "node:fs";

function writeSequence(path: string, value: unknown): void {
  const tmp = \`\${path}.\${process.pid}.tmp\`;
  writeFileSync(tmp, JSON.stringify(value), { flag: "wx" });
  renameSync(tmp, path);
}
`);
    assert.deepEqual(verdict.advisories, []);
  });
});

describe("declaration vocabulary", () => {
  it("does not count 'atomic' on its own", () => {
    assert.ok(!LOSS_DECLARATIONS.some((re) => re.test("writes atomically")));
  });

  it("counts the phrasings this repository actually uses", () => {
    for (const declaration of [
      "This cache is advisory. Missing, corrupt, or unreadable files are silent misses.",
      "Best-effort: never fails a hook.",
      "degrades to a fresh full scan",
      "self-healing: re-reads the body",
      "safe to lose, it is re-derived"
    ]) {
      assert.ok(
        LOSS_DECLARATIONS.some((re) => re.test(declaration)),
        `should accept: ${declaration}`
      );
    }
  });
});

describe("Rule 1 and Rule 3 baselines", () => {
  it("are non-negative integers the ratchet can only lower", () => {
    for (const baseline of [PID_ONLY_STAGING_BASELINE, UNDECLARED_LOSS_BASELINE]) {
      assert.equal(typeof baseline, "number");
      assert.ok(Number.isInteger(baseline) && baseline >= 0);
    }
  });

  it("stay at zero once both backlogs are cleared: any new site of either kind fails", () => {
    assert.equal(UNDECLARED_LOSS_BASELINE, 0);
    assert.equal(PID_ONLY_STAGING_BASELINE, 0);
    assert.match(
      evaluateRatchet({ undeclaredLoss: 1, falseClaims: 0, pidOnly: 0 })[0],
      /^undeclared-loss sites: 1, baseline 0\. A site was added/
    );
    assert.match(
      evaluateRatchet({ undeclaredLoss: 0, falseClaims: 0, pidOnly: 1 })[0],
      /^pid-only staging sites: 1, baseline 0\. A site was added/
    );
  });
});

describe("Rule 2 — the word 'durable'", () => {
  const claimed = (comment) => `
import { writeFileSync, renameSync } from "node:fs";

${comment}
function writeState(path: string, body: string): void {
  const out = \`\${path}.next\`;
  writeFileSync(out, body);
  renameSync(out, path);
}
`;

  for (const comment of [
    "// Writes the state file durably.",
    "// A durable write: the bytes are on disk before the rename.",
    "// This write is durable.",
    "/** Persisted to disk durably. */"
  ]) {
    it(`fires on a claim about the write: ${comment}`, () => {
      // The pattern was spelled \bduratab, matched nothing, and so "durable" never fired at all.
      const verdict = classifyModule("x.ts", claimed(comment));
      assert.deepEqual(verdict.violations.map((v) => v.rule), ["false-durability-claim"]);
    });
  }

  for (const comment of [
    "/** sha256 of the durable token. */",
    "// Resolve a durable enrollment for a cold CLI invocation.",
    "// ride a durable-identity cache written by real sessions"
  ]) {
    it(`stays quiet on the domain noun: ${comment}`, () => {
      assert.deepEqual(classifyModule("x.ts", claimed(comment)).violations, []);
    });
  }

  it("does not read the NEXT function's leading comment as this writer's claim", () => {
    // A block runs to the next column-0 function, so its tail is the neighbour's JSDoc.
    const verdict = classifyModule("x.ts", `
import { writeFileSync, renameSync } from "node:fs";

// Advisory cache, safe to lose.
function writeCache(path: string, body: string): void {
  const tmp = \`\${path}.tmp\`;
  writeFileSync(tmp, body);
  renameSync(tmp, path);
}

/**
 * Appends to the ledger and fsyncs it: a power loss cannot leave a torn write.
 */
function appendLedger(fd: number, line: string): void {
  appendFileSync(fd, line);
  fsyncSync(fd);
}
`);
    assert.deepEqual(verdict.violations, []);
  });

  it("still reads a claim made in a comment inside the writer's own body", () => {
    const verdict = classifyModule("x.ts", `
import { writeFileSync, renameSync } from "node:fs";

function writeState(path: string, body: string): void {
  const out = \`\${path}.next\`;
  // fsync before the rename so a power loss cannot tear it
  writeFileSync(out, body);
  renameSync(out, path);
}
`);
    assert.deepEqual(verdict.violations.map((v) => v.rule), ["false-durability-claim"]);
  });
});

describe("evaluateRatchet", () => {
  const baselines = { undeclaredLoss: 5, pidOnlyStaging: 3 };

  it("passes only when both counts equal their baseline and Rule 2 is empty", () => {
    assert.deepEqual(evaluateRatchet({ undeclaredLoss: 5, falseClaims: 0, pidOnly: 3 }, baselines), []);
  });

  it("fails a count above the baseline: a site was added", () => {
    const failures = evaluateRatchet({ undeclaredLoss: 6, falseClaims: 0, pidOnly: 3 }, baselines);
    assert.equal(failures.length, 1);
    assert.match(failures[0], /^undeclared-loss sites: 6, baseline 5\. A site was added/);
  });

  it("fails a count below the baseline: a stale baseline is headroom for the next new site", () => {
    const failures = evaluateRatchet({ undeclaredLoss: 4, falseClaims: 0, pidOnly: 2 }, baselines);
    assert.equal(failures.length, 2);
    assert.match(failures[0], /lower UNDECLARED_LOSS_BASELINE to 4/);
    assert.match(failures[1], /lower PID_ONLY_STAGING_BASELINE to 2/);
  });

  it("fails any Rule 2 hit even when the counts match: that rule has no backlog", () => {
    const failures = evaluateRatchet({ undeclaredLoss: 5, falseClaims: 1, pidOnly: 3 }, baselines);
    assert.equal(failures.length, 1);
    assert.match(failures[0], /^false-durability-claim: 1 site/);
  });

  it("a Rule 2 hit cannot hide inside Rule 1 headroom", () => {
    // Before, both rules shared one counter: 4 undeclared + 1 false claim read as 5/5 and passed.
    const failures = evaluateRatchet({ undeclaredLoss: 4, falseClaims: 1, pidOnly: 3 }, baselines);
    assert.equal(failures.length, 2);
  });

  it("defaults to the module's own baselines", () => {
    assert.deepEqual(
      evaluateRatchet({ undeclaredLoss: UNDECLARED_LOSS_BASELINE, falseClaims: 0, pidOnly: PID_ONLY_STAGING_BASELINE }),
      []
    );
  });
});

describe("classifyTree scope", () => {
  it("reads the source roots only, never caches, reports or research clones in the checkout", () => {
    const root = mkdtempSync(join(tmpdir(), "durable-write-scope-"));
    try {
      const place = (rel) => {
        mkdirSync(dirname(join(root, rel)), { recursive: true });
        writeFileSync(join(root, rel), undeclaredLossSource());
      };
      place("apps/cli/src/state.ts");
      place("packages/core/src/state.ts");
      place("scripts/state.mjs");
      // None of these is source; a whole-checkout walk counted every one of them.
      place(".serai/cache/hub-cli/bundle.mjs");
      place("reports/some-campaign/copy.ts");
      place("oss-research/clone/src/index.ts");
      place("apps/cli/node_modules/pkg/index.js");
      place("apps/cli/dist/state.js");
      place("apps/cli/test/state.ts");
      place("apps/cli/src/state.test.ts");

      const verdict = classifyTree(root);
      assert.deepEqual(
        verdict.violations.map((v) => v.site.split(":")[0]).sort(),
        ["apps/cli/src/state.ts", "packages/core/src/state.ts", "scripts/state.mjs"]
      );
      assert.equal(verdict.fileCount, 3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("tolerates a missing source root", () => {
    const root = mkdtempSync(join(tmpdir(), "durable-write-scope-"));
    try {
      assert.deepEqual(classifyTree(root), { violations: [], advisories: [], writerCount: 0, fileCount: 0 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("names the three trees", () => {
    assert.deepEqual(SOURCE_ROOTS, ["apps", "packages", "scripts"]);
  });
});

describe("running the gate", () => {
  it("still runs when invoked through a symlinked path instead of exiting 0 with no output", () => {
    // Node resolves the main module to its real path, so comparing import.meta.url with argv[1]
    // as strings is false under a symlink and the gate silently did nothing.
    const dir = mkdtempSync(join(tmpdir(), "durable-write-link-"));
    try {
      const link = join(dir, "scripts-link");
      symlinkSync(realpathSync(scriptsDir), link, "dir");
      const result = spawnSync(process.execPath, [join(link, "check-durable-write-declarations.mjs"), "--json"], {
        encoding: "utf8"
      });
      const report = JSON.parse(result.stdout);
      assert.ok(report.fileCount > 0, "the gate must have read the tree");
      assert.equal(result.status, report.failures.length > 0 ? 1 : 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
