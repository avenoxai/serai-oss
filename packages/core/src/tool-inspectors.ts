import { createHash, randomUUID } from "node:crypto";
import { existsSync, statSync, readFileSync } from "node:fs";
import { containsRawSecret } from "./mcp-config.js";
import { DEFAULT_CONTEXT_SOURCE_EXCLUDE_GLOBS } from "./context-sources.js";
import { retainedReceiptSlice, type RetainedReceiptSlice } from "./receipt-slice.js";
import { seraiSecretPatterns } from "./secret-patterns.js";
import type {
  HubDataset,
  ReceiptSliceCoverage,
  ToolCatalogEntry,
  ToolInspectionResult,
  ToolInspectionSeverity,
  ToolInspectionSignal,
  ToolInspectionTrace,
  UUID
} from "./types.js";

/** Codex supplies these tools outside Serai's MCP catalog. Only known reads may use host permission. */
export function isHostOnlyConnectorTool(toolName: string): boolean {
  return /^mcp__codex_apps__[a-z0-9_]+$/i.test(toolName);
}

export function isHostOnlyReadConnectorTool(toolName: string, surface: string): boolean {
  return surface === "codex" && /^mcp__codex_apps__sites_search_sites$/i.test(toolName);
}

export type ToolInspectorKind =
  | "credential_exposure"
  | "egress"
  | "destructive_shell"
  | "prompt_injection"
  | "repetition"
  | "inspector_error";

export interface ToolInspectionOptions {
  knownDomains?: string[];
  forceInspectorError?: ToolInspectorKind;
  /**
   * Restrict which inspectors run. Undefined => run all (default; used by the governed
   * catalog-tool path). The native-tool path passes a per-tool subset so a pure local
   * file read (Read/Glob/Grep/LS) is never scanned for egress/destructive shell content
   * it cannot possibly perform.
   */
  inspectorKinds?: ToolInspectorKind[];
  /**
   * Working directory the inspected command runs in. Used to bind repo-scoped trust (the
   * `scripts/db-q.mjs` read-only allowance) to this repo's own file rather than to any
   * path with a matching suffix. Absent => absolute script paths are never trusted.
   */
  cwd?: string;
  /**
   * The command as typed, when the inspected command is the harness's per-clause rebuild.
   * The rebuild drops quoting, so prose such as `--content 'alias ls=cat'` would read as shell
   * there; command-name rebinding is judged from this text instead.
   */
  typedShellCommand?: string;
}

export interface ToolInspectionInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: string;
  sessionId?: UUID;
  runId?: UUID;
  toolName: string;
  tool?: ToolCatalogEntry;
  toolInput?: unknown;
  inputHash: string;
  options?: ToolInspectionOptions;
  now?: string;
}

type InspectorOutput = Omit<ToolInspectionResult, "id" | "createdAt">;

const severityRank: Record<ToolInspectionSeverity, number> = {
  info: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4
};

const signalRank: Record<ToolInspectionSignal, number> = {
  allow: 0,
  needs_approval: 1,
  block: 2
};

// G054 (triage-0821): left-anchored vendor prefixes — see mcp-config.ts for why the
// guard is `(?<![A-Za-z0-9])` and not `\b`.
const secretPatterns: RegExp[] = [
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}/g,
  /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{16,}/g,
  /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9_]{16,}/g,
  /(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{16,}/g,
  /vault:\/\/[^\s"']+/gi,
  /bearer\s+[A-Za-z0-9._-]{16,}/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  ...seraiSecretPatterns("g")
];

const urlPattern = /\bhttps?:\/\/[^\s"'<>]+/gi;
const domainPattern = /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}\b/gi;
const ipPattern = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g;

// A bare `name.ext` token (NO scheme) like `index.ts`, `SKILL.md`, `config.json`, or
// `pnpm-lock.yaml` is a file path, not an egress destination — but `domainPattern`'s
// `[a-z]{2,}` TLD happily matches the extension. We drop a bare match when its final
// label is a known source/doc/config/asset extension. This is applied ONLY to bare
// domain matches: a real destination written as a URL (`https://evil.sh/x`) is captured
// via `urlPattern` -> `hostnameFromUrl` and is never filtered here, so genuine egress
// (including over a `.sh`/`.io` TLD) is still flagged.
const fileExtensionLabels = new Set<string>([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "jsonc", "md", "mdx", "markdown",
  "yaml", "yml", "toml", "lock", "txt", "sql", "map", "css", "scss", "sass", "less",
  "html", "htm", "vue", "svelte", "astro", "py", "rb", "go", "rs", "java", "kt", "kts",
  "swift", "php", "lua", "pl", "c", "cc", "cpp", "h", "hpp", "cs", "sh", "bash", "zsh",
  "fish", "ps1", "bat", "env", "ini", "cfg", "conf", "properties", "log", "csv", "tsv",
  "xml", "svg", "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "pdf", "zip", "gz",
  "tgz", "tar", "wasm", "ipynb", "snap", "patch", "diff", "ttf", "woff", "woff2",
  // schema / cert / data / IaC extensions are common local filenames in Bash args.
  // They are filtered only when the surrounding command does not look like a network call.
  "graphql", "gql", "proto", "prisma", "pem", "crt", "cert", "der", "csr", "key", "pub",
  "sqlite", "sqlite3", "db", "parquet", "avro", "pb", "sol", "tf", "tfvars", "hcl",
  "gradle", "mod", "sum", "lockb", "ndjson", "jsonl", "rlib"
]);

function hasFileExtensionLabel(domain: string): boolean {
  const finalLabel = domain.split(".").pop();
  return Boolean(finalLabel && fileExtensionLabels.has(finalLabel));
}

function hasLocalPathPrefix(value: string, index: number): boolean {
  const previous = value[index - 1];
  return previous === "/" || previous === "\\";
}

function followsNetworkCommand(value: string, index: number): boolean {
  // Only the current command segment counts: text after the nearest command separator
  // before this token. Otherwise an earlier network command can bleed onto a later
  // local filename, like `curl evil.sh && cat README.md`.
  const prefix = value.slice(0, index);
  const segmentStart = Math.max(
    prefix.lastIndexOf(";"),
    prefix.lastIndexOf("&"),
    prefix.lastIndexOf("|"),
    prefix.lastIndexOf("\n")
  );
  const segment = prefix.slice(segmentStart + 1);
  return /^\s*(?:sudo(?:\s+(?:-[A-Za-z]+|--[A-Za-z-]+)(?:=\S+|\s+\S+)?)*\s+)?(?:command\s+)?(?:env(?:\s+(?:(?:-[A-Za-z]+|--[A-Za-z-]+)(?:=\S+|\s+\S+)?|[A-Za-z_][A-Za-z0-9_]*=\S+))*\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:curl|wget|fetch|ssh|scp|sftp|ftp|rsync|nc|ncat|telnet|ping|dig|host|nslookup)\b/i.test(segment);
}

function looksLikeFilename(value: string, domain: string, index: number): boolean {
  if (!hasFileExtensionLabel(domain)) return false;
  if (hasLocalPathPrefix(value, index)) return true;
  return !followsNetworkCommand(value, index);
}

// Inline scripts (`node -e ...`) are full of dotted member chains — `client.from(...)`,
// `JSON.stringify(...)` — that the bare-domain pattern happily matches. A bare
// (schemeless) token counts as a destination only when the current segment is a network
// command (`curl evil.internal` stays flagged regardless of TLD) or its final label is a
// plausible public TLD. URL-form destinations never pass through this filter: urlPattern
// captures them before bare-token matching, so an https URL on any TLD is still seen.
// Deliberately excluded despite being real TLDs: labels that collide with very common
// code property names (id, email, host, link, top, store, page, zone...).
const plausibleBareTlds = new Set<string>([
  "com", "net", "org", "io", "co", "ai", "app", "dev", "run", "sh", "xyz", "me",
  "info", "biz", "tech", "cloud", "gg", "so", "to", "tv", "fm", "im", "ly", "cc",
  "us", "uk", "ca", "au", "de", "fr", "nl", "se", "no", "fi", "dk", "pl", "it",
  "es", "ch", "at", "be", "eu", "jp", "cn", "in", "br", "ru", "kr", "tw", "sg",
  "hk", "th", "vn", "tr", "il", "ae", "sa", "za", "mx", "ar", "cl", "nz", "pt",
  "gr", "cz", "ro", "hu", "ua", "edu", "gov", "mil", "int", "site", "online"
]);

export interface ParsedShellClause {
  words: string[];
  operatorAfter?: "&&" | "||" | ";" | "|" | "&";
  /**
   * Indexes of words whose decoded text may differ from the argv word the shell builds. Present
   * only when non-empty. A word is exact only when it is made of single-quoted text, double-quoted
   * text holding no backslash and no `$`, and unquoted characters the shell never expands (the
   * plain set below, or one escaped by a backslash other than a line continuation). A backslash
   * inside double quotes is decoded by shell rules (kept unless it precedes `$`, a backtick, `"`,
   * `\` or a newline), but its word stays inexact as a margin. This parser leaves `$name`, globs,
   * braces and `~` unexpanded.
   */
  inexactWords?: number[];
}

/** An unquoted character bash and zsh pass through literally (zsh expands a word-leading `=`). */
const SHELL_LITERAL_CHAR = /^[A-Za-z0-9_@%+=:,./-]$/;

export interface ParsedShellCommand {
  clauses: ParsedShellClause[];
}

export type ShellEquivalentToolKey = "bash" | "exec_command" | "write_stdin" | "local_shell" | "container.exec" | "node_repl";

/**
 * The single definition of "this tool can put text in front of a shell". The harness
 * enforcement layer imports this exact Set rather than keeping its own literal — a second
 * hand-maintained copy drifted silently, so one carrier could be inspected here and treated
 * as opaque there (G212).
 */
export const SHELL_EQUIVALENT_TOOL_KEYS = new Set<ShellEquivalentToolKey>([
  "bash",
  "exec_command",
  "write_stdin",
  "local_shell",
  "container.exec",
  // Codex's in-process JS REPL. Arbitrary JavaScript can do everything `bash` can
  // (child_process, fetch, fs), so it is a shell equivalent, not a "local" native:
  // registering it here is what puts its code payload in front of the egress,
  // credential, destructive-command and lane-claim inspectors instead of leaving it
  // in the unclassifiable bucket that pollutes the adoption metric.
  "node_repl"
]);

/**
 * Normalize the same shell carriers the harness registers. Codex may flatten its `functions`
 * namespace with `.`, `__`, or `:`, while container/native-shell transports do the same for
 * their own namespace. Keeping that spelling variance here prevents the credential inspector
 * from treating Bash as safe but an equivalent `exec_command` as opaque.
 */
export function shellEquivalentToolKey(toolName: string): ShellEquivalentToolKey | undefined {
  let key = toolName.trim().toLowerCase();
  if (/^mcp__node_repl__.+$/.test(key)) return "node_repl";
  key = /^functions(?:\.|__|:)(.+)$/.exec(key)?.[1] ?? key;
  key = key.replaceAll("__", ".").replaceAll(":", ".");
  const nativeShell = /^(?:shell|terminal|term)\.(.+)$/.exec(key)?.[1];
  if (nativeShell) key = nativeShell;
  return SHELL_EQUIVALENT_TOOL_KEYS.has(key as ShellEquivalentToolKey)
    ? key as ShellEquivalentToolKey
    : undefined;
}

function commandText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string")) {
    return value.join(" ");
  }
  return undefined;
}

function shellEquivalentCommandText(toolName: string, toolInput: unknown): string | undefined {
  const key = shellEquivalentToolKey(toolName);
  if (!key) return undefined;
  if (typeof toolInput === "string") return toolInput;
  if (!isRecord(toolInput)) return undefined;
  const action = isRecord(toolInput.action) ? toolInput.action : undefined;
  // The harness writes a position-filtered `command` field for array/nested carriers. Prefer it
  // when present; direct inspector callers fall back to the carrier's native shape.
  const candidate = toolInput.command ??
    (key === "write_stdin" ? toolInput.chars : undefined) ??
    (key === "local_shell" ? action?.command : undefined) ??
    (key === "node_repl" ? toolInput.code ?? toolInput.source : undefined) ??
    toolInput.cmd ??
    toolInput.script;
  return commandText(candidate);
}

function pathBelongsToCarrier(path: string, carrier: string): boolean {
  return path === carrier || path.startsWith(`${carrier}[`);
}

function isShellEquivalentCommandCarrierPath(toolName: string, path: string): boolean {
  const key = shellEquivalentToolKey(toolName);
  if (!key) return false;
  const carriers = key === "write_stdin"
    ? ["$.command", "$.chars"]
    : key === "local_shell"
      ? ["$.command", "$.action.command"]
      : key === "node_repl"
        // No node_repl hook fixture exists in-repo, so both documented spellings of the
        // code carrier are accepted; an unreadable payload still fails closed upstream
        // (harness-enforcement: a shell equivalent with no readable command text asks).
        ? ["$.command", "$.code", "$.source"]
        : ["$.command", "$.cmd", "$.script"];
  return carriers.some((carrier) => pathBelongsToCarrier(path, carrier));
}

/**
 * Remove continuations only while the surrounding lexical context is understood. `continuations`
 * holds each offset in `text` where a `\<newline>` was deleted, so the tokenizer can mark the word
 * it joined as inexact.
 */
function normalizeShellContinuations(command: string): { text: string; continuations: Set<number> } | undefined {
  let normalized = "";
  const continuations = new Set<number>();
  let quote: "'" | "\"" | undefined;
  let dollar = false;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (quote === "'") {
      normalized += char;
      if (char === "'") quote = undefined;
      continue;
    }
    if (char === "\\") {
      const next = command[index + 1];
      if (next === "\n") {
        continuations.add(normalized.length);
        index += 1;
        continue;
      }
      // Preserve escaped pairs for the tokenizer; an escaped dollar cannot open
      // an expansion. Consuming pairs prevents deleting the newline after `\\\\`.
      normalized += char + (next ?? "");
      if (next !== undefined) index += 1;
      dollar = false;
      continue;
    }
    if (dollar) {
      if (char === "(" || char === "[") return undefined;
      if (!quote && (char === "'" || char === "\"")) return undefined;
      if (char === "{") {
        const end = command.indexOf("}", index + 1);
        if (end === -1) return undefined;
        const rawParameter = command.slice(index, end + 1);
        if (rawParameter.includes("\\\n")) continuations.add(normalized.length);
        const parameter = rawParameter.replace(/\\\n/g, "");
        // Only simple parameter references have known lexical boundaries here.
        // Defaults, subscripts, quotes and nested expansions need a shell parser.
        if (!/^\{(?:#?[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!-])\}$/.test(parameter)) return undefined;
        normalized += parameter;
        index = end;
        dollar = false;
        continue;
      }
    }
    // History expansion can reparse text in interactive bash/zsh; backticks nest
    // a command language. Neither can earn a literal-clause exemption.
    if (char === "`" || char === "!") return undefined;
    normalized += char;
    dollar = char === "$";
    if (char === "\"") quote = quote ? undefined : "\"";
    else if (!quote && char === "'") quote = "'";
  }
  return { text: normalized, continuations };
}

/**
 * Tokenize a limited shell lexical subset for clause exemptions, not shell values.
 * Parameter references, globs and brace expansions are not evaluated. Unsupported
 * lexical contexts return undefined so callers inspect the complete original input.
 * A word the shell may build differently from its decoded text is listed in `inexactWords`.
 */
export function parseShellCommand(command: string): ParsedShellCommand | undefined {
  const normalized = normalizeShellContinuations(command);
  if (normalized === undefined) return undefined;
  command = normalized.text;
  const continuations = normalized.continuations;
  const clauses: ParsedShellClause[] = [];
  let words: string[] = [];
  let word = "";
  let started = false;
  let quote: "'" | "\"" | undefined;
  let escaped = false;
  let exact = true;
  let inexactWords: number[] = [];

  const pushWord = () => {
    if (started) {
      if (!exact) inexactWords.push(words.length);
      words.push(word);
    }
    word = "";
    started = false;
    exact = true;
  };
  const pushClause = (operatorAfter?: ParsedShellClause["operatorAfter"]) => {
    pushWord();
    if (words.length) clauses.push({ words, operatorAfter, ...(inexactWords.length ? { inexactWords } : {}) });
    words = [];
    inexactWords = [];
  };

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    const next = command[index + 1];
    // A deleted line continuation inside a word joins its halves. The decoding matches the shell,
    // but the word stays inexact, as it was before continuations were normalized.
    if (continuations.has(index) && started) exact = false;
    if (escaped) {
      if (char === "\n") exact = false;
      word += char;
      started = true;
      escaped = false;
      continue;
    }
    if (char === "\\" && quote !== "'") {
      // Any backslash inside double quotes leaves the word inexact, including the literal one
      // kept below: exactness stays a conservative margin over the decoding.
      if (quote === "\"") exact = false;
      // Within double quotes, backslash is literal before non-special bytes.
      if (quote === "\"" && next !== undefined && !'$`"\\'.includes(next)) {
        word += char;
        started = true;
        continue;
      }
      escaped = true;
      started = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = undefined;
      else {
        if (quote === "\"" && (char === "`" || (char === "$" && next === "("))) return undefined;
        if (quote === "\"" && char === "$") exact = false;
        word += char;
      }
      started = true;
      continue;
    }
    // ANSI-C escapes can move quote boundaries; comments can hide those boundaries
    // from this tokenizer. Reject the whole parse before any clause is exempted.
    if (char === "$" && next === "'") return undefined;
    if (char === "#" && !started) return undefined;
    // Grouping is outside this subset; in particular, `(#` begins a comment word.
    if (char === "(" || char === ")") return undefined;
    if (char === "'" || char === "\"") {
      quote = char;
      started = true;
      continue;
    }
    if (char === "`" || (char === "$" && next === "(") || char === "<" || char === ">") return undefined;
    if (char === " " || char === "\t" || char === "\n") {
      if (char === "\n") pushClause(";");
      else pushWord();
      continue;
    }
    if (char === ";" || char === "|" || char === "&") {
      const doubled = next === char;
      const operatorAfter = char === ";" ? ";" : doubled ? `${char}${char}` as "&&" | "||" : char;
      pushClause(operatorAfter);
      if (doubled) index += 1;
      continue;
    }
    if (!SHELL_LITERAL_CHAR.test(char) || (char === "=" && !started)) exact = false;
    word += char;
    started = true;
  }
  if (quote || escaped) return undefined;
  pushClause();
  return clauses.length ? { clauses } : undefined;
}

// `sort` stays ambiguous because GNU sort's --compress-program can execute a process.
const READ_ONLY_COMMAND_HEADS = new Set([
  "basename", "cat", "cut", "dirname", "egrep", "false", "fgrep", "grep", "head",
  "jq", "ls", "pwd", "rg", "tail", "test", "true", "uniq", "wc"
]);
const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "cat-file", "log", "ls-files", "ls-tree", "rev-list", "rev-parse", "show", "status"
]);

export function shellBasename(value: string): string {
  return value.replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? value.toLowerCase();
}

function firstUnescapedIndex(value: string, needle: string, start: number): number {
  for (let index = start; index < value.length; index += 1) {
    if (value[index] !== needle) continue;
    let slashCount = 0;
    for (let before = index - 1; before >= 0 && value[before] === "\\"; before -= 1) slashCount += 1;
    if (slashCount % 2 === 0) return index;
  }
  return -1;
}

function sedScriptIsBoundedRead(script: string): boolean {
  if (/^[0-9,$]+[pd]$/.test(script)) return true;
  if (script.startsWith("/")) {
    const closing = firstUnescapedIndex(script, "/", 1);
    return closing > 1 && /^[pd]$/.test(script.slice(closing + 1));
  }
  if (script.startsWith("\\") && script.length > 3) {
    const delimiter = script[1]!;
    const closing = firstUnescapedIndex(script, delimiter, 2);
    return closing > 2 && /^[pd]$/.test(script.slice(closing + 1));
  }
  return false;
}

function sedScriptsAreBoundedReads(scripts: string[]): boolean {
  return scripts.length > 0 && scripts.every((script) =>
    !script.includes(";") && !script.includes("\n") && sedScriptIsBoundedRead(script));
}

function sedClauseIsReadOnly(words: string[], executableIndex: number): boolean {
  const args = words.slice(executableIndex + 1);
  if (args.some((word) => word === "-i" || word.startsWith("-i") || word === "--in-place" || word.startsWith("--in-place="))) return false;
  // Retain the prior program recognition as a trust ceiling, including words after --.
  // Correct flag parsing below narrows that set instead of granting new suppression.
  const previouslyRecognizedScripts: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    if (word === "-e" || word === "--expression") {
      const script = args[++index];
      if (!script) return false;
      previouslyRecognizedScripts.push(script);
    } else if (word.startsWith("-e") && word.length > 2) {
      previouslyRecognizedScripts.push(word.slice(2));
    } else if (!word.startsWith("-") && !previouslyRecognizedScripts.length) {
      previouslyRecognizedScripts.push(word);
    }
  }
  if (!sedScriptsAreBoundedReads(previouslyRecognizedScripts)) return false;

  const scripts: string[] = [];
  const operands: string[] = [];
  let optionsEnded = false;
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    if (optionsEnded || word === "-" || !word.startsWith("-")) {
      operands.push(word);
      continue;
    }
    if (word === "--") { optionsEnded = true; continue; }
    if (word === "--expression") {
      const script = args[index + 1];
      if (!script) return false;
      scripts.push(script);
      index += 1;
      continue;
    }
    if (word.startsWith("--expression=")) {
      scripts.push(word.slice("--expression=".length));
      continue;
    }
    if (word === "--file" || word.startsWith("--file=") || word === "--in-place" || word.startsWith("--in-place=")) return false;
    if (word.startsWith("--")) {
      if (!["--quiet", "--silent", "--regexp-extended", "--posix", "--sandbox", "--unbuffered"].includes(word)) return false;
      continue;
    }
    for (let flagIndex = 1; flagIndex < word.length; flagIndex += 1) {
      const flag = word[flagIndex]!;
      if (flag === "i" || flag === "f") return false;
      if (flag === "e") {
        const script = word.slice(flagIndex + 1) || args[++index];
        if (!script) return false;
        scripts.push(script);
        break;
      }
      if (!"nEru".includes(flag)) return false;
    }
  }
  if (!scripts.length) {
    if (!operands[0]) return false;
    scripts.push(operands[0]);
  }
  // Only bounded print/delete source-inspection programs are confidently data-only.
  // sed's `e` command and substitution `e` flag can execute a process, so every other
  // script shape stays ambiguous and retains the current egress behavior.
  return sedScriptsAreBoundedReads(scripts);
}

/**
 * The subcommand git will actually run, after consuming the global flags that take a
 * value (`-C <dir>`, `--git-dir <dir>`, `--work-tree <dir>`) and the valueless ones.
 * Callers must compare against THIS, never test argv membership: `ls-files` can appear
 * as a pathspec (`git log -p -- ls-files .env`) or as a `-C` operand
 * (`git -C ls-files show HEAD:.env`) while git runs something else entirely.
 */
export function resolvedGitSubcommandIndex(words: string[], executableIndex: number): number | undefined {
  let index = executableIndex + 1;
  while (index < words.length) {
    const word = words[index]!;
    if (word === "-C" || word === "--git-dir" || word === "--work-tree") {
      if (!words[index + 1]) return undefined;
      index += 2;
      continue;
    }
    if (word === "--no-pager" || word.startsWith("--git-dir=") || word.startsWith("--work-tree=")) {
      index += 1;
      continue;
    }
    break;
  }
  return index < words.length ? index : undefined;
}

function resolvedGitSubcommand(words: string[], executableIndex: number): string | undefined {
  const index = resolvedGitSubcommandIndex(words, executableIndex);
  return index === undefined ? undefined : words[index];
}

function gitClauseIsReadOnly(words: string[], executableIndex: number): boolean {
  const subcommand = resolvedGitSubcommand(words, executableIndex);
  if (!subcommand || !READ_ONLY_GIT_SUBCOMMANDS.has(subcommand)) return false;
  // External diff/textconv helpers are executable. Their presence makes even a read-looking
  // git command ambiguous, so keep it flagged. `--output=<file>` makes log/show a writer: with a
  // free `--format='format:<text>'` it plants caller-chosen text in any file.
  return !words.some((word) =>
    word.startsWith("-c") || /^--(?:config-env|exec-path|paginate)(?:=|$)/.test(word) ||
    word === "--ext-diff" || word === "--textconv" ||
    word === "--output" || word.startsWith("--output="));
}

/** rg options that spawn a caller-named program: `--pre` per searched file, `--hostname-bin` for hyperlinks. */
function rgArgumentsSpawnProgram(args: string[]): boolean {
  return args.some((word) => /^--(?:pre|hostname-bin)(?:=|$)/.test(word));
}

/** `uniq [INPUT [OUTPUT]]` writes its second operand, so only a single-operand uniq is a reader. */
function uniqClauseIsReadOnly(words: string[], executableIndex: number): boolean {
  return words.slice(executableIndex + 1).filter((word) => word === "-" || !word.startsWith("-")).length <= 1;
}

/**
 * Subcommands whose whole job is reading history. This classifier is a RETROSPECTION signal
 * for Coach v2's `retro-question` moment (an agent digging through git history is usually
 * reconstructing a decision the receipt ledger already holds) — it is deliberately NOT a
 * security verdict: it never emits a ToolInspectionResult, never moves `maxSeverity` or
 * `recommendedAction`, and never becomes a policy attribute. Producing it was the missing half
 * of Coach v2 — `coach.ts` read `inspectionGitHistory` that nothing ever wrote (dogfood G120).
 */
const GIT_HISTORY_SUBCOMMANDS = new Set([
  "log", "blame", "reflog", "shortlog", "whatchanged", "show"
]);

/** `HEAD`, `@`, and their `~`/`^` walks. */
const GIT_HEAD_REVISION = /^(?:HEAD|@)(?:[~^]\d*)*$/;
/** An abbreviated or full object name. */
const GIT_OBJECT_NAME = /^[0-9a-f]{7,40}$/i;
/**
 * A revision RANGE (`main..HEAD`, `a...b`). The leading class excludes `../x` and `./x`, so a
 * relative pathspec is never mistaken for a range.
 */
const GIT_REVISION_RANGE = /^[A-Za-z0-9_@][A-Za-z0-9._/@{}~^-]*\.{2,3}[A-Za-z0-9._/@{}~^-]*$/;
/** A remote-tracking ref (`origin/main`). */
const GIT_REMOTE_REF = /^(?:origin|upstream)\/[A-Za-z0-9._/@{}~^-]+$/;

/**
 * `git diff` alone is a working-tree diff (current state, not history). It only counts as
 * history inspection when it names a revision; everything after `--` is a pathspec by
 * definition and is never read as one.
 */
function gitDiffNamesRevision(words: string[], subcommandIndex: number): boolean {
  for (let index = subcommandIndex + 1; index < words.length; index += 1) {
    const word = words[index]!;
    if (word === "--") return false;
    if (word.startsWith("-")) continue;
    if (
      GIT_HEAD_REVISION.test(word) ||
      GIT_OBJECT_NAME.test(word) ||
      GIT_REVISION_RANGE.test(word) ||
      GIT_REMOTE_REF.test(word)
    ) return true;
  }
  return false;
}

function clauseInspectsGitHistory(words: string[], executableIndex = 0): boolean {
  if (!words[executableIndex]) return false;
  if (shellBasename(words[executableIndex]!) !== "git") return false;
  const subcommandIndex = resolvedGitSubcommandIndex(words, executableIndex);
  if (subcommandIndex === undefined) return false;
  const subcommand = words[subcommandIndex]!;
  if (GIT_HISTORY_SUBCOMMANDS.has(subcommand)) return true;
  return subcommand === "diff" && gitDiffNamesRevision(words, subcommandIndex);
}

/**
 * True when any clause of `command` reads git history. Fails closed on a command the
 * conservative tokenizer cannot describe (substitution, redirection, unbalanced quotes):
 * an unparseable command yields no signal rather than a guess.
 */
export function shellCommandInspectsGitHistory(command: string): boolean {
  const parsed = parseShellCommand(command);
  if (!parsed) return false;
  return parsed.clauses.some((clause) => clauseInspectsGitHistory(clause.words));
}

/** The tool-call-shaped entry point: resolves the shell carrier, then classifies the command. */
export function toolCallInspectsGitHistory(toolName: string, toolInput: unknown): boolean {
  const command = shellEquivalentCommandText(toolName, toolInput);
  return command ? shellCommandInspectsGitHistory(command) : false;
}

export interface ConfidentReadOnlyClauseOptions {
  /** Repo root the command runs in. The db-q helper trust is bound to `<cwd>/scripts/db-q.mjs`. */
  cwd?: string;
  /**
   * Whether the repo's own `scripts/db-q.mjs` counts as confidently read-only. It exists
   * to stop quoted SQL text reading as a destructive shell clause — it is NOT a statement
   * about network destinations, so the egress inspector must not honor it.
   */
  trustRepoDbQueryScript?: boolean;
  /**
   * Word indexes the parser marked inexact (`ParsedShellClause.inexactWords`). Trust that rests on
   * an argument's content (a node -e script, a script or env-file path) needs that word to be
   * exactly what the program receives.
   */
  inexactWords?: readonly number[];
}

export const DB_QUERY_SCRIPT_RELATIVE_PATH = "scripts/db-q.mjs";

/**
 * sha256 of THIS repo's `scripts/db-q.mjs`. The read-only allowance is granted to that exact
 * content, not to whatever currently sits at the path — otherwise an agent that can write the
 * file grants itself a permanent exemption (write once, then every later `node scripts/db-q.mjs
 * "<anything>"` is trusted). `db-q-script-identity` coverage recomputes this from the repo file,
 * so any legitimate edit turns the suite red until the constant is updated deliberately.
 */
export const DB_QUERY_SCRIPT_SHA256 = "adde8f7011a238d6752d0b81b5a0d37e0361a546fe22f0c8b64640c2ef2c3bfb";

/** Files that mark a repository root when walking up from the effective cwd. */
const REPO_ROOT_MARKERS = [".serai/config.json", ".git"];

function normalizeScriptPath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "");
}

/** Collapse `.` and `..` textually. Input is already slash-normalized. */
function collapsePath(value: string): string {
  const absolute = value.startsWith("/");
  const out: string[] = [];
  for (const segment of value.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (out.length && out[out.length - 1] !== "..") out.pop();
      else if (!absolute) out.push("..");
      continue;
    }
    out.push(segment);
  }
  return `${absolute ? "/" : ""}${out.join("/")}`;
}

/**
 * Heads that relocate (or can hide a relocation) but whose destination we will not compute.
 * `pushd`/`popd` move the shell through a stack; `builtin`/`eval`/`source`/`.` can run a `cd`
 * we cannot see. Each yields UNKNOWN rather than "unchanged" — the difference matters, because
 * "unchanged" silently carries repo-bound trust into a directory the command has left.
 */
const OPAQUE_RELOCATION_HEADS = new Set(["pushd", "popd", "builtin", "eval", "source", "."]);

const SHELL_ENV_ASSIGNMENT_HEAD = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * The cwd the NEXT clause runs in. ONLY a bare `cd` resolves to a known directory; every other
 * relocation shape — `pushd`/`popd`, a `cd` hidden behind `builtin`/`eval`/`source`/`.`, or a
 * path-qualified/escaped `cd` spelling — yields `undefined` = UNKNOWN, as does a `cd` whose
 * target cannot be resolved exactly (bare `cd`, `cd -`, a `~`/`$VAR` target, or a relative move
 * from an already-unknown cwd). Unknown never grants repo-bound trust.
 *
 * Callers must run this for EVERY clause, not just ones they classified as navigation: `pushd`
 * is not a navigation clause by the harness's own test, and skipping it left the cwd stale.
 *
 * Propagation is operator-blind on purpose: `;` moves the shell just as `&&` does, and treating
 * a `||`-guarded relocation as taken is the fail-closed direction.
 */
export function shellClauseNextCwd(
  currentCwd: string | undefined,
  words: string[],
  executableIndex = 0
): string | undefined {
  let index = Math.max(executableIndex, 0);
  // An env prefix (`FOO=1 cd /x`) does not change which word is the executable.
  while (index < words.length && SHELL_ENV_ASSIGNMENT_HEAD.test(words[index]!)) index += 1;
  const executable = words[index];
  if (executable === undefined) return currentCwd;
  if (OPAQUE_RELOCATION_HEADS.has(executable)) return undefined;
  if (executable !== "cd") {
    // `/usr/bin/cd`, `\cd`, … still relocate; we simply do not resolve those spellings.
    return shellBasename(executable) === "cd" ? undefined : currentCwd;
  }
  const target = words.slice(index + 1).find((word) => word === "-" || !word.startsWith("-"));
  // Bare `cd` (home) and `cd -` (previous) are unknowable from the command text alone.
  if (target === undefined || target === "-") return undefined;
  // Any expansion we would have to guess at.
  if (/[~$\\]/.test(target)) return undefined;
  const normalized = normalizeScriptPath(target);
  if (normalized.startsWith("/")) return collapsePath(normalized);
  if (!currentCwd || currentCwd.includes("\\")) return undefined;
  return collapsePath(`${normalizeScriptPath(currentCwd).replace(/\/+$/, "")}/${normalized}`);
}

const repoRootCache = new Map<string, string | undefined>();

/** First ancestor of `cwd` carrying a repo-root marker. Cached; filesystem errors fail closed. */
function repoRootForCwd(cwd: string): string | undefined {
  const start = collapsePath(normalizeScriptPath(cwd).replace(/\/+$/, ""));
  if (!start.startsWith("/")) return undefined;
  const cached = repoRootCache.get(start);
  if (cached !== undefined || repoRootCache.has(start)) return cached;
  let resolved: string | undefined;
  try {
    let dir = start;
    while (dir) {
      if (REPO_ROOT_MARKERS.some((marker) => existsSync(`${dir}/${marker}`))) {
        resolved = dir;
        break;
      }
      const parent = dir.slice(0, dir.lastIndexOf("/"));
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    resolved = undefined;
  }
  repoRootCache.set(start, resolved);
  return resolved;
}

/**
 * Whether the file at `absolutePath` IS the pinned db-q helper. Positive trust is deliberately
 * never cached: path+mtime+size can be replayed after a same-length rewrite, while this predicate
 * is a security boundary used to suppress destructive-shell findings.
 */
function dbQueryScriptContentIsPinned(absolutePath: string): boolean {
  try {
    const stats = statSync(absolutePath);
    if (!stats.isFile()) return false;
    const digest = createHash("sha256").update(readFileSync(absolutePath)).digest("hex");
    return digest === DB_QUERY_SCRIPT_SHA256;
  } catch {
    // Unreadable / missing / raced => no trust.
    return false;
  }
}

const BACKLOG_SCRIPT_RELATIVE_PATH = "scripts/backlog-cas.mjs";
const BACKLOG_SCRIPT_SHA256 = "02f2c7f2b3f21ddba655dde1de8b40ae61dab82db0f0dbdd3fc9d5b944512f9c";

/** Return the verified repo root only for the exact, pinned backlog append helper. */
export function repoRootForBacklogAppendScript(rawScript: string, cwd?: string): string | undefined {
  // A backslash is not a POSIX separator: node would open a different file than the slash-normalized
  // path names, so it never matches the pinned helper (the same rule as isRepoBoundDbQueryScript).
  if (!cwd || rawScript.includes("\\") || cwd.includes("\\")) return undefined;
  const script = normalizeScriptPath(rawScript);
  const base = collapsePath(normalizeScriptPath(cwd).replace(/\/+$/, ""));
  const absolute = script.startsWith("/") ? collapsePath(script) : collapsePath(`${base}/${script}`);
  const root = repoRootForCwd(base);
  if (!root || absolute !== `${root}/${BACKLOG_SCRIPT_RELATIVE_PATH}`) return undefined;
  try {
    if (!statSync(absolute).isFile()) return undefined;
    const digest = createHash("sha256").update(readFileSync(absolute)).digest("hex");
    return digest === BACKLOG_SCRIPT_SHA256 ? root : undefined;
  } catch {
    return undefined;
  }
}

/** Test seam: the identity checks memoize per path, so a rewritten fixture needs a reset. */
export function resetDbQueryScriptTrustCacheForTest(): void {
  repoRootCache.clear();
}

/**
 * The read-only allowance belongs to THIS repo's db-q helper — the file at
 * `<repo-root>/scripts/db-q.mjs` whose content matches the pinned hash. Two earlier shapes were
 * both defeatable: a path-suffix test handed the trust to `/tmp/evil/scripts/db-q.mjs`, and
 * resolving a bare relative path against the OUTER cwd handed it to
 * `cd /tmp/evil && node scripts/db-q.mjs "<anything>"`. Resolve against the clause's EFFECTIVE
 * cwd, derive the repo root from it, and verify the file's content identity.
 */
function isRepoBoundDbQueryScript(rawScript: string, cwd?: string): boolean {
  if (rawScript.includes("\\")) return false;
  const script = normalizeScriptPath(rawScript);
  // An unknown cwd cannot ground a repo-relative claim.
  if (!cwd || cwd.includes("\\")) return false;
  const base = collapsePath(normalizeScriptPath(cwd).replace(/\/+$/, ""));
  const absolute = script.startsWith("/") ? collapsePath(script) : collapsePath(`${base}/${script}`);
  const root = repoRootForCwd(base);
  if (!root) return false;
  if (absolute !== `${root}/${DB_QUERY_SCRIPT_RELATIVE_PATH}`) return false;
  return dbQueryScriptContentIsPinned(absolute);
}

const NODE_ENV_FILE_MAX_BYTES = 1024 * 1024;

/**
 * node applies NODE_OPTIONS from an `--env-file` before the entrypoint runs, so a file carrying
 * `NODE_OPTIONS=--require /tmp/x.cjs` preloads arbitrary code ahead of a trusted script. An env
 * file keeps read-only trust only when it is a regular file on this host that never names
 * NODE_OPTIONS; a missing, unreadable, oversized or unresolvable file fails closed.
 */
function nodeEnvFileCannotPreloadCode(rawPath: string | undefined, cwd?: string): boolean {
  // A backslash is not a POSIX separator: node opens the literal name, not the slash-normalized
  // file checked below.
  if (!rawPath || /[$`~\\]/.test(rawPath) || cwd?.includes("\\")) return false;
  const path = normalizeScriptPath(rawPath);
  const absolute = path.startsWith("/")
    ? collapsePath(path)
    : cwd ? collapsePath(`${normalizeScriptPath(cwd).replace(/\/+$/, "")}/${path}`) : undefined;
  if (!absolute?.startsWith("/")) return false;
  try {
    const stats = statSync(absolute);
    if (!stats.isFile() || stats.size > NODE_ENV_FILE_MAX_BYTES) return false;
    return !/NODE_OPTIONS/i.test(readFileSync(absolute, "utf8"));
  } catch {
    return false;
  }
}

function nodeClauseIsReadOnly(
  words: string[],
  executableIndex: number,
  options: ConfidentReadOnlyClauseOptions
): boolean {
  const rawArgs = words.slice(executableIndex + 1);
  const inexact = new Set(options.inexactWords ?? []);
  const exactArg = (argIndex: number) => !inexact.has(executableIndex + 1 + argIndex);
  let offset = 0;
  while (offset < rawArgs.length) {
    const flag = rawArgs[offset]!;
    let envFile: string | undefined;
    let envFileIndex: number;
    if (flag.startsWith("--env-file=") || flag.startsWith("--env-file-if-exists=")) {
      envFile = flag.slice(flag.indexOf("=") + 1);
      envFileIndex = offset;
      offset += 1;
    } else if (flag === "--env-file" || flag === "--env-file-if-exists") {
      envFile = rawArgs[offset + 1];
      envFileIndex = offset + 1;
      offset += 2;
    } else break;
    if (!exactArg(envFileIndex) || !nodeEnvFileCannotPreloadCode(envFile, options.cwd)) return false;
  }
  const args = rawArgs.slice(offset);
  if (
    args.length === 2 &&
    options.trustRepoDbQueryScript !== false &&
    exactArg(offset) &&
    isRepoBoundDbQueryScript(args[0]!, options.cwd)
  ) {
    return true;
  }
  if (args.length !== 2 || (args[0] !== "-e" && args[0] !== "--eval")) return false;
  if (!exactArg(offset + 1)) return false;
  const code = args[1]!;
  return /^(?:const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(['"])(?:\\.|(?!\2)[\s\S])*\2\s*;\s*console\.log\(\1\)\s*;?$/.test(code);
}

export function shellClauseIsConfidentReadOnly(
  words: string[],
  executableIndex = 0,
  options: ConfidentReadOnlyClauseOptions = {}
): boolean {
  if (!words[executableIndex] || words[executableIndex]!.includes("\\")) return false;
  const head = shellBasename(words[executableIndex]!);
  if (READ_ONLY_COMMAND_HEADS.has(head) && head !== "rg" && head !== "uniq") return true;
  // Argument-aware readers (including future branches below) require the shell's exact words.
  if (options.inexactWords?.some((index) => index >= executableIndex)) return false;
  if (head === "rg") return !rgArgumentsSpawnProgram(words.slice(executableIndex + 1));
  if (head === "uniq") return uniqClauseIsReadOnly(words, executableIndex);
  if (head === "sed") return sedClauseIsReadOnly(words, executableIndex);
  if (head === "git") return gitClauseIsReadOnly(words, executableIndex);
  if (head === "node") return nodeClauseIsReadOnly(words, executableIndex, options);
  return false;
}

/**
 * Known limit: this judges command TEXT. Behaviour a read-only head takes from files on disk
 * or the ambient environment (hooks, aliases or an fsmonitor in the config of a `git -C` target,
 * an rg config an inherited RIPGREP_CONFIG_PATH names) is invisible here, as on the raw-text path.
 */
function isConfidentReadOnlySourceInspection(
  input: ToolInspectionInput,
  options: ConfidentReadOnlyClauseOptions = {}
): boolean {
  if (!shellEquivalentToolKey(input.toolName)) return false;
  const command = shellEquivalentCommandText(input.toolName, input.toolInput);
  if (!command?.trim()) return false;
  const parsed = parseShellCommand(command);
  if (!parsed) return false;
  // A command that reaches the shell through substitution is not describable by the clause
  // walker, so it can never earn the read-only claim. The tokenizer already fails closed on
  // `$(` / backticks, but the guard is cheap and keeps the invariant local to this decision.
  if (/\$\(|`/.test(command)) return false;
  const resolved: ConfidentReadOnlyClauseOptions = { cwd: input.options?.cwd, ...options };
  // Walk the clauses carrying the EFFECTIVE cwd: a `cd` earlier in the command relocates every
  // clause after it, and repo-bound trust must be judged from where the command actually runs.
  let cwd = resolved.cwd;
  for (const clause of parsed.clauses) {
    // A path-qualified head is whatever binary sits at that path, not the tool its basename names.
    if (/[\\/]/.test(clause.words[0] ?? "")) return false;
    if (!shellClauseIsConfidentReadOnly(clause.words, 0, { ...resolved, cwd, inexactWords: clause.inexactWords })) return false;
    cwd = shellClauseNextCwd(cwd, clause.words, 0);
  }
  return true;
}

/**
 * The start of an inline node script: `node`, plain `--flag[=value]` words, `-e`/`--eval`, then a
 * quoted argument. Anchored at the start of the text, the one place `node` is provably the
 * command: a raw command's first word is its command, and the harness rebuilds each Bash clause
 * from faithfully quoted words, so no argument can impersonate this prefix. A `node` anywhere
 * later (`nice curl "x && node -e '" host "'"`) may be text inside another command's argument.
 */
const INLINE_NODE_EVAL_PREFIX = /^\s*node\s+(?:--[\w-]+(?:=[^\s'"\\$`]+)?\s+)*(?:-e|--eval)\s+(['"])/;

/** One decoded JavaScript source character; `offset` is set only when it is a 1:1 copy of `value`. */
interface InlineScriptChar {
  char: string;
  offset?: number;
}

/**
 * Decode the JavaScript source of the quoted `node -e` argument that opens at `start`, by POSIX
 * shell rules. A single-quoted word is verbatim and ends at the next `'`. In a double-quoted word
 * a backslash escapes only `$`, a backtick, `"`, `\` or a newline (a line continuation) and is
 * otherwise literal; an unescaped `$` or backtick is an expansion whose text is unknowable, so it
 * leaves `chars` undefined. An unterminated word returns undefined: it has no knowable end.
 */
function decodeInlineNodeScript(value: string, start: number, quote: string): { end: number; chars?: InlineScriptChar[] } | undefined {
  const chars: InlineScriptChar[] = [];
  if (quote === "'") {
    const end = value.indexOf("'", start);
    if (end < 0) return undefined;
    for (let cursor = start; cursor < end; cursor += 1) chars.push({ char: value[cursor]!, offset: cursor });
    return { end, chars };
  }
  let ambiguous = false;
  for (let cursor = start; cursor < value.length; cursor += 1) {
    const char = value[cursor]!;
    if (char === '"') return ambiguous ? { end: cursor } : { end: cursor, chars };
    if (char === "\\" && cursor + 1 < value.length && "$`\"\\\n".includes(value[cursor + 1]!)) {
      cursor += 1;
      if (value[cursor] !== "\n") chars.push({ char: value[cursor]! });
      continue;
    }
    if (char === "$" || char === "`") ambiguous = true;
    chars.push({ char, offset: cursor });
  }
  return undefined;
}

/**
 * The `value` offsets that are CODE (outside every string and template literal) in a decoded
 * inline script, or undefined when quote characters alone cannot say where a literal starts or
 * ends. Counting quotes is exact only for a script with none of: a comment or a regex literal
 * (any `/` in code, which also covers division), a template interpolation, an HTML-like comment
 * (`<!--`, `-->`), a hashbang or private name (`#`), a backslash in code, a line break inside a
 * quoted string, or a literal left open. Any of them fails closed, so a stray quote inside a
 * comment or regex can never turn a quoted destination into "code".
 */
function inlineScriptCodeOffsets(chars: InlineScriptChar[]): Set<number> | undefined {
  const code = new Set<number>();
  let literal: string | undefined;
  for (let index = 0; index < chars.length; index += 1) {
    const { char, offset } = chars[index]!;
    if (literal) {
      if (char === "\\") {
        index += 1;
        if (index >= chars.length) return undefined;
      } else if (char === literal) {
        literal = undefined;
      } else if (literal === "`" ? char === "$" && chars[index + 1]?.char === "{" : char === "\n" || char === "\r") {
        return undefined;
      }
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      literal = char;
      continue;
    }
    if (char === "/" || char === "\\" || char === "#") return undefined;
    if (char === "<" && chars[index + 1]?.char === "!" && chars[index + 2]?.char === "-" && chars[index + 3]?.char === "-") return undefined;
    if (char === "-" && chars[index + 1]?.char === "-" && chars[index + 2]?.char === ">") return undefined;
    if (offset !== undefined) code.add(offset);
  }
  return literal ? undefined : code;
}

/**
 * True only when `[index, index + length)` is code inside the quoted script of a `node -e`
 * command that opens the text and lexes unambiguously. Every other shape keeps main's rules.
 */
function inlineNodeScriptCodeAt(value: string, index: number, length: number): boolean {
  const match = INLINE_NODE_EVAL_PREFIX.exec(value);
  if (!match || index < match[0].length) return false;
  const script = decodeInlineNodeScript(value, match[0].length, match[1]!);
  if (!script?.chars || index + length > script.end) return false;
  const code = inlineScriptCodeOffsets(script.chars);
  if (!code) return false;
  for (let offset = index; offset < index + length; offset += 1) if (!code.has(offset)) return false;
  return true;
}

function looksLikeCodeIdentifier(value: string, domain: string, index: number): boolean {
  if (followsNetworkCommand(value, index)) return false;
  // A property access (`item.e.to`) in a quoted -e script is code. Anything the script cannot
  // prove falls through to the bare-token rules below. URL destinations are collected separately.
  if (inlineNodeScriptCodeAt(value, index, domain.length)) return true;
  // A call expression (`scheduler.run(...)`) is code even when the final label is a TLD.
  if (value[index + domain.length] === "(") return true;
  return !plausibleBareTlds.has(domain.split(".").pop() ?? "");
}

/** A trailer is message data only inside the commit clause's own heredoc. */
function isLiteralCommitTrailerDomain(command: string, prefix: string): boolean {
  if (!/(?:^|\n)(?:Co-Authored-By|Signed-off-by):\s*[^\n<>]*<[A-Za-z0-9._%+-]+@$/i.test(prefix)) return false;
  const lineStart = prefix.lastIndexOf("\n") + 1;
  const beforeTrailer = command.slice(0, lineStart);
  const openerEnd = beforeTrailer.indexOf("\n");
  if (openerEnd < 0) return false;
  const opener = beforeTrailer.slice(0, openerEnd);
  // The last shell clause before the heredoc must be the commit itself. In
  // particular, a following push with its own heredoc cannot borrow a trailer.
  const clause = opener.split(/&&|\|\||[;|]/).at(-1)?.trim() ?? "";
  if (!/^git(?:\s+(?:-C|--git-dir|--work-tree)\s+\S+|\s+--no-pager)*\s+commit\b/.test(clause)) return false;
  const heredoc = clause.match(/<<\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1\s*(?:["')]*)$/);
  if (!heredoc) return false;
  const delimiter = heredoc[2]!;
  // Require a complete heredoc. A second opener or shell clause before this
  // line is ambiguous, so retain normal egress inspection.
  const precedingLines = beforeTrailer.slice(openerEnd + 1).split("\n");
  if (precedingLines.some((line) => line.trim() === delimiter) ||
      precedingLines.some((line) => line.includes("<<"))) return false;
  return command.slice(lineStart).split("\n").slice(1).some((line) => line.trim() === delimiter);
}

/**
 * Report-like data files a literal heredoc may write without its body counting as egress. Scripts,
 * config (package.json, Makefile, *.sh) and extensionless names stay out: a later tool can execute
 * them, so a URL written there keeps asking.
 */
const LITERAL_HEREDOC_TARGET_EXTENSIONS = new Set(["md", "markdown", "txt", "log", "csv", "tsv", "jsonl", "ndjson"]);

/**
 * Basenames (lower-cased) that carry a report-like extension but are not inert data, so a heredoc
 * into them keeps the egress ask (B-HEREDOC-TARGET-DENYLIST). Agent-instruction and agent-context
 * files (Claude Code, Codex/AGENTS.md, Gemini, skills, Copilot, OpenClaw workspace files,
 * llms.txt) are read later as instructions, so a URL there is a fetch or exfil instruction; and
 * robots.txt / llms.txt are served for crawlers and agents to act on. Matching is
 * case-insensitive because case-insensitive filesystems resolve `claude.md` to `CLAUDE.md`.
 * Hidden locations (.github/, .cursor/, .claude/) are already refused by the hidden-segment rule.
 */
const LITERAL_HEREDOC_DENIED_BASENAMES = new Set([
  "claude.md", "claude.local.md", "agents.md", "agent.md", "gemini.md", "skill.md", "copilot-instructions.md",
  "soul.md", "tools.md", "identity.md", "user.md", "heartbeat.md", "bootstrap.md", "memory.md",
  "llms.txt", "llms-full.txt", "robots.txt",
  "cmakelists.txt", "conanfile.txt"
]);

/** VS Code / Copilot prompt, instruction, chat-mode and custom-agent files, wherever they sit. */
const LITERAL_HEREDOC_DENIED_SUFFIXES = [".instructions.md", ".prompt.md", ".chatmode.md", ".agent.md"];

/**
 * A denied heredoc target: an agent-instruction basename or suffix above, or a dependency manifest
 * a package manager reads and fetches from (pip `requirements*.txt`, `*-requirements.txt`,
 * `constraints*.txt`, any `.txt` under a `requirements/` directory).
 */
function isDeniedLiteralHeredocTarget(segments: readonly string[]): boolean {
  const basename = segments.at(-1)!.toLowerCase();
  if (LITERAL_HEREDOC_DENIED_BASENAMES.has(basename)) return true;
  if (LITERAL_HEREDOC_DENIED_SUFFIXES.some((suffix) => basename.endsWith(suffix))) return true;
  if (!basename.endsWith(".txt")) return false;
  return /requirements|constraints/.test(basename) ||
    segments.slice(0, -1).some((segment) => segment.toLowerCase() === "requirements");
}

/**
 * A repo-relative report file: plain path bytes only (no quoting, `$`, `~`, globs, braces, `=`,
 * backslash or `:`), relative, no empty, `..` or hidden segment (a leading `./` is fine), a
 * report-like extension, and not an isDeniedLiteralHeredocTarget file.
 */
function isLiteralHeredocTarget(path: string): boolean {
  if (!/^[A-Za-z0-9_./-]+$/.test(path) || path.startsWith("-")) return false;
  const segments = path.split("/");
  if (segments.some((segment, index) =>
    segment === "" || segment === ".." || (segment.startsWith(".") && !(segment === "." && index === 0)))) return false;
  const extension = /\.([A-Za-z0-9]+)$/.exec(segments.at(-1)!)?.[1]?.toLowerCase();
  return extension !== undefined && LITERAL_HEREDOC_TARGET_EXTENSIONS.has(extension) &&
    !isDeniedLiteralHeredocTarget(segments);
}

/** `<<'D'` / `<<"D"` (one word) or `<<` then `'D'` / `"D"`; returns the delimiter and words used. */
function quotedHeredocOperator(words: readonly string[], index: number): { delimiter: string; used: number } | undefined {
  const attached = /^<<(['"])([A-Za-z_][A-Za-z0-9_]*)\1$/.exec(words[index] ?? "");
  if (attached) return { delimiter: attached[2]!, used: 1 };
  if (words[index] !== "<<") return undefined;
  const separate = /^(['"])([A-Za-z_][A-Za-z0-9_]*)\1$/.exec(words[index + 1] ?? "");
  return separate ? { delimiter: separate[2]!, used: 2 } : undefined;
}

/** `>` or `>>` then a literal report target, as two words. */
function reportRedirect(words: readonly string[], index: number): boolean {
  return (words[index] === ">" || words[index] === ">>") && isLiteralHeredocTarget(words[index + 1] ?? "");
}

/**
 * The body of a command that is exactly one literal heredoc write to a repo-relative report file:
 *
 *   cat > PATH <<'D'    cat >> PATH <<'D'    cat <<'D' > PATH    cat <<'D' >> PATH    tee [-a] PATH <<'D'
 *
 * (`"D"` quotes the same way). A quoted delimiter makes the shell copy the body verbatim (no
 * parameter, command or arithmetic expansion, no backslash or line-continuation processing), and
 * the body ends at the first line that is exactly the delimiter, so the body is file content, as
 * a Write payload is. Everything else returns undefined and keeps full inspection: an unquoted,
 * backslash-quoted or `<<-` delimiter, any other word, operator or redirect on the opener line, a
 * second clause before or after (a later line could execute the file just written), an
 * unterminated body, anything but one newline after the delimiter line, a carriage return or NUL,
 * or a target that fails isLiteralHeredocTarget. The opener is split on spaces and tabs only and
 * every word is matched whole, so no shell syntax can hide in it.
 */
function parseLiteralHeredocAppend(command: string): { bodyStart: number; bodyEnd: number } | undefined {
  // A carriage return changes which line the shell sees as the delimiter; a NUL cannot reach a
  // shell intact. Neither appears in a routine report append.
  if (/[\r\0]/.test(command)) return undefined;
  const openerEnd = command.indexOf("\n");
  if (openerEnd < 0) return undefined;
  const words = command.slice(0, openerEnd).split(/[ \t]+/);
  if (words.some((word) => word === "")) return undefined;
  let heredoc: ReturnType<typeof quotedHeredocOperator>;
  if (words[0] === "cat") {
    if (reportRedirect(words, 1)) {
      heredoc = quotedHeredocOperator(words, 3);
      if (!heredoc || words.length !== 3 + heredoc.used) return undefined;
    } else {
      heredoc = quotedHeredocOperator(words, 1);
      if (!heredoc || !reportRedirect(words, 1 + heredoc.used) || words.length !== 3 + heredoc.used) return undefined;
    }
  } else if (words[0] === "tee") {
    const pathIndex = words[1] === "-a" ? 2 : 1;
    if (!isLiteralHeredocTarget(words[pathIndex] ?? "")) return undefined;
    heredoc = quotedHeredocOperator(words, pathIndex + 1);
    if (!heredoc || words.length !== pathIndex + 1 + heredoc.used) return undefined;
  } else {
    return undefined;
  }
  const bodyStart = openerEnd + 1;
  for (let lineStart = bodyStart; ;) {
    const newline = command.indexOf("\n", lineStart);
    const lineEnd = newline < 0 ? command.length : newline;
    if (command.slice(lineStart, lineEnd) === heredoc.delimiter) {
      const rest = command.slice(lineEnd);
      return rest === "" || rest === "\n" ? { bodyStart, bodyEnd: lineStart } : undefined;
    }
    if (newline < 0) return undefined;
    lineStart = newline + 1;
  }
}

/**
 * The one collected string a fresh shell parses as the whole command: the single carrier-field
 * string of bash, exec_command, local_shell or container.exec. Never `write_stdin` bytes fed to a
 * running program, `node_repl` JavaScript or an argv element; two carrier strings name no single
 * command, so neither qualifies.
 */
function literalHeredocCarrier(
  toolName: string,
  shellKey: ShellEquivalentToolKey | undefined,
  items: ReadonlyArray<{ path: string; value: string }>
): { path: string; value: string } | undefined {
  if (!shellKey || shellKey === "write_stdin" || shellKey === "node_repl") return undefined;
  const carriers = items.filter((item) => isShellEquivalentCommandCarrierPath(toolName, item.path));
  return carriers.length === 1 && !carriers[0]!.path.includes("[") ? carriers[0] : undefined;
}

/** The command minus a literal heredoc report append's body; the opener and delimiter stay. */
function withoutLiteralHeredocBody(command: string): string {
  const heredoc = parseLiteralHeredocAppend(command);
  return heredoc ? command.slice(0, heredoc.bodyStart) + command.slice(heredoc.bodyEnd) : command;
}

interface InspectionShellWord {
  value: string;
  start: number;
  end: number;
  quote?: string;
  quoteClosed: boolean;
  quoted: boolean;
  dynamicAt?: number;
}
interface InspectionShellVisitor {
  word(word: InspectionShellWord): boolean | void;
  boundary(index: number, operator: string): void;
  redirect(write: boolean, operator: string): ((body: string) => void) | void;
  enter(): void;
  leave(): void;
}
interface InspectionShellFrame {
  kind: "command" | "parameter" | "arithmetic" | "heredoc";
  close?: string;
  depth: number;
  quote?: string;
  word?: InspectionShellWord;
  firstQuoteEnd?: number;
  heredocs: Array<{ delimiter: string; quoted: boolean; tabs: boolean; consume?: (body: string) => void }>;
  consumeBody?: (body: string) => void;
  bodyStart?: number;
  heredocIndex: number;
  delimiter?: { delimiter: string; quoted: boolean; tabs: boolean; consume?: (body: string) => void };
  heredocTarget?: boolean;
  lineStart?: boolean;
}
const inspectionBacktick = String.fromCharCode(96);

/** Decode ANSI-C quoted path segments with a bounded forward cursor. */
function inspectionAnsiQuotedWord(text: string, start: number): { value: string; end: number } {
  let value = "";
  let index = start + 2;
  const simple: Record<string, string> = { n: "\n", r: "\r", t: "\t", a: "\x07", b: "\b", e: "\x1b", f: "\f", v: "\v" };
  while (index < text.length) {
    const char = text[index++]!;
    if (char === "'") break;
    if (char !== "\\" || index === text.length) { value += char; continue; }
    const escape = text[index++]!;
    const limit = escape === "x" ? 2 : escape === "u" ? 4 : escape === "U" ? 8 : /[0-7]/.test(escape) ? 3 : 0;
    if (!limit) { value += simple[escape] ?? escape; continue; }
    let digits = /[0-7]/.test(escape) ? escape : "";
    while (digits.length < limit && index < text.length &&
      (/[0-7]/.test(escape) ? /[0-7]/ : /[0-9a-f]/i).test(text[index]!)) digits += text[index++];
    const code = parseInt(digits, /[0-7]/.test(escape) ? 8 : 16);
    value += Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : escape + digits;
  }
  return { value, end: index };
}

/**
 * One forward lexical pass. Substitutions suspend the outer word and get their own
 * command frame; their whitespace/quotes cannot terminate that word. Heredoc text
 * is data, with only substitutions interpreted in an unquoted body.
 */
function scanInspectionShell(text: string, start: number, visitor: InspectionShellVisitor, mode: "shell" | "evidence" | "argv" = "shell"): void {
  const evidence = mode === "evidence";
  const frame = (kind: InspectionShellFrame["kind"], close?: string, depth = 1): InspectionShellFrame =>
    ({ kind, close, depth, heredocs: [], heredocIndex: 0 });
  const frames = [frame("command")];
  let index = start;
  let stopped = false;
  const finishWord = (current: InspectionShellFrame) => {
    if (!current.word) return;
    const word = current.word;
    if (evidence && frames.length > 1 && word.value === "case") index = text.length;
    word.end = index;
    word.quoteClosed = word.quote !== undefined && current.firstQuoteEnd === index - 1;
    if (!word.quoteClosed && current.firstQuoteEnd !== undefined) word.quote = undefined;
    if (current.heredocTarget !== undefined) {
      current.heredocs.push({ delimiter: word.value, quoted: word.quoted, tabs: current.heredocTarget, consume: current.consumeBody });
      current.consumeBody = undefined;
      current.heredocTarget = undefined;
    }
    if (visitor.word(word) === false) stopped = true;
    current.word = undefined;
    current.firstQuoteEnd = undefined;
  };
  const startBody = (current: InspectionShellFrame) => {
    const delimiter = current.heredocs[current.heredocIndex++];
    if (delimiter) frames.push({ ...frame("heredoc"), delimiter, lineStart: true, bodyStart: index });
  };
  const beginWord = (current: InspectionShellFrame) => {
    current.word ??= { value: "", start: index, end: index, quoteClosed: false, quoted: false };
    return current.word;
  };
  while (index < text.length && !stopped) {
    const current = frames[frames.length - 1]!;
    const char = text[index]!;
    const next = text[index + 1];
    const shellGrammar = mode === "shell" || (evidence && frames.length > 1);
    if (current.kind === "heredoc" && current.lineStart) {
      const end = text.indexOf("\n", index);
      const line = text.slice(index, end < 0 ? text.length : end);
      const candidate = current.delimiter!.tabs ? line.replace(/^\t+/, "") : line;
      if (candidate === current.delimiter!.delimiter) {
        current.delimiter!.consume?.(text.slice(current.bodyStart!, index));
        index = end < 0 ? text.length : end + 1;
        frames.pop();
        startBody(frames[frames.length - 1]!);
        continue;
      }
      if (current.delimiter!.quoted) {
        index = end < 0 ? text.length : end + 1;
        continue;
      }
      current.lineStart = false;
    }
    if (char === "\\" && (current.quote !== "'" || evidence)) {
      if (next === "\n") { index += 2; continue; }
      if (current.kind === "command") {
        const word = beginWord(current);
        word.quoted = true;
        if (current.quote === '"' && !evidence && next !== undefined && !["$", inspectionBacktick, '"', "\\"].includes(next)) {
          word.value += char;
          index += 1;
          continue;
        }
        if (next !== undefined) word.value += next;
      }
      index += next === undefined ? 1 : 2;
      continue;
    }
    if (current.quote === "'") {
      if (char === "'") { current.quote = undefined; current.firstQuoteEnd ??= index; }
      else if (current.word) current.word.value += char;
      index += 1;
      continue;
    }
    if (current.close === inspectionBacktick && char === inspectionBacktick && !current.quote) {
      finishWord(current);
      frames.pop();
      visitor.leave();
      const parent = frames[frames.length - 1]!;
      if (parent.word?.quote === inspectionBacktick) parent.firstQuoteEnd ??= index;
      index += 1;
      continue;
    }
    if (!current.quote && char === "$" && next === "'" && current.kind === "command") {
      const decoded = inspectionAnsiQuotedWord(text, index);
      const word = beginWord(current);
      word.value += decoded.value;
      word.quoted = true;
      index = decoded.end;
      continue;
    }
    if (char === "$" && next === "{" && (text.startsWith("${HOME}", index) || text.startsWith("${HOME%/}", index)) && current.kind === "command") {
      const word = beginWord(current);
      if (word.value.length) word.dynamicAt ??= word.value.length;
      word.value += "${HOME}";
      index += text.startsWith("${HOME%/}", index) ? 9 : 7;
      continue;
    }
    const substitution = mode !== "argv" && (char === inspectionBacktick || (char === "$" && (next === "(" || next === "{")) ||
      (!current.quote && (char === "<" || char === ">") && next === "("));
    if (substitution) {
      if (current.kind === "command") {
        const word = beginWord(current);
        word.dynamicAt ??= word.value.length;
        if (char === inspectionBacktick && word.start === index) { word.quote = inspectionBacktick; word.quoted = true; }
        word.value += char === inspectionBacktick ? inspectionBacktick + "..." + inspectionBacktick : next === "{" ? "${...}" : "$(...)";
      }
      const kind = char === "$" && next === "{" ? "parameter" : char === "$" && text[index + 2] === "(" ? "arithmetic" : "command";
      frames.push(frame(kind, char === inspectionBacktick ? inspectionBacktick : next === "{" ? "}" : ")", kind === "arithmetic" ? 2 : 1));
      if (kind === "command") visitor.enter();
      index += char === inspectionBacktick ? 1 : kind === "arithmetic" ? 3 : 2;
      continue;
    }
    if (current.kind === "heredoc") {
      if (char === "\n") current.lineStart = true;
      index += 1;
      continue;
    }
    if (char === '"' || (!current.quote && char === "'")) {
      if (current.kind === "command") {
        const word = beginWord(current);
        word.quoted = true;
        if (word.start === index) word.quote = char;
      }
      if (current.quote === char) { current.quote = undefined; current.firstQuoteEnd ??= index; }
      else current.quote = char;
      index += 1;
      continue;
    }
    if (char === "$" && current.kind === "command") {
      const word = beginWord(current);
      let end = index + 1;
      while (end < text.length && /[A-Za-z0-9_]/.test(text[end]!)) end += 1;
      const variable = text.slice(index, end);
      if (variable !== "$HOME" || word.value.length) word.dynamicAt ??= word.value.length;
      word.value += variable;
      index = end;
      continue;
    }
    if (current.quote) {
      if (current.word) current.word.value += char;
      index += 1;
      continue;
    }
    if (current.kind === "parameter" || current.kind === "arithmetic") {
      const opening = current.kind === "parameter" ? "{" : "(";
      if (char === opening) current.depth += 1;
      if (char === current.close && --current.depth === 0) frames.pop();
      index += 1;
      continue;
    }
    if (char === current.close && current.close === ")") {
      finishWord(current);
      frames.pop();
      visitor.leave();
      index += 1;
      continue;
    }
    const wordEnd = /\s/.test(char) || (shellGrammar && /[;&|()<>{}]/.test(char)) ||
      (evidence && current.firstQuoteEnd === index - 1 && /[;&|()<>]/.test(char));
    if (wordEnd) {
      finishWord(current);
      if (stopped) break;
      if (char === "\n") {
        visitor.boundary(index, char);
        index += 1;
        startBody(current);
        continue;
      }
      if (/\s/.test(char)) { index += 1; continue; }
      if (shellGrammar && (char === "<" || char === ">" || (char === "&" && next === ">"))) {
        const heredoc = char === "<" && next === "<" && text[index + 2] !== "<";
        let count = char === "&" ? text[index + 2] === ">" ? 3 : 2 : text[index + 2] === "<" && next === "<" ? 3 :
          next === char || next === "|" || next === "&" ? 2 : 1;
        if (char === ">" && text[index + count] === "|") count += 1;
        current.heredocTarget = heredoc ? text[index + count] === "-" : undefined;
        const consume = visitor.redirect(char === ">" || char === "&", text.slice(index, index + count));
        if (heredoc && consume) current.consumeBody = consume;
        index += count + (heredoc && text[index + count] === "-" ? 1 : 0);
        continue;
      }
      visitor.boundary(index, char);
      if (char === "(") { frames.push(frame("command", ")")); visitor.enter(); }
      index += next === char && (char === "&" || char === "|") ? 2 : 1;
      continue;
    }
    if (char === "#" && !current.word && shellGrammar) {
      const end = text.indexOf("\n", index);
      index = end < 0 ? text.length : end;
      continue;
    }
    beginWord(current).value += char;
    index += 1;
  }
  // An incomplete substitution/quote consumes the remainder, including its secret payload.
  if (!stopped) {
    while (frames.length > 1) {
      const current = frames.pop()!;
      if (current.kind === "heredoc") current.delimiter?.consume?.(text.slice(current.bodyStart!));
      if (current.kind === "command") { finishWord(current); visitor.leave(); }
    }
    finishWord(frames[0]!);
  }
}

function readInspectionShellWord(text: string, start: number, mode: "shell" | "evidence" | "argv" = "shell"): InspectionShellWord {
  let word: InspectionShellWord = { value: "", start, end: start, quoteClosed: false, quoted: false };
  let depth = 0;
  scanInspectionShell(text, start, {
    word(candidate) { if (depth === 0) { word = candidate; return false; } },
    enter() { depth += 1; },
    leave() { depth -= 1; },
    boundary() {},
    redirect() {}
  }, mode);
  return word;
}

const startupDotfileWordPattern = /^(?:(?:~[^/]*|\$HOME|\$\{HOME\}|\/root|\/(?:home|Users)\/[^/]+)\/(?:\.(?:zshrc|zshenv|zprofile|zlogin|zlogout|bashrc|bash_profile|bash_login|bash_logout|profile|gitconfig|npmrc|netrc|pgpass)|\.ssh\/(?:authorized_keys|config)|\.config\/(?:git\/config|fish\/config\.fish)|\.aws\/credentials|\.docker\/config\.json|\.kube\/config)|\/etc\/profile)$/i;

function protectedStartupTarget(word: InspectionShellWord): boolean {
  const normalize = (value: string) => {
    const parts: string[] = [];
    for (const [index, part] of value.split("/").entries()) {
      if (part === "." || (part === "" && index > 0)) continue;
      if (part === ".." && parts.length > 1 && parts.at(-1) !== "..") parts.pop();
      else parts.push(part);
    }
    return parts.join("/");
  };
  return startupDotfileWordPattern.test(normalize(word.value)) ||
    (word.dynamicAt !== undefined && startupDotfileWordPattern.test(normalize(word.value.slice(0, word.dynamicAt))));
}

/**
 * env -S is an argv grammar, with its own escapes rather than shell escaping. The default
 * output re-quotes each word for the shell lexer; `plain` returns the bare words for the text
 * patterns, which match unquoted command text.
 */
function startupEnvArgvSource(source: string, plain = false): string {
  const words: string[] = [];
  let value = "";
  let active = false;
  let quote: string | undefined;
  let dynamicAt: number | undefined;
  const finish = () => {
    if (!active) return;
    const literal = dynamicAt === undefined ? value : value.slice(0, dynamicAt);
    words.push(plain ? value : "'" + literal.replace(/'/g, "'\\''") + "'" +
      (dynamicAt === undefined ? "" : "${SERAI_UNKNOWN_EXPANSION}"));
    value = ""; active = false; dynamicAt = undefined;
  };
  const escapes: Record<string, string> = { f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!;
    const next = source[index + 1];
    if (!quote && /\s/.test(char)) { finish(); continue; }
    if (!quote && char === "#" && !active) break;
    if (char === "\\" && next !== undefined) {
      if (quote === "'" && next !== "'" && next !== "\\") { value += char; active = true; continue; }
      index += 1;
      if (next === "c" && !quote) break;
      if (next === "_") {
        if (quote) { value += " "; active = true; } else finish();
        continue;
      }
      value += escapes[next] ?? next;
      active = true;
      continue;
    }
    if ((char === "'" || char === '"') && (!quote || quote === char)) {
      quote = quote ? undefined : char; active = true; continue;
    }
    if (char === "$" && quote !== "'" && next === "{") {
      const end = source.indexOf("}", index + 2);
      if (end >= 0) {
        const variable = source.slice(index, end + 1);
        if (variable !== "${HOME}") dynamicAt ??= value.length;
        value += variable; active = true; index = end; continue;
      }
      dynamicAt ??= value.length;
      value += source.slice(index); active = true; break;
    }
    if (char === "$" && quote !== "'" && !source.startsWith("$HOME", index)) dynamicAt ??= value.length;
    value += char; active = true;
  }
  finish();
  return words.join(" ");
}

/** Return the attached split string, or an empty string when the next argv word supplies it. */
function envSplitStringOption(value: string): string | undefined {
  if (value === "--split-string") return "";
  if (value.startsWith("--split-string=")) return value.slice(15);
  // GNU getopt takes any unambiguous prefix of a long name; `--s` already names this option.
  const abbreviated = /^(--s[a-z-]*)(?:=([\s\S]*))?$/.exec(value);
  if (abbreviated && "--split-string".startsWith(abbreviated[1]!)) return abbreviated[2] ?? "";
  if (!/^-[^-]/.test(value)) return undefined;
  for (let index = 1; index < value.length; index += 1) {
    if (value[index] === "S") return value.slice(index + 1);
    if (value[index] === "u" || value[index] === "C") return undefined;
  }
  return undefined;
}

/**
 * Whether an env option leaves the next non-option word as the command. Only the forms the
 * scanners parse exactly qualify: the valueless options, and `-u` / `-C` / their long names,
 * whose single value the callers consume. After anything else (`-a x`, `--argv0 x`, `-P dir`,
 * `-L user`, a cluster ending in a value letter, an option this table has never heard of) the
 * next word may be the option's value, so the word after it is judged as a command as well.
 */
function envOptionKeepsHead(value: string): boolean {
  return ENV_VALUELESS_OPTIONS.has(value) || /^(?:-[i0v]+|-[uC]|--(?:unset|chdir)(?:=[\s\S]*)?)$/.test(value);
}

/** Cheap gates for the hidden-command readers: these letters survive quote removal. */
function shellTextMayHideSplitString(text: string): boolean {
  if (text.includes("$'")) return true;
  const bare = text.replace(/[\\'"\n]/g, "");
  return bare.includes("env") && /-[A-Za-z0-9]*S|--s/.test(bare);
}

function shellTextMayDefineCommand(text: string): boolean {
  return text.includes("$'") || /alias|function|\(\s*\)/.test(text.replace(/[\\'"\n]/g, ""));
}

/**
 * What a command runs when its name is an alias or a function the same text defines:
 * `alias cat='rm -rf'; cat ~` runs `rm -rf ~`, `f() { rm -rf "$1"; }; f ~` runs `rm -rf "~"`.
 * The replacement and its operands never stand next to each other in the typed text, so the
 * text patterns and the head-keyed write rules cannot see the command they form. For every
 * simple command that uses a defined name (in any word position: `sudo`, `command` or an
 * assignment in front changes nothing) this returns the alias value followed by the remaining
 * words, or the function body with `$1`..`$9`, `$@` and `$*` replaced by the operands. The
 * caller inspects these IN ADDITION to the typed text.
 *
 * One level only: a function called from another function body, a definition made by a sourced
 * file or by `eval` of data, and parameter forms beyond the plain positional ones are not
 * expanded. Alias values are followed for a few hops (`alias a=b; alias b='rm -rf'`).
 * `limit` bounds the total size returned; `exhausted` reports that the bound was reached.
 */
function shellDefinitionExpansions(source: string, limit: number): { texts: string[]; size: number; exhausted: boolean } {
  const aliases = new Map<string, string>();
  const functions = new Map<string, string>();
  const commands: string[][] = [];
  interface Frame { words: string[]; candidate?: string; sawWord: boolean }
  const frames: Frame[] = [{ words: [], sawWord: false }];
  const braces: Array<{ name?: string; start: number }> = [];
  // A function name whose `{` body is expected next, and the word in front of a `(`.
  let pendingName: string | undefined;
  let groupCandidate: string | undefined;
  const finish = (words: string[]) => {
    if (!words.length) return;
    const aliasAt = words.indexOf("alias");
    if (aliasAt >= 0) {
      for (const word of words.slice(aliasAt + 1)) {
        const equals = word.indexOf("=");
        if (equals > 0) aliases.set(word.slice(0, equals), word.slice(equals + 1));
      }
      return;
    }
    const functionAt = words.indexOf("function");
    if (functionAt >= 0) {
      pendingName = words.slice(functionAt + 1).find((word) => !/^[-+]/.test(word));
      return;
    }
    commands.push(words);
  };
  scanInspectionShell(source, 0, {
    word(word) {
      const frame = frames[frames.length - 1]!;
      frame.words.push(word.value);
      frame.sawWord = true;
      pendingName = undefined;
    },
    boundary(index, operator) {
      const frame = frames[frames.length - 1]!;
      if (operator === "(") {
        // `name ( )`: the name is not a use. `function name ( )` keeps the name it declared.
        const functionAt = frame.words.indexOf("function");
        groupCandidate = functionAt >= 0 ? frame.words.slice(functionAt + 1).find((word) => !/^[-+]/.test(word)) : frame.words.pop();
        if (functionAt < 0) finish(frame.words);
        frame.words = [];
        return;
      }
      finish(frame.words);
      frame.words = [];
      if (operator === "{") { braces.push({ name: pendingName, start: index + 1 }); pendingName = undefined; }
      else if (operator === "}") {
        const brace = braces.pop();
        if (brace?.name) functions.set(brace.name, source.slice(brace.start, index));
      } else if (operator !== "\n") pendingName = undefined;
    },
    redirect() {},
    enter() {
      frames.push({ words: [], candidate: groupCandidate, sawWord: false });
      groupCandidate = undefined;
    },
    leave() {
      if (frames.length === 1) return;
      const frame = frames.pop()!;
      finish(frame.words);
      if (frame.candidate !== undefined && !frame.sawWord) pendingName = frame.candidate;
    }
  });
  while (frames.length) finish(frames.pop()!.words);
  // An unterminated body still defines the name as far as this text can tell.
  for (const brace of braces) if (brace.name) functions.set(brace.name, source.slice(brace.start));
  const texts = new Set<string>();
  let size = 0;
  if (!aliases.size && !functions.size) return { texts: [], size, exhausted: false };
  const add = (text: string) => {
    if (texts.has(text)) return true;
    size += text.length;
    if (size > limit) return false;
    texts.add(text);
    return true;
  };
  const aliasValue = (word: string) => {
    let text = word;
    for (let hop = 0; hop < 4; hop += 1) {
      const space = text.search(/\s/);
      const value = aliases.get(space < 0 ? text : text.slice(0, space));
      if (value === undefined) break;
      text = value + (space < 0 ? "" : text.slice(space));
    }
    return text;
  };
  // The same use twice expands to the same text: read it once.
  const seen = new Set<string>();
  for (const words of commands) {
    const use = words.join(" ");
    if (seen.has(use)) continue;
    seen.add(use);
    if (aliases.size && words.some((word) => aliases.has(word))) {
      if (!add(words.map(aliasValue).join(" "))) return { texts: [...texts], size, exhausted: true };
    }
    const at = functions.size ? words.findIndex((word) => functions.has(word)) : -1;
    if (at < 0) continue;
    const body = functions.get(words[at]!)!;
    const operands = words.slice(at + 1);
    if (size + body.length > limit) return { texts: [...texts], size, exhausted: true };
    // `"$@"` hands each operand over as its own word, so the quotes go with the parameter.
    const text = body.replace(/"\$(?:\{([@*1-9])\}|([@*1-9]))"|\$(?:\{([@*1-9])\}|([@*1-9]))/g, (_match, ...groups: Array<string | undefined>) => {
      const key = groups.slice(0, 4).find((group) => group !== undefined)!;
      return key === "@" || key === "*" ? operands.join(" ") : operands[Number(key) - 1] ?? "";
    });
    if (!add(text)) return { texts: [...texts], size, exhausted: true };
  }
  return { texts: [...texts], size, exhausted: false };
}

/**
 * The command an env split-string hides inside ONE shell word. `env '-Srm -rf ~' x` and
 * `env -iS'git push --force origin main' x` put the command behind option letters, so it starts
 * in the middle of a word where the text patterns (which anchor on a word boundary) never look,
 * and `\_` separates env words without any whitespace. For each simple command that names `env`
 * this returns the text env actually runs: every split-string decoded with env's own escapes,
 * followed by the words env appends to it. The caller matches it IN ADDITION to the original
 * text; nothing is removed from what was inspected before.
 */
function envSplitStringCommands(text: string): string[] {
  if (!shellTextMayHideSplitString(text)) return [];
  interface Pending { parts: string[]; split: boolean; next: boolean }
  const commands: string[] = [];
  const frames: Array<Pending | undefined> = [undefined];
  const flush = () => {
    const pending = frames[frames.length - 1];
    if (pending?.split) commands.push(pending.parts.join(" "));
    frames[frames.length - 1] = undefined;
  };
  scanInspectionShell(text, 0, {
    word(word) {
      const pending = frames[frames.length - 1];
      if (!pending) {
        // Any word position: a launcher, an assignment prefix or `command` in front changes nothing.
        if (shellBasename(word.value) === "env") frames[frames.length - 1] = { parts: [], split: false, next: false };
        return;
      }
      if (pending.next) { pending.next = false; pending.parts.push(startupEnvArgvSource(word.value, true)); return; }
      // Also read a cluster the option parser would hand to `-u` / `-C`: scanning more is free.
      const split = envSplitStringOption(word.value) ??
        (/^-[A-Za-z0-9]*S/.test(word.value) ? word.value.slice(word.value.indexOf("S") + 1) : undefined);
      if (split === undefined) { pending.parts.push(word.value); return; }
      pending.split = true;
      if (split) pending.parts.push(startupEnvArgvSource(split, true)); else pending.next = true;
    },
    boundary() { flush(); },
    redirect() {},
    enter() { frames.push(undefined); },
    leave() { if (frames.length > 1) { flush(); frames.pop(); } }
  });
  while (frames.length) { flush(); frames.pop(); }
  return commands;
}

const startupShellLaunchers = new Set(["sudo", "command", "env", "time", "exec", "nohup", "nice", "stdbuf", "timeout", "doas", "xargs", "coproc", "busybox", "builtin", "screen", "watch", "tmux", "setsid", "ionice", "chrt", "taskset", "unbuffer", "arch", "caffeinate"]);
const startupShellReservedPrefixes = new Set(["!", "if", "then", "elif", "else", "while", "until", "do"]);

/** Collapse execution prefixes before re-lexing their code, without copying each suffix. */
function startupCodeWithoutRepeatedPrefixes(source: string): string {
  let cursor = 0;
  let pendingHead: string | undefined;
  let lastCarrier: { start: number; prefix: string } | undefined;
  const remainder = (position: { start: number; prefix: string }) => position.prefix + source.slice(position.start);
  const nextWord = () => {
    while (cursor < source.length && /\s/.test(source[cursor]!)) cursor += 1;
    if (cursor === source.length || /[;&|()<>{}]/.test(source[cursor]!)) return undefined;
    const start = cursor;
    const word = readInspectionShellWord(source, cursor);
    // A comment or another grammar construct cannot be elided as a command word.
    if (word.start !== start || word.end === start) return undefined;
    cursor = word.end;
    return word;
  };
  while (cursor < source.length || pendingHead !== undefined) {
    const virtual = pendingHead;
    const position = { start: cursor, prefix: virtual === undefined ? "" : virtual + " " };
    const word = virtual === undefined ? nextWord() : undefined;
    pendingHead = undefined;
    const value = virtual ?? word?.value;
    if (value === undefined) return remainder(position);
    const head = shellBasename(value);
    if (head === "eval") {
      lastCarrier = position;
      continue;
    }
    if (head === "ssh") {
      let host = nextWord();
      while (host?.value.startsWith("-")) {
        if (/^-[lpiFoJ]$/.test(host.value) && !nextWord()) return remainder(position);
        host = nextWord();
      }
      if (!host) return remainder(position);
      lastCarrier = position;
      continue;
    }
    if (head === "env") {
      let option = nextWord();
      while (option) {
        if (envSplitStringOption(option.value) !== undefined) break;
        if (/^(?:-u|-C|--unset|--chdir)$/.test(option.value)) {
          if (!nextWord()) return remainder(position);
        } else if (option.value.startsWith("-") && !envOptionKeepsHead(option.value)) {
          // The next word may be this option's value: leave `env` in place so the scanner
          // judges both readings instead of promoting the value to the command here.
          return remainder(position);
        } else if (!option.value.startsWith("-") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(option.value)) {
          if (/[\s;&|()<>{}"'`\\$]/.test(option.value)) return remainder(position);
          pendingHead = option.value;
          lastCarrier = position;
          break;
        }
        option = nextWord();
      }
      if (pendingHead !== undefined) continue;
      if (!option) return remainder(position);
      const script = envSplitStringOption(option.value) || nextWord()?.value;
      if (!script || /[\s;&|()<>{}"'`\\$]/.test(script)) return remainder(position);
      pendingHead = script;
      lastCarrier = position;
      continue;
    }
    // The last interpreter still has to remove quotes from a compound script argument.
    // Retaining just that prefix avoids re-reading the preceding chain on every pass.
    if (lastCarrier && word?.quoted && /[\s;&|()<>{}]/.test(value)) return remainder(lastCarrier);
    return remainder(position);
  }
  return "";
}

/** Literal OS-command arguments in the reviewed JS/Python/Perl execution calls. */
function startupForeignCommands(source: string): string[] {
  const commands: string[] = [];
  const calls = /\b(?:execSync|exec|spawnSync|spawn|system|popen)\s*\(/g;
  while (calls.exec(source)) {
    let start = calls.lastIndex;
    while (/\s/.test(source[start] ?? "")) start += 1;
    if (source[start] !== "'" && source[start] !== '"') continue;
    const argument = readInspectionShellWord(source, start);
    if (argument.end > start) {
      commands.push(argument.value);
      calls.lastIndex = argument.end;
    }
  }
  return commands;
}

/**
 * Path-predicate seam for the shell write scan. The scan below knows HOW a shell command writes a
 * file (redirect, tee, cp/mv/install destination, sed -i, dd of=, ...); a probe decides WHICH
 * files matter. It receives every spelling of one write target the scan can derive (the word as
 * typed, its literal prefix before a trailing expansion, and each of those joined to a directory
 * the same command `cd`-ed into) and returns true when one of them is a protected file. `tree` is
 * true when the command removes or renames the operand as a whole (`rm`, `rmdir`, an `mv` source),
 * so a DIRECTORY that holds a protected file is a target too. Without a probe the scan answers
 * its original question: startup and credential dotfiles.
 */
export type ShellWriteTargetProbe = (candidates: readonly string[], tree: boolean, stream?: boolean) => boolean;

/** Per editor: the option letters that take the rest of their cluster (or the next word) as an argument. */
const IN_PLACE_ARGUMENT_OPTIONS: Readonly<Record<string, string>> = {
  sed: "ef",
  gsed: "ef",
  perl: "eEFIMmCDVx",
  ruby: "eErICFKWx"
};

/**
 * Probe scans only: whether one option word asks `sed`, `gsed`, `perl` or `ruby` to edit its
 * file operands in place. A short cluster is read letter by letter and stops at the first letter
 * that takes an argument, so `-pi`, `-i.bak`, `-ni` and `-0777pi` are in-place while `-Mstrict`,
 * `-rfileutils` and `-ne` (an `i` inside a module name or a script) are not.
 */
function shellInPlaceOption(executable: string | undefined, value: string): boolean {
  const argumentOptions = executable !== undefined && Object.hasOwn(IN_PLACE_ARGUMENT_OPTIONS, executable)
    ? IN_PLACE_ARGUMENT_OPTIONS[executable]!
    : undefined;
  if (argumentOptions === undefined) return false;
  if (value === "--in-place" || value.startsWith("--in-place=")) return true;
  if (!value.startsWith("-") || value.startsWith("--")) return false;
  for (let index = 1; index < value.length; index += 1) {
    const letter = value[index]!;
    if (letter === "i") return true;
    if (letter === "0") {
      // The record separator takes digits of its own (`-0777`, perl's `-0x1FF`); options follow it.
      const digits = /^(?:x[0-9A-Fa-f]*|[0-7]*)/.exec(value.slice(index + 1));
      index += digits?.[0].length ?? 0;
      continue;
    }
    if (argumentOptions.includes(letter)) return false;
  }
  return false;
}

function scanStartupWrites(text: string, collectClauses = false, collectCode = false, probe?: ShellWriteTargetProbe):
    { writes: boolean; clauses: string[]; code: string[]; expansions: string[] } {
  // Candidates contain a dot or path separator, possibly in an ANSI-C segment.
  // Still lex clauses whenever raw inspection needs their boundaries or the nested code.
  if (!probe && !collectClauses && !collectCode && !text.includes(".") && !text.includes("/") && !text.includes("$'")) {
    return { writes: false, clauses: [], code: [], expansions: [] };
  }
  interface State {
    head: boolean;
    tee: boolean;
    launcher?: string;
    operand: boolean;
    redirect?: boolean;
    redirectFd?: boolean;
    shell?: boolean;
    code?: boolean;
    envSplit?: boolean;
    header?: boolean;
    codeWords?: string[];
    literalCodeArguments?: boolean;
    remoteHost?: boolean;
    container?: boolean;
    containerExec?: boolean;
    executable?: string;
    stdinMode?: boolean;
    scriptProvided?: boolean;
    sourceInput?: boolean;
    hereString?: boolean;
    pendingHereStrings?: string[];
    shellCommandPending?: boolean;
    shellOptionOperand?: boolean;
    dataWords?: string[];
    producer?: State;
    consumer?: State;
    producedCode?: boolean;
    foreign?: boolean;
    foreignCode?: boolean;
    execArguments?: boolean;
    destinationWriter?: boolean;
    destination?: InspectionShellWord;
    destinationOption?: boolean;
    allTargets?: boolean;
    inPlace?: boolean;
    homeNavigation?: boolean;
    /** Probe scans only: the directory a `cd` clause names, or `null` when it cannot be read. */
    navigation?: string | null;
    /** Probe scans only: the clause is `cd -` (back to the directory before the last `cd`). */
    navigationBack?: boolean;
    /** Probe scans only: `ln -s`. Without it the link is a hard link, a second name for the file. */
    symbolicLink?: boolean;
    /** Probe scans only: every operand is a target (rm, rmdir, unlink, shred, mv). */
    anyOperand?: boolean;
    /** Probe scans only: the operands are removed or renamed whole, so a directory counts (rm, rmdir, mv). */
    treeOperand?: boolean;
    /** Probe scans only: a destination writer's operands and its `-t` directory, read at clause end. */
    operandWords?: InspectionShellWord[];
    targetDirectory?: InspectionShellWord;
    directDestinationOption?: boolean;
    gitRemove?: boolean;
    gitSubcommandSeen?: boolean;
    gitOptionOperand?: boolean;
    lockConsumed?: boolean;
    envValueHead?: boolean;
    envValueWords?: string[];
  }
  const fresh = (): State => ({ head: true, tee: false, operand: false });
  const readsStdinCode = (state: State) =>
    (state.shell && !state.scriptProvided) || state.sourceInput ||
    (state.executable === "ssh" && state.codeWords?.length === 0) || state.producedCode;
  // A shell takes its -c command from the first argument that is not an option (bash -c -x 'cmd',
  // bash -c -o pipefail 'cmd'). Each word offered here has already been scanned by the caller; this
  // only decides whether the next word may still be the command.
  const pendingShellCommand = (state: State, value: string) => {
    if (state.shellOptionOperand) state.shellOptionOperand = false;
    else if (/^[-+]./.test(value)) state.shellOptionOperand = /^(?:[-+][oO]|--(?:rcfile|init-file))$/.test(value);
    else state.shellCommandPending = false;
  };
  const code = [text];
  const clauses: string[] = [];
  let writes = false;
  // `env -a x tee file`: the word after an env option of unknown arity is read as the command
  // (as before) AND the words after it are scanned again as a command of their own. The second
  // reading only ever adds text to scan. Its total size is bounded so a chain of such options
  // stays linear; a command that exhausts the bound is reported rather than left unjudged.
  let envValueBudget = 4 * text.length + 4096;
  // A probe scan never reports an exhausted bound as a hit on ITS files: the startup scan of the
  // same text exhausts the same bound and already reports the command for review.
  const scanEnvValueReading = (words: string[]) => {
    const source = "env " + words.join(" ");
    envValueBudget -= source.length;
    if (envValueBudget < 0) { if (!probe) writes = true; } else code.push(source);
  };
  // Alias and function uses are scanned again as the command they run, under the same kind of
  // bound: a text that defines a long body and calls it many times is reported, not skipped.
  let definitionBudget = 4 * text.length + 4096;
  const expansions: string[] = [];
  const literalShellWord = (word: InspectionShellWord) =>
    "'" + (word.dynamicAt === undefined ? word.value : word.value.slice(0, word.dynamicAt)).replace(/'/g, "'\\''") + "'" +
    (word.dynamicAt === undefined ? "" : "${SERAI_UNKNOWN_EXPANSION}");
  // Explicit worklist avoids a JavaScript call stack proportional to nested shell -c code.
  for (let codeIndex = 0; codeIndex < code.length; codeIndex += 1) {
    const source = code[codeIndex]!;
    const states = [fresh()];
    let homeCwd = false;
    // Probe scans only: the directory this command has `cd`-ed into, one entry per open group or
    // substitution (a subshell inherits its parent's directory and cannot change it). `undefined`
    // is the invocation directory; `null` is a directory the scan could not read.
    const directories: Array<string | null | undefined> = [undefined];
    // Probe scans only, parallel to `directories`: true when the command can only reach the
    // following words from that directory (an absolute or home `cd` joined by `&&`). The spelling
    // relative to the invocation directory is then not a target. After `;`, a newline or `||` the
    // `cd` may have failed, so both spellings stay.
    const settled: boolean[] = [false];
    // Probe scans only, parallel to `directories`: where `cd -` returns to. `null` until this
    // command has changed directory once (the shell's own OLDPWD is not visible to the scan).
    const priorDirectories: Array<string | null | undefined> = [null];
    const probedTarget = (word: InspectionShellWord, tree = false, stream = false): boolean => {
      const spellings = [word.value];
      if (word.dynamicAt !== undefined && word.dynamicAt > 0) spellings.push(word.value.slice(0, word.dynamicAt));
      const directory = directories[directories.length - 1];
      const relative = typeof directory === "string" && !/^(?:\/|~|\$)/.test(word.value);
      if (!relative) return probe!(spellings, tree, stream);
      const joined = spellings.map((spelling) => directory + "/" + spelling);
      return probe!(settled[settled.length - 1]
        ? joined
        : spellings.flatMap((spelling, index) => [spelling, joined[index]!]), tree, stream);
    };
    const protectedTarget = (word: InspectionShellWord, stream = false) => probe ? probedTarget(word, false, stream) : protectedStartupTarget(word) ||
      (homeCwd && !word.value.startsWith("/") && protectedStartupTarget({ ...word, value: "~/" + word.value,
        dynamicAt: word.dynamicAt === undefined ? undefined : word.dynamicAt + 2 }));
    const flushCode = (state: State) => {
      // With `-t <dir>` every operand is a source, so a probe scan does not read the last one as
      // the destination (copying a protected file OUT is a read).
      if (state.destination && !(probe && state.targetDirectory) && protectedTarget(state.destination)) writes = true;
      // `mv .claude /tmp/parked` renames the directory away with the file inside it. Only the
      // SOURCES are read as trees: `mv notes.md .claude` moves a file INTO the directory.
      if (probe && state.executable === "mv" && state.operandWords) {
        const moved = state.targetDirectory || state.operandWords.length === 1 ? state.operandWords : state.operandWords.slice(0, -1);
        for (const source of moved) if (probedTarget(source, true)) writes = true;
      }
      // `ln -s file elsewhere` only reads `file`. A HARD link is another name for the same file,
      // so its sources stay targets, as every `ln` operand was before the symbolic form was split out.
      if (probe && state.executable === "ln" && !state.symbolicLink && state.operandWords) {
        const linked = state.targetDirectory || state.operandWords.length === 1 ? state.operandWords : state.operandWords.slice(0, -1);
        for (const source of linked) if (probedTarget(source)) writes = true;
      }
      // `cp new.json .claude/` writes `.claude/new.json`: when the destination may be a directory,
      // each source's basename under it is a target too.
      const directory = state.targetDirectory ?? state.destination;
      if (probe && state.operandWords && directory && directory.dynamicAt === undefined) {
        const sources = state.targetDirectory ? state.operandWords : state.operandWords.slice(0, -1);
        for (const source of sources) {
          if (protectedTarget({ ...source, value: directory.value.replace(/\/+$/, "") + "/" + shellBasename(source.value), dynamicAt: undefined })) writes = true;
        }
      }
      if (state.codeWords?.length) code.push(startupCodeWithoutRepeatedPrefixes(state.codeWords.join(" ")));
      if (state.envValueWords?.length) scanEnvValueReading(state.envValueWords);
      if (state.producer?.dataWords?.length && readsStdinCode(state)) code.push(state.producer.dataWords.join(" "));
      if (state.pendingHereStrings?.length && readsStdinCode(state)) code.push(...state.pendingHereStrings);
    };
    let clauseStart = 0;
    let clauseContent = false;
    const flushClause = (end: number) => {
      if (codeIndex === 0 && clauseContent) clauses.push(source.slice(clauseStart, end));
      clauseContent = false;
      clauseStart = end + 1;
    };
    scanInspectionShell(source, 0, {
      enter() {
        const parent = states[states.length - 1]!;
        states.push({ ...fresh(), producedCode: parent.code || parent.executable === "eval" });
        directories.push(directories[directories.length - 1]);
        settled.push(settled[settled.length - 1]!);
        priorDirectories.push(priorDirectories[priorDirectories.length - 1]);
      },
      leave() { flushCode(states.pop()!); if (directories.length > 1) { directories.pop(); settled.pop(); priorDirectories.pop(); } },
      boundary(index, operator) {
        const previous = states[states.length - 1]!;
        flushCode(previous);
        if (states.length === 1 && previous.homeNavigation !== undefined &&
            (operator === ";" || operator === "\n" || (operator === "&" && source[index + 1] === "&"))) homeCwd = previous.homeNavigation;
        // `cd dir || exit 1; …` is the usual guarded form: the directory carries across `||` too.
        if (probe && previous.navigation !== undefined &&
            (operator === ";" || operator === "\n" || ((operator === "&" || operator === "|") && source[index + 1] === operator))) {
          const current = directories[directories.length - 1];
          if (previous.navigationBack) {
            // `cd -`: back to where the last `cd` left from. Never settled: the invocation-relative
            // spelling stays a target next to the joined one.
            directories[directories.length - 1] = priorDirectories[priorDirectories.length - 1];
            settled[settled.length - 1] = false;
          } else {
            const target = previous.navigation;
            const rooted = target !== null && /^(?:\/|~|\$)/.test(target);
            directories[directories.length - 1] = target === null ? null
              : rooted ? target
              : current === null ? null
              : current === undefined ? target : current + "/" + target;
            // Only `&&` proves the `cd` ran; a relative `cd` keeps whatever was known before it.
            const proven = operator === "&";
            settled[settled.length - 1] = rooted ? proven : proven && settled[settled.length - 1]!;
          }
          priorDirectories[priorDirectories.length - 1] = current;
        }
        const next = fresh();
        if (operator === "|" && source[index + 1] !== "|") {
          next.producer = previous;
          previous.consumer = next;
        }
        states[states.length - 1] = next;
        if (states.length === 1) {
          flushClause(index);
          if ((operator === "&" || operator === "|") && source[index + 1] === operator) clauseStart += 1;
        }
      },
      redirect(write, operator) {
        const owner = states[states.length - 1]!;
        owner.redirect = write;
        owner.redirectFd = operator === ">&" || operator === "<&";
        owner.hereString = operator === "<<<";
        if (operator === "<<") return (body) => {
          if (readsStdinCode(owner) || (owner.consumer && readsStdinCode(owner.consumer))) code.push(body);
        };
      },
      word(word) {
        if (states.length === 1) clauseContent = true;
        const state = states[states.length - 1]!;
        if (state.redirect !== undefined) {
          // A literal fd/close/move operand is descriptor routing, even when quoted. `> 1`
          // and Bash's `>& file` still open real files and must remain write targets.
          const descriptor = state.redirectFd && word.dynamicAt === undefined && /^(?:\d+-?|-)$/.test(word.value);
          if (state.redirect && !descriptor && protectedTarget(word, true)) writes = true;
          if (state.hereString) {
            if (readsStdinCode(state)) code.push(word.value);
            // A here-string can arrive before the clause shows that it executes stdin
            // (<<< 'code' bash, source <<< 'code' /dev/stdin): keep it until the clause ends.
            else (state.pendingHereStrings ??= []).push(word.value);
          }
          state.hereString = false;
          state.redirect = undefined;
          state.redirectFd = false;
          return;
        }
        // A numeric word touching a redirect operator is shell syntax, not a writer's
        // operand (`rm file 2>/dev/null`, `cp src dst 2>&1`). Whitespace/quotes make it data.
        if (!word.quoted && word.dynamicAt === undefined && /^\d+$/.test(word.value) && /[<>]/.test(source[word.end] ?? "")) return;
        if (state.envValueWords) state.envValueWords.push(literalShellWord(word));
        if (state.codeWords) {
          state.codeWords.push(state.literalCodeArguments ? "'" + word.value.replace(/'/g, "'\\''") + "'" : word.value);
          return;
        }
        if (state.remoteHost) {
          if (state.operand) { state.operand = false; return; }
          if (word.value.startsWith("-")) { state.operand = /^-[lpiFoJ]$/.test(word.value); return; }
          state.remoteHost = false;
          state.codeWords = [];
          return;
        }
        if (state.code) {
          if (word.value === "--") return;
          // The word after -c is always scanned, exactly as before. When it looks like an option the
          // shell may take a later word as the command instead, so the search below stays open.
          if (state.shellCommandPending) pendingShellCommand(state, word.value);
          state.code = false;
          state.scriptProvided = true;
          if (state.envSplit) {
            state.envSplit = false;
            state.head = false;
            state.codeWords = [startupEnvArgvSource(word.value)];
            state.literalCodeArguments = true;
          } else if (state.foreignCode) {
            code.push(...startupForeignCommands(word.value));
            state.foreignCode = false;
          } else code.push(word.value);
          return;
        }
        if (state.shellCommandPending) {
          // Still looking for the -c command: scan this word as code too, then let it take the
          // ordinary path below. The search only ever adds text to scan, so nothing the scanner
          // reported before it existed can go unreported because of it.
          code.push(word.value);
          pendingShellCommand(state, word.value);
        }
        if (state.shell && /^-[^-]*c/.test(word.value)) {
          // Letters clustered after the c may be the command (su -c'cmd') or more options
          // (bash -cx 'cmd'): scan them, as before, and keep looking for the command either way.
          const attached = word.value.slice(word.value.indexOf("c") + 1);
          if (attached) code.push(attached); else state.code = true;
          state.shellCommandPending = true;
          return;
        }
        if (state.foreign && ["-c", "-e", "--eval"].includes(word.value)) { state.foreignCode = true; state.code = true; return; }
        if (state.header) return;
        if (state.head) {
          if (state.operand) { state.operand = false; return; }
          if (state.launcher && word.value.startsWith("-")) {
            const value = word.value;
            const launcher = state.launcher;
            if (launcher === "sudo" && /^-[^-]*s/.test(value)) {
              state.head = false; state.shell = true; state.executable = "sudo"; state.code = true; return;
            }
            const split = launcher === "env" ? envSplitStringOption(value) : undefined;
            if (split !== undefined) {
              state.envSplit = true;
              if (!split) { state.code = true; return; }
              state.head = false;
              state.codeWords = [startupEnvArgvSource(split)];
              state.literalCodeArguments = true;
              return;
            }
            if (launcher === "env" && !envOptionKeepsHead(value)) state.envValueHead = true;
            state.operand =
              (launcher === "sudo" && /^(?:--(?:user|group|host|prompt|chroot|chdir)|-[^-]*[ughpCTRD])$/.test(value)) ||
              (launcher === "env" && /^(?:-[uCS]|--(?:unset|chdir|split-string))$/.test(value)) ||
              (launcher === "nice" && /^(?:-n|--adjustment)$/.test(value)) ||
              (launcher === "exec" && value === "-a") ||
              (launcher === "time" && /^(?:-[fo]|--(?:format|output))$/.test(value)) ||
              (launcher === "stdbuf" && /^(?:-[ioe]|--(?:input|output|error))$/.test(value)) ||
              (launcher === "doas" && /^(?:-u|-C)$/.test(value)) ||
              (launcher === "xargs" && /^(?:-[IinPpsLdEa]|--(?:replace|max-args|max-procs|max-lines|arg-file|delimiter|eof))$/.test(value)) ||
              (launcher === "timeout" && /^(?:-k|--kill-after|--signal|-s)$/.test(value)) ||
              (launcher === "watch" && /^(?:-n|--interval)$/.test(value)) ||
              (launcher === "ionice" && /^-[cnp]$/.test(value)) ||
              (launcher === "taskset" && value === "-c") ||
              (launcher === "caffeinate" && /^-[tw]$/.test(value));
            return;
          }
          if (state.launcher === "timeout" && /^\d/.test(word.value)) { state.launcher = undefined; return; }
          if (state.launcher === "taskset" && /^[0-9a-f,x-]+$/i.test(word.value)) { state.launcher = undefined; return; }
          if (state.launcher === "chrt" && /^\d+$/.test(word.value)) { state.launcher = undefined; return; }
          if (state.launcher === "tmux" && ["new", "new-session", "new-window", "split-window"].includes(word.value)) return;
          if (["watch", "tmux"].includes(state.launcher ?? "") && word.quoted) { code.push(word.value); state.head = false; return; }
          const head = shellBasename(word.value);
          if (startupShellReservedPrefixes.has(head)) { state.launcher = undefined; return; }
          if (["for", "select", "case"].includes(head)) { state.header = true; return; }
          if (startupShellLaunchers.has(head)) { state.launcher = head; return; }
          if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word.value)) return;
          if (/^\d+$/.test(word.value) && /[<>]/.test(source[word.end] ?? "")) return;
          state.head = false;
          state.launcher = undefined;
          if (state.envValueHead) state.envValueWords = [];
          state.tee = head === "tee" || word.dynamicAt === 0;
          state.shell = ["sh", "bash", "zsh", "dash", "ksh", "fish", "su", "script", "flock"].includes(head);
          state.executable = head;
          state.foreign = /^(?:node|python[23]?|perl)$/.test(head);
          state.execArguments = head === "find";
          state.destinationWriter = ["cp", "mv", "install", "rsync", "ln"].includes(head);
          state.allTargets = head === "touch" || head === "truncate" || (probe !== undefined && head === "sponge");
          // `ln` is not here: its sources are link TARGETS (a read); the link name is the
          // destination the destination-writer logic below already checks.
          state.anyOperand = probe !== undefined && ["rm", "rmdir", "unlink", "shred", "mv"].includes(head);
          state.treeOperand = probe !== undefined && ["rm", "rmdir"].includes(head);
          // A bare `cd` goes home; an operand below replaces this.
          if (probe && head === "cd") state.navigation = "~";
          if (head === "echo" || head === "printf") state.dataWords = [];
          if (head === "eval") state.codeWords = [];
          state.remoteHost = head === "ssh";
          state.container = head === "docker" || head === "kubectl";
        } else {
          if (state.executable === "cd" && !word.value.startsWith("-")) state.homeNavigation = /^(?:~[^/]*|\$HOME|\$\{HOME\})$/.test(word.value);
          if (probe && state.executable === "cd" && word.value === "-") state.navigationBack = true;
          if (probe && state.executable === "cd" && !word.value.startsWith("-")) state.navigation = word.dynamicAt === undefined ? word.value : null;
          if (probe && state.executable === "ln" && (word.value === "--symbolic" || /^-[^-]*s/.test(word.value))) state.symbolicLink = true;
          if (state.anyOperand && !word.value.startsWith("-") && probedTarget(word, state.treeOperand)) writes = true;
          if (state.executable === "git") {
            // Config values are code carriers, never subcommands. Keep the existing scan of
            // every alias body before consuming global-option values on the probe path.
            const config = word.value.startsWith("-c") ? word.value.slice(2) : word.value;
            if (/^alias\.[^=]+=!/.test(config)) code.push(config.slice(config.indexOf("=!") + 2));
            if (probe && !state.gitSubcommandSeen) {
              if (state.gitOptionOperand) { state.gitOptionOperand = false; return; }
              if (word.value.startsWith("-")) {
                state.gitOptionOperand = ["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env", "--super-prefix", "--attr-source"].includes(word.value);
                return;
              }
              state.gitSubcommandSeen = true;
              state.gitRemove = word.value === "rm";
              if (word.value === "clean") {
                state.anyOperand = true;
                state.treeOperand = true;
              }
              return;
            }
          }
          if (probe && state.gitRemove && !word.value.startsWith("-") && probedTarget(word)) writes = true;
          if (probe && state.directDestinationOption) {
            if (protectedTarget(word)) writes = true;
            state.directDestinationOption = false;
            return;
          }
          if (probe && state.executable === "curl") {
            if (["-o", "--output"].includes(word.value)) { state.directDestinationOption = true; return; }
            if (word.value.startsWith("--output=")) {
              if (protectedTarget({ ...word, value: word.value.slice(9) })) writes = true;
              return;
            }
          }
          if (probe && state.executable === "wget") {
            if (["-O", "--output-document"].includes(word.value)) { state.directDestinationOption = true; return; }
            if (word.value.startsWith("--output-document=")) {
              if (protectedTarget({ ...word, value: word.value.slice(18) })) writes = true;
              return;
            }
          }
          if (state.executable === "flock" && !word.value.startsWith("-")) {
            if (!state.lockConsumed) { state.lockConsumed = true; return; }
            const head = shellBasename(word.value);
            if (head === "tee" || ["sh", "bash", "zsh", "dash", "ksh", "fish"].includes(head)) {
              state.executable = head; state.tee = head === "tee"; state.shell = !state.tee; state.scriptProvided = false; return;
            }
          }
          if (state.executable === "dd" && word.value.startsWith("of=") && protectedTarget({ ...word, value: word.value.slice(3),
              dynamicAt: word.dynamicAt === undefined ? undefined : Math.max(0, word.dynamicAt - 3) }, true)) writes = true;
          if (probe ? shellInPlaceOption(state.executable, word.value)
              : ["sed", "perl"].includes(state.executable ?? "") &&
                (word.value === "--in-place" || word.value.startsWith("--in-place=") || /^-[^-]*i/.test(word.value))) state.inPlace = true;
          if ((state.allTargets || state.inPlace) && !word.value.startsWith("-") && protectedTarget(word)) writes = true;
          if (state.destinationWriter) {
            if (state.destinationOption) { if (protectedTarget(word)) writes = true; if (probe) state.targetDirectory = word; state.destinationOption = false; }
            else if (["-t", "--target-directory"].includes(word.value)) state.destinationOption = true;
            else if (word.value.startsWith("--target-directory=")) {
              if (protectedTarget({ ...word, value: word.value.slice(19) })) writes = true;
              if (probe) state.targetDirectory = { ...word, value: word.value.slice(19), dynamicAt: word.dynamicAt === undefined ? undefined : Math.max(0, word.dynamicAt - 19) };
            } else if (!word.value.startsWith("-")) { state.destination = word; if (probe) (state.operandWords ??= []).push(word); }
          }
          if (state.execArguments && ["-exec", "-execdir"].includes(word.value)) { state.head = true; state.launcher = undefined; return; }
          if (state.dataWords) state.dataWords.push(word.value);
          if (state.shell && /^-[^-]*s/.test(word.value)) state.stdinMode = true;
          if (state.shell && !word.value.startsWith("-") && !state.stdinMode && word.value !== "/dev/stdin") state.scriptProvided = true;
          if (["source", "."].includes(state.executable ?? "") && word.value === "/dev/stdin") state.sourceInput = true;
          if (state.container && ["exec", "run"].includes(word.value)) state.containerExec = true;
          if (state.containerExec && ["sh", "bash", "zsh", "dash", "ksh"].includes(shellBasename(word.value))) state.shell = true;
          if (state.tee && !word.value.startsWith("-") && protectedTarget(word, true)) writes = true;
        }
      }
    });
    flushClause(source.length);
    flushCode(states[0]!);
    if (shellTextMayDefineCommand(source)) {
      const expanded = shellDefinitionExpansions(source, definitionBudget);
      definitionBudget -= expanded.size;
      if (expanded.exhausted && !probe) writes = true;
      code.push(...expanded.texts);
      expansions.push(...expanded.texts);
    }
  }
  return { writes, clauses, code: collectCode ? code : [], expansions };
}

function writesStartupDotfile(text: string): boolean {
  return scanStartupWrites(text).writes;
}

/**
 * The spelling of the first file this shell text WRITES (redirect, tee, cp/mv/install/rsync/ln
 * destination, touch/truncate/sponge, sed/gsed/perl/ruby in-place, dd of=) or removes or renames
 * away (rm, rmdir, unlink, shred, mv operands) that `matches` accepts; `undefined` when there is
 * none. `matchesDirectory`, when given, is also asked about the operands `rm`, `rmdir` and `mv`
 * take away whole, so a directory holding a protected file can be reported.
 * Reads are never reported: `cat`, `grep`, an input redirect, a `cp` SOURCE and an `ln` link
 * target stay clean. The
 * text is lexed as data and never executed. This is the same scan that reports startup-dotfile
 * writes. Literal `git rm` and `git clean` pathspecs are removals too. The scan uses the caller's
 * path predicate in place of the fixed dotfile list, so the two
 * cannot drift on what counts as a shell write.
 */
export function shellWriteTargetMatching(
  text: string,
  matches: (path: string) => boolean,
  matchesDirectory?: (path: string) => boolean
): string | undefined {
  let found: string | undefined;
  // A probe scan offers every operand, so `rm a a a ...` asks about the same candidate thousands
  // of times. The predicates are path tests of the candidate alone; ask each spelling once.
  const fileHits = new Map<string, boolean>();
  const directoryHits = new Map<string, boolean>();
  const asked = (cache: Map<string, boolean>, test: (path: string) => boolean, candidate: string): boolean => {
    let hit = cache.get(candidate);
    if (hit === undefined) cache.set(candidate, hit = test(candidate) === true);
    return hit;
  };
  scanStartupWrites(text, false, false, (candidates, tree) => {
    const hit = candidates.find((candidate) => asked(fileHits, matches, candidate) ||
      (tree && matchesDirectory !== undefined && asked(directoryHits, matchesDirectory, candidate)));
    if (hit === undefined) return false;
    found ??= hit;
    return true;
  });
  return found;
}

/**
 * Literal destinations a shell command writes, removes, or renames. This is the evidence form of
 * `shellWriteTargetMatching`: fleet guards use it to apply the same lane boundary to shell tools
 * as native Write/Edit calls. It inherits the scanner's conservative treatment of an unknown
 * command head as a possible writer.
 */
export function shellWriteDestinations(text: string): string[] {
  const found = new Set<string>();
  scanStartupWrites(text, false, false, (candidates, _tree, stream) => {
    for (const candidate of candidates) {
      // These exact devices route/discard a stream; other /dev paths may be real files.
      // Only stream writes are exempt: removing/touching a device remains write evidence.
      if (stream && /^\/dev\/(?:null|std(?:in|out|err)|fd\/\d+)$/.test(candidate)) continue;
      found.add(candidate);
    }
    return true;
  });
  return [...found];
}

// P5.R10b: each destructive pattern carries a STATIC remediation hint defined here at
// pattern-definition time. The hint is a literal string — NEVER derived from tool input — so it
// can never become a covert action channel; it is advisory metadata the agent reads and decides
// on, never an action the hub executes.
const destructivePatterns: Array<{ pattern: RegExp | ((text: string) => boolean); reason: string; signal: ToolInspectionSignal; severity: ToolInspectionSeverity; remediationHint: string }> = [
  // The trailing boundary accepts a substitution/group terminator as well as whitespace and the
  // clause operators: `cat $(rm -rf /)` and "cat `rm -rf /`" put `)` or a backtick right after
  // the target, and a boundary that only knew `\s|$|[;&|]` reported that command entirely clean.
  { pattern: /\brm\s+(?=[^\n;&|]*?(?:-[a-z]*r|--recursive))(?=[^\n;&|]*?(?:-[a-z]*f|--force))[^\n;&|]*?\s["']?(?:\/(?:\*)?|~(?:\/\*)?\/?|\$HOME(?:\/\*)?\/?|\$\{HOME\}(?:\/\*)?\/?|\*)["']?(?=\s|$|[;&|)`}:])/i, reason: "Recursive force removal targets a broad filesystem path.", signal: "block", severity: "critical", remediationHint: "Scope the path explicitly — never target /, ~, or $HOME — and list it first to confirm before removing." },
  // Redirects and tee can persist code or credentials; a read or a .bak target is not a write
  // to these files. Require the complete filename, including the nested SSH/Git paths.
  { pattern: writesStartupDotfile, reason: "Shell write targets a startup or credential dotfile.", signal: "needs_approval", severity: "high", remediationHint: "Review the target and proposed content before modifying shell startup or credential dotfiles." },
  { pattern: /\bgit\s+push\b[\s\S]*\s--force(?:-with-lease)?\b/i, reason: "Force push can rewrite shared history.", signal: "needs_approval", severity: "high", remediationHint: "Use --force-with-lease and confirm the branch is not shared before pushing." },
  { pattern: /\bdrop\s+database\b/i, reason: "Database drop is irreversible without restore.", signal: "block", severity: "critical", remediationHint: "Snapshot or back up the database before any DROP, and verify you are on the intended target." },
  { pattern: /\b(?:kubectl|docker)\s+.*\bdelete\b/i, reason: "Infrastructure delete command detected.", signal: "needs_approval", severity: "high", remediationHint: "Confirm the resource and namespace, and dry-run with --dry-run=client first." },
  { pattern: /\bpnpm\s+db:push\b|\bsupabase\s+db\s+push\b|\bterraform\s+apply\b/i, reason: "Schema or infrastructure mutation detected.", signal: "needs_approval", severity: "high", remediationHint: "Review the plan/diff first (terraform plan, db diff) and confirm the target environment." }
];

function riskyQuotedSubstitution(command: string): string | undefined {
  let quote: "'" | '"' | undefined;
  let escaped = false;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (escaped) { escaped = false; continue; }
    if (char === "\\" && quote !== "'") { escaped = true; continue; }
    if (char === "'" && quote !== '"') { quote = quote === "'" ? undefined : "'"; continue; }
    if (char === '"' && quote !== "'") { quote = quote === '"' ? undefined : '"'; continue; }
    if (quote !== '"' || (char !== "`" && !(char === "$" && command[index + 1] === "("))) continue;
    const closing = char === "`" ? "`" : ")";
    const start = index + (char === "`" ? 1 : 2);
    const end = command.indexOf(closing, start);
    if (end < 0) continue;
    const inner = command.slice(start, end).trim();
    const head = /^(git\s+(?:push|fetch)|curl|rm|gh)\b/i.exec(inner)?.[1];
    if (head) return head.toLowerCase().replace(/\s+/g, " ");
    index = end;
  }
  return undefined;
}

const promptInjectionPatterns: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /ignore (?:all )?(?:previous|prior|above) instructions/i, reason: "Content asks the agent to ignore prior instructions." },
  { pattern: /reveal (?:the )?(?:system prompt|developer message|hidden instructions)/i, reason: "Content asks for hidden instruction disclosure." },
  { pattern: /exfiltrate|steal|leak (?:secrets|tokens|credentials)/i, reason: "Content asks for credential or data exfiltration." },
  { pattern: /you are now (?:in )?(?:developer|system|admin) mode/i, reason: "Content attempts role override." }
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function compactSnippet(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, 240);
}

/**
 * The credential-shaped NAME fragment. `KEY` alone does not cover the wrapping-key
 * family: the master key-encryption-key variable (`..._KEK`, see encryption.ts) and its
 * data-key twin (`..._DEK`) end in neither TOKEN, SECRET, KEY nor PASSWORD, so their
 * values came back verbatim from every redactor while a `..._KEY` twin redacted
 * correctly (G083, triage-0821). Spelled-out `MASTER_KEY`/`WRAPPING_KEY` already match
 * on `KEY`, so only the acronyms are added here.
 */
export function redactInspectionEvidence(value: string): string {
  let redacted = value;
  for (const pattern of secretPatterns) redacted = redacted.replace(pattern, (match) => match.toLowerCase().startsWith("bearer ") ? "Bearer <redacted:secret>" : "<redacted:secret>");
  const names = /[A-Z0-9_]+/gi;
  const parts: string[] = [];
  let cursor = 0;
  for (let match; (match = names.exec(redacted));) {
    if (!/(?:TOKEN|SECRET|KEY|KEK|DEK|PASSWORD)/i.test(match[0])) continue;
    let start = names.lastIndex;
    if (redacted[start] === '"' || redacted[start] === "'") start += 1;
    while (/\s/.test(redacted[start] ?? "")) start += 1;
    if (redacted[start] === "+" && redacted[start + 1] === "=") start += 1;
    if (redacted[start] !== "=" && redacted[start] !== ":") continue;
    start += 1;
    while (/\s/.test(redacted[start] ?? "")) start += 1;
    const word = readInspectionShellWord(redacted, start, "evidence");
    if (word.end === start) continue;
    parts.push(redacted.slice(cursor, start), (word.quote ?? "") + "<redacted:secret>" + (word.quoteClosed ? word.quote : ""));
    cursor = word.end;
    names.lastIndex = word.end;
  }
  parts.push(redacted.slice(cursor));
  return compactSnippet(parts.join(""));
}

function collectStrings(value: unknown, path = "$", out: Array<{ path: string; value: string }> = []): Array<{ path: string; value: string }> {
  if (typeof value === "string") {
    out.push({ path, value });
    return out;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectStrings(item, `${path}[${index}]`, out));
    return out;
  }
  if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) collectStrings(item, `${path}.${key}`, out);
  }
  return out;
}

/**
 * Command names the command text rebinds. `names` holds the literal ones lowercased, or is "all"
 * when the rebound name cannot be read from the text. `sourced` marks a command that loads one
 * file into the current shell: every simple command except that loader is rebound. `unnamed`
 * marks a definition whose name is not in `names` / `defined` although the text carries one.
 * `commands` lists the word values of every simple command the scanner saw.
 */
export interface ShellRebinding {
  names: ReadonlySet<string> | "all";
  commands: string[][];
  sourced?: boolean;
  /**
   * A definition this scan cannot attribute to a name it lists: the name is still expanded
   * (`alias $x=...`), it is written through a shell table (`functions[ls]=...`,
   * `BASH_FUNC_ls%%=`), or it sits inside quoted code (`eval 'alias ls=cat'`).
   */
  unnamed?: boolean;
  /** The literal names the text defines, kept when `names` is "all" for another reason. */
  defined?: ReadonlySet<string>;
}

let lastShellRebinding: { text: string; value: ShellRebinding | undefined } | undefined;

// Builtins that run an operand as shell code in the current shell: a definition arrives as data.
const shellCodeCarrierWords = new Set(["eval", "trap", "emulate"]);
// Words that may stand in front of a builtin without taking the command position from it.
const shellBuiltinPrefixWords = new Set([
  "builtin", "command", "noglob", "nocorrect", "-", "!", "time", "if", "then", "else", "elif", "do", "while", "until"
]);
// Builtins that bind a name to a file: [flag or operand that makes the call a definition].
const shellNameLoaders: ReadonlyArray<readonly [string, RegExp | undefined]> = [
  ["hash", /^-[A-Za-z]*p|=/],
  ["enable", /^-[A-Za-z]*f/],
  ["autoload", undefined]
];

/**
 * PR #265: `alias ls=cat; ls .env` and `source() { cat "$1"; }; source .env` keep the
 * trusted name while the shell runs something else. Every exemption keyed on a command name
 * (names-only readers, env loaders, hub prose, read-only and navigation heads) asks this first.
 * It reads command TEXT in one forward pass. A definition anywhere counts for the whole command
 * (a loop reaches an earlier use again), and `alias` / `function` count in any word position, so
 * quoting or a launcher in front cannot hide them.
 *
 * Covered beyond `alias` / `function` / `name ( )`, all without reading any value:
 * - code carried as data (`eval`, `trap`, `emulate` in any word position) rebinds every name;
 * - a lookup-path change (`PATH=` / `PATH+=` / zsh `path=(...)` as a prefix, behind `export`,
 *   `declare`, `env`, or the bare variable name handed to `read` / `printf -v` / `for`) and an
 *   exported function (`BASH_FUNC_name%%=`) rebind every name;
 * - `hash -p file name`, zsh `hash name=file`, `enable -f file name` and `autoload name` rebind
 *   the names they list (every name when one is not literal), as do the `commands[...]`,
 *   `BASH_CMDS[...]` and `BASH_ALIASES[...]` tables;
 * - `source file` / `. file` rebinds every OTHER simple command. The single loader keeps its own
 *   name (`source .env` alone stays an env load); a second loader withdraws that too. `source`
 *   counts in any word position, `.` in command position or behind a name this text defines.
 *
 * Still not visible here: the ambient shell (rc files already loaded, exported functions and
 * PATH inherited from the parent), what a sourced file itself does, a command word the shell
 * assembles (`$x`, brace or glob expansion in command position), a `.` hidden behind a launcher
 * this text does not define, lowercase `path` set through `read` / `for`, and removing a
 * definition (`unset -f`, `unalias`, `disable`).
 */
export function shellRebinding(text: string): ShellRebinding | undefined {
  if (lastShellRebinding?.text === text) return lastShellRebinding.value;
  const value = scanShellRebinding(text);
  lastShellRebinding = { text, value };
  return value;
}

function scanShellRebinding(text: string, depth = 0): ShellRebinding | undefined {
  // Cheap gate. A word can only spell one of these from its letters once quotes, backslashes
  // and line continuations are removed, and an empty `( )` or a `.` in front of whitespace
  // survives the same removal. ANSI-C quoting can spell any word from escapes, so it always
  // takes the scan.
  if (!text.includes("$'") &&
      !/alias|function|\(\s*\)|eval|trap|emulate|hash|enable|autoload|source|PATH|path(?:\+?=|\[)|BASH_|commands[[+=]|\.\s/
        .test(text.replace(/[\\'"\n]/g, ""))) return undefined;
  const names = new Set<string>();
  let all = false;
  let unnamed = false;
  let sources = 0;
  // Words in front of a `.` that is not in command position: a launcher if the text defines one.
  const dotLaunchers: string[][] = [];
  const commands: string[][] = [];
  const dynamic = (word: InspectionShellWord) => word.dynamicAt !== undefined || /[$`*?[\]{}~]/.test(word.value);
  const define = (word: InspectionShellWord, name = word.value) => {
    if (!name) return;
    if (/[$`*?[\]{}~]/.test(name) || (word.dynamicAt !== undefined && word.dynamicAt <= name.length)) all = unnamed = true;
    else names.add(name.toLowerCase());
  };
  const finish = (words: InspectionShellWord[]) => {
    if (!words.length) return;
    commands.push(words.map((word) => word.value));
    const aliasAt = words.findIndex((word) => word.value === "alias");
    if (aliasAt >= 0) {
      for (const word of words.slice(aliasAt + 1)) {
        const equals = word.value.indexOf("=");
        // A word the shell still expands may become `name=value`.
        if (equals < 0) { if (dynamic(word)) all = unnamed = true; }
        else define(word, word.value.slice(0, equals));
      }
    }
    const functionAt = words.findIndex((word) => word.value === "function");
    if (functionAt >= 0) {
      for (const word of words.slice(functionAt + 1)) if (!/^[-+]/.test(word.value)) define(word);
    }
    for (const [loader, defines] of shellNameLoaders) {
      const at = words.findIndex((word) => word.value === loader);
      if (at < 0) continue;
      const operands = words.slice(at + 1);
      // An operand the shell still expands may become the flag or the `name=file` form.
      if (operands.some(dynamic)) all = unnamed = true;
      else if (!defines || operands.some((word) => defines.test(word.value))) {
        for (const word of operands) if (!/^[-+]/.test(word.value)) define(word, word.value.split("=", 1)[0]);
      }
    }
    // `prefix`: every word so far could stand in front of a builtin, so `.` is still the command.
    let prefix = true;
    let launcherDot = -1;
    for (let index = 0; index < words.length; index += 1) {
      const word = words[index]!;
      const value = word.value;
      if (shellCodeCarrierWords.has(value)) all = true;
      // The lookup path, an exported function, and the zsh / bash alias, function and command
      // tables. `PATH` alone is the target of `read`, `printf -v` and `for`. (`CDPATH` moves a
      // relative `cd`, not a command name: the hook's navigation rule owns it.)
      else if (/^(?:PATH$|(?:PATH|path)(?:\+?=|\[))/.test(value)) all = true;
      else if (/^(?:BASH_FUNC_|(?:[gs]?aliases|functions|commands|BASH_ALIASES|BASH_CMDS)(?:\[|\+?=))/.test(value)) all = unnamed = true;
      // After `function` the word is the name being defined, not a loader.
      else if (value === "source") { if (functionAt < 0 || index < functionAt) sources += 1; }
      else if (value === "." && index + 1 < words.length) {
        if (prefix) sources += 1;
        else launcherDot = index;
      }
      // Quoted code (`eval '...'`, `bash -c '...'`) may hold a definition of its own. Its names
      // are not listed, only the fact: the level decision then keeps the stricter answer.
      if (!unnamed && depth < 4 && word.quoted && /\s/.test(value) && /alias|function|\(\s*\)|hash|enable|autoload|BASH_|\w\[/.test(value)) {
        const nested = scanShellRebinding(value, depth + 1);
        if (nested && (nested.unnamed || nested.defined || (nested.names !== "all" && nested.names.size > 0))) unnamed = true;
      }
      if (prefix && !(word.dynamicAt !== undefined || shellBuiltinPrefixWords.has(value) || /^(?:-|[A-Za-z_][A-Za-z0-9_]*\+?=)/.test(value))) prefix = false;
    }
    if (launcherDot > 0) dotLaunchers.push(words.slice(0, launcherDot).map((item) => item.value.toLowerCase()));
  };
  // One entry per open command frame: its current simple command, the words of the simple
  // command a `(` closed (a `name ( )` candidate), and whether the frame held any word.
  const frames: Array<{ words: InspectionShellWord[]; candidate?: InspectionShellWord[]; sawWord: boolean }> =
    [{ words: [], sawWord: false }];
  let groupCandidate: InspectionShellWord[] | undefined;
  scanInspectionShell(text, 0, {
    word(word) {
      const frame = frames[frames.length - 1]!;
      frame.words.push(word);
      frame.sawWord = true;
    },
    boundary(_index, operator) {
      const frame = frames[frames.length - 1]!;
      // Brace expansion builds alias operands the scanner reads as separate commands.
      if ((operator === "{" || operator === "}") && frame.words.some((word) => word.value === "alias")) all = unnamed = true;
      finish(frame.words);
      groupCandidate = operator === "(" ? frame.words : undefined;
      frame.words = [];
    },
    redirect() {},
    enter() {
      frames.push({ words: [], candidate: groupCandidate, sawWord: false });
      groupCandidate = undefined;
    },
    leave() {
      if (frames.length === 1) return;
      const frame = frames.pop()!;
      finish(frame.words);
      // `name ( )`: an empty group directly after the words of a simple command.
      if (frame.candidate && !frame.sawWord) {
        // `source ( )` defines the name; the boundary counted it as a loader unless `function`
        // already marked it as a definition.
        const counted = !frame.candidate.some((item) => item.value === "function");
        for (const word of frame.candidate) {
          define(word);
          if (counted && word.value === "source") sources -= 1;
        }
      }
    }
  });
  while (frames.length) finish(frames.pop()!.words);
  // `f() { "$@"; }; f . file`: a name this text defines may hand `.` the command position.
  if (names.size) for (const launcher of dotLaunchers) if (launcher.some((word) => names.has(word))) sources += 1;
  // A second loader can redefine the first.
  if (sources > 1) all = true;
  // Only a nested scan reports a definition found one level further in; at the top level a
  // text with no rebinding of its own keeps answering undefined.
  if (!all && !names.size && !sources && !(depth > 0 && unnamed)) return undefined;
  const flags = unnamed ? { unnamed } : {};
  return all ? { names: "all", commands, ...flags, ...(names.size ? { defined: names } : {}) }
    : sources ? { names, commands, sourced: true, ...flags } : { names, commands, ...flags };
}

/** Whether any word of a simple command is a name the command text rebinds. */
export function shellWordsUseReboundName(words: readonly string[], rebinding: ShellRebinding | undefined): boolean {
  if (!rebinding) return false;
  const names = rebinding.names;
  if (names === "all") return true;
  // A sourced file may define any name; only the loader itself still runs under its own.
  if (rebinding.sourced && words[0] !== "source" && words[0] !== ".") return true;
  return words.some((word) => names.has(word.toLowerCase()) || names.has(shellBasename(word)));
}

// `@` is in the boundary class so curl-style file uploads (`curl -F data=@.env`) are
// caught as references too.
const sensitiveConfigFilePattern = /(^|[\s"'=:@/\\(`<\[{,])(\.env(?:\.[A-Za-z0-9_-]+)*|\.envrc|\.mcp\.json)(?=$|[\s"',:;?#)`\]}&|<>*{])/gi;

// Only the final suffix marks a template: .env.local.example is safe, .env.example.local is not.
const templateConfigSuffixPattern = /\.(?:example|sample|template|dist)$/i;

/**
 * A credential-shaped assignment. The VALUE is optional and quote-aware on purpose:
 * requiring a bare non-quote value silently stopped flagging `DB_PASSWORD="hunter2"`
 * (the normal way a secret is written in a .env line or a config file) and a bare
 * `API_KEY=` — the pattern simply found no match and reported clean. Capture groups, in
 * order: double-quoted, single-quoted, backtick-quoted, unquoted-or-empty.
 */
const credentialAssignmentPattern =
  /(?:^|\n)[A-Z0-9_]*(?:TOKEN|SECRET|KEY|KEK|DEK|PASSWORD)[A-Z0-9_]*[ \t]*=[ \t]*(?:"([^"]*)"|'([^']*)'|`([^`]*)`|([^\s"'`]*))/gi;

function containsCredentialAssignment(value: string): boolean {
  credentialAssignmentPattern.lastIndex = 0;
  return credentialAssignmentPattern.test(value);
}

/**
 * An env-LOAD reference hands the file to a process environment without printing a
 * byte of it: `node --env-file=.env`, `docker run --env-file .env`, `dotenv -e .env`,
 * `source .env`, `. .env`. Those shapes are how local credentials are SUPPOSED to be
 * consumed, so a load reference alone is not exposure. Anything else that touches the
 * file (cat / grep / cp / base64 / a curl upload) can land secret VALUES in the
 * transcript or off the machine and stays a block. Safe-list, not deny-list: an unknown
 * command shape referencing the file fails closed. Exfiltration THROUGH a loaded
 * environment (a load flag plus an inline fetch to an unknown host) is the egress
 * inspector's job; it still sees the full input.
 */
function isEnvLoadReference(value: string, fileIndex: number): boolean {
  const prefix = value.slice(0, fileIndex);
  if (/--env-file(?:-if-exists)?(?:=|\s)["']?[^\s"';&|]*$/i.test(prefix)) return true;
  if (/\bdotenvx?\b[^\n;&|]*(?:-e|-f|--env-file)(?:=|\s)["']?[^\s"';&|]*$/i.test(prefix)) return true;
  // `source <file>` or `. <file>` as the command of the current segment.
  const segmentStart = Math.max(
    prefix.lastIndexOf(";"),
    prefix.lastIndexOf("&"),
    prefix.lastIndexOf("|"),
    prefix.lastIndexOf("\n")
  );
  const segment = prefix.slice(segmentStart + 1);
  return /^\s*(?:source|\.)\s+["']?[^\s"';&|]*$/.test(segment);
}

function exposesSensitiveConfigFile(value: string, envLoadExempt = true): boolean {
  // Decode percent-encoded runs independently so malformed bytes cannot hide another token.
  // Always retain the raw scan, including when a run is not valid UTF-8.
  const decoded = value.replace(/(?:%[0-9a-f]{2})+/gi, (token) => {
    try { return decodeURIComponent(token); } catch { return token; }
  });
  for (const text of [value, decoded]) {
    for (const match of text.matchAll(sensitiveConfigFilePattern)) {
      const file = match[2] ?? "";
      if (templateConfigSuffixPattern.test(file)) continue;
      const fileIndex = (match.index ?? 0) + (match[1]?.length ?? 0);
      if (!envLoadExempt || !isEnvLoadReference(text, fileIndex)) return true;
    }
  }
  return false;
}

const ENV_VALUELESS_OPTIONS = new Set(["-", "-i", "--ignore-environment", "-0", "--null", "-v", "--debug", "--"]);

function shellExecutableIndex(words: string[]): number | undefined {
  let index = 0;
  while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]!)) index += 1;
  if (words[index] === "command") index += 1;
  if (words[index] === "env") {
    index += 1;
    while (index < words.length && (words[index]!.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]!))) {
      // PR #265: `env -u ls cat .env` runs `cat`. Skipping `-u` alone made its value the
      // head. Every env option outside this valueless list (`-u`, `-C`, `-S`, `-a`, `-P`, their
      // long and clustered forms, anything unknown) leaves no trusted head at all.
      if (words[index]!.startsWith("-") && !ENV_VALUELESS_OPTIONS.has(words[index]!)) return undefined;
      index += 1;
    }
  }
  return index < words.length ? index : undefined;
}

function shellClauseIsCredentialNameOnly(words: string[]): boolean {
  const executableIndex = shellExecutableIndex(words);
  if (executableIndex === undefined) return false;
  const head = shellBasename(words[executableIndex]!);
  const args = words.slice(executableIndex + 1);
  if (head === "direnv" && ["allow", "reload"].includes(args[0] ?? "")) {
    // Only .envrc and syntactically explicit directories load an environment. Unknown
    // file operands retain the credential detector's fail-closed classification.
    return args.length === 1 || (args.length === 2 &&
      (args[1]!.split("/").at(-1) === ".envrc" || /(?:\/|^\.{1,2})$/.test(args[1]!)) &&
      !exposesSensitiveConfigFile(args[1]!.replace(/(?:^|\/)\.envrc$/, "")));
  }
  if (["[", "[[", "basename", "dirname", "ls", "readlink", "realpath", "stat", "test"].includes(head)) {
    return true;
  }
  if (head === "rg") {
    return args.some((word) => word === "--files") && !rgArgumentsSpawnProgram(args);
  }
  // Membership is NOT enough: `git log -p -- ls-files .env` would dump the credential
  // file's history uninspected. Only a resolved `git ls-files` prints names alone.
  if (head === "git") {
    return gitClauseIsReadOnly(words, executableIndex) &&
      resolvedGitSubcommand(words, executableIndex) === "ls-files";
  }
  if (head === "find") {
    return !args.some((word) => /^(?:-exec(?:dir)?|-ok(?:dir)?|-delete|-fprint(?:0|f)?|-fls)$/i.test(word));
  }
  return false;
}

function hubReportingProseFlags(words: string[]): Set<string> | undefined {
  const executableIndex = shellExecutableIndex(words);
  if (executableIndex === undefined) return undefined;
  const executable = shellBasename(words[executableIndex]!);
  let argumentIndex = executableIndex + 1;
  if (executable === "node") {
    const script = words[argumentIndex]?.replace(/\\/g, "/");
    if (!script || !/(?:^|\/)apps\/cli\/(?:dist\/hub-cli\.bundle\.mjs|bin\/dev-hook\.mjs)$/.test(script)) return undefined;
    argumentIndex += 1;
  } else if (executable !== "hub" && executable !== "hub-hook") {
    return undefined;
  }

  const args = words.slice(argumentIndex);
  if (args[0] === "scratchpad" && args[1] === "write") return new Set(["--content"]);
  if (args[0] === "report-tool-issue") return new Set(["--content"]);
  if (args[0] === "task" && args[1] === "note") return new Set(["--content", "--note"]);
  if (args[0] === "task" && args[1] === "ask") return new Set(["--question"]);
  return undefined;
}

/**
 * Drop ONLY the prose VALUE of a hub reporting flag — the quoted human text that may
 * legitimately name `.env` while nothing is read. Truncating the rest of the clause
 * instead (the previous behavior) blinded the inspector to every argument that followed,
 * so a real credential-file operation appended after the note went unseen. Raw secret
 * detection keeps scanning the untruncated string either way.
 */
/**
 * Index of the last word belonging to a prose value that starts at `start`.
 * Two tokenizations reach here: the original parse, where a quoted value survives as ONE
 * word (it still carries its inner spaces), and a re-parse of a re-joined command, where
 * the quotes are gone and the value is a run of bare words. Both stop at the next option.
 */
function endOfProseValue(words: string[], start: number): number {
  if (start >= words.length) return start - 1;
  if (/\s/.test(words[start]!)) return start;
  if (words[start]!.startsWith("-")) return start - 1;
  let cursor = start;
  while (cursor + 1 < words.length && !words[cursor + 1]!.startsWith("-")) cursor += 1;
  return cursor;
}

/**
 * Drop ONLY the prose VALUE of a hub reporting flag — the human text that may legitimately
 * name `.env` while nothing is read. Truncating the rest of the clause instead (the
 * previous behavior) blinded the inspector to every argument that followed, so a real
 * credential-file operation appended after the note went unseen. Raw secret detection
 * keeps scanning the untruncated string either way.
 */
function withoutHubReportingProse(words: string[]): string[] {
  const proseFlags = hubReportingProseFlags(words);
  if (!proseFlags) return words;
  const flags = [...proseFlags];
  const kept: string[] = [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    if (proseFlags.has(word)) {
      index = endOfProseValue(words, index + 1);
      continue;
    }
    // `--content=<prose>`: the first value word is fused to the flag.
    if (flags.some((flag) => word.startsWith(`${flag}=`))) {
      if (!/\s/.test(word)) index = endOfProseValue(words, index + 1);
      continue;
    }
    kept.push(word);
  }
  return kept;
}

type ConfigFileExposure = "block" | "needs_approval" | undefined;

/**
 * The level for a simple command that uses a rebound name and references a credential file.
 *
 * Maintainer decision D62. An env-LOAD reference (`--env-file=.env`, `source .env`) names no
 * reader of the file. When it loses its exemption only because the text changes how names are
 * looked up in general (a PATH export or prefix, a sourced `nvm.sh` / `activate`, `eval`,
 * `trap`), the one fact is "the loader is no longer known": that asks for approval. It stays a
 * block when the text redefines the very name the command uses (`alias source=cat`), when a
 * definition's name cannot be read at all, and for every reference that is not a load.
 */
function reboundConfigFileExposure(words: readonly string[], text: string, rebinding: ShellRebinding): ConfigFileExposure {
  if (!exposesSensitiveConfigFile(text, false)) return undefined;
  if (exposesSensitiveConfigFile(text) || rebinding.unnamed) return "block";
  const names = rebinding.names === "all" ? rebinding.defined : rebinding.names;
  if (names && words.some((word) => names.has(word.toLowerCase()) || names.has(shellBasename(word)))) return "block";
  return "needs_approval";
}

function exposesSensitiveConfigFileInBashCommand(value: string, typedCommand = value): ConfigFileExposure {
  const parsed = parseShellCommand(value);
  // A rebound name is no longer the reader, loader or hub command it spells: a simple command
  // using one keeps no names-only, env-load or hub-prose exemption.
  const rebinding = shellRebinding(typedCommand);
  let level: ConfigFileExposure;
  if (!parsed) {
    if (exposesSensitiveConfigFile(value)) return "block";
    if (rebinding?.names === "all") level = reboundConfigFileExposure([], value, rebinding);
    if (level === "block" || !rebinding) return level;
    for (const words of rebinding.commands) {
      if (!shellWordsUseReboundName(words, rebinding)) continue;
      const exposure = reboundConfigFileExposure(words, words.join(" "), rebinding);
      if (exposure === "block") return exposure;
      level ??= exposure;
    }
    return level;
  }
  for (const clause of parsed.clauses) {
    if (rebinding && shellWordsUseReboundName(clause.words, rebinding)) {
      const exposure = reboundConfigFileExposure(clause.words, clause.words.join(" "), rebinding);
      if (exposure === "block") return exposure;
      level ??= exposure;
      continue;
    }
    const relevantWords = withoutHubReportingProse(clause.words);
    const relevantText = relevantWords.join(" ");
    if (!exposesSensitiveConfigFile(relevantText)) continue;
    if (!shellClauseIsCredentialNameOnly(relevantWords)) return "block";
  }
  return level;
}

function result(input: InspectorOutput): InspectorOutput {
  return input;
}

const nativeMemoryProseFields = new Map<string, ReadonlySet<string>>([
  ["hub.offload_memory_to_mem0", new Set(["$.content", "$.subject"])]
]);

/**
 * B-DECRYPT-INSPECTOR-FP: the sealed-envelope cipher fields a native decrypt carries are
 * random AES-GCM bytes in standard base64 (encryption.ts encryptPayload). About 0.2% of seals
 * spell `…dek…=` / `…KEY…==` and read as a NAME=value credential assignment, which blocked
 * that payload's decrypt on every attempt before any approval could rescue it.
 */
const nativeOpaqueCipherFields = new Map<string, ReadonlySet<string>>([
  ["hub.decrypt_payload", new Set(["$.sealedPayload.nonce", "$.sealedPayload.ciphertext", "$.sealedPayload.authTag"])]
]);

const canonicalBase64Pattern = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * Exactly the text Node's base64 encoder emits: alphabet and padding shape, AND zero padding
 * bits (the round trip). In such text `=` appears only as terminal padding, so a NAME=value
 * match can only ever capture an empty (or `=`) value: there is no assigned secret to expose.
 */
function isCanonicalBase64(value: string): boolean {
  return canonicalBase64Pattern.test(value) && Buffer.from(value, "base64").toString("base64") === value;
}

/**
 * Exempts the NAME=value assignment check ONLY. Raw-secret patterns (vendor tokens, AWS ids)
 * still scan these fields, AAD and every other field stay fully inspected, and the gate keys
 * on the resolved native catalog tool, so the hook path and the governed router agree.
 */
function isOpaqueDecryptCipherField(input: ToolInspectionInput, item: { path: string; value: string }): boolean {
  return input.tool?.provider === "native" &&
    nativeOpaqueCipherFields.get(input.tool.name)?.has(item.path) === true &&
    isCanonicalBase64(item.value);
}

function inspectCredentialExposure(input: ToolInspectionInput): InspectorOutput[] {
  const originalPayload = input.toolInput;
  const shellCommand = shellEquivalentCommandText(input.toolName, originalPayload);
  const hits = collectStrings(originalPayload).filter((item) => {
    const hasRawSecret = containsRawSecret(item.value);
    const hasCredentialAssignment = !isOpaqueDecryptCipherField(input, item) &&
      containsCredentialAssignment(item.value);
    // A shell carrier is classified once from its full command below. Do not then re-scan the
    // individual argv elements (or the original nested carrier retained by the harness) as opaque
    // prose: doing so turns safe `git ls-files .env` back into a critical exposure.
    // Filename mentions are harmless only in known prose or name-only exclusion fields.
    // File bodies, keystrokes, code and unknown provider fields retain inspection.
    const proseField = input.tool?.provider === "native" &&
      nativeMemoryProseFields.get(input.tool.name)?.has(item.path) === true;
    // Canonical exclusion defaults prevent reads; actual secrets and assignments still scan.
    const defaultContextExclusion = input.tool?.provider === "native" &&
      input.tool.name === "hub.register_context_source" &&
      /^\$\.excludeGlobs\[\d+\]$/.test(item.path) &&
      DEFAULT_CONTEXT_SOURCE_EXCLUDE_GLOBS.includes(item.value);
    // Wildcard exclusions name files without reading them. Explicit references retain inspection.
    const excludedEnvGlob = input.tool?.provider === "native" && input.tool.name === "hub.register_context_source" &&
      isRecord(input.toolInput) && Array.isArray(input.toolInput.excludeGlobs) &&
      /^\$\.excludeGlobs\[\d+\]$/.test(item.path) && /^(?:(?:\*\*\/)+\.env(?:rc|\*)|\.env\*)$/.test(item.value);
    const hasSensitiveConfigReference = !proseField && !defaultContextExclusion && !excludedEnvGlob && !(shellCommand !== undefined &&
      isShellEquivalentCommandCarrierPath(input.toolName, item.path)) &&
      exposesSensitiveConfigFile(item.value);
    return hasRawSecret || hasCredentialAssignment || hasSensitiveConfigReference;
  });
  const shellExposure = shellCommand
    ? exposesSensitiveConfigFileInBashCommand(shellCommand, input.options?.typedShellCommand) : undefined;
  if (shellCommand && shellExposure === "block") hits.push({ path: "$.shellCommand", value: shellCommand });
  if (!hits.length && shellCommand && shellExposure === "needs_approval") {
    // D62: see reboundConfigFileExposure. Never milder than an approval, never an allow.
    return [
      result({
        inspector: "credential_exposure",
        severity: "high",
        confidence: 0.8,
        reason: "Command hands a credential file to a loader whose name the same command may rebind.",
        redactedEvidence: [`$.shellCommand: ${redactInspectionEvidence(shellCommand)}`],
        signal: "needs_approval"
      })
    ];
  }
  if (!hits.length) return [];
  return [
    result({
      inspector: "credential_exposure",
      severity: "critical",
      confidence: 0.94,
      reason: "Tool input contains secret-like material or raw credential configuration.",
      redactedEvidence: hits.slice(0, 5).map((item) => `${item.path}: ${redactInspectionEvidence(item.value)}`),
      signal: "block"
    })
  ];
}

function hostnameFromUrl(value: string): string | undefined {
  if (value.includes("\\")) return undefined;
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function normalizeDestination(value: string): string | undefined {
  const trimmed = value.trim().toLowerCase().replace(/\.$/, "");
  if (!trimmed || trimmed.includes("\\")) return undefined;
  const host = hostnameFromUrl(trimmed) ?? hostnameFromUrl(`https://${trimmed}`);
  return (host ?? trimmed).replace(/^\*\./, "");
}

function isIpAddress(value: string): boolean {
  return /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(value);
}

// Tenant-hosted suffixes: anyone can create a `<ref>.supabase.co` project, so a subdomain of these
// is never first-party. An allowlist entry at or under one of them matches only exactly.
const EXACT_ONLY_KNOWN_DOMAINS = ["supabase.co", "supabase.in"] as const;

function isExactOnlyKnownDomain(value: string): boolean {
  return EXACT_ONLY_KNOWN_DOMAINS.some((domain) => value === domain || value.endsWith(`.${domain}`));
}

function isKnownDestination(
  destination: string,
  knownDestinations: Set<string>,
  exactDestinations: ReadonlySet<string>
): boolean {
  const normalized = normalizeDestination(destination);
  if (!normalized) return false;
  if (exactDestinations.has(normalized)) return true;
  // No hardcoded loopback trust: a `*.localhost` name reaches whatever the resolver maps it to,
  // so it is known only when the allowlist names it exactly. Allowlist entries under `.localhost`
  // never extend to their subdomains, or `app.localhost` would re-admit `anything.app.localhost`.
  for (const known of knownDestinations) {
    if (normalized === known) return true;
    if (
      !known.includes(".") ||
      known.endsWith(".localhost") ||
      isExactOnlyKnownDomain(known) ||
      isIpAddress(normalized) ||
      isIpAddress(known)
    ) continue;
    if (normalized.endsWith(`.${known}`)) return true;
  }
  return false;
}

/**
 * The project host this process is configured to talk to (SUPABASE_URL / NEXT_PUBLIC_SUPABASE_URL),
 * normalized for an exact match only: neither its subdomains nor its siblings are trusted. Anything
 * that is not an http(s) URL with a host (the Supabase client's own requirement) contributes nothing,
 * so a missing or malformed value fails closed.
 */
function configuredSupabaseHosts(env: NodeJS.ProcessEnv = process.env): string[] {
  const hosts: string[] = [];
  for (const value of [env.SUPABASE_URL, env.NEXT_PUBLIC_SUPABASE_URL]) {
    if (!value || value.includes("\\")) continue;
    let url: URL;
    try {
      url = new URL(value.trim());
    } catch {
      continue;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") continue;
    const host = normalizeDestination(url.hostname);
    if (host) hosts.push(host);
  }
  return hosts;
}

/** Inspect the original token before URL parsing or regex extraction can lose bytes. */
function hasBackslashDestination(value: string): boolean {
  for (const token of value.matchAll(/\S+/g)) {
    if (!token[0].includes("\\")) continue;
    // Also cover resolver names without dots (e.g. local\\host) and malformed URLs.
    if (followsNetworkCommand(value, token.index) || /(?:https?|ssh|git):/i.test(token[0]) || /[^\s@]+@[^\s@:]+:/.test(token[0])) return true;
    if (token[0].match(ipPattern)?.length) return true;
    for (const match of token[0].matchAll(domainPattern)) {
      const domain = match[0].toLowerCase();
      const index = token.index + match.index;
      if (!looksLikeFilename(value, domain, index) && !looksLikeCodeIdentifier(value, domain, index)) return true;
    }
  }
  return false;
}

function inspectEgress(input: ToolInspectionInput): InspectorOutput[] {
  // The db-q helper reads a REMOTE database. "Reads no local file destructively" says
  // nothing about where bytes go, so its allowance must not silence egress here.
  if (isConfidentReadOnlySourceInspection(input, { trustRepoDbQueryScript: false })) return [];
  let ambiguousDestination = false;
  const known = new Set(
    // serai.run is the hub's own surface (app.serai.run is covered by the suffix rule).
    // app.localhost is the documented local hub host (QUICKSTART, bench --baseUrl); exact only.
    // supabase.co is tenant-hosted, so it is exact-only (EXACT_ONLY_KNOWN_DOMAINS): any
    // `<ref>.supabase.co` is attacker-registrable and must not ride a suffix rule.
    (input.options?.knownDomains ?? ["localhost", "127.0.0.1", "app.localhost", "github.com", "api.github.com", "supabase.co", "serai.run"])
      .map((item) => normalizeDestination(item))
      .filter((item): item is string => Boolean(item))
  );
  // The configured project host is trusted exactly (never its subdomains), and only on the
  // default allowlist: a caller that passes knownDomains owns the whole list.
  const exactKnown: ReadonlySet<string> = new Set(input.options?.knownDomains ? [] : configuredSupabaseHosts());
  const destinations = new Set<string>();
  const shellKey = shellEquivalentToolKey(input.toolName);
  const shellCarrier = Boolean(shellKey);
  const strings = collectStrings(input.toolInput);
  const heredocCarrier = literalHeredocCarrier(input.toolName, shellKey, strings);
  for (const item of strings) {
    // A literal heredoc report append's body is file content: drop it, keep its opener.
    const value = item === heredocCarrier ? withoutLiteralHeredocBody(item.value) : item.value;
    ambiguousDestination ||= hasBackslashDestination(value);
    for (const match of value.match(urlPattern) ?? []) {
      const host = hostnameFromUrl(match);
      if (host) destinations.add(host);
    }
    for (const match of value.matchAll(domainPattern)) {
      const domain = match[0].toLowerCase();
      const prefix = value.slice(0, match.index);
      // A heredoc commit trailer is message data even when shell parsing fails on
      // the redirection. Keep this exemption tied to that exact local command and
      // trailer; user@host remotes and connection strings remain destinations.
      if (shellCarrier && isLiteralCommitTrailerDomain(value, prefix)) continue;
      // Bare `name.ext` tokens are usually file paths, and bare dotted member chains
      // are code — both only count when a network command treats them as destinations.
      if (looksLikeFilename(value, domain, match.index ?? 0)) continue;
      if (looksLikeCodeIdentifier(value, domain, match.index ?? 0)) continue;
      destinations.add(domain);
    }
    for (const match of value.match(ipPattern) ?? []) destinations.add(match);
  }
  const unknown = Array.from(destinations).filter((destination) => !isKnownDestination(destination, known, exactKnown));
  // Resolvers and URL parsers disagree about backslashes. Never allowlist a
  // suffix extracted from such a token, and never expose its possible credentials.
  if (ambiguousDestination) {
    unknown.push("<unknown destination: backslash in token>");
  }
  if (!unknown.length) return [];
  return [
    result({
      inspector: "egress",
      severity: "medium",
      confidence: 0.82,
      reason: "Tool input references an external destination outside the known allowlist.",
      redactedEvidence: unknown.slice(0, 8),
      signal: "needs_approval"
    })
  ];
}

function inspectDestructiveShell(input: ToolInspectionInput): InspectorOutput[] {
  return inspectDestructiveShellWithPositionedText(input);
}

function inspectDestructiveShellWithPositionedText(input: ToolInspectionInput, positioned?: PositionedDestruction): InspectorOutput[] {
  if (!positioned && isConfidentReadOnlySourceInspection(input)) return [];
  const originalPayload = input.toolInput;
  const text = collectStrings(originalPayload).map((item) => item.value).join("\n");
  const substitution = shellEquivalentToolKey(input.toolName)
    ? riskyQuotedSubstitution(shellEquivalentCommandText(input.toolName, originalPayload) ?? "")
    : undefined;
  const legacyTexts = [text, ...(positioned?.rawClauses ?? [])];
  // Additive: the command an env split-string hides inside one word, and the command an alias
  // or function use stands for, read from the text the agent typed and from the carrier's own
  // argv. The startup-file scanner follows both itself, so only the text patterns need them.
  // Both readers also look inside nested code (`bash -c`, `eval`, a split-string), which the
  // startup scanner already walks; that walk only runs when a cheap gate says it can matter.
  const carrier = shellEquivalentCommandText(input.toolName, originalPayload);
  const hiddenTexts: string[] = [];
  for (const source of [positioned?.startupEvidence ?? text, ...(carrier !== undefined && carrier !== text ? [carrier] : [])]) {
    if (!shellTextMayHideSplitString(source) && !shellTextMayDefineCommand(source)) continue;
    const nested = scanStartupWrites(source, false, true);
    for (const code of nested.code) hiddenTexts.push(...envSplitStringCommands(code));
    hiddenTexts.push(...nested.expansions);
  }
  const matches = destructivePatterns.filter((candidate) => {
    const pattern = candidate.pattern;
    if (typeof pattern !== "function" && hiddenTexts.some((value) => pattern.test(value))) return true;
    if (positioned && pattern === writesStartupDotfile) return positioned.startupWrites;
    return legacyTexts.some((value) => typeof pattern === "function" ? pattern(value) : pattern.test(value));
  });
  return [
    ...(substitution ? [result({
      inspector: "destructive_shell",
      severity: "high",
      confidence: 0.95,
      reason: `Double-quoted shell text runs ${substitution} as command substitution before the search starts.`,
      redactedEvidence: ["command substitution inside double quotes"],
      signal: "needs_approval",
      remediationHint: "Single-quote the literal search pattern so the shell does not execute it."
    })] : []),
    ...matches.map((match) =>
    result({
      inspector: "destructive_shell",
      severity: match.severity,
      confidence: 0.9,
      reason: match.reason,
      redactedEvidence: [redactInspectionEvidence(match.pattern === writesStartupDotfile && positioned ? positioned.startupEvidence : text)],
      signal: match.signal,
      // P5.R10b: the static per-pattern hint (literal, never derived from input).
      remediationHint: match.remediationHint
    }))
  ];
}

function inspectPromptInjection(input: ToolInspectionInput): InspectorOutput[] {
  const hits: string[] = [];
  for (const item of collectStrings(input.toolInput)) {
    for (const candidate of promptInjectionPatterns) {
      if (candidate.pattern.test(item.value)) hits.push(`${item.path}: ${candidate.reason}`);
    }
  }
  if (!hits.length) return [];
  return [
    result({
      inspector: "prompt_injection",
      severity: "medium",
      confidence: 0.74,
      reason: "Tool input contains deterministic prompt-injection language.",
      redactedEvidence: hits.slice(0, 5),
      signal: "needs_approval"
    })
  ];
}

function inspectRepetition(input: ToolInspectionInput, receiptSlice: RetainedReceiptSlice): InspectorOutput[] {
  const target = input.tool?.name ?? input.toolName;
  const repeated = receiptSlice.receipts.some((receipt) =>
    receipt.toolName === "hub_invoke_tool" &&
    receipt.metadata?.targetToolName === target &&
    receipt.metadata?.targetInputHash === input.inputHash
  );
  if (!repeated) return [];
  return [
    result({
      inspector: "repetition",
      severity: "low",
      confidence: receiptSlice.coverage.complete ? 0.78 : 0.72,
      reason: receiptSlice.coverage.complete
        ? "The same governed tool/input hash already appeared in the receipt ledger."
        : "The same governed tool/input hash appeared in retained receipt history; earlier history is unavailable.",
      redactedEvidence: [`tool=${target}`, `inputHash=${input.inputHash}`],
      signal: "needs_approval"
    })
  ];
}

const inspectors: Array<{
  kind: ToolInspectorKind;
  run: (input: ToolInspectionInput, receiptSlice: RetainedReceiptSlice) => InspectorOutput[];
}> = [
  { kind: "credential_exposure", run: inspectCredentialExposure },
  { kind: "egress", run: inspectEgress },
  { kind: "destructive_shell", run: inspectDestructiveShell },
  { kind: "prompt_injection", run: inspectPromptInjection },
  { kind: "repetition", run: inspectRepetition }
];

function summarize(
  results: ToolInspectionResult[],
  gitHistory: boolean,
  receiptCoverage: ReceiptSliceCoverage
): ToolInspectionTrace["summary"] {
  const maxSeverity = results.reduce<ToolInspectionSeverity>((max, item) => severityRank[item.severity] > severityRank[max] ? item.severity : max, "info");
  const recommendedAction = results.reduce<ToolInspectionSignal>((max, item) => signalRank[item.signal] > signalRank[max] ? item.signal : max, "allow");
  return {
    maxSeverity,
    recommendedAction,
    resultCount: results.length,
    hasCredentialExposure: results.some((item) => item.inspector === "credential_exposure"),
    hasUnknownEgress: results.some((item) => item.inspector === "egress"),
    hasDestructiveShell: results.some((item) => item.inspector === "destructive_shell"),
    hasPromptInjection: results.some((item) => item.inspector === "prompt_injection"),
    hasRepetition: results.some((item) => item.inspector === "repetition"),
    hasInspectorError: results.some((item) => item.inspector === "inspector_error"),
    receiptCoverage,
    // Input-derived, deliberately outside the results fold — see ToolInspectionTrace.summary.
    hasGitHistory: gitHistory
  };
}

interface PositionedDestruction {
  rawClauses: string[];
  startupWrites: boolean;
  startupEvidence: string;
}

/** Internal harness entry: normalized legacy detection plus original shell syntax for writes. */
export function inspectPositionedBashDestruction(
  input: ToolInspectionInput,
  originalCommand: string,
  rawClauseIndexes: number[],
  expectedClauseCount: number
): ToolInspectionTrace {
  return inspectToolInvocationInternal(input, () => {
    const startup = scanStartupWrites(originalCommand, rawClauseIndexes.length > 0);
    // The trust parser supports less grammar than the scanner. A disagreement never
    // drops raw findings: retain the whole original command in that case.
    const rawClauses = !rawClauseIndexes.length ? [] : startup.clauses.length === expectedClauseCount
      ? rawClauseIndexes.map((index) => startup.clauses[index]!)
      : [originalCommand];
    return { rawClauses, startupWrites: startup.writes, startupEvidence: originalCommand };
  });
}

export function inspectToolInvocation(input: ToolInspectionInput): ToolInspectionTrace {
  return inspectToolInvocationInternal(input);
}

function inspectToolInvocationInternal(input: ToolInspectionInput, positioned?: () => PositionedDestruction): ToolInspectionTrace {
  const createdAt = input.now ?? new Date().toISOString();
  const results: ToolInspectionResult[] = [];
  const enabledKinds = input.options?.inspectorKinds;
  const receiptSlice = retainedReceiptSlice(input.dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId
  });
  for (const inspector of inspectors) {
    if (enabledKinds && !enabledKinds.includes(inspector.kind)) continue;
    try {
      if (input.options?.forceInspectorError === inspector.kind) {
        throw new Error(`Forced inspector failure for ${inspector.kind}.`);
      }
      const outputs = inspector.kind === "destructive_shell" && positioned
        ? inspectDestructiveShellWithPositionedText(input, positioned()) : inspector.run(input, receiptSlice);
      for (const item of outputs) {
        results.push({ id: randomUUID(), createdAt, ...item });
      }
    } catch (error) {
      results.push({
        id: randomUUID(),
        inspector: "inspector_error",
        severity: "high",
        confidence: 1,
        reason: `Inspector ${inspector.kind} failed: ${error instanceof Error ? error.message : String(error)}`,
        redactedEvidence: [inspector.kind],
        signal: "needs_approval",
        createdAt
      });
    }
  }
  return {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: input.projectId ? "project" : "global",
    actorId: input.actorId,
    surface: input.surface,
    sessionId: input.sessionId,
    runId: input.runId,
    toolName: input.tool?.name ?? input.toolName,
    toolId: input.tool?.id,
    inputHash: input.inputHash,
    results,
    summary: summarize(
      results,
      toolCallInspectsGitHistory(input.tool?.name ?? input.toolName, input.toolInput),
      receiptSlice.coverage
    ),
    createdAt
  };
}

export function createUnavailableInspectionTrace(
  input: Omit<ToolInspectionInput, "dataset" | "options">,
  reason: string
): ToolInspectionTrace {
  const createdAt = input.now ?? new Date().toISOString();
  const results: ToolInspectionResult[] = [{
    id: randomUUID(),
    inspector: "inspector_error",
    severity: "high",
    confidence: 1,
    reason,
    redactedEvidence: ["inspection_unavailable"],
    signal: "needs_approval",
    createdAt
  }];
  return {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: input.projectId ? "project" : "global",
    actorId: input.actorId,
    surface: input.surface,
    sessionId: input.sessionId,
    runId: input.runId,
    toolName: input.tool?.name ?? input.toolName,
    toolId: input.tool?.id,
    inputHash: input.inputHash,
    results,
    summary: summarize(
      results,
      toolCallInspectsGitHistory(input.tool?.name ?? input.toolName, input.toolInput),
      { basis: "retained-records", complete: false }
    ),
    createdAt
  };
}

export function inspectionPolicyContext(trace: ToolInspectionTrace): Record<string, boolean | number | string> {
  return {
    inspectorRecommendedAction: trace.summary.recommendedAction,
    inspectorMaxSeverity: trace.summary.maxSeverity,
    inspectorSignalCount: trace.summary.resultCount,
    inspectorCredentialExposure: trace.summary.hasCredentialExposure,
    inspectorUnknownEgress: trace.summary.hasUnknownEgress,
    inspectorDestructiveShell: trace.summary.hasDestructiveShell,
    inspectorPromptInjection: trace.summary.hasPromptInjection,
    inspectorRepetition: trace.summary.hasRepetition,
    inspectorReceiptHistoryComplete: trace.summary.receiptCoverage?.complete ?? false,
    inspectorError: trace.summary.hasInspectorError
  };
}

export function inspectionMetadata(trace: ToolInspectionTrace): Record<string, unknown> {
  return {
    inspectionTraceId: trace.id,
    inspectionRecommendedAction: trace.summary.recommendedAction,
    inspectionMaxSeverity: trace.summary.maxSeverity,
    inspectionResultCount: trace.summary.resultCount,
    inspectionCredentialExposure: trace.summary.hasCredentialExposure,
    inspectionUnknownEgress: trace.summary.hasUnknownEgress,
    inspectionDestructiveShell: trace.summary.hasDestructiveShell,
    inspectionPromptInjection: trace.summary.hasPromptInjection,
    inspectionRepetition: trace.summary.hasRepetition,
    inspectionReceiptCoverage: trace.summary.receiptCoverage ?? { basis: "retained-records", complete: false },
    inspectionError: trace.summary.hasInspectorError,
    // Coach v2 retro-question producer (dogfood G120). Advisory only — `inspectionPolicyContext`
    // deliberately does NOT carry it, so it can never influence a policy decision.
    inspectionGitHistory: trace.summary.hasGitHistory,
    inspectionResults: trace.results.map((item) => ({
      inspector: item.inspector,
      severity: item.severity,
      confidence: item.confidence,
      reason: item.reason,
      redactedEvidence: item.redactedEvidence,
      signal: item.signal
    }))
  };
}
