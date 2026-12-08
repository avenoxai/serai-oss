import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import type { Dirent } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { validateBenchDiagnosticLabels } from "../diagnostics.js";
import type {
  L2Checker,
  L2CellAssignment,
  L2HubSeedManifest,
  L2InformationParity,
  L2Stratum,
  L2TaskFamily,
  L2TaskProvenance,
  L2TaskSpec
} from "./types.js";

export interface L2ValidationIssue {
  field: string;
  message: string;
}

const families = new Set<L2TaskFamily>([
  "fact-recall",
  "needle-retrieval",
  "procedure",
  "anti-pattern",
  "convention",
  "synthesis",
  "abstention",
  "conflict"
]);

const strata = new Set<L2Stratum>(["presence", "quality"]);
const parities = new Set<L2InformationParity>(["workdir", "hub-only"]);
const provenanceKinds = new Set<L2TaskProvenance["kind"]>(["real-trace", "friction", "synthetic"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function push(issues: L2ValidationIssue[], field: string, message: string): void {
  issues.push({ field, message });
}

function requireRecord(issues: L2ValidationIssue[], value: unknown, field: string): Record<string, unknown> | undefined {
  if (!isRecord(value)) {
    push(issues, field, "must be an object");
    return undefined;
  }
  return value;
}

function requireString(issues: L2ValidationIssue[], value: unknown, field: string): string | undefined {
  if (typeof value !== "string" || value.length === 0) {
    push(issues, field, "must be a non-empty string");
    return undefined;
  }
  return value;
}

function requireNumber(issues: L2ValidationIssue[], value: unknown, field: string): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    push(issues, field, "must be a finite number");
    return undefined;
  }
  return value;
}

function requireStringArray(issues: L2ValidationIssue[], value: unknown, field: string): string[] | undefined {
  if (!Array.isArray(value)) {
    push(issues, field, "must be an array");
    return undefined;
  }
  const strings: string[] = [];
  value.forEach((entry, index) => {
    if (typeof entry !== "string" || entry.length === 0) {
      push(issues, `${field}[${index}]`, "must be a non-empty string");
      return;
    }
    strings.push(entry);
  });
  return strings;
}

function validateConfidence(issues: L2ValidationIssue[], value: unknown, field: string): void {
  if (value === undefined) return;
  const confidence = requireNumber(issues, value, field);
  if (confidence !== undefined && (confidence < 0 || confidence > 1)) {
    push(issues, field, "must be between 0 and 1 inclusive");
  }
}

function validateSupersessionTargets(
  issues: L2ValidationIssue[],
  value: unknown,
  field: string,
  siblingKey: "slug" | "path"
): void {
  if (!Array.isArray(value)) return;
  const siblingKeys = new Set(
    value
      .map((entry) => isRecord(entry) && typeof entry[siblingKey] === "string" ? entry[siblingKey] : undefined)
      .filter((key): key is string => Boolean(key))
  );
  value.forEach((entry, index) => {
    if (!isRecord(entry) || typeof entry.supersededBySlug !== "string" || entry.supersededBySlug.length === 0) return;
    const ownKey = entry[siblingKey];
    if (entry.supersededBySlug === ownKey) {
      push(issues, `${field}[${index}].supersededBySlug`, `must name another ${field} sibling`);
    } else if (!siblingKeys.has(entry.supersededBySlug)) {
      push(issues, `${field}[${index}].supersededBySlug`, `references missing ${field} sibling '${entry.supersededBySlug}'`);
    }
  });
}

function validateSeedMemories(issues: L2ValidationIssue[], value: unknown, field: string): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    push(issues, field, "must be an array");
    return;
  }
  value.forEach((entry, index) => {
    const memory = requireRecord(issues, entry, `${field}[${index}]`);
    if (!memory) return;
    requireString(issues, memory.slug, `${field}[${index}].slug`);
    requireString(issues, memory.content, `${field}[${index}].content`);
    if (memory.kind !== undefined) requireString(issues, memory.kind, `${field}[${index}].kind`);
    if (memory.tags !== undefined) requireStringArray(issues, memory.tags, `${field}[${index}].tags`);
    if (memory.decoy !== undefined && typeof memory.decoy !== "boolean") push(issues, `${field}[${index}].decoy`, "must be a boolean");
    validateConfidence(issues, memory.confidence, `${field}[${index}].confidence`);
    if (memory.authority !== undefined) push(issues, `${field}[${index}].authority`, "is only allowed on documents");
    if (memory.supersededBySlug !== undefined) requireString(issues, memory.supersededBySlug, `${field}[${index}].supersededBySlug`);
  });
  validateSupersessionTargets(issues, value, field, "slug");
}

function validateSeedDocuments(issues: L2ValidationIssue[], value: unknown, field: string): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    push(issues, field, "must be an array");
    return;
  }
  value.forEach((entry, index) => {
    const document = requireRecord(issues, entry, `${field}[${index}]`);
    if (!document) return;
    requireString(issues, document.path, `${field}[${index}].path`);
    requireString(issues, document.title, `${field}[${index}].title`);
    requireString(issues, document.content, `${field}[${index}].content`);
    if (document.decoy !== undefined && typeof document.decoy !== "boolean") push(issues, `${field}[${index}].decoy`, "must be a boolean");
    if (document.confidence !== undefined) push(issues, `${field}[${index}].confidence`, "is only allowed on facts and memories");
    if (document.authority !== undefined) requireString(issues, document.authority, `${field}[${index}].authority`);
    if (document.supersededBySlug !== undefined) requireString(issues, document.supersededBySlug, `${field}[${index}].supersededBySlug`);
  });
  validateSupersessionTargets(issues, value, field, "path");
}

function validateSeedFacts(issues: L2ValidationIssue[], value: unknown, field: string): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    push(issues, field, "must be an array");
    return;
  }
  value.forEach((entry, index) => {
    const fact = requireRecord(issues, entry, `${field}[${index}]`);
    if (!fact) return;
    requireString(issues, fact.slug, `${field}[${index}].slug`);
    requireString(issues, fact.statement, `${field}[${index}].statement`);
    if (fact.decoy !== undefined && typeof fact.decoy !== "boolean") push(issues, `${field}[${index}].decoy`, "must be a boolean");
    validateConfidence(issues, fact.confidence, `${field}[${index}].confidence`);
    if (fact.authority !== undefined) push(issues, `${field}[${index}].authority`, "is only allowed on documents");
    if (fact.supersededBySlug !== undefined) requireString(issues, fact.supersededBySlug, `${field}[${index}].supersededBySlug`);
  });
  validateSupersessionTargets(issues, value, field, "slug");
}

function validateSeedSkills(issues: L2ValidationIssue[], value: unknown, field: string): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    push(issues, field, "must be an array");
    return;
  }
  value.forEach((entry, index) => {
    const skill = requireRecord(issues, entry, `${field}[${index}]`);
    if (!skill) return;
    requireString(issues, skill.name, `${field}[${index}].name`);
    requireString(issues, skill.description, `${field}[${index}].description`);
    requireString(issues, skill.instructions, `${field}[${index}].instructions`);
    if (skill.decoy !== undefined && typeof skill.decoy !== "boolean") push(issues, `${field}[${index}].decoy`, "must be a boolean");
    for (const key of ["confidence", "authority", "supersededBySlug"] as const) {
      if (skill[key] !== undefined) push(issues, `${field}[${index}].${key}`, "is not allowed on skills");
    }
  });
}

function validateHubSeed(issues: L2ValidationIssue[], value: unknown): void {
  const seed = requireRecord(issues, value, "hubSeed");
  if (!seed) return;
  validateSeedMemories(issues, seed.memories, "hubSeed.memories");
  validateSeedDocuments(issues, seed.documents, "hubSeed.documents");
  validateSeedFacts(issues, seed.facts, "hubSeed.facts");
  validateSeedSkills(issues, seed.skills, "hubSeed.skills");
  if (["memories", "documents", "facts", "skills"].every((key) => seed[key] === undefined)) {
    push(issues, "hubSeed", "must contain at least one seed array");
  }
}

export function validateL2TaskSpec(value: unknown): L2ValidationIssue[] {
  const issues: L2ValidationIssue[] = [];
  const task = requireRecord(issues, value, "task");
  if (!task) return issues;

  if (task.schemaVersion !== 1) push(issues, "schemaVersion", "must equal 1");

  const taskId = requireString(issues, task.taskId, "taskId");
  if (taskId && !/^l2-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(taskId)) push(issues, "taskId", "must be an l2-* kebab-case id");

  requireString(issues, task.title, "title");
  const family = requireString(issues, task.family, "family");
  if (family && !families.has(family as L2TaskFamily)) push(issues, "family", `must be one of ${Array.from(families).join(", ")}`);
  const stratum = requireString(issues, task.stratum, "stratum");
  if (stratum && !strata.has(stratum as L2Stratum)) push(issues, "stratum", "must be presence or quality");
  const parity = requireString(issues, task.parity, "parity");
  if (parity && !parities.has(parity as L2InformationParity)) push(issues, "parity", "must be workdir or hub-only");

  const prompt = requireString(issues, task.prompt, "prompt");
  const timeoutMinutes = requireNumber(issues, task.timeoutMinutes, "timeoutMinutes");
  if (timeoutMinutes !== undefined && (!Number.isInteger(timeoutMinutes) || timeoutMinutes <= 0)) {
    push(issues, "timeoutMinutes", "must be a positive integer");
  }

  const markers = requireStringArray(issues, task.markers, "markers") ?? [];
  const seenMarkers = new Set<string>();
  markers.forEach((marker, index) => {
    if (seenMarkers.has(marker)) push(issues, `markers[${index}]`, `duplicates marker '${marker}'`);
    seenMarkers.add(marker);
    if (prompt?.includes(marker)) push(issues, "prompt", `must not contain marker '${marker}'`);
  });
  if (markers.length === 0) push(issues, "markers", "must contain at least one marker");
  if (task.groundTruthFiles !== undefined) {
    const groundTruthFiles = requireStringArray(issues, task.groundTruthFiles, "groundTruthFiles") ?? [];
    const seenGroundTruthFiles = new Set<string>();
    groundTruthFiles.forEach((path, index) => {
      if (/^(?:[/\\]|[A-Za-z]:[/\\])/.test(path) || path.split(/[\\/]/).includes("..")) {
        push(issues, `groundTruthFiles[${index}]`, "must be a workdir-relative path without traversal");
      }
      if (seenGroundTruthFiles.has(path)) push(issues, `groundTruthFiles[${index}]`, `duplicates path '${path}'`);
      seenGroundTruthFiles.add(path);
    });
  }

  const provenance = requireRecord(issues, task.provenance, "provenance");
  if (provenance) {
    const kind = requireString(issues, provenance.kind, "provenance.kind");
    if (kind && !provenanceKinds.has(kind as L2TaskProvenance["kind"])) {
      push(issues, "provenance.kind", "must be real-trace, friction, or synthetic");
    }
    const refs = requireStringArray(issues, provenance.sourceRefs, "provenance.sourceRefs");
    if (refs && refs.length === 0) push(issues, "provenance.sourceRefs", "must contain at least one source ref");
    requireString(issues, provenance.adjudicatedBy, "provenance.adjudicatedBy");
    requireString(issues, provenance.createdAt, "provenance.createdAt");
  }

  for (const issue of validateBenchDiagnosticLabels(task)) {
    push(issues, issue.field, issue.message);
  }

  const expected = requireRecord(issues, task.expected, "expected");
  if (expected) {
    requireString(issues, expected.summary, "expected.summary");
    requireString(issues, expected.checkerModule, "expected.checkerModule");
  }

  validateHubSeed(issues, task.hubSeed);

  return issues;
}

function formatIssue(issue: L2ValidationIssue): string {
  return `${issue.field} ${issue.message}`;
}

/**
 * Identity schema of the computed battery manifest.
 *
 * v1 hashed `task.json` + the *direct* checker file + `fixture/**`. That left three
 * holes, each of which silently changed what a run measured without changing its
 * digest: `setup.ts` (executed while materializing every workdir), any file the
 * checker imports (the v9 shape is a one-line task checker re-exporting from the
 * battery-level `_checker.ts`, where the expected values actually live), and any
 * other file dropped into a task directory.
 *
 * v2 hashes every file in the task directory plus the transitive relative-import
 * closure of the checker and setup entry points, bounded to the battery root.
 * The version string is part of the hashed payload, so a v1 digest can never
 * collide with a v2 digest for the same content.
 */
export const L2_BATTERY_MANIFEST_SCHEMA_VERSION = "serai.l2.battery-manifest.v2" as const;

export interface L2BatteryManifest {
  /** Identity schema of this manifest; hashed into `digest` so schema eras cannot collide. */
  schemaVersion: typeof L2_BATTERY_MANIFEST_SCHEMA_VERSION;
  /** Human-facing label derived from the directory name; not part of content identity. */
  name: string;
  taskCount: number;
  taskDigests: Record<string, string>;
  digest: string;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function canonicalSerializeBatteryManifest(value: unknown, path: string): string {
  if (value === null) return "null";

  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) {
        throw new TypeError(`L2 battery manifest contains a non-finite number at ${path}`);
      }
      return Object.is(value, -0) ? "0" : JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) {
        return `[${value.map((item, index) => canonicalSerializeBatteryManifest(item, `${path}[${index}]`)).join(",")}]`;
      }
      const record = value as Record<string, unknown>;
      const entries = Object.keys(record)
        .sort(compareText)
        .map((key) => `${JSON.stringify(key)}:${canonicalSerializeBatteryManifest(record[key], `${path}.${key}`)}`);
      return `{${entries.join(",")}}`;
    }
    default:
      throw new TypeError(`L2 battery manifest contains unsupported ${typeof value} at ${path}`);
  }
}

function canonicalBatteryManifestHash(value: unknown): string {
  return createHash("sha256")
    .update(canonicalSerializeBatteryManifest(value, "$"), "utf8")
    .digest("hex");
}

/** Every file under `dir`, recursively, as absolute paths. Symlinks and devices fail loud. */
function listFilesUnder(rootDir: string, relativeDir?: string): string[] {
  const fullDir = relativeDir === undefined ? rootDir : join(rootDir, relativeDir);
  const entries = readdirSync(fullDir, { withFileTypes: true })
    .sort((left, right) => compareText(left.name, right.name));
  const files: string[] = [];
  for (const entry of entries) {
    const relativePath = relativeDir === undefined ? entry.name : `${relativeDir}/${entry.name}`;
    if (entry.isDirectory()) {
      files.push(...listFilesUnder(rootDir, relativePath));
    } else if (entry.isFile()) {
      files.push(join(rootDir, relativePath));
    } else {
      throw new Error(`L2 battery manifest failed: unsupported filesystem entry at ${join(rootDir, relativePath)}`);
    }
  }
  return files;
}

function toPosixPath(value: string): string {
  return value.split("\\").join("/");
}

function updateFramedHash(hash: ReturnType<typeof createHash>, value: Buffer): void {
  const size = Buffer.allocUnsafe(8);
  size.writeBigUInt64BE(BigInt(value.byteLength));
  hash.update(size);
  hash.update(value);
}

/**
 * Length-framed `label` then `content` per entry, so no path/content boundary can be forged
 * by moving bytes across it. Labels are task-relative POSIX paths (`fixture/a.txt`,
 * `../_shared.ts`), which keeps identity independent of the battery root's directory name.
 */
function digestLabeledFiles(entries: ReadonlyArray<{ label: string; path: string }>): string {
  const hash = createHash("sha256");
  for (const entry of entries) {
    updateFramedHash(hash, Buffer.from(entry.label, "utf8"));
    updateFramedHash(hash, readFileSync(entry.path));
  }
  return hash.digest("hex");
}

/** Source extensions a relative specifier may land on once the ESM `.js` suffix is unwound. */
const MODULE_SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] as const;

/** NodeNext ESM writes `./x.js` for the file `./x.ts`; unwind that before falling back to the literal path. */
const RUNTIME_TO_SOURCE_EXTENSIONS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  ".js": [".ts", ".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
  ".jsx": [".tsx"]
});

function stripCommentsForSpecifierScan(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
}

const SPECIFIER_PATTERNS: readonly RegExp[] = [
  /\bfrom\s*["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  /\bimport\s+["']([^"']+)["']/g,
  /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g
];

/** Relative import/export/require specifiers only; bare and `node:` specifiers are not battery content. */
export function extractRelativeModuleSpecifiers(source: string): string[] {
  const scanned = stripCommentsForSpecifierScan(source);
  const found = new Set<string>();
  for (const pattern of SPECIFIER_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(scanned)) !== null) {
      const specifier = match[1];
      if (specifier && (specifier.startsWith("./") || specifier.startsWith("../"))) found.add(specifier);
    }
  }
  return [...found].sort(compareText);
}

function resolveRelativeModule(base: string): string | undefined {
  const extension = extname(base);
  const candidates: string[] = [];
  for (const source of RUNTIME_TO_SOURCE_EXTENSIONS[extension] ?? []) {
    candidates.push(`${base.slice(0, base.length - extension.length)}${source}`);
  }
  candidates.push(base);
  if (extension === "") {
    for (const source of MODULE_SOURCE_EXTENSIONS) candidates.push(`${base}${source}`);
  }
  for (const source of MODULE_SOURCE_EXTENSIONS) candidates.push(join(base, `index${source}`));
  for (const candidate of candidates) {
    if (existsSync(candidate) && lstatSync(candidate).isFile()) return candidate;
  }
  return undefined;
}

function isInside(rootDir: string, candidate: string): boolean {
  const rel = relative(rootDir, candidate);
  return rel !== "" && !isAbsolute(rel) && !rel.split(/[\\/]/).includes("..");
}

/**
 * Transitive closure of relative imports reachable from `entryFiles`, restricted to files
 * inside `batteryDir`.
 *
 * A specifier whose lexical target escapes the battery root (`../../../src/l2/types.js`) is
 * runner code tracked by `codeVersion`, not battery content: it is skipped without even
 * attempting resolution, so a battery copied out of the repo still hashes identically. The
 * referencing file's own bytes already pin the specifier text, so a re-target is still visible.
 * A specifier that stays inside the battery root but resolves to nothing is a battery-authoring
 * bug and fails loud rather than hashing a hole.
 */
function collectModuleClosure(taskId: string, batteryDir: string, entryFiles: readonly string[]): Set<string> {
  const reached = new Set<string>();
  const queue = [...entryFiles];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (reached.has(file)) continue;
    reached.add(file);
    const specifiers = extractRelativeModuleSpecifiers(readFileSync(file, "utf8"));
    for (const specifier of specifiers) {
      const lexicalTarget = resolve(dirname(file), specifier);
      if (!isInside(batteryDir, lexicalTarget)) continue;
      const resolved = resolveRelativeModule(lexicalTarget);
      if (!resolved) {
        throw new Error(
          `L2 battery manifest failed: ${taskId} dependency '${specifier}' referenced by ` +
            `${toPosixPath(relative(batteryDir, file))} does not resolve to a file`
        );
      }
      if (!reached.has(resolved)) queue.push(resolved);
    }
  }
  return reached;
}

/** Returns a human-facing directory label only; battery identity is the manifest digest. */
export function resolveL2BatteryVersion(dir: string): string {
  const name = basename(resolve(dir));
  return /^v\d+(?:-[a-z0-9]+)*$/.test(name) ? `battery-${name}` : "custom";
}

export function computeL2BatteryManifest(dir: string): L2BatteryManifest {
  const batteryDir = resolve(dir);
  let entries: Dirent<string>[];
  try {
    entries = readdirSync(batteryDir, { withFileTypes: true });
  } catch (error) {
    throw new Error(`L2 battery manifest failed: unable to read ${batteryDir}: ${(error as Error).message}`);
  }
  const taskEntries = entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("l2-"))
    .sort((left, right) => compareText(left.name, right.name));
  if (taskEntries.length === 0) {
    throw new Error(`L2 battery manifest failed: ${batteryDir} contains no l2- task directories`);
  }

  const taskDigests: Record<string, string> = {};
  for (const entry of taskEntries) {
    const taskDir = join(batteryDir, entry.name);
    const taskFile = join(taskDir, "task.json");
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(taskFile, "utf8"));
    } catch (error) {
      throw new Error(`L2 battery manifest failed: ${taskFile} is not valid JSON: ${(error as Error).message}`);
    }
    const issues = validateL2TaskSpec(parsed);
    if (issues.length > 0) {
      throw new Error(`L2 battery manifest failed: ${taskFile}: ${issues.map(formatIssue).join("; ")}`);
    }
    const task = parsed as L2TaskSpec;
    if (task.taskId !== entry.name) {
      throw new Error(`L2 battery manifest failed: ${taskFile} taskId '${task.taskId}' does not match directory '${entry.name}'`);
    }
    if (taskDigests[task.taskId]) {
      throw new Error(`L2 battery manifest failed: duplicate taskId '${task.taskId}'`);
    }

    const checkerPath = resolve(taskDir, task.expected.checkerModule);
    const checkerRelative = relative(taskDir, checkerPath);
    if (!checkerRelative || isAbsolute(checkerRelative) || checkerRelative.split(/[\\/]/).includes("..")) {
      throw new Error(`L2 battery manifest failed: ${task.taskId} checker module must stay inside its task directory`);
    }
    if (!existsSync(checkerPath) || !lstatSync(checkerPath).isFile()) {
      throw new Error(`L2 battery manifest failed: ${task.taskId} checker module not found at ${checkerPath}`);
    }

    const fixtureDir = join(taskDir, "fixture");
    if (!existsSync(fixtureDir) || !lstatSync(fixtureDir).isDirectory()) {
      throw new Error(`L2 battery manifest failed: ${task.taskId} fixture directory not found at ${fixtureDir}`);
    }

    // Schema v2: everything in the task directory (task.json + hubSeed inside it, the
    // checker, setup.ts, fixtures, and any seed/helper file an author adds later) plus
    // the checker/setup dependency closure that lives outside the task directory.
    const setupPath = join(taskDir, "setup.ts");
    const entryFiles = [checkerPath, ...(existsSync(setupPath) && lstatSync(setupPath).isFile() ? [setupPath] : [])];
    const byLabel = new Map<string, string>();
    for (const file of [...listFilesUnder(taskDir), ...collectModuleClosure(task.taskId, batteryDir, entryFiles)]) {
      byLabel.set(toPosixPath(relative(taskDir, file)), file);
    }
    const entries = [...byLabel]
      .map(([label, path]) => ({ label, path }))
      .sort((left, right) => compareText(left.label, right.label));
    taskDigests[task.taskId] = digestLabeledFiles(entries);
  }

  // The directory-derived name remains useful display metadata, but identity is
  // intentionally only the canonicalized content payload so identical batteries
  // copied under different root names retain the same digest. The schema version is
  // part of that payload so a v1-era digest can never be mistaken for a v2 one.
  const identity = {
    schemaVersion: L2_BATTERY_MANIFEST_SCHEMA_VERSION,
    taskCount: taskEntries.length,
    taskDigests
  };
  return {
    name: resolveL2BatteryVersion(batteryDir),
    ...identity,
    digest: canonicalBatteryManifestHash(identity)
  };
}

export interface L2LoadedBattery {
  tasks: L2TaskSpec[];
  manifest: L2BatteryManifest;
}

/** Loads task specs; identity consumers request the manifest and must use manifest.digest, never its name. */
export async function loadBattery(dir: string): Promise<L2TaskSpec[]>;
export async function loadBattery(dir: string, options: { withManifest: true }): Promise<L2LoadedBattery>;
export async function loadBattery(
  dir: string,
  options?: { withManifest?: boolean }
): Promise<L2TaskSpec[] | L2LoadedBattery> {
  const manifest = computeL2BatteryManifest(dir);
  const entries = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("l2-"))
    .sort((left, right) => left.name.localeCompare(right.name));
  const seen = new Map<string, string>();
  const specs: L2TaskSpec[] = [];
  const failures: string[] = [];

  for (const entry of entries) {
    const taskFile = join(dir, entry.name, "task.json");
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(taskFile, "utf8"));
    } catch (error) {
      failures.push(`${taskFile}: json ${(error as Error).message}`);
      continue;
    }

    const issues = validateL2TaskSpec(parsed);
    if (issues.length > 0) {
      failures.push(...issues.map((issue) => `${taskFile}: ${formatIssue(issue)}`));
      continue;
    }

    const spec = parsed as L2TaskSpec;
    const prior = seen.get(spec.taskId);
    if (prior) {
      failures.push(`${taskFile}: taskId duplicates '${spec.taskId}' already defined in ${prior}`);
      continue;
    }
    seen.set(spec.taskId, taskFile);
    specs.push(spec);
  }

  const groundTruthManifestPath = join(dir, "ground-truth-files.json");
  if (existsSync(groundTruthManifestPath)) {
    let parsedManifest: unknown;
    try {
      parsedManifest = JSON.parse(readFileSync(groundTruthManifestPath, "utf8"));
    } catch (error) {
      failures.push(`${groundTruthManifestPath}: json ${(error as Error).message}`);
    }
    const manifest = isRecord(parsedManifest) ? parsedManifest : undefined;
    if (parsedManifest !== undefined && !manifest) {
      failures.push(`${groundTruthManifestPath}: manifest must be an object`);
    } else if (manifest) {
      if (manifest.schemaVersion !== 1) failures.push(`${groundTruthManifestPath}: schemaVersion must equal 1`);
      if (!isRecord(manifest.tasks)) {
        failures.push(`${groundTruthManifestPath}: tasks must be an object`);
      } else {
        for (const [taskId, value] of Object.entries(manifest.tasks)) {
          const taskIndex = specs.findIndex((spec) => spec.taskId === taskId);
          if (taskIndex < 0) {
            failures.push(`${groundTruthManifestPath}: tasks.${taskId} references an unknown battery task`);
            continue;
          }
          const manifestIssues: L2ValidationIssue[] = [];
          const paths = requireStringArray(manifestIssues, value, `tasks.${taskId}`);
          if (!paths) {
            failures.push(...manifestIssues.map((issue) => `${groundTruthManifestPath}: ${formatIssue(issue)}`));
            continue;
          }
          const original = specs[taskIndex]!;
          if (original.groundTruthFiles !== undefined && JSON.stringify(original.groundTruthFiles) !== JSON.stringify(paths)) {
            failures.push(`${groundTruthManifestPath}: tasks.${taskId} conflicts with task.json groundTruthFiles`);
            continue;
          }
          const merged = { ...original, groundTruthFiles: paths };
          const mergedIssues = validateL2TaskSpec(merged).filter((issue) => issue.field.startsWith("groundTruthFiles"));
          if (mergedIssues.length > 0) {
            failures.push(...mergedIssues.map((issue) => `${groundTruthManifestPath}: tasks.${taskId}.${formatIssue(issue)}`));
            continue;
          }
          specs[taskIndex] = merged;
        }
      }
    }
  }

  if (failures.length > 0) {
    throw new Error(`L2 battery validation failed:\n${failures.join("\n")}`);
  }

  const tasks = specs.sort((left, right) => left.taskId.localeCompare(right.taskId));
  return options?.withManifest ? { tasks, manifest } : tasks;
}

// One import promise per checker path. Checker modules are TypeScript loaded through the
// host's ESM loader (tsx in the live CLI); concurrent dynamic imports of the same file
// through that loader can park forever — observed live as battery workers vanishing one by
// one (4→3→2 concurrency decay) with no child process and no socket, which would have left
// runL2Cells' Promise.all unresolved and the run report never written. Sharing the promise
// makes same-path imports collide on purpose, and preloadCheckers warms every unique path
// sequentially before any worker needs one.
const checkerImports = new Map<string, Promise<L2Checker>>();

export async function resolveChecker(task: L2TaskSpec, batteryDir: string): Promise<L2Checker> {
  const checkerPath = resolve(join(batteryDir, task.taskId, task.expected.checkerModule));
  let pending = checkerImports.get(checkerPath);
  if (!pending) {
    pending = importChecker(task.taskId, checkerPath);
    checkerImports.set(checkerPath, pending);
    // A failed import must not poison the cache: retries (or a fixed file in a later
    // run within the same process) should attempt the import again.
    pending.catch(() => checkerImports.delete(checkerPath));
  }
  return pending;
}

async function importChecker(taskId: string, checkerPath: string): Promise<L2Checker> {
  if (!existsSync(checkerPath) || !lstatSync(checkerPath).isFile()) {
    throw new Error(`${taskId}: checker module not found at ${checkerPath}`);
  }
  let module: { check?: unknown };
  try {
    module = (await import(pathToFileURL(checkerPath).href)) as { check?: unknown };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${taskId}: failed to import checker module at ${checkerPath}: ${message}`, { cause: error });
  }
  if (typeof module.check !== "function") {
    throw new Error(`${taskId}: checker module must export function check`);
  }
  return module.check as L2Checker;
}

export type L2SetupContext = Readonly<
  Pick<L2CellAssignment, "cellId" | "taskId" | "arm" | "rep"> & {
    nonce: string;
  }
>;

export type L2SetupFn = (workdir: string, ctx?: L2SetupContext) => void | Promise<void>;

// Same memoization rationale as checkerImports. The orchestrator used to shell out to
// `pnpm exec tsx setup.ts <workdir>`, which fails outright from the task directory
// ("tsx not found") and killed a live-run worker per setup task — while the battery's
// own integrity tests passed, because the test helpers import setup() directly. One
// contract now: setup.ts exports `setup(workdir, ctx?)`, imported through the module
// cache. The optional context keeps every existing one-argument setup compatible.
const setupImports = new Map<string, Promise<L2SetupFn | undefined>>();

export async function resolveSetup(task: Pick<L2TaskSpec, "taskId">, batteryDir: string): Promise<L2SetupFn | undefined> {
  const setupPath = resolve(join(batteryDir, task.taskId, "setup.ts"));
  let pending = setupImports.get(setupPath);
  if (!pending) {
    pending = importSetup(task.taskId, setupPath);
    setupImports.set(setupPath, pending);
    pending.catch(() => setupImports.delete(setupPath));
  }
  return pending;
}

async function importSetup(taskId: string, setupPath: string): Promise<L2SetupFn | undefined> {
  if (!existsSync(setupPath)) return undefined;
  const module = (await import(pathToFileURL(setupPath).href)) as { setup?: unknown };
  if (typeof module.setup !== "function") throw new Error(`${taskId}: setup.ts must export setup(workdir, ctx?)`);
  return module.setup as L2SetupFn;
}

/** Warm every unique checker and setup import sequentially so live-run workers never race the loader. */
export async function preloadCheckers(tasks: L2TaskSpec[], batteryDir: string): Promise<void> {
  const seen = new Set<string>();
  for (const task of tasks) {
    const checkerPath = resolve(join(batteryDir, task.taskId, task.expected.checkerModule));
    if (!seen.has(checkerPath)) {
      seen.add(checkerPath);
      // A checker that cannot even import is a battery-authoring bug: fail fast here,
      // before any codex spend.
      await resolveChecker(task, batteryDir);
    }
    // A broken setup, by contrast, fails only its own task's cells: swallow at warm
    // time so the per-cell infra-failure path (retry + exclusion) owns the failure.
    await resolveSetup(task, batteryDir).catch(() => undefined);
  }
}

export function flattenHubSeed(seed: L2HubSeedManifest): string[] {
  return [
    ...(seed.memories ?? []).map((memory) => memory.content),
    ...(seed.documents ?? []).flatMap((document) => [document.title, document.content]),
    ...(seed.facts ?? []).map((fact) => fact.statement),
    ...(seed.skills ?? []).flatMap((skill) => [skill.description, skill.instructions])
  ];
}
