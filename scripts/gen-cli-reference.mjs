#!/usr/bin/env node

import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, relative } from "node:path";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = join(scriptDirectory, "..");
const helpPath = join(repositoryRoot, "apps/cli/src/cli-help.ts");
const cliPath = join(repositoryRoot, "apps/cli/src/index.ts");
const hookSchemaPath = join(repositoryRoot, "apps/cli/src/hook-flag-schema.ts");
// `commandHelpDetails` entries may delegate to `localValidationHelp("<verb>")`, whose real source
// of truth is the local-validation spec registry in this file (A106-c).
const specPath = join(repositoryRoot, "apps/cli/src/cli-required-flags.ts");
const outputPath = join(repositoryRoot, "docs/CLI_REFERENCE.md");

function fail(message) {
  throw new Error(`CLI reference generation failed: ${message}`);
}

function matchingDelimiter(source, openIndex) {
  const pairs = { "[": "]", "{": "}", "(": ")" };
  const open = source[openIndex];
  const close = pairs[open];
  if (!close) fail(`unsupported opening delimiter ${JSON.stringify(open)}`);

  const stack = [close];
  let quote;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;

  for (let index = openIndex + 1; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];

    if (lineComment) {
      if (character === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      if (character === "*" && next === "/") {
        blockComment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === quote) {
        quote = undefined;
      }
      continue;
    }
    if (character === "/" && next === "/") {
      lineComment = true;
      index += 1;
      continue;
    }
    if (character === "/" && next === "*") {
      blockComment = true;
      index += 1;
      continue;
    }
    if (character === '"' || character === "'" || character === "`") {
      quote = character;
      continue;
    }
    if (pairs[character]) {
      stack.push(pairs[character]);
      continue;
    }
    if (character === stack.at(-1)) {
      stack.pop();
      if (stack.length === 0) return index;
    }
  }

  fail(`unterminated ${open}${close} block at source offset ${openIndex}`);
}

function extractDelimitedAfter(source, marker, openCharacter) {
  const markerIndex = source.indexOf(marker);
  if (markerIndex < 0) fail(`could not find ${JSON.stringify(marker)}`);
  const openIndex = source.indexOf(openCharacter, markerIndex + marker.length);
  if (openIndex < 0) fail(`could not find ${openCharacter} after ${JSON.stringify(marker)}`);
  const closeIndex = matchingDelimiter(source, openIndex);
  return source.slice(openIndex, closeIndex + 1);
}

function splitTopLevel(source) {
  const entries = [];
  let start = 0;
  let quote;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  const stack = [];
  const pairs = { "[": "]", "{": "}", "(": ")" };

  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (lineComment) {
      if (character === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      if (character === "*" && next === "/") {
        blockComment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === quote) quote = undefined;
      continue;
    }
    if (character === "/" && next === "/") {
      lineComment = true;
      index += 1;
      continue;
    }
    if (character === "/" && next === "*") {
      blockComment = true;
      index += 1;
      continue;
    }
    if (character === '"' || character === "'" || character === "`") {
      quote = character;
      continue;
    }
    if (pairs[character]) stack.push(pairs[character]);
    else if (character === stack.at(-1)) stack.pop();
    else if (character === "," && stack.length === 0) {
      entries.push(source.slice(start, index));
      start = index + 1;
    }
  }
  entries.push(source.slice(start));
  return entries.map((entry) => entry.trim()).filter(Boolean);
}

function readStaticString(source, startIndex = 0) {
  let index = startIndex;
  while (/\s/.test(source[index] ?? "")) index += 1;
  const quote = source[index];
  if (quote !== '"' && quote !== "'") return undefined;
  let value = "";
  index += 1;
  for (; index < source.length; index += 1) {
    const character = source[index];
    if (character === quote) return { value, endIndex: index + 1 };
    if (character !== "\\") {
      value += character;
      continue;
    }
    const escaped = source[index + 1];
    const simpleEscapes = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "0": "\0" };
    if (escaped in simpleEscapes) value += simpleEscapes[escaped];
    else if (escaped === "\n") value += "";
    else value += escaped;
    index += 1;
  }
  fail("unterminated static string literal");
}

function stripLeadingTrivia(source) {
  let value = source.trimStart();
  while (value.startsWith("//") || value.startsWith("/*")) {
    if (value.startsWith("//")) {
      const newline = value.indexOf("\n");
      value = newline < 0 ? "" : value.slice(newline + 1).trimStart();
      continue;
    }
    const commentEnd = value.indexOf("*/", 2);
    if (commentEnd < 0) fail("unterminated leading block comment");
    value = value.slice(commentEnd + 2).trimStart();
  }
  return value;
}

function propertyKey(entry) {
  const match = stripLeadingTrivia(entry).match(/^(?:"((?:\\.|[^"])*)"|'((?:\\.|[^'])*)'|([A-Za-z_$][\w$]*))\s*:/s);
  if (!match) return undefined;
  const raw = match[1] ?? match[2] ?? match[3];
  return readStaticString(`"${raw.replaceAll('"', '\\"')}"`)?.value;
}

function propertyValue(entry, name) {
  const objectStart = entry.indexOf("{");
  if (objectStart < 0) return undefined;
  const objectEnd = matchingDelimiter(entry, objectStart);
  const properties = splitTopLevel(entry.slice(objectStart + 1, objectEnd));
  const property = properties.find((candidate) => propertyKey(candidate) === name);
  if (!property) return undefined;
  return property.slice(property.indexOf(":") + 1).trim();
}

/**
 * The source text a `key: value` property assigns, with the key removed. `propertyValue` slices at
 * the first `:`, which is wrong for a quoted key that contains one (`"memory:record": …`), so the
 * key is matched with the same pattern `propertyKey` uses and the match length is what we skip.
 */
function assignedValueSource(entry) {
  const trimmed = stripLeadingTrivia(entry);
  const match = trimmed.match(/^(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|[A-Za-z_$][\w$]*)\s*:/s);
  if (!match) return undefined;
  return trimmed.slice(match[0].length).trim();
}

/**
 * A106-c. Resolve the synopsis a `commandHelpDetails` entry ends up with, following the three
 * spellings the registry actually uses — a string literal was the only one this generator used to
 * see, so six verbs with real `hub <verb> --help` output rendered as blank rows:
 *
 *   "verb": { synopsis: "…" }                              literal in an object literal
 *   "bench-cycle": benchCycleHelpDetail                     identifier -> `const` in cli-help.ts
 *   "add-skill": localValidationHelp("add-skill")           helper -> localCliCommandSpecs
 *   "skill:save": { ...localValidationHelp("skill:save"), notes: [ … ] }   spread, no own synopsis
 *
 * Property order decides, exactly as JS spread semantics do: a later `synopsis` (or a later spread
 * that carries one) overwrites an earlier one, which is what `{ ...benchCycleHelpDetail, synopsis:
 * "…" }` relies on. An identifier that resolves to nothing (an import, a `synopsis`-less body such
 * as `benchStageCandidateHelpBody`) yields undefined rather than failing the whole generation — a
 * verb that really has no synopsis renders blank and the CLI-reference ratchet owns that case. A
 * `localValidationHelp` call is stricter: its argument is `keyof typeof localCliCommandSpecs`, so a
 * name that is not in the spec registry is a genuine defect and stops generation.
 */
function resolveSynopsis(valueSource, sources, depth = 0) {
  if (depth > 8) fail("synopsis reference nested more than 8 levels deep");
  const value = stripLeadingTrivia(valueSource ?? "");
  if (!value) return undefined;

  if (/^localValidationHelp\s*\(/.test(value)) {
    const openIndex = value.indexOf("(");
    const closeIndex = matchingDelimiter(value, openIndex);
    const argument = readStaticString(value.slice(openIndex + 1, closeIndex));
    if (!argument) fail(`localValidationHelp(...) needs a static string argument, received ${value.slice(0, 80)}`);
    return localSpecSynopsis(sources, argument.value, depth);
  }

  const identifier = value.match(/^([A-Za-z_$][\w$]*)$/);
  if (identifier) return declaredConstSynopsis(sources, identifier[1], depth);

  if (value.startsWith("{")) {
    const closeIndex = matchingDelimiter(value, 0);
    let resolved;
    for (const property of splitTopLevel(value.slice(1, closeIndex))) {
      const bare = stripLeadingTrivia(property);
      if (bare.startsWith("...")) {
        const spread = resolveSynopsis(bare.slice(3), sources, depth + 1);
        if (spread !== undefined) resolved = spread;
        continue;
      }
      if (propertyKey(property) !== "synopsis") continue;
      const literal = readStaticString(assignedValueSource(property) ?? "");
      if (literal) resolved = literal.value;
    }
    return resolved;
  }

  return readStaticString(value)?.value;
}

/** Follow an identifier to `const <name>… = { … }` in cli-help.ts and resolve its synopsis. */
function declaredConstSynopsis(sources, name, depth) {
  const declaration = new RegExp(`(?:^|[^\\w$])const\\s+${name}\\b[^=;]*=`).exec(sources.help);
  if (!declaration) return undefined;
  const openIndex = sources.help.indexOf("{", declaration.index + declaration[0].length);
  if (openIndex < 0) return undefined;
  const closeIndex = matchingDelimiter(sources.help, openIndex);
  return resolveSynopsis(sources.help.slice(openIndex, closeIndex + 1), sources, depth + 1);
}

/**
 * Follow `localValidationHelp("verb")` into `localCliCommandSpecs` in cli-required-flags.ts.
 *
 * The entry's value is resolved through `resolveSynopsis`, not `propertyValue`: `propertyValue`
 * locates the object with a bare `indexOf("{")`, and the `skill:save` spec carries a leading
 * comment that itself contains a brace, so that scan lands inside the comment and reads nothing.
 * References inside this file resolve against this file, hence the swapped `help` source.
 */
function localSpecSynopsis(sources, command, depth) {
  const specObject = extractDelimitedAfter(sources.specs, "export const localCliCommandSpecs", "{");
  for (const entry of splitTopLevel(specObject.slice(1, -1))) {
    if (propertyKey(entry) !== command) continue;
    return resolveSynopsis(assignedValueSource(entry), { help: sources.specs, specs: sources.specs }, depth + 1);
  }
  fail(`localValidationHelp(${JSON.stringify(command)}) names no entry in localCliCommandSpecs`);
}

function hookSchemaProperty(source, schema, property) {
  const reference = source.match(new RegExp(`^HOOK_FLAG_SCHEMA\\.([A-Za-z_$][\\w$]*)\\.${property}$`));
  if (!reference) fail(`unsupported hook flag ${property} expression: ${source.slice(0, 80)}`);
  const entry = schema.get(reference[1]);
  if (!entry) fail(`unknown hook flag schema entry: ${reference[1]}`);
  return propertyValue(entry, property);
}

function parseStaticStringArray(source, hookSchema) {
  const openIndex = source.indexOf("[");
  if (openIndex !== 0) fail(`expected a static string array, received ${source.slice(0, 80)}`);
  const closeIndex = matchingDelimiter(source, openIndex);
  if (source.slice(closeIndex + 1).trim()) fail(`unsupported string array expression: ${source.slice(0, 80)}`);
  return splitTopLevel(source.slice(openIndex + 1, closeIndex)).flatMap((entry) => {
    if (hookSchema && entry.startsWith("...")) {
      const reference = entry.match(/^\.\.\.\(\s*(HOOK_FLAG_SCHEMA\.[A-Za-z_$][\w$]*\.aliases)\s*\?\?\s*\[\s*\]\s*\)$/);
      if (!reference) fail(`unsupported hook flag aliases expression: ${entry.slice(0, 80)}`);
      const aliases = hookSchemaProperty(reference[1], hookSchema, "aliases");
      return aliases ? parseStaticStringArray(aliases) : [];
    }
    const parsed = readStaticString(entry);
    if (!parsed || entry.slice(parsed.endIndex).trim()) fail(`expected a static string array entry, received ${entry.slice(0, 80)}`);
    return [parsed.value];
  });
}

function parseHookSchema(source) {
  const schemaObject = extractDelimitedAfter(source, "export const HOOK_FLAG_SCHEMA =", "{");
  const schema = new Map();
  for (const entry of splitTopLevel(schemaObject.slice(1, -1))) {
    const name = propertyKey(entry);
    if (!name) fail(`could not parse hook flag schema key from ${entry.slice(0, 80)}`);
    schema.set(name, entry);
  }
  return schema;
}

function flagString(source, hookSchema, property) {
  if (!source) return undefined;
  const value = source.startsWith("HOOK_FLAG_SCHEMA") ? hookSchemaProperty(source, hookSchema, property) : source;
  const parsed = value && readStaticString(value);
  if (source.startsWith("HOOK_FLAG_SCHEMA") && (!parsed || value.slice(parsed.endIndex).trim())) {
    fail(`hook flag ${property} must be a static string: ${source}`);
  }
  return parsed?.value;
}

function parseCommands(helpSource) {
  const commandArray = extractDelimitedAfter(helpSource, "export const commands =", "[");
  const commands = parseStaticStringArray(commandArray);
  if (commands.length === 0) fail("the command registry was empty");
  return commands;
}

function parseCommandDescriptions(helpSource, specSource) {
  const helpObject = extractDelimitedAfter(helpSource, "export const commandHelpDetails", "{");
  const sources = { help: helpSource, specs: specSource };
  const descriptions = new Map();
  for (const entry of splitTopLevel(helpObject.slice(1, -1))) {
    const key = propertyKey(entry);
    if (!key) fail(`could not parse command-help key from ${entry.slice(0, 80)}`);
    descriptions.set(key, resolveSynopsis(assignedValueSource(entry), sources) ?? "");
  }
  return descriptions;
}

function parseFlags(cliSource, hookSchema) {
  const flagsObject = extractDelimitedAfter(cliSource, "static flags =", "{");
  const flags = [];
  for (const entry of splitTopLevel(flagsObject.slice(1, -1))) {
    const name = propertyKey(entry);
    if (!name) fail(`could not parse flag key from ${entry.slice(0, 80)}`);
    const type = entry.match(/:\s*Flags\.([A-Za-z]+)\s*\(/)?.[1] ?? "unknown";
    const descriptionSource = propertyValue(entry, "description");
    const aliasesSource = propertyValue(entry, "aliases");
    const charSource = propertyValue(entry, "char");
    flags.push({
      name,
      type,
      description: flagString(descriptionSource, hookSchema, "description") ?? "",
      aliases: aliasesSource ? parseStaticStringArray(aliasesSource, hookSchema) : [],
      char: flagString(charSource, hookSchema, "char")
    });
  }
  if (flags.length === 0) fail("the flag registry was empty");
  return flags;
}

function assertUnique(values, label) {
  const seen = new Set();
  const duplicates = new Set();
  for (const value of values) {
    if (seen.has(value)) duplicates.add(value);
    seen.add(value);
  }
  if (duplicates.size > 0) fail(`${label} contains duplicates: ${[...duplicates].join(", ")}`);
}

function compareName(left, right) {
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
}

function escapeCell(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("|", "\\|")
    .replaceAll("\n", "<br>");
}

function renderReference(commands, descriptions, flags) {
  const commandRows = commands
    .map((name) => ({ name, description: descriptions.get(name) ?? "" }))
    .sort(compareName);
  const flagRows = [...flags].sort(compareName);
  const missingDescriptions = commandRows.filter((command) => command.description.length === 0).length;
  const lines = [
    "# Serai CLI reference",
    "",
    "> Generated from `apps/cli/src/cli-help.ts`, `apps/cli/src/index.ts`, and `apps/cli/src/hook-flag-schema.ts`. Do not edit this file by hand.",
    "> Regenerate exactly with: `node scripts/gen-cli-reference.mjs`",
    "> Verify drift with: `node scripts/gen-cli-reference.mjs --check`",
    "",
    `Registry summary: **${commandRows.length} verbs**, **${flagRows.length} shared flags**, and **${missingDescriptions} description-less verbs**.`,
    "",
    "Command descriptions come only from the CLI's `commandHelpDetails` registry. An empty description means the verb is registered but does not yet have authored command help. The CLI currently exposes one shared flag registry, so not every flag applies to every command.",
    "",
    "## Verbs",
    "",
    "| Registry verb | Invocation | Description |",
    "|---|---|---|",
    ...commandRows.map(({ name, description }) =>
      `| \`${escapeCell(name)}\` | \`hub ${escapeCell(name.replaceAll(":", " "))}\` | ${escapeCell(description)} |`
    ),
    "",
    "## Shared flags",
    "",
    "| Flag | Type | Aliases | Description |",
    "|---|---|---|---|",
    ...flagRows.map((flag) => {
      const aliases = [flag.char ? `-${flag.char}` : undefined, ...flag.aliases.map((alias) => `--${alias}`)]
        .filter(Boolean)
        .map((alias) => `\`${escapeCell(alias)}\``)
        .join(", ");
      return `| \`--${escapeCell(flag.name)}\` | ${escapeCell(flag.type)} | ${aliases} | ${escapeCell(flag.description)} |`;
    }),
    ""
  ];
  return lines.join("\n");
}

const [helpSource, cliSource, specSource, hookSchemaSource] = await Promise.all([
  readFile(helpPath, "utf8"),
  readFile(cliPath, "utf8"),
  readFile(specPath, "utf8"),
  readFile(hookSchemaPath, "utf8")
]);
const commands = parseCommands(helpSource);
const descriptions = parseCommandDescriptions(helpSource, specSource);
const flags = parseFlags(cliSource, parseHookSchema(hookSchemaSource));
assertUnique(commands, "command registry");
assertUnique(flags.map((flag) => flag.name), "flag registry");

const rendered = renderReference(commands, descriptions, flags);
if (process.argv.includes("--check")) {
  const current = await readFile(outputPath, "utf8").catch(() => "");
  // renderReference() joins with "\n", so `rendered` is always LF. git checks this file
  // out with CRLF on Windows, and comparing the two verbatim reports a stale reference
  // for a document that regenerates byte-identical content.
  if (current.replace(/\r\n/g, "\n") !== rendered) {
    fail(`${relative(repositoryRoot, outputPath)} is stale; run node scripts/gen-cli-reference.mjs`);
  }
  console.log(
    `Verified ${relative(repositoryRoot, outputPath)} from ${commands.length} verbs and ${flags.length} shared flags.`
  );
} else {
  await writeFile(outputPath, rendered, "utf8");
  console.log(
    `Wrote ${relative(repositoryRoot, outputPath)} from ${commands.length} verbs and ${flags.length} shared flags.`
  );
}
