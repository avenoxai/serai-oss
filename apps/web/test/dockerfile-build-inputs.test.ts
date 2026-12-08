// Ties the Dockerfile's build commands to the files each stage actually copies.
//
// The defect this exists for: apps/web/package.json's `build` script became
// `node scripts/build-with-provenance.mjs`, but the Dockerfile's `build` stage
// copies apps/web/{app,components,content,lib,public} and the configs — never
// apps/web/scripts/. `pnpm --filter @serai/web build` therefore died inside
// `docker build` with MODULE_NOT_FOUND, and nothing caught it for eight days
// because no deploy ran between the script change and the next release.
//
// The guard follows the chain the way Docker does — Dockerfile RUN command ->
// (optionally) the workspace package.json script it delegates to -> the file
// that script executes -> everything that file imports — and requires every hop
// that is a repo file to be inside the stage's copied path set.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { WEB_IMAGE_BUILD_INPUT_PATHS } from "../scripts/build-image.mjs";
import { bashExecutable } from "./helpers/bash-executable";
import { hostOpsScript, requireHostOpsScripts } from "./helpers/host-ops-scripts";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(appRoot, "../..");
const dockerfilePath = resolve(repoRoot, "Dockerfile");
const deployOps = hostOpsScript(repoRoot, "scripts/deploy.sh");
const deployScript = deployOps.path;
const WORKDIR = "/app";

interface DockerStage {
  name: string;
  lines: string[];
}

/** Dockerfile instructions, with `\`-continuations folded and comments dropped. */
function logicalLines(text: string): string[] {
  const lines: string[] = [];
  let current = "";
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (current === "" && /^\s*#/.test(line)) continue;
    if (/\\\s*$/.test(line)) {
      current += `${line.replace(/\\\s*$/, "")} `;
      continue;
    }
    current += line;
    if (current.trim()) lines.push(current.trim());
    current = "";
  }
  if (current.trim()) lines.push(current.trim());
  return lines;
}

function parseStages(text: string): DockerStage[] {
  const stages: DockerStage[] = [];
  for (const line of logicalLines(text)) {
    const from = line.match(/^FROM\s+\S+\s+AS\s+(\S+)$/);
    if (from) {
      stages.push({ name: from[1]!, lines: [] });
      continue;
    }
    stages.at(-1)?.lines.push(line);
  }
  return stages;
}

/** `/app/packages/core/dist` and `./packages/core/dist` both mean `packages/core/dist`. */
function containerToRepoRelative(containerPath: string): string {
  const absolute = containerPath.startsWith("/") ? containerPath : path.posix.join(WORKDIR, containerPath);
  const normalised = path.posix.normalize(absolute).replace(/\/$/, "");
  if (normalised === WORKDIR) return "";
  if (!normalised.startsWith(`${WORKDIR}/`)) throw new Error(`path outside the image workdir: ${containerPath}`);
  return normalised.slice(WORKDIR.length + 1);
}

/**
 * Repo-relative paths a stage holds: build-context sources verbatim, plus the
 * destinations of `COPY --from=<stage>` (artifacts produced by an earlier stage,
 * e.g. packages/core/dist, which exist even though nothing copies them from the
 * context).
 */
function copyEntries(stage: DockerStage): { context: string[]; staged: string[] } {
  const context: string[] = [];
  const staged: string[] = [];
  for (const line of stage.lines) {
    if (!/^COPY\s/.test(line)) continue;
    const tokens = line.slice("COPY".length).trim().split(/\s+/);
    const flags: string[] = [];
    while (tokens[0]?.startsWith("--")) flags.push(tokens.shift()!);
    const destination = tokens.pop()!;
    const fromStage = flags.some((flag) => flag.startsWith("--from="));
    if (!fromStage) {
      context.push(...tokens.map((source) => source.replace(/^\.\//, "").replace(/\/$/, "")));
      continue;
    }
    const destinationRelative = containerToRepoRelative(destination);
    for (const source of tokens) {
      const multiple = tokens.length > 1 || destination.endsWith("/") || destination === "./" || destination === ".";
      staged.push(multiple ? path.posix.join(destinationRelative, path.posix.basename(source)) : destinationRelative);
    }
  }
  return { context: context.filter(Boolean), staged: staged.filter(Boolean) };
}

/** Build-context sources verbatim (repo files the stage carries). */
function contextPaths(stage: DockerStage): string[] {
  return copyEntries(stage).context;
}

function copiedPaths(stage: DockerStage): string[] {
  const { context, staged } = copyEntries(stage);
  return [...context, ...staged];
}

function isCovered(covered: string[], target: string): boolean {
  return covered.some((entry) => entry === target || target.startsWith(`${entry}/`));
}

function workspacePackageDirs(root: string): Map<string, string> {
  const dirs = new Map<string, string>();
  for (const group of ["apps", "packages"]) {
    const groupRoot = path.join(root, group);
    if (!existsSync(groupRoot)) continue;
    for (const entry of readdirSync(groupRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifest = path.join(groupRoot, entry.name, "package.json");
      if (!existsSync(manifest)) continue;
      const name = JSON.parse(readFileSync(manifest, "utf8")).name;
      if (typeof name === "string") dirs.set(name, `${group}/${entry.name}`);
    }
  }
  return dirs;
}

/**
 * Command heads that are known NOT to execute a checked-in file: dependency
 * binaries and shell builtins the image genuinely uses. This is an allowlist on
 * purpose — anything else is a FAILURE, not a skip, so a new kind of build
 * command forces someone to classify it rather than silently disabling the guard.
 */
const NON_REPO_COMMAND_HEADS = new Set(["corepack", "tsc"]);

/** pnpm verbs that are pnpm's own, not a workspace package.json script. */
const PNPM_BUILTIN_VERBS = new Set(["install", "config", "deploy"]);

type CommandClassification =
  | { kind: "entry"; path: string }
  | { kind: "allowlisted"; head: string }
  | { kind: "unknown"; command: string };

/** `a && b ; c` are three commands Docker runs; each one must be checked. */
function splitChainedCommands(command: string): string[] {
  return command
    .split(/\s*(?:&&|\|\||;)\s*/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function pnpmInvocation(tokens: string[]): { packageName?: string; verb?: string } {
  let packageName: string | undefined;
  const positional: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === "--filter") {
      packageName = tokens[index + 1];
      index += 1;
      continue;
    }
    if (token.startsWith("-")) continue;
    positional.push(token);
  }
  return { packageName, verb: positional[0] };
}

/**
 * What a Dockerfile command executes, one classification per command in the
 * chain: a repo file (whose import closure must be copied), or an allowlisted
 * non-repo binary. Anything else is `unknown`, which the matrix turns into a
 * failure — a build command nobody has classified must not pass as a skip.
 */
function classifyCommands(root: string, command: string, baseDir = ""): CommandClassification[] {
  return splitChainedCommands(command).flatMap((part) => classifyOneCommand(root, part, baseDir));
}

function classifyOneCommand(root: string, command: string, baseDir: string): CommandClassification[] {
  const tokens = command.trim().split(/\s+/);
  while (tokens[0] && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) tokens.shift(); // VAR=x prefixes
  while (tokens[0]?.startsWith("-")) tokens.shift();
  const head = tokens.shift();
  if (!head) return [{ kind: "unknown", command }];
  if (head === "node") {
    const target = tokens.find((token) => !token.startsWith("-"));
    if (!target) return [{ kind: "unknown", command }];
    return [{ kind: "entry", path: path.posix.normalize(path.posix.join(baseDir, target.replace(/^\.\//, ""))) }];
  }
  if (head === "pnpm") {
    const { packageName, verb } = pnpmInvocation(tokens);
    if (!verb) return [{ kind: "unknown", command }];
    if (PNPM_BUILTIN_VERBS.has(verb)) return [{ kind: "allowlisted", head: `pnpm ${verb}` }];
    const packageDir = packageName ? workspacePackageDirs(root).get(packageName) : undefined;
    if (!packageDir) return [{ kind: "unknown", command }];
    const scripts = JSON.parse(readFileSync(path.join(root, packageDir, "package.json"), "utf8")).scripts ?? {};
    const script = scripts[verb];
    if (typeof script !== "string") return [{ kind: "unknown", command }];
    return classifyCommands(root, script, packageDir);
  }
  if (NON_REPO_COMMAND_HEADS.has(head)) return [{ kind: "allowlisted", head }];
  return [{ kind: "unknown", command }];
}

/** Identifiers after which a `/` opens a regex literal rather than dividing. */
const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "case",
  "do",
  "else",
  "yield",
  "await"
]);

/** A quoted/template/regex literal starting at `start`, delimiter included. */
function readLiteral(source: string, start: number, delimiter: string): string {
  let index = start + 1;
  while (index < source.length) {
    const char = source[index]!;
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === delimiter) return source.slice(start, index + 1);
    // An unterminated quote or regex ends at the newline; consuming past it would swallow code.
    if (delimiter !== "`" && char === "\n") return source.slice(start, index);
    index += 1;
  }
  return source.slice(start);
}

/**
 * JS/MJS source with line and block comments blanked out (spaces, so offsets survive).
 *
 * The defect this exists for (reported 2026-09-21): the relative-import scan below is a regex
 * over raw text, so an import-shaped string inside a COMMENT counted as a real import — a
 * `./tools/<domain>.js` example in a comment of apps/mcp-server/scripts/build-mcp-bundle.mjs
 * made importClosure() throw `unresolvable relative import`, and the comment was reworded to
 * dodge the guard. Comments are not dependencies.
 *
 * String, template and regex literals are tracked and kept verbatim, because a `//` inside one
 * is not a comment. That direction matters: over-stripping would DELETE real code and hide a
 * missing dependency (a false green), while keeping literal text at worst re-reports something
 * this scan already matched before (a false red, which is what this guard has always risked).
 */
function stripJsComments(source: string): string {
  let out = "";
  let index = 0;
  let lastSignificant = "";
  let lastWord = "";
  const blank = (text: string) => text.replace(/[^\n]/g, " ");

  while (index < source.length) {
    const char = source[index]!;
    const next = source[index + 1];

    if (char === "/" && next === "/") {
      const newline = source.indexOf("\n", index);
      const stop = newline === -1 ? source.length : newline;
      out += blank(source.slice(index, stop));
      index = stop;
      continue;
    }
    if (char === "/" && next === "*") {
      const close = source.indexOf("*/", index + 2);
      const stop = close === -1 ? source.length : close + 2;
      out += blank(source.slice(index, stop));
      index = stop;
      continue;
    }

    const opensRegex =
      char === "/" &&
      (lastSignificant === "" ||
        "(,=:[!&|?{};+-*%^~<>".includes(lastSignificant) ||
        REGEX_PRECEDING_KEYWORDS.has(lastWord));
    if (char === '"' || char === "'" || char === "`" || opensRegex) {
      const literal = readLiteral(source, index, char);
      out += literal;
      index += literal.length;
      lastSignificant = char;
      lastWord = "";
      continue;
    }

    out += char;
    if (!/\s/.test(char)) lastSignificant = char;
    lastWord = /[A-Za-z0-9_$]/.test(char) ? lastWord + char : "";
    index += 1;
  }

  return out;
}

const SPECIFIER_PATTERNS = [
  /\bfrom\s*["']([^"']+)["']/g,
  /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  /\bimport\s+["']([^"']+)["']/g
];

/** Every import-shaped relative specifier occurrence with the offset it sits at in `source`. */
function rawSpecifierOccurrences(source: string): { specifier: string; index: number }[] {
  const found: { specifier: string; index: number }[] = [];
  for (const pattern of SPECIFIER_PATTERNS) {
    for (const match of source.matchAll(pattern)) {
      const specifier = match[1];
      if (!specifier?.startsWith(".")) continue;
      found.push({ specifier, index: match.index! + match[0].lastIndexOf(specifier) });
    }
  }
  return found;
}

/** Every relative specifier in the RAW text, comments included — the pre-strip view. */
function rawRelativeSpecifiers(source: string): string[] {
  return [...new Set(rawSpecifierOccurrences(source).map((occurrence) => occurrence.specifier))];
}

/**
 * Why a dropped specifier is legitimate: it sat inside a region `stripJsComments` blanked.
 *
 * `blank()` above replaces every non-newline of a comment with one space, so the stripped text
 * is the same length as the source and every offset survives. That is the property this check
 * leans on, and the first thing it asserts. For every specifier the raw scan saw but the
 * comment-aware scan dropped, the stripped text at that exact offset must be whitespace — i.e.
 * the stripper blanked it as a comment. A stripper that DELETES comments (shifting offsets) or
 * that mangles code in place fails here; a genuine comment, resolvable or not, does not.
 *
 * It deliberately does NOT ask whether the specifier resolves to a real file. A commented-out
 * import of a file that still exists (`// import { x } from "./sibling.mjs";`) is the common
 * shape and is exactly what the stripper must drop — asking "does it resolve?" red the gate on
 * it and blamed the stripper for doing the right thing, which is the pressure to reword comments
 * that this whole guard exists to remove. The opposite direction (over-stripping, which would
 * DELETE a real import and go falsely green) is covered by the literal/regex fixtures below.
 */
function droppedSpecifierViolations(
  source: string,
  label: string,
  stripped: string = stripJsComments(source)
): string[] {
  if (stripped.length !== source.length) {
    return [
      `${label}: comment stripping changed the source length (${source.length} → ${stripped.length}); ` +
        "it must blank comments in place so offsets survive"
    ];
  }
  const kept = new Set(rawRelativeSpecifiers(stripped));
  const violations: string[] = [];
  for (const { specifier, index } of rawSpecifierOccurrences(source)) {
    if (kept.has(specifier)) continue;
    const region = stripped.slice(index, index + specifier.length);
    if (region.trim() === "") continue;
    violations.push(
      `${label}: comment stripping dropped ${specifier} at offset ${index}, but the stripped text ` +
        `there is real code (${JSON.stringify(region)}) — the stripper ate code, it did not blank a comment`
    );
  }
  return violations;
}

/** Every relative specifier this guard treats as a dependency: code only, never comments. */
function relativeSpecifiers(source: string): string[] {
  return rawRelativeSpecifiers(stripJsComments(source));
}

/** The entry point plus every repo file it reaches through relative imports. */
function importClosure(root: string, entry: string): string[] {
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (seen.has(current)) continue;
    seen.add(current);
    const absolute = path.join(root, current);
    if (!existsSync(absolute) || !statSync(absolute).isFile()) continue;
    for (const specifier of relativeSpecifiers(readFileSync(absolute, "utf8"))) {
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(current), specifier));
      if (!existsSync(path.join(root, resolved))) {
        throw new Error(`unresolvable relative import ${specifier} in ${current}`);
      }
      queue.push(resolved);
    }
  }
  return [...seen];
}

/** Every command a stage runs, with `--mount=` flags dropped and chains split. */
function stageRunCommands(stage: DockerStage): string[] {
  return stage.lines
    .filter((line) => /^RUN\s/.test(line))
    .flatMap((line) => {
      const tokens = line.slice("RUN".length).trim().split(/\s+/);
      while (tokens[0]?.startsWith("--mount=")) tokens.shift();
      return splitChainedCommands(tokens.join(" "));
    });
}

function isWebImageInput(candidate: string): boolean {
  const result = spawnSync(bashExecutable(), ["-c", 'source "$1"; is_web_image_input "$2"', "bash", deployScript, candidate], {
    cwd: repoRoot,
    encoding: "utf8"
  });

  expect(result.stderr).toBe("");
  return result.status === 0;
}

const dockerfile = readFileSync(dockerfilePath, "utf8");
const stages = parseStages(dockerfile);

function stage(name: string): DockerStage {
  const found = stages.find((candidate) => candidate.name === name);
  expect(found, `Docker stage ${name} must exist`).toBeDefined();
  return found!;
}

const RUN_STAGES = ["base", "deps", "core-build", "build", "mcp-build"] as const;

describe("Dockerfile build stages carry the code they execute", () => {
  it("pins every external image to one reviewed Node digest, with or without a stage alias", () => {
    // Read from every FROM, not only `FROM node:22-alpine AS <name>`: an image under another
    // name, or a stage without an alias, is an external input all the same.
    const declared = new Set<string>();
    const external: string[] = [];
    const lines = logicalLines(dockerfile);
    for (const line of lines) {
      if (!/^FROM\s/.test(line)) continue;
      const from = line.match(/^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?$/);
      expect(from, `unreadable FROM instruction: ${line}`).not.toBeNull();
      if (!declared.has(from![1]!)) external.push(from![1]!);
      if (from![2]) declared.add(from![2]);
    }

    expect(external).toHaveLength(3);
    expect(new Set(external).size).toBe(1);
    for (const image of external) expect(image).toMatch(/^node:22-alpine@sha256:[a-f0-9]{64}$/);
    // A COPY can also name an image; every one here names a stage declared above.
    const copySources = lines.flatMap((line) => [...line.matchAll(/--from=(\S+)/g)].map((match) => match[1]!));
    expect(copySources.length).toBeGreaterThan(0);
    for (const source of copySources) expect(declared.has(source), `COPY --from=${source} must name a stage`).toBe(true);
  });

  it.each(RUN_STAGES)(
    "%s runs only entry points whose whole import closure is copied into the stage",
    (stageName) => {
      const target = stage(stageName);
      const covered = copiedPaths(target);
      const commands = stageRunCommands(target);

      expect(commands.length).toBeGreaterThan(0);

      for (const command of commands) {
        for (const classification of classifyCommands(repoRoot, command)) {
          expect(
            classification.kind,
            `Docker stage ${stageName} runs \`${command}\`, which resolves to no repo file and is not on ` +
              "NON_REPO_COMMAND_HEADS/PNPM_BUILTIN_VERBS — classify it instead of letting the guard skip it"
          ).not.toBe("unknown");
          if (classification.kind !== "entry") continue;
          for (const file of importClosure(repoRoot, classification.path)) {
            expect(
              isCovered(covered, file),
              `Docker stage ${stageName} runs \`${command}\` but never copies ${file}`
            ).toBe(true);
          }
        }
      }
    }
  );

  it("is not vacuous: at least one stage command resolves to a repo entry point", () => {
    // `tsc`/`pnpm install` legitimately resolve to no repo file, so a matrix of
    // only those would pass while asserting nothing. If the one stage that runs
    // checked-in code stops doing so, this says it out loud.
    const entries = RUN_STAGES.flatMap((name) =>
      stageRunCommands(stage(name)).flatMap((command) =>
        classifyCommands(repoRoot, command).filter((classification) => classification.kind === "entry")
      )
    );

    expect(entries.length).toBeGreaterThan(0);
  });

  it("resolves the web stage to the image entry point, not the provenance one", () => {
    const entries = stageRunCommands(stage("build"))
      .flatMap((command) => classifyCommands(repoRoot, command))
      .flatMap((classification) => (classification.kind === "entry" ? [classification.path] : []));

    expect(entries).toContain("apps/web/scripts/build-image.mjs");
    expect(entries).not.toContain("apps/web/scripts/build-with-provenance.mjs");
  });

  it("keeps the measurement-provenance harness out of the image build stage", () => {
    // The rejected alternative was dragging packages/core/src, Git metadata and
    // the observation module into the image so build-with-provenance.mjs could
    // run there. Provenance certifies a *measured* build; an image build is not
    // one, and must not be able to look like one.
    const covered = copiedPaths(stage("build"));

    for (const harnessPath of [
      "apps/web/scripts/build-with-provenance.mjs",
      "apps/web/scripts/build-provenance.mjs",
      "apps/web/scripts/build-observation.cjs",
      "apps/web/scripts/check-build-budgets.mjs",
      "packages/core/src"
    ]) {
      expect(isCovered(covered, harnessPath), `${harnessPath} must not enter the image build stage`).toBe(false);
    }
  });

  it("hashes only build inputs that exist in the image build stage", () => {
    const covered = copiedPaths(stage("build"));

    for (const input of WEB_IMAGE_BUILD_INPUT_PATHS) {
      expect(isCovered(covered, input), `build-image.mjs hashes ${input}, which the build stage never copies`).toBe(
        true
      );
      expect(existsSync(path.join(repoRoot, input)), `${input} must exist in the repo`).toBe(true);
    }
  });

  it("classifies every apps/web input of the build stage as a web image input for deploy.sh", (context) => {
    requireHostOpsScripts(context, deployOps);
    // deploy.sh decides whether to rebuild by diffing changed paths against this
    // classifier. A copied file it does not recognise would ship stale. Only
    // build-context sources are checked: `--from=deps /app/apps/web/node_modules`
    // is an artifact of an earlier stage, not a path a commit can touch.
    const webSources = contextPaths(stage("build")).filter((entry) => entry.startsWith("apps/web/"));

    expect(webSources).toContain("apps/web/scripts/build-image.mjs");

    for (const source of webSources) {
      const probe = statSync(path.join(repoRoot, source)).isDirectory() ? `${source}/probe.ts` : source;
      expect(isWebImageInput(probe), `deploy.sh does not treat ${probe} as a web image input`).toBe(true);
    }
  });
});

describe("guard mechanics", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function fixtureRoot(dockerfileBody: string, buildScript: string): string {
    const root = mkdtempSync(path.join(tmpdir(), "serai-dockerfile-guard-"));
    roots.push(root);
    const write = (relative: string, content: string) => {
      mkdirSync(path.join(root, path.dirname(relative)), { recursive: true });
      writeFileSync(path.join(root, relative), content);
    };
    write("Dockerfile", dockerfileBody);
    write("apps/demo/package.json", JSON.stringify({ name: "@fixture/demo", scripts: { build: buildScript } }));
    write("apps/demo/scripts/entry.mjs", 'import { helper } from "./helper.mjs";\nhelper();\n');
    write("apps/demo/scripts/helper.mjs", "export function helper() {}\n");
    write("apps/demo/src/index.ts", "export const value = 1;\n");
    return root;
  }

  function onlyEntry(root: string, command: string): string {
    const classifications = classifyCommands(root, command);
    expect(classifications).toHaveLength(1);
    expect(classifications[0]!.kind).toBe("entry");
    return (classifications[0] as { kind: "entry"; path: string }).path;
  }

  const dockerfileWith = (copyLines: string, runLine: string) =>
    `FROM node:22-alpine AS base\n\nFROM base AS build\nWORKDIR /app\n${copyLines}\nRUN ${runLine}\n`;

  it("passes when the entry point and its imports are copied", () => {
    const root = fixtureRoot(
      dockerfileWith("COPY apps/demo/scripts apps/demo/scripts\nCOPY apps/demo/src apps/demo/src", "pnpm --filter @fixture/demo build"),
      "node scripts/entry.mjs"
    );
    const target = parseStages(readFileSync(path.join(root, "Dockerfile"), "utf8")).find((s) => s.name === "build")!;
    const entry = onlyEntry(root, stageRunCommands(target)[0]!);

    expect(entry).toBe("apps/demo/scripts/entry.mjs");
    expect(importClosure(root, entry).sort()).toEqual([
      "apps/demo/scripts/entry.mjs",
      "apps/demo/scripts/helper.mjs"
    ]);
    expect(importClosure(root, entry).every((file) => isCovered(copiedPaths(target), file))).toBe(true);
  });

  it("catches an entry point the stage never copies (the shipped regression)", () => {
    const root = fixtureRoot(
      dockerfileWith("COPY apps/demo/src apps/demo/src", "pnpm --filter @fixture/demo build"),
      "node scripts/entry.mjs"
    );
    const target = parseStages(readFileSync(path.join(root, "Dockerfile"), "utf8")).find((s) => s.name === "build")!;
    const entry = onlyEntry(root, stageRunCommands(target)[0]!);

    expect(isCovered(copiedPaths(target), entry)).toBe(false);
  });

  it("catches a transitive import the stage never copies", () => {
    const root = fixtureRoot(
      dockerfileWith("COPY apps/demo/scripts/entry.mjs apps/demo/scripts/entry.mjs", "node apps/demo/scripts/entry.mjs"),
      "node scripts/entry.mjs"
    );
    const target = parseStages(readFileSync(path.join(root, "Dockerfile"), "utf8")).find((s) => s.name === "build")!;
    const covered = copiedPaths(target);
    const closure = importClosure(root, onlyEntry(root, stageRunCommands(target)[0]!));

    expect(closure).toContain("apps/demo/scripts/helper.mjs");
    expect(closure.filter((file) => !isCovered(covered, file))).toEqual(["apps/demo/scripts/helper.mjs"]);
  });

  it("allowlists commands that execute a dependency binary rather than repo code", () => {
    const root = fixtureRoot(dockerfileWith("COPY apps/demo/src apps/demo/src", "pnpm --filter @fixture/demo build"), "tsc -p tsconfig.json");

    expect(classifyCommands(root, "pnpm --filter @fixture/demo build")).toEqual([{ kind: "allowlisted", head: "tsc" }]);
    expect(classifyCommands(root, "pnpm --store-dir=/pnpm/store --filter @fixture/demo deploy --prod /app/out")).toEqual([
      { kind: "allowlisted", head: "pnpm deploy" }
    ]);
    expect(classifyCommands(root, "pnpm config set store-dir /pnpm/store")).toEqual([
      { kind: "allowlisted", head: "pnpm config" }
    ]);
    expect(classifyCommands(root, "pnpm install --frozen-lockfile")).toEqual([
      { kind: "allowlisted", head: "pnpm install" }
    ]);
    expect(classifyCommands(root, "corepack enable")).toEqual([{ kind: "allowlisted", head: "corepack" }]);
  });

  it("checks every command in an && or ; chain, not just the first", () => {
    // Before the chain split, `RUN node a.mjs && node b.mjs` verified only a.mjs:
    // a second command could reference a file the stage never copies and the
    // guard would still be green.
    const root = fixtureRoot(
      dockerfileWith(
        "COPY apps/demo/scripts/entry.mjs apps/demo/scripts/entry.mjs\nCOPY apps/demo/scripts/helper.mjs apps/demo/scripts/helper.mjs",
        "node apps/demo/scripts/entry.mjs && node apps/demo/scripts/uncopied.mjs"
      ),
      "node scripts/entry.mjs"
    );
    writeFileSync(path.join(root, "apps/demo/scripts/uncopied.mjs"), "export const value = 1;\n");
    const target = parseStages(readFileSync(path.join(root, "Dockerfile"), "utf8")).find((s) => s.name === "build")!;
    const covered = copiedPaths(target);
    const commands = stageRunCommands(target);

    expect(commands).toEqual([
      "node apps/demo/scripts/entry.mjs",
      "node apps/demo/scripts/uncopied.mjs"
    ]);
    const uncovered = commands
      .flatMap((command) => classifyCommands(root, command))
      .flatMap((classification) => (classification.kind === "entry" ? importClosure(root, classification.path) : []))
      .filter((file) => !isCovered(covered, file));

    expect(uncovered).toEqual(["apps/demo/scripts/uncopied.mjs"]);
  });

  it("fails an unclassified command head instead of skipping it", () => {
    const root = fixtureRoot(dockerfileWith("COPY apps/demo/src apps/demo/src", "apk add --no-cache curl"), "node scripts/entry.mjs");
    const target = parseStages(readFileSync(path.join(root, "Dockerfile"), "utf8")).find((s) => s.name === "build")!;

    expect(classifyCommands(root, stageRunCommands(target)[0]!)).toEqual([
      { kind: "unknown", command: "apk add --no-cache curl" }
    ]);
    expect(classifyCommands(root, "sh -c ./setup.sh")).toEqual([{ kind: "unknown", command: "sh -c ./setup.sh" }]);
    expect(classifyCommands(root, "pnpm --filter @fixture/demo missing-script")).toEqual([
      { kind: "unknown", command: "pnpm --filter @fixture/demo missing-script" }
    ]);
  });

  it("reads artifacts staged by an earlier build stage as present", () => {
    const body = "FROM node:22-alpine AS base\n\nFROM base AS build\nWORKDIR /app\nCOPY --from=core-build /app/packages/core/dist ./packages/core/dist\nCOPY package.json pnpm-lock.yaml ./\nRUN node apps/demo/scripts/entry.mjs\n";
    const target = parseStages(body).find((s) => s.name === "build")!;
    const covered = copiedPaths(target);

    expect(covered).toContain("packages/core/dist");
    expect(covered).toContain("package.json");
    expect(covered).toContain("pnpm-lock.yaml");
    expect(isCovered(covered, "packages/core/dist/index.js")).toBe(true);
    expect(isCovered(covered, "packages/core/src/index.ts")).toBe(false);
    // A stage artifact is present in the stage but is not a repo path a commit
    // can change, so it stays out of the build-context view.
    expect(contextPaths(target)).toEqual(["package.json", "pnpm-lock.yaml"]);
  });

  it("folds line continuations and skips cache-mount flags", () => {
    const body = "FROM node:22-alpine AS base\n\nFROM base AS build\nWORKDIR /app\n# comment\nCOPY apps/demo/src \\\n    apps/demo/src\nRUN --mount=type=cache,id=x,target=/app/.cache \\\n    node apps/demo/scripts/entry.mjs\n";
    const target = parseStages(body).find((s) => s.name === "build")!;

    expect(stageRunCommands(target)).toEqual(["node apps/demo/scripts/entry.mjs"]);
    expect(copiedPaths(target)).toEqual(["apps/demo/src"]);
  });

  it("refuses an import it cannot resolve instead of passing silently", () => {
    const root = mkdtempSync(path.join(tmpdir(), "serai-dockerfile-guard-"));
    roots.push(root);
    mkdirSync(path.join(root, "apps/demo/scripts"), { recursive: true });
    writeFileSync(path.join(root, "apps/demo/scripts/entry.mjs"), 'import "./missing.mjs";\n');

    expect(() => importClosure(root, "apps/demo/scripts/entry.mjs")).toThrow(
      /unresolvable relative import \.\/missing\.mjs in apps\/demo\/scripts\/entry\.mjs/
    );
  });
});

describe("relative-import scanning ignores comments", () => {
  // The reported false red (vegrun-cb, 2026-09-21): a `./tools/<domain>.js` EXAMPLE inside a
  // comment of apps/mcp-server/scripts/build-mcp-bundle.mjs was scanned as a real import, and
  // importClosure() threw `unresolvable relative import`. The comment got reworded to dodge the
  // guard. Comments are not dependencies — the guard must read code only.
  it("does not treat an import-shaped string inside a line comment as an import", () => {
    expect(relativeSpecifiers('// import { x } from "./tools/<domain>.js";\n')).toEqual([]);
    expect(relativeSpecifiers('const a = 1; // see require("./missing.js") for the old shape\n')).toEqual([]);
  });

  it("does not treat an import-shaped string inside a block comment as an import", () => {
    expect(
      relativeSpecifiers('/*\n * emits one file per domain: `./tools/<domain>.js`\n * from "./nope.js"\n */\n')
    ).toEqual([]);
    expect(relativeSpecifiers('/** @see import("./docs-only.js") */\nexport const x = 1;\n')).toEqual([]);
  });

  it("still finds a real import sitting next to a comment", () => {
    expect(relativeSpecifiers('import { a } from "./real.js"; // not ./commented.js\n')).toEqual(["./real.js"]);
    expect(relativeSpecifiers('/* header */ import { a } from "./real.js";\n')).toEqual(["./real.js"]);
    expect(
      relativeSpecifiers('// from "./commented.js"\nimport { a } from "./real.js";\n')
    ).toEqual(["./real.js"]);
  });

  it("finds every real import shape the scanner supports, comments notwithstanding", () => {
    const source = [
      "// from \"./comment-a.js\"",
      'import { a } from "./a.js";',
      '/* require("./comment-b.js") */',
      'const b = require("./b.js");',
      'const c = await import("./c.js");',
      'import "./d.js";',
      'import type { E } from "./e.js"; // and not "./comment-c.js"'
    ].join("\n");

    expect(relativeSpecifiers(source).sort()).toEqual(["./a.js", "./b.js", "./c.js", "./d.js", "./e.js"]);
  });

  it("never hides a real import behind a `//` that is not a comment", () => {
    // A mis-stripped string or regex literal would DELETE code, turning a missing dependency
    // into a green guard. False red is tolerable here; false green is not.
    expect(
      relativeSpecifiers('const url = "https://serai.run/x"; const m = await import("./after-url.js");\n')
    ).toEqual(["./after-url.js"]);
    expect(
      relativeSpecifiers('const slashes = /\\/\\//u; import { a } from "./after-regex.js";\n')
    ).toEqual(["./after-regex.js"]);
    expect(
      relativeSpecifiers('const t = `a // b`;\nimport { a } from "./after-template.js";\n')
    ).toEqual(["./after-template.js"]);
    expect(relativeSpecifiers('const ratio = total/count; import("./after-divide.js");\n')).toEqual([
      "./after-divide.js"
    ]);
  });

  it("drops specifiers only by blanking comments in the real files this guard walks", () => {
    // Live canary over the actual closure: every specifier the comment-aware scan drops must sit
    // in a region the stripper blanked, and the stripper must stay offset-preserving.
    const entries = RUN_STAGES.flatMap((name) =>
      stageRunCommands(stage(name)).flatMap((command) =>
        classifyCommands(repoRoot, command).flatMap((classification) =>
          classification.kind === "entry" ? [classification.path] : []
        )
      )
    );

    expect(entries.length).toBeGreaterThan(0);

    for (const entry of entries) {
      for (const file of importClosure(repoRoot, entry)) {
        const source = readFileSync(path.join(repoRoot, file), "utf8");
        expect(droppedSpecifierViolations(source, file)).toEqual([]);
      }
    }
  });

  it("accepts a commented-out import of a file that still exists", () => {
    // The shape the first version of the canary above red on: commenting out a live import is
    // ordinary code hygiene, and the stripper dropping it is the correct behaviour.
    expect(
      droppedSpecifierViolations(
        '// import { computeWebBuildInputSnapshot } from "./build-provenance.mjs";\nexport const x = 1;\n',
        "fixture.mjs"
      )
    ).toEqual([]);
    expect(
      droppedSpecifierViolations('/* const p = require("./build-image.mjs"); */\n', "fixture.cjs")
    ).toEqual([]);
  });

  it("reports a stripper that deletes comments instead of blanking them", () => {
    const source = '// from "./gone.js"\nimport { a } from "./real.js";\n';
    const deleting = (text: string) => text.replace(/\/\/[^\n]*/gu, "");

    expect(droppedSpecifierViolations(source, "fixture.mjs", deleting(source))).toEqual([
      expect.stringContaining("changed the source length")
    ]);
  });

  it("reports a stripper that mangles a real import in place", () => {
    const source = 'import { a } from "./b.js";\n';
    const mangled = source.replace("./b.js", "XXXXXX"); // same length, so offsets still line up

    expect(mangled.length).toBe(source.length);
    expect(droppedSpecifierViolations(source, "fixture.mjs", mangled)).toEqual([
      expect.stringContaining("the stripper ate code")
    ]);
  });
});

describe("guard mechanics with comments", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function commentFixture(entryBody: string): string {
    const root = mkdtempSync(path.join(tmpdir(), "serai-dockerfile-comments-"));
    roots.push(root);
    const write = (relative: string, content: string) => {
      mkdirSync(path.join(root, path.dirname(relative)), { recursive: true });
      writeFileSync(path.join(root, relative), content);
    };
    write("apps/demo/scripts/entry.mjs", entryBody);
    write("apps/demo/scripts/helper.mjs", "export function helper() {}\n");
    return root;
  }

  it("does not throw on a commented import that resolves to nothing", () => {
    // The exact shape that tripped the guard: a `<domain>` placeholder in a comment.
    const root = commentFixture(
      [
        "// one bundle per domain, written as ./tools/<domain>.js",
        "/* older shape: import { x } from \"./tools/legacy.js\"; */",
        'import { helper } from "./helper.mjs";',
        "helper();",
        ""
      ].join("\n")
    );

    expect(importClosure(root, "apps/demo/scripts/entry.mjs").sort()).toEqual([
      "apps/demo/scripts/entry.mjs",
      "apps/demo/scripts/helper.mjs"
    ]);
  });

  it("still follows a real import written next to a comment", () => {
    const root = commentFixture('import { helper } from "./helper.mjs"; // not ./ghost.mjs\nhelper();\n');

    expect(importClosure(root, "apps/demo/scripts/entry.mjs")).toContain("apps/demo/scripts/helper.mjs");
  });

  it("still throws when real code imports a file that does not exist", () => {
    const root = commentFixture('// harmless\nimport { ghost } from "./ghost.mjs";\n');

    expect(() => importClosure(root, "apps/demo/scripts/entry.mjs")).toThrow(
      /unresolvable relative import \.\/ghost\.mjs in apps\/demo\/scripts\/entry\.mjs/u
    );
  });
});
