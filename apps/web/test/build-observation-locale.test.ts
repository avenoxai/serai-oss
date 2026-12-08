// scripts/build-observation.cjs is the certified-measurement module: the digests it produces
// are identities, so two machines must derive the same one from byte-identical inputs.
//
// The defect this file exists for: the module ordered with `String.prototype.localeCompare()`
// at six sites (readdir entry order, the git-status records behind `dirtyDigest`, and the two
// closure/identity digests). localeCompare follows LANG/LC_ALL and the runtime's ICU data —
// exactly the sensitivity that already gave apps/web/scripts/build-image.mjs three different
// BUILD_IDs for byte-identical content under en_US, tr_TR and da_DK. A provenance digest that
// moves with the builder's locale is not provenance.

import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { compareCodeUnits as imageCompareCodeUnits } from "../scripts/build-image.mjs";

const require = createRequire(import.meta.url);
const observation = require("../scripts/build-observation.cjs");
const observationModulePath = path.join(
  fileURLToPath(new URL("..", import.meta.url)),
  "scripts/build-observation.cjs"
);

// Names whose collation differs between locales: dotless ı vs i (tr), å vs aa (da), and the
// case pairs every locale orders after code units do.
const ADVERSARIAL_NAMES = ["I.ts", "i.ts", "ı.ts", "z.ts", "å.ts", "aa.ts", "B.ts", "a.ts"];
const LOCALES = ["en_US.UTF-8", "tr_TR.UTF-8", "da_DK.UTF-8"];

describe("build-observation locale independence", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function write(root: string, relative: string, content: string): void {
    const target = path.join(root, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }

  function git(root: string, args: string[]): void {
    execFileSync("git", args, { cwd: root, encoding: "utf8" });
  }

  /** A minimal committed repo whose working tree is then made dirty with the names above. */
  function fixtureRoot(): string {
    const root = mkdtempSync(path.join(tmpdir(), "serai-build-observation-locale-"));
    roots.push(root);
    write(root, ".gitignore", "apps/web/.next/\n");
    write(root, "package.json", "{}\n");
    write(root, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    write(root, "pnpm-workspace.yaml", "packages: []\n");
    write(root, "tsconfig.base.json", "{}\n");
    write(root, "apps/web/package.json", JSON.stringify({ dependencies: {}, devDependencies: {} }));
    write(root, "apps/web/app/page.tsx", "export default function Page(){return null}\n");
    write(root, "apps/web/next.config.mjs", "export default {}\n");
    write(root, "apps/web/scripts/check-build-budgets.mjs", "export const checker = true;\n");
    write(root, "apps/web/scripts/build-provenance.mjs", "export const provenance = true;\n");
    write(root, "apps/web/scripts/build-observation.cjs", "module.exports = { observation: true };\n");
    write(root, "packages/core/package.json", "{}\n");
    write(root, "packages/core/tsconfig.json", "{}\n");
    write(root, "packages/core/src/index.ts", "export const source = 1;\n");
    write(root, "packages/core/dist/index.js", "export const source = 1;\n");
    git(root, ["init", "-q"]);
    git(root, ["config", "user.email", "test@example.invalid"]);
    git(root, ["config", "user.name", "Serai Test"]);
    git(root, ["add", "."]);
    git(root, ["commit", "-qm", "fixture"]);
    // Dirty the tree AFTER the commit, so the git-status records these names reach dirtyDigest.
    for (const name of ADVERSARIAL_NAMES) {
      write(root, path.posix.join("packages/core/src", name), `export const name = ${JSON.stringify(name)};\n`);
    }
    return root;
  }

  function snapshotUnderLocale(root: string, locale: string): { digest: string; dirtyDigest: string; collation: number } {
    const program = [
      `const observation = require(${JSON.stringify(observationModulePath)});`,
      `const snapshot = observation.computeWebBuildInputSnapshot(${JSON.stringify(root)}, { NODE_ENV: "test" });`,
      `process.stdout.write(JSON.stringify({`,
      `  digest: snapshot.digest,`,
      `  dirtyDigest: snapshot.git.dirtyDigest,`,
      `  collation: "\\u0131".localeCompare("i")`,
      `}));`
    ].join("\n");

    return JSON.parse(
      execFileSync(process.execPath, ["-e", program], {
        encoding: "utf8",
        env: { ...process.env, LANG: locale, LC_ALL: locale, LC_COLLATE: locale }
      })
    );
  }

  it("derives one input digest and one dirty digest for byte-identical inputs under three locales", () => {
    const root = fixtureRoot();
    const observed = LOCALES.map((locale) => snapshotUnderLocale(root, locale));

    expect(new Set(observed.map((run) => run.digest)).size, JSON.stringify(observed)).toBe(1);
    expect(new Set(observed.map((run) => run.dirtyDigest)).size, JSON.stringify(observed)).toBe(1);
    // Guards the guard: if the child processes did not actually get different collations, the
    // assertions above would be vacuous. `ı` vs `i` sorts differently under tr than under en.
    expect(new Set(observed.map((run) => run.collation)).size).toBeGreaterThan(1);
  });

  it("matches the parent process, whatever the parent's locale is", () => {
    const root = fixtureRoot();
    const local = observation.computeWebBuildInputSnapshot(root, { NODE_ENV: "test" });

    for (const locale of LOCALES) {
      const child = snapshotUnderLocale(root, locale);
      expect(child.digest, locale).toBe(local.digest);
      expect(child.dirtyDigest, locale).toBe(local.git.dirtyDigest);
    }
  });

  it("carries no locale-sensitive comparator at all", () => {
    // The closure/identity digests at the bottom of the module are expensive to reach from a
    // fixture (they need a full .next artifact tree plus a budget report), so the ban is
    // structural: no localeCompare anywhere in a certified-measurement file. Ordering there is
    // what a digest is computed over, and there is no correct locale to pick.
    const source = readFileSync(observationModulePath, "utf8");
    const lines = source.split("\n");
    const isCommentary = (line: string, column: number): boolean => {
      const before = line.slice(0, column);
      return before.includes("//") || /^\s*(\*|\/\*)/u.test(line);
    };

    // The ban is on CODE. The module's own doc comment names localeCompare to explain why it is
    // banned, and that prose must not be what reds this test — rewording a comment to appease a
    // guard is the failure mode, not the defect.
    const localeSites = lines.flatMap((line, index) =>
      [...line.matchAll(/\.localeCompare\s*\(/gu)]
        .filter((match) => !isCommentary(line, match.index!))
        .map(() => `${index + 1}: ${line.trim()}`)
    );
    expect(localeSites).toEqual([]);
    expect(source).toMatch(/function compareCodeUnits\(/u);

    // Every sort in the module is either the bare default (already code-unit order) or goes
    // through compareCodeUnits. A new locale-aware sort cannot slip in unnoticed.
    const sortSites = [...source.matchAll(/\.sort\(/gu)].map((match) => source.slice(match.index!, match.index! + 70));
    // Pinned exactly, not as a floor: a floor of half the sites let the other half disappear —
    // or be replaced by a locale-aware ordering elsewhere — without this test noticing. If a
    // sort is legitimately added or removed, update the number in the same change.
    // 14 -> 15: the credential-free review preflight's perf-beacon refusal (PR #29) lists the
    // refused NEXT_PUBLIC_* names with a bare `.sort()`, which is already code-unit order.
    expect(sortSites.length).toBe(15);
    for (const site of sortSites) {
      expect(site, site).toMatch(/\.sort\(\)|compareCodeUnits/u);
    }
  });

  it("orders by UTF-16 code unit, identically to the image build's comparator", () => {
    const { compareCodeUnits } = observation;

    expect([...ADVERSARIAL_NAMES].sort(compareCodeUnits)).toEqual([
      "B.ts",
      "I.ts",
      "a.ts",
      "aa.ts",
      "i.ts",
      "z.ts",
      "å.ts",
      "ı.ts"
    ]);
    expect(compareCodeUnits("a", "a")).toBe(0);
    expect(compareCodeUnits("B", "a")).toBe(-1);
    expect(compareCodeUnits("a", "B")).toBe(1);
    // build-image.mjs keeps its own copy (it is not copied into the image build stage), so the
    // two must agree or one build id and one provenance digest would order differently.
    expect([...ADVERSARIAL_NAMES].sort(compareCodeUnits)).toEqual(
      [...ADVERSARIAL_NAMES].sort(imageCompareCodeUnits)
    );
  });
});
