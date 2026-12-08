"use strict";

const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync
} = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { brotliCompressSync, gzipSync } = require("node:zlib");

const WEB_BUILD_PROVENANCE_SCHEMA = "serai.web-build-provenance.v1";
const WEB_BUILD_PROVENANCE_PATH = ".next/serai-build-provenance.v1.json";
const WEB_BUILD_MANIFEST_PATH = ".next/app-build-manifest.json";
const WEB_BUILD_ID_PATH = ".next/BUILD_ID";
const EXCLUDED_WEB_DIRS = new Set([".next", "node_modules", ".turbo"]);
const ROOT_INPUT_FILES = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.base.json"];
const CORE_INPUT_FILES = ["packages/core/package.json", "packages/core/tsconfig.json"];
// Fixed, machine-wide Git install locations only. PATH is never consulted, and neither
// is any other environment variable: %ProgramFiles% and %LOCALAPPDATA% are chosen by
// whoever controls the build environment, and a per-user install is writable without
// elevation. On Windows a Git outside the default administrator-owned directories is
// treated as absent and the build refuses, exactly as on POSIX.
const POSIX_TRUSTED_GIT_CANDIDATES = Object.freeze(["/usr/bin/git", "/bin/git"]);
const WIN32_TRUSTED_GIT_CANDIDATES = Object.freeze([
  "C:\\Program Files\\Git\\cmd\\git.exe",
  "C:\\Program Files\\Git\\bin\\git.exe",
  "C:\\Program Files (x86)\\Git\\cmd\\git.exe",
  "C:\\Program Files (x86)\\Git\\bin\\git.exe"
]);
function trustedGitCandidates(platform = process.platform) {
  return platform === "win32" ? WIN32_TRUSTED_GIT_CANDIDATES : POSIX_TRUSTED_GIT_CANDIDATES;
}
const MAX_FILES = 50_000;
const MAX_BYTES = 1024 * 1024 * 1024;
const MAX_CONTROL_JSON_BYTES = 16 * 1024 * 1024;
const MAX_PARSED_CONTROL_BYTES = 32 * 1024 * 1024;
const GIT_INDEX_FLAG_INTENT_TO_ADD = 0x20000000;

// Review-environment contract. Defined here, not in a sibling module: this file
// is the trusted observation module that perf certification copies alone into a
// private directory and loads after rejecting every non-node: require
// (packages/bench/src/system-eval/perf/certification.ts). Keeping the contract
// inside the file also binds it to the goal pin and to measurementHarnessIdentity,
// so it cannot be relaxed without moving the harness hashes.
const REVIEW_ENVIRONMENT_REFUSAL = "SERAI_REVIEW_ENVIRONMENT";

// Variables a fixture (credential-free) review must not inherit; see assertReviewEnvironment.
const FIXTURE_REFUSED_CREDENTIALS = Object.freeze([
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SUPABASE_JWT_SECRET",
  "SERAI_HUB_TOKEN_SECRET"
]);

// Browser-inlined settings that make a fixture review talk to the outside world without being a
// credential: `next dev` inlines every NEXT_PUBLIC_* value into the bundle, and
// components/performance/web-vitals.tsx beacons web vitals to NEXT_PUBLIC_SERAI_PERF_ENDPOINT
// once NEXT_PUBLIC_SERAI_PERF_REPORTING=1. Refused by prefix, so a later perf setting is covered.
const FIXTURE_REFUSED_PUBLIC_PREFIX = "NEXT_PUBLIC_SERAI_PERF_";

function ignoresDotenv(env = process.env) {
  return env.SERAI_IGNORE_DOTENV === "1";
}

function reviewEnvironmentRefusal(message) {
  const error = new Error(message);
  // Tag so entrypoints can print an actionable one-liner for a refusal while an
  // unexpected crash keeps its stack.
  error.code = REVIEW_ENVIRONMENT_REFUSAL;
  return error;
}

/**
 * Process-level review contract, not a sandbox or an environment scrubber.
 * Next reads workspace dotenv files BEFORE importing next.config.mjs. Refuse
 * those files by name before starting Next, rather than pretending a config
 * guard can undo that read. Never inspect their contents or modify the files.
 */
function assertReviewEnvironment(webRoot, env = process.env) {
  if (!ignoresDotenv(env)) return;
  let names;
  try {
    names = readdirSync(webRoot);
  } catch (error) {
    // No web workspace to inspect (synthetic fixture, partial checkout): there
    // is nothing to refuse. A workspace that exists but cannot be listed is a
    // real fault and still propagates.
    if (error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return;
    throw error;
  }
  // Case-insensitive: on macOS APFS `.ENV` IS `.env` to statSync, and @next/env would read it.
  if (names.some((name) => {
    const lower = name.toLowerCase();
    return lower === ".env" || lower.startsWith(".env.");
  })) {
    throw reviewEnvironmentRefusal(
      "SERAI_IGNORE_DOTENV=1: refusing to start or inspect a web build while apps/web contains .env or .env.* entries. Next loads these before its config. Use a review checkout without workspace dotenv files; repository-root dotenv files may remain and will not be read."
    );
  }

  // The flag does not implicitly choose demo, erase credentials, or relax auth.
  // Catch a missing real web backend before a confusing no-auth/demo response.
  // Actual client/store initialization and all authorization stay in lib/db.ts
  // and lib/data-source-coherence.ts; failures there must continue to propagate.
  const fixture = env.SERAI_FORCE_DEMO === "1" || env.VEGRUN_FORCE_DEMO === "1"
    || env.SERAI_RUNTIME_MODE === "demo" || env.SERAI_WEB_DEMO === "1";
  if (fixture && env.SERAI_STORE_PATH) {
    throw reviewEnvironmentRefusal(
      "SERAI_IGNORE_DOTENV=1: fixture review must not use SERAI_STORE_PATH, which can select a durable local store. Remove it from the review process environment; no file has been opened."
    );
  }
  // A fixture review is the credential-free mode, so any variable that reaches or impersonates the
  // real project's auth is an inherited credential, never a fixture setting. Refused by name, value
  // never echoed:
  //  - SUPABASE_SERVICE_ROLE_KEY (+ SUPABASE_URL): app/api/waitlist (POST) and app/api/agents/claim
  //    (GET) build their own service-role client without consulting any demo flag.
  //    lib/owner-api-key-auth.ts goes through the coherence guard, which honours SERAI_FORCE_DEMO
  //    but not SERAI_RUNTIME_MODE=demo or SERAI_WEB_DEMO=1.
  //  - NEXT_PUBLIC_SUPABASE_URL + NEXT_PUBLIC_SUPABASE_ANON_KEY: under SERAI_RUNTIME_MODE=demo and
  //    SERAI_WEB_DEMO=1 the auth wall (lib/data-source.ts detectDataSource) builds a real SSR
  //    client from them; under EVERY selector `next dev` inlines them into the browser bundle,
  //    whose login form calls the real project's GoTrue.
  //  - SUPABASE_JWT_SECRET, SERAI_HUB_TOKEN_SECRET: signing secrets; tokens minted with them are
  //    accepted by the real project and hub.
  if (fixture) {
    const inherited = FIXTURE_REFUSED_CREDENTIALS.filter((name) => env[name]);
    if (inherited.length > 0) {
      throw reviewEnvironmentRefusal(
        `SERAI_IGNORE_DOTENV=1: fixture review must not carry ${inherited.join(", ")}. These reach the real Supabase project or its auth (service-role routes, the auth wall under SERAI_RUNTIME_MODE=demo or SERAI_WEB_DEMO=1, the browser login form, or token signing). Start the review from a clean environment (env -i, see docs/REVIEW_ENVIRONMENT.md) or remove them; nothing has been started.`
      );
    }
  }
  if (fixture) {
    const beacons = Object.keys(env).filter((name) => name.startsWith(FIXTURE_REFUSED_PUBLIC_PREFIX) && env[name]).sort();
    if (beacons.length > 0) {
      throw reviewEnvironmentRefusal(
        `SERAI_IGNORE_DOTENV=1: fixture review must not carry ${beacons.join(", ")}. Next inlines NEXT_PUBLIC_* values into the browser bundle, and the web-vitals reporter would send performance beacons from the review to the configured endpoint. Start the review from a clean environment (env -i, see docs/REVIEW_ENVIRONMENT.md) or remove them; nothing has been started.`
      );
    }
  }
  // Scope claim: this preflight checks the auth wall only. lib/data-source.ts
  // selects the runtime store from SUPABASE_URL/NEXT_PUBLIC_SUPABASE_URL plus
  // SUPABASE_SERVICE_ROLE_KEY, or SERAI_STORE_PATH - none of which a
  // credential-free review is required to supply - so the message must not
  // claim to have verified that a real backend will initialize.
  if (!fixture && (!env.NEXT_PUBLIC_SUPABASE_URL || !env.NEXT_PUBLIC_SUPABASE_ANON_KEY)) {
    throw reviewEnvironmentRefusal(
      "SERAI_IGNORE_DOTENV=1: non-fixture review requires the web auth settings NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY to be supplied explicitly. This preflight checks the Supabase auth wall only; the runtime store is selected separately (SUPABASE_URL or NEXT_PUBLIC_SUPABASE_URL plus SUPABASE_SERVICE_ROLE_KEY, or SERAI_STORE_PATH), so these two alone can still leave the backend unconfigured. Supply the real settings explicitly, or select fixture review with SERAI_FORCE_DEMO=1. Dotenv loading is disabled; no automatic demo fallback was selected."
    );
  }
}

function createObservationBudget(root) {
  return {
    root: path.resolve(root),
    entries: new Set(),
    byteSizes: new Map(),
    records: new Map(),
    hashes: new Map(),
    identities: new Map(),
    totalBytes: 0
  };
}

function observeFileEntry(budget, pathname) {
  const absolute = assertInside(budget.root, pathname, "artifact observation entry");
  if (budget.entries.has(absolute)) return absolute;
  if (budget.entries.size >= MAX_FILES) throw new Error(`artifact observation exceeds ${MAX_FILES} files`);
  budget.entries.add(absolute);
  return absolute;
}

function reserveObservedBytes(budget, pathname, bytes) {
  const absolute = observeFileEntry(budget, pathname);
  if (budget.byteSizes.has(absolute)) return absolute;
  if (budget.totalBytes + bytes > MAX_BYTES) throw new Error(`artifact observation exceeds ${MAX_BYTES} bytes`);
  budget.byteSizes.set(absolute, bytes);
  budget.totalBytes += bytes;
  return absolute;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Order by UTF-16 code unit, never by locale. A localeCompare-based sort follows
 * LANG/LC_ALL and the runtime's ICU data, so every ordering it produced here was an input to a
 * digest that two machines could disagree about for byte-identical content — the same defect
 * that gave apps/web/scripts/build-image.mjs three BUILD_IDs under en_US, tr_TR and da_DK.
 * Deliberately a twin of build-image.mjs's `compareCodeUnits` rather than an import: that
 * module is the image-stage entry point and this one is never copied into the image. The two
 * are held identical by apps/web/test/build-observation-locale.test.ts.
 */
function compareCodeUnits(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function assertInside(root, candidate, label) {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(candidate);
  const relative = path.relative(resolvedRoot, resolved);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`${label} resolves outside ${resolvedRoot}`);
  }
  return resolved;
}

function nodeIdentity(stat) {
  return `${stat.dev}:${stat.ino}`;
}

function stableStatIdentity(stat) {
  return `${nodeIdentity(stat)}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function validateDirectory(pathname, label) {
  const stat = lstatSync(pathname);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${label} must be a directory, not a symlink`);
  if (realpathSync(pathname) !== path.resolve(pathname)) throw new Error(`${label} resolves through a symbolic-link ancestor`);
  return nodeIdentity(stat);
}

function canonicalRoot(root, label = "build input root") {
  const selected = path.resolve(root);
  const stat = lstatSync(selected);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${label} must be a directory, not a symlink`);
  const canonical = realpathSync(selected);
  validateDirectory(canonical, label);
  return canonical;
}

function captureAncestorIdentities(root, candidate, label, directories) {
  const resolvedRoot = path.resolve(root);
  const resolved = assertInside(resolvedRoot, candidate, label);
  const parent = path.dirname(resolved);
  const relativeParent = path.relative(resolvedRoot, parent);
  const identities = [[resolvedRoot, validateDirectory(resolvedRoot, `${label} root`)]];
  if (relativeParent && relativeParent !== ".") {
    let current = resolvedRoot;
    for (const segment of relativeParent.split(path.sep)) {
      current = path.join(current, segment);
      identities.push([current, validateDirectory(current, `${label} ancestor`)]);
    }
  }
  for (const [pathname, identity] of identities) {
    if (directories) directories.set(path.relative(resolvedRoot, pathname).split(path.sep).join("/") || ".", identity);
  }
  return identities;
}

function assertAncestorIdentities(identities, label) {
  for (const [pathname, expected] of identities) {
    if (validateDirectory(pathname, `${label} ancestor`) !== expected) {
      throw new Error(`${label} ancestor identity changed during access`);
    }
  }
}

function readStableRecord(root, pathname, label, directories, maxBytes = MAX_BYTES, budget = createObservationBudget(root), cacheRecord = false) {
  const absolute = assertInside(root, pathname, label);
  const cached = budget.records.get(absolute);
  if (cached) {
    if (cached.bytes.length > maxBytes) throw new Error(`${label} exceeds ${maxBytes} bytes`);
    return cached;
  }
  const ancestors = captureAncestorIdentities(root, absolute, label, directories);
  const before = lstatSync(absolute);
  if (before.isSymbolicLink() || !before.isFile()) throw new Error(`${label} must be a regular non-symlink file`);
  if (before.size > maxBytes) throw new Error(`${label} exceeds ${maxBytes} bytes`);
  reserveObservedBytes(budget, absolute, before.size);
  const beforeIdentity = stableStatIdentity(before);
  const noFollow = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
  const descriptor = openSync(absolute, constants.O_RDONLY | noFollow);
  try {
    const openedBefore = fstatSync(descriptor);
    if (!openedBefore.isFile() || stableStatIdentity(openedBefore) !== beforeIdentity) {
      throw new Error(`${label} changed before it could be opened`);
    }
    if (openedBefore.size > maxBytes) throw new Error(`${label} exceeds ${maxBytes} bytes`);
    const bytes = Buffer.allocUnsafe(openedBefore.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(descriptor, bytes, offset, bytes.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    const openedAfter = fstatSync(descriptor);
    const after = lstatSync(absolute);
    if (
      offset !== openedBefore.size ||
      after.isSymbolicLink() ||
      !after.isFile() ||
      stableStatIdentity(openedAfter) !== stableStatIdentity(openedBefore) ||
      stableStatIdentity(after) !== beforeIdentity
    ) throw new Error(`${label} identity changed during access`);
    assertAncestorIdentities(ancestors, label);
    const record = { bytes: bytes.subarray(0, offset), identity: beforeIdentity, path: absolute };
    budget.identities.set(absolute, beforeIdentity);
    if (cacheRecord) budget.records.set(absolute, record);
    return record;
  } finally {
    closeSync(descriptor);
  }
}

function hashStableFile(root, pathname, label, directories, maxBytes = MAX_BYTES, budget = createObservationBudget(root)) {
  const absolute = assertInside(root, pathname, label);
  const cachedRecord = budget.records.get(absolute);
  if (cachedRecord) {
    if (cachedRecord.bytes.length > maxBytes) throw new Error(`${label} exceeds ${maxBytes} bytes`);
    return { bytes: cachedRecord.bytes.length, sha256: sha256(cachedRecord.bytes), identity: cachedRecord.identity, path: absolute };
  }
  const cachedHash = budget.hashes.get(absolute);
  if (cachedHash) {
    if (cachedHash.bytes > maxBytes) throw new Error(`${label} exceeds ${maxBytes} bytes`);
    return cachedHash;
  }
  const ancestors = captureAncestorIdentities(root, absolute, label, directories);
  const before = lstatSync(absolute);
  if (before.isSymbolicLink() || !before.isFile()) throw new Error(`${label} must be a regular non-symlink file`);
  if (before.size > maxBytes) throw new Error(`${label} exceeds ${maxBytes} bytes`);
  reserveObservedBytes(budget, absolute, before.size);
  const beforeIdentity = stableStatIdentity(before);
  const noFollow = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
  const descriptor = openSync(absolute, constants.O_RDONLY | noFollow);
  try {
    const openedBefore = fstatSync(descriptor);
    if (!openedBefore.isFile() || stableStatIdentity(openedBefore) !== beforeIdentity) throw new Error(`${label} changed before it could be opened`);
    if (openedBefore.size > maxBytes) throw new Error(`${label} exceeds ${maxBytes} bytes`);
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let bytes = 0;
    while (bytes < openedBefore.size) {
      const requested = Math.min(chunk.length, openedBefore.size - bytes, maxBytes - bytes);
      if (requested <= 0) break;
      const count = readSync(descriptor, chunk, 0, requested, null);
      if (count === 0) break;
      hash.update(chunk.subarray(0, count));
      bytes += count;
    }
    const openedAfter = fstatSync(descriptor);
    const after = lstatSync(absolute);
    if (
      bytes !== openedBefore.size ||
      after.isSymbolicLink() ||
      !after.isFile() ||
      stableStatIdentity(openedAfter) !== stableStatIdentity(openedBefore) ||
      stableStatIdentity(after) !== beforeIdentity
    ) throw new Error(`${label} identity changed during access`);
    assertAncestorIdentities(ancestors, label);
    const record = { bytes, sha256: hash.digest("hex"), identity: beforeIdentity, path: absolute };
    budget.identities.set(absolute, beforeIdentity);
    budget.hashes.set(absolute, record);
    return record;
  } finally {
    closeSync(descriptor);
  }
}

function listTree(root, relativeRoot, directories, excludedDirs = new Set(), budget = createObservationBudget(root)) {
  const absoluteRoot = assertInside(root, path.join(root, relativeRoot), relativeRoot);
  if (!existsSync(absoluteRoot)) return [];
  captureAncestorIdentities(root, path.join(absoluteRoot, ".closure-root"), relativeRoot, directories);
  const files = [];
  const visit = (absoluteDir) => {
    const relativeDir = path.relative(root, absoluteDir).split(path.sep).join("/") || ".";
    const directoryIdentity = validateDirectory(absoluteDir, `build input directory ${relativeDir}`);
    directories.set(relativeDir, directoryIdentity);
    for (const entry of readdirSync(absoluteDir, { withFileTypes: true }).sort((a, b) => compareCodeUnits(a.name, b.name))) {
      if (entry.isDirectory() && excludedDirs.has(entry.name)) continue;
      if (entry.name === ".git") throw new Error(`nested Git metadata is not supported in ${relativeRoot}`);
      const absolute = path.join(absoluteDir, entry.name);
      const relative = path.relative(root, absolute).split(path.sep).join("/");
      const stat = lstatSync(absolute);
      if (stat.isSymbolicLink()) throw new Error(`build input symlink is not allowed: ${relative}`);
      if (stat.isDirectory()) visit(absolute);
      else if (stat.isFile()) {
        observeFileEntry(budget, absolute);
        files.push(relative);
      }
      else throw new Error(`build input must be a regular file or directory: ${relative}`);
      if (files.length > MAX_FILES) throw new Error(`build input exceeds ${MAX_FILES} files`);
    }
    if (validateDirectory(absoluteDir, `build input directory ${relativeDir}`) !== directoryIdentity) {
      throw new Error(`build input directory identity changed during traversal: ${relativeDir}`);
    }
  };
  visit(absoluteRoot);
  return files;
}

function optionalRootInputFiles(env) {
  const mode = typeof env.NODE_ENV === "string" && /^[A-Za-z0-9_-]+$/.test(env.NODE_ENV) ? env.NODE_ENV : "production";
  const dotenv = ignoresDotenv(env) ? [] : [".env", ".env.local", `.env.${mode}`, `.env.${mode}.local`];
  return [...dotenv, ".npmrc", ".pnpmfile.cjs", ".gitignore", ".gitattributes"];
}

function selectedMembership(root, trees, canonicalPaths) {
  return {
    trees: trees.map(({ relativeRoot, excludedDirs, files }) => ({
      relativeRoot,
      excludedDirs: [...excludedDirs].sort(),
      files: [...files]
    })),
    canonicalPaths: [...new Set(canonicalPaths)].sort().map((relativePath) => ({
      relativePath,
      present: existsSync(assertInside(root, path.join(root, relativePath), `selected input ${relativePath}`))
    }))
  };
}

function assertSelectedMembershipStable(root, membership) {
  const directories = new Map();
  const budget = createObservationBudget(root);
  for (const tree of membership.trees) {
    const files = listTree(root, tree.relativeRoot, directories, new Set(tree.excludedDirs), budget);
    if (stableJson(files) !== stableJson(tree.files)) {
      throw new Error(`selected input membership changed during observation: ${tree.relativeRoot}`);
    }
  }
  for (const expected of membership.canonicalPaths) {
    const pathname = assertInside(root, path.join(root, expected.relativePath), `selected input ${expected.relativePath}`);
    if (existsSync(pathname) !== expected.present) {
      throw new Error(`selected canonical input presence changed during observation: ${expected.relativePath}`);
    }
  }
}

function snapshotPaths(root, paths, directories, entries, budget = createObservationBudget(root)) {
  const snapshot = [];
  for (const relativePath of [...new Set(paths)].sort()) {
    const absolute = assertInside(root, path.join(root, relativePath), relativePath);
    if (!existsSync(absolute)) {
      snapshot.push({ path: relativePath, missing: true });
      continue;
    }
    const record = hashStableFile(root, absolute, `build input ${relativePath}`, directories, MAX_BYTES, budget);
    const item = { path: relativePath, bytes: record.bytes, sha256: record.sha256 };
    snapshot.push(item);
    entries.set(relativePath, { ...item, stableStatIdentity: record.identity, role: "input" });
  }
  return {
    digest: sha256(Buffer.from(stableJson(snapshot))),
    fileCount: snapshot.length,
    totalBytes: snapshot.reduce((sum, entry) => sum + (entry.bytes || 0), 0)
  };
}

function regularFile(pathname, label) {
  const stat = lstatSync(pathname);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`${label} must be a regular non-symlink file`);
  return pathname;
}

function regularDirectory(pathname, label) {
  const stat = lstatSync(pathname);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${label} must be a directory, not a symlink`);
  return realpathSync(pathname);
}

function trustedGitExecutable() {
  for (const candidate of trustedGitCandidates()) {
    if (!existsSync(candidate)) continue;
    const stat = lstatSync(candidate);
    if (stat.isFile() && !stat.isSymbolicLink()) return candidate;
  }
  throw new Error("a trusted system Git executable is unavailable");
}

function resolveGitDirectory(metadataRoot) {
  const dotGit = path.join(path.resolve(metadataRoot), ".git");
  const stat = lstatSync(dotGit);
  if (stat.isDirectory() && !stat.isSymbolicLink()) return realpathSync(dotGit);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Git metadata must be a directory or regular gitdir file");
  const match = /^gitdir:\s*(.+)\s*$/i.exec(readFileSync(dotGit, "utf8"));
  if (!match) throw new Error("Git metadata file is malformed");
  return regularDirectory(path.resolve(path.dirname(dotGit), match[1]), "resolved Git directory");
}

function resolveCommonGitDirectory(gitDirectory) {
  const commonDirFile = path.join(gitDirectory, "commondir");
  if (!existsSync(commonDirFile)) return gitDirectory;
  regularFile(commonDirFile, "Git commondir");
  return regularDirectory(path.resolve(gitDirectory, readFileSync(commonDirFile, "utf8").trim()), "resolved common Git directory");
}

function resolveHeadObjectId(gitDirectory, commonDirectory) {
  const headText = readFileSync(regularFile(path.join(gitDirectory, "HEAD"), "Git HEAD"), "utf8").trim();
  if (/^[a-f0-9]{40,64}$/i.test(headText)) return headText.toLowerCase();
  const match = /^ref:\s*(refs\/[A-Za-z0-9._\/-]+)$/.exec(headText);
  if (!match || match[1].includes("..") || match[1].includes("//")) throw new Error("Git HEAD is not a safe ref or object id");
  for (const root of [gitDirectory, commonDirectory]) {
    const refPath = path.resolve(root, match[1]);
    assertInside(root, refPath, "Git HEAD ref");
    if (!existsSync(refPath)) continue;
    const objectId = readFileSync(regularFile(refPath, "Git HEAD ref"), "utf8").trim();
    if (/^[a-f0-9]{40,64}$/i.test(objectId)) return objectId.toLowerCase();
    throw new Error("Git HEAD ref does not contain an object id");
  }
  const packedRefs = path.join(commonDirectory, "packed-refs");
  if (existsSync(packedRefs)) {
    const line = readFileSync(regularFile(packedRefs, "packed Git refs"), "utf8").split(/\r?\n/).find((candidate) => candidate.endsWith(` ${match[1]}`));
    const objectId = line && line.split(" ", 1)[0];
    if (objectId && /^[a-f0-9]{40,64}$/i.test(objectId)) return objectId.toLowerCase();
  }
  throw new Error("Git HEAD ref cannot be resolved from repository data");
}

function copyOptionalGitData(source, target, label) {
  if (!existsSync(source)) return;
  regularFile(source, label);
  mkdirSync(path.dirname(target), { recursive: true });
  copyFileSync(source, target);
}

function isolatedGitEnvironment(controlDirectory, objectDirectory) {
  const emptyHooks = path.join(controlDirectory, "hooks");
  const emptyObjects = path.join(controlDirectory, "objects");
  mkdirSync(emptyHooks);
  mkdirSync(emptyObjects);
  mkdirSync(path.join(controlDirectory, "refs", "heads"), { recursive: true });
  mkdirSync(path.join(controlDirectory, "refs", "tags"), { recursive: true });
  for (const name of ["alternates", "http-alternates"]) {
    if (existsSync(path.join(objectDirectory, "info", name))) throw new Error(`Git object ${name} is not allowed during provenance verification`);
  }
  const env = {};
  for (const key of ["PATH", "TMPDIR", "TMP", "TEMP"]) if (typeof process.env[key] === "string") env[key] = process.env[key];
  return {
    ...env,
    HOME: controlDirectory,
    XDG_CONFIG_HOME: controlDirectory,
    LANG: "C",
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "4",
    GIT_CONFIG_KEY_0: "core.fsmonitor",
    GIT_CONFIG_VALUE_0: "false",
    GIT_CONFIG_KEY_1: "core.hooksPath",
    GIT_CONFIG_VALUE_1: emptyHooks,
    GIT_CONFIG_KEY_2: "core.attributesFile",
    GIT_CONFIG_VALUE_2: "/dev/null",
    GIT_CONFIG_KEY_3: "core.excludesFile",
    GIT_CONFIG_VALUE_3: "/dev/null",
    GIT_COMMON_DIR: controlDirectory,
    GIT_INDEX_FILE: path.join(controlDirectory, "index"),
    GIT_OBJECT_DIRECTORY: emptyObjects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: objectDirectory,
    GIT_ATTR_NOSYSTEM: "1",
    GIT_PROTOCOL_FROM_USER: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_EXTERNAL_DIFF: "",
    GIT_PAGER: "cat",
    GIT_EDITOR: "true",
    GIT_SEQUENCE_EDITOR: "true",
    GIT_ASKPASS: "true",
    SSH_ASKPASS: "true"
  };
}

function gitIntentToAddPaths(trackedPathsRaw, debugRaw) {
  const trackedPaths = trackedPathsRaw.split("\0").filter(Boolean);
  const intentToAddPaths = new Set();
  let cursor = 0;
  for (let index = 0; index < trackedPaths.length; index += 1) {
    const pathname = trackedPaths[index];
    const marker = `${pathname}\0`;
    if (!debugRaw.startsWith(marker, cursor)) throw new Error("Git index debug output does not match the tracked path order");
    const metadataStart = cursor + marker.length;
    const nextMarker = index + 1 < trackedPaths.length ? `${trackedPaths[index + 1]}\0` : null;
    const metadataEnd = nextMarker === null ? debugRaw.length : debugRaw.indexOf(nextMarker, metadataStart);
    if (metadataEnd < 0) throw new Error("Git index debug output is incomplete");
    const metadata = debugRaw.slice(metadataStart, metadataEnd);
    const flags = /\tflags: ([0-9a-f]+)\n$/i.exec(metadata);
    if (!flags) throw new Error(`Git index flags are unavailable for ${pathname}`);
    if ((Number.parseInt(flags[1], 16) & GIT_INDEX_FLAG_INTENT_TO_ADD) !== 0) intentToAddPaths.add(pathname);
    cursor = metadataEnd;
  }
  return intentToAddPaths;
}

function gitIdentity(root, statusPaths, metadataRoot = root) {
  const gitDirectory = resolveGitDirectory(metadataRoot);
  const commonDirectory = resolveCommonGitDirectory(gitDirectory);
  const objectDirectory = regularDirectory(path.join(commonDirectory, "objects"), "Git object directory");
  const indexPath = regularFile(path.join(gitDirectory, "index"), "Git index");
  const head = resolveHeadObjectId(gitDirectory, commonDirectory);
  const gitExecutable = trustedGitExecutable();
  const controlDirectory = mkdtempSync(path.join(os.tmpdir(), "serai-provenance-git-"));
  try {
    writeFileSync(path.join(controlDirectory, "config"), "[core]\n\trepositoryformatversion = 0\n\tbare = false\n", { flag: "wx" });
    writeFileSync(path.join(controlDirectory, "HEAD"), `${head}\n`, { flag: "wx" });
    copyFileSync(indexPath, path.join(controlDirectory, "index"));
    copyOptionalGitData(path.join(commonDirectory, "info", "exclude"), path.join(controlDirectory, "info", "exclude"), "Git info/exclude");
    copyOptionalGitData(path.join(commonDirectory, "info", "attributes"), path.join(controlDirectory, "info", "attributes"), "Git info/attributes");
    const env = isolatedGitEnvironment(controlDirectory, objectDirectory);
    const git = (args, input) => execFileSync(gitExecutable, ["--no-optional-locks", "--git-dir", controlDirectory, "--work-tree", root, ...args], {
      cwd: root,
      env,
      encoding: "utf8",
      input,
      stdio: ["pipe", "pipe", "pipe"]
    });
    const trackedPaths = git(["ls-files", "-z", "--", ...statusPaths]);
    const statusArgs = ["-c", "submodule.recurse=false", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--ignore-submodules=all", "--", ...statusPaths];
    if (trackedPaths.length > 0) {
      const intentToAddPaths = gitIntentToAddPaths(trackedPaths, git(["ls-files", "--debug", "-z", "--", ...statusPaths]));
      for (const flag of ["--no-assume-unchanged", "--no-skip-worktree", "--no-fsmonitor-valid"]) {
        git(["update-index", flag, "-z", "--stdin"], trackedPaths);
      }
      const trackedIndexEntries = git(["ls-files", "--stage", "-z", "--", ...statusPaths]).split("\0").filter(Boolean);
      const statResetEntries = trackedIndexEntries.filter((entry) => !intentToAddPaths.has(entry.slice(entry.indexOf("\t") + 1)));
      if (statResetEntries.length > 0) git(["update-index", "-z", "--index-info"], `${statResetEntries.join("\0")}\0`);
    }
    const status = git(statusArgs);
    const records = status.split("\0").filter(Boolean).sort(compareCodeUnits);
    return {
      head,
      dirty: records.length > 0,
      dirtyDigest: sha256(Buffer.from(records.join("\0"))),
      indexSha256: sha256(readFileSync(path.join(controlDirectory, "index")))
    };
  } finally {
    rmSync(controlDirectory, { recursive: true, force: true });
  }
}

function buildEnvironmentSnapshot(env) {
  const keys = Object.keys(env).filter((key) => key.startsWith("NEXT_PUBLIC_") || ["NODE_ENV", "SERAI_FORCE_DEMO", "SERAI_IGNORE_DOTENV"].includes(key)).sort();
  const hashedValues = Object.fromEntries(keys.map((key) => [key, sha256(Buffer.from(env[key] || ""))]));
  return { digest: sha256(Buffer.from(stableJson(hashedValues))), keyCount: keys.length };
}

function dependencyNames(webPackage) {
  if (!webPackage || typeof webPackage !== "object" || Array.isArray(webPackage)) throw new Error("apps/web/package.json must be an object");
  const names = [...new Set([...Object.keys(webPackage.dependencies || {}), ...Object.keys(webPackage.devDependencies || {})])].filter((name) => name !== "@serai/core").sort();
  for (const name of names) if (!/^(?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+$/.test(name)) throw new Error(`unsafe dependency name: ${name}`);
  return names;
}

function readContainedDependencyRecord(root, pathname, label, directories, budget) {
  const unresolved = assertInside(root, pathname, label);
  const real = realpathSync(unresolved);
  assertInside(root, real, label);
  return readStableRecord(root, real, label, directories, MAX_CONTROL_JSON_BYTES, budget, true);
}

function collectInput(rootInput, env = process.env, observationBudget, declaredControls = []) {
  const root = canonicalRoot(rootInput);
  // Verification/budget review must obey the same no-dotenv contract as the build.
  assertReviewEnvironment(path.join(root, "apps/web"), env);
  const budget = observationBudget || createObservationBudget(root);
  const directories = new Map([[".", validateDirectory(root, "build input root")]]);
  const entries = new Map();
  const webFiles = listTree(root, "apps/web", directories, EXCLUDED_WEB_DIRS, budget);
  const coreSourceFiles = listTree(root, "packages/core/src", directories, new Set(), budget);
  const coreDistFiles = listTree(root, "packages/core/dist", directories, new Set(), budget);
  if (coreDistFiles.length === 0) throw new Error("packages/core/dist is missing; rebuild @serai/core before the web build");
  const optional = optionalRootInputFiles(env);
  const membership = selectedMembership(root, [
    { relativeRoot: "apps/web", excludedDirs: EXCLUDED_WEB_DIRS, files: webFiles },
    { relativeRoot: "packages/core/src", excludedDirs: new Set(), files: coreSourceFiles },
    { relativeRoot: "packages/core/dist", excludedDirs: new Set(), files: coreDistFiles }
  ], [...CORE_INPUT_FILES, ...ROOT_INPUT_FILES, ...optional]);
  for (const control of declaredControls) {
    readStableRecord(root, path.join(root, control.relativePath), control.label, directories, MAX_CONTROL_JSON_BYTES, budget, true);
  }
  const webPackageRecord = readStableRecord(root, path.join(root, "apps/web/package.json"), "apps/web/package.json", directories, MAX_CONTROL_JSON_BYTES, budget, true);
  const web = snapshotPaths(root, webFiles, directories, entries, budget);
  const coreSource = snapshotPaths(root, [...coreSourceFiles, ...CORE_INPUT_FILES], directories, entries, budget);
  const coreDist = snapshotPaths(root, coreDistFiles, directories, entries, budget);
  const dependencyInputs = snapshotPaths(root, [...ROOT_INPUT_FILES, ...optional], directories, entries, budget);
  const webPackage = JSON.parse(webPackageRecord.bytes.toString("utf8"));
  const dependencyEntries = [];
  let parsedControlBytes = webPackageRecord.bytes.length;
  for (const name of dependencyNames(webPackage)) {
    const relativePath = `apps/web/node_modules/${name}/package.json`;
    const record = readContainedDependencyRecord(root, path.join(root, relativePath), `dependency manifest ${name}`, directories, budget);
    const manifest = JSON.parse(record.bytes.toString("utf8"));
    parsedControlBytes += record.bytes.length;
    const item = { name, version: manifest.version || "unknown", manifestSha256: sha256(record.bytes) };
    dependencyEntries.push(item);
    entries.set(relativePath, { path: relativePath, bytes: record.bytes.length, sha256: item.manifestSha256, stableStatIdentity: record.identity, role: "dependency" });
  }
  const resolvedDependencies = { digest: sha256(Buffer.from(stableJson(dependencyEntries))), packageCount: dependencyEntries.length };
  const environment = buildEnvironmentSnapshot(env);
  const statusPaths = ["apps/web", "packages/core/src", "packages/core/dist", "packages/core/package.json", "packages/core/tsconfig.json", ...ROOT_INPUT_FILES, ...optional];
  const git = gitIdentity(root, [...new Set(statusPaths)], root);
  const digest = sha256(Buffer.from(stableJson({
    web: web.digest,
    coreSource: coreSource.digest,
    coreDist: coreDist.digest,
    dependencyInputs: dependencyInputs.digest,
    resolvedDependencies: resolvedDependencies.digest,
    environment: environment.digest,
    git
  })));
  return {
    root,
    budget,
    directories,
    entries,
    membership,
    parsedControlBytes,
    statusPaths,
    snapshot: { digest, git, web, coreSource, coreDist, dependencyInputs, resolvedDependencies, environment }
  };
}

function captureOutput(root, directories, entries, canonicalBudgets, retainFacts = true, budget = createObservationBudget(root)) {
  const maxBudget = Math.max(...Object.values(canonicalBudgets));
  if (!Number.isFinite(maxBudget) || maxBudget <= 0) throw new Error("canonical web budgets are unavailable");
  const maxAssetBytes = Math.floor(maxBudget * 1024);
  const buildIdPath = path.join(root, "apps/web", WEB_BUILD_ID_PATH);
  const buildIdRecord = readStableRecord(root, buildIdPath, "Next BUILD_ID", directories, MAX_CONTROL_JSON_BYTES, budget, true);
  const buildId = buildIdRecord.bytes.toString("utf8").trim();
  if (!buildId) throw new Error("Next BUILD_ID is empty");
  const manifestPath = path.join(root, "apps/web", WEB_BUILD_MANIFEST_PATH);
  const manifestRecord = readStableRecord(root, manifestPath, "Next app-build-manifest", directories, MAX_CONTROL_JSON_BYTES, budget, true);
  const manifest = JSON.parse(manifestRecord.bytes.toString("utf8"));
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest) || !manifest.pages || typeof manifest.pages !== "object" || Array.isArray(manifest.pages)) {
    throw new Error("Next app-build-manifest pages are missing");
  }
  const assetPaths = [...new Set(Object.values(manifest.pages).flatMap((assets) => Array.isArray(assets) ? assets : []))].sort();
  if (assetPaths.length === 0) throw new Error("Next app-build-manifest contains no assets");
  const assetFacts = {};
  const outputAssets = [];
  for (const assetPath of assetPaths) {
    if (typeof assetPath !== "string" || !assetPath || path.isAbsolute(assetPath) || /^[a-z][a-z0-9+.-]*:/i.test(assetPath)) throw new Error(`unsafe build asset path: ${String(assetPath)}`);
    const relativePath = `apps/web/.next/${assetPath}`;
    const record = readStableRecord(root, path.join(root, relativePath), `Next build asset ${assetPath}`, directories, maxAssetBytes, budget);
    if (record.bytes.length === 0) throw new Error(`Next build asset is empty: ${assetPath}`);
    const digest = sha256(record.bytes);
    outputAssets.push({ path: assetPath, bytes: record.bytes.length, sha256: digest });
    if (retainFacts) assetFacts[assetPath] = deepFreeze({
      path: assetPath,
      bytes: record.bytes.length,
      gzipBytes: gzipSync(record.bytes).length,
      brotliBytes: brotliCompressSync(record.bytes).length,
      sha256: digest
    });
    entries.set(relativePath, { path: relativePath, bytes: record.bytes.length, sha256: digest, stableStatIdentity: record.identity, role: "asset" });
  }
  const manifestSha256 = sha256(manifestRecord.bytes);
  entries.set("apps/web/.next/BUILD_ID", { path: "apps/web/.next/BUILD_ID", bytes: buildIdRecord.bytes.length, sha256: sha256(buildIdRecord.bytes), stableStatIdentity: buildIdRecord.identity, role: "control" });
  entries.set("apps/web/.next/app-build-manifest.json", { path: "apps/web/.next/app-build-manifest.json", bytes: manifestRecord.bytes.length, sha256: manifestSha256, stableStatIdentity: manifestRecord.identity, role: "control" });
  const output = {
    digest: sha256(Buffer.from(stableJson({ buildId, manifestSha256, assets: outputAssets }))),
    buildId,
    buildIdSha256: sha256(buildIdRecord.bytes),
    manifestSha256,
    assetCount: outputAssets.length,
    assetBytes: outputAssets.reduce((sum, asset) => sum + asset.bytes, 0)
  };
  return {
    output,
    manifest: retainFacts ? deepFreeze(manifest) : undefined,
    assetFacts: deepFreeze(assetFacts),
    parsedControlBytes: manifestRecord.bytes.length
  };
}

function recordControl(root, relativePath, label, directories, entries, parsedBudget, parse = true, budget = createObservationBudget(root)) {
  const record = readStableRecord(root, path.join(root, relativePath), label, directories, MAX_CONTROL_JSON_BYTES, budget, true);
  parsedBudget.value += record.bytes.length;
  if (parsedBudget.value > MAX_PARSED_CONTROL_BYTES) throw new Error(`parsed control data exceeds ${MAX_PARSED_CONTROL_BYTES} bytes`);
  const parsed = parse ? JSON.parse(record.bytes.toString("utf8")) : undefined;
  entries.set(relativePath, { path: relativePath, bytes: record.bytes.length, sha256: sha256(record.bytes), stableStatIdentity: record.identity, role: "control" });
  return { parsed: deepFreeze(parsed), sha256: sha256(record.bytes) };
}

function normalizedReportPath(root, reportPath) {
  const absolute = path.isAbsolute(reportPath) ? path.resolve(reportPath) : path.resolve(root, reportPath);
  assertInside(root, absolute, "web budget report");
  const relative = path.relative(root, absolute).split(path.sep).join("/");
  if (!relative) throw new Error("web budget report must be a file below the artifact root");
  return relative;
}

function closureDigest(rootIdentity, directories, entries, git) {
  return sha256(Buffer.from(stableJson({
    rootIdentity,
    directories: [...directories.entries()].sort(([a], [b]) => compareCodeUnits(a, b)),
    entries: [...entries.values()].sort((a, b) => compareCodeUnits(a.path, b.path)),
    git
  })));
}

function assertObservationStable(root, directories, budget) {
  for (const [relativePath, expected] of directories) {
    const pathname = relativePath === "." ? root : path.join(root, relativePath);
    if (validateDirectory(pathname, `artifact observation directory ${relativePath}`) !== expected) {
      throw new Error(`artifact observation directory identity changed during access: ${relativePath}`);
    }
  }
  for (const [pathname, expected] of budget.identities) {
    const relativePath = path.relative(root, pathname).split(path.sep).join("/");
    const after = lstatSync(pathname);
    if (after.isSymbolicLink() || !after.isFile() || stableStatIdentity(after) !== expected) {
      throw new Error(`artifact observation file identity changed during access: ${relativePath}`);
    }
  }
}

function assertInputClosureStable(input) {
  const git = gitIdentity(input.root, input.statusPaths, input.root);
  if (stableJson(git) !== stableJson(input.snapshot.git)) {
    throw new Error("selected input Git identity changed during observation");
  }
  assertSelectedMembershipStable(input.root, input.membership);
  assertObservationStable(input.root, input.directories, input.budget);
}

function harnessIdentityFromEntries(entries) {
  const paths = [
    "apps/web/scripts/check-build-budgets.mjs",
    "apps/web/scripts/build-provenance.mjs",
    "apps/web/scripts/build-observation.cjs"
  ].sort();
  const snapshot = paths.map((relativePath) => {
    const entry = entries.get(relativePath);
    if (!entry) return { path: relativePath, missing: true };
    return { path: relativePath, bytes: entry.bytes, sha256: entry.sha256 };
  });
  return sha256(Buffer.from(stableJson(snapshot)));
}

function captureWebArtifact(rootInput, reportPathInput, env, canonicalBudgets, retainFacts) {
  const root = canonicalRoot(rootInput, "artifact root");
  const budget = createObservationBudget(root);
  const reportPath = normalizedReportPath(root, reportPathInput);
  const input = collectInput(root, env, budget, [{ relativePath: reportPath, label: "web budget report" }]);
  const { directories, entries } = input;
  const rootIdentity = validateDirectory(root, "artifact root");
  const parsedBudget = { value: input.parsedControlBytes };
  const provenancePath = `apps/web/${WEB_BUILD_PROVENANCE_PATH}`;
  const provenance = recordControl(root, provenancePath, "build provenance", directories, entries, parsedBudget, retainFacts, budget);
  const report = recordControl(root, reportPath, "web budget report", directories, entries, parsedBudget, retainFacts, budget);
  const output = captureOutput(root, directories, entries, canonicalBudgets, retainFacts, budget);
  parsedBudget.value += output.parsedControlBytes;
  if (parsedBudget.value > MAX_PARSED_CONTROL_BYTES) throw new Error(`parsed control data exceeds ${MAX_PARSED_CONTROL_BYTES} bytes`);
  assertInputClosureStable(input);
  if (entries.size > MAX_FILES) throw new Error(`artifact observation exceeds ${MAX_FILES} files`);
  const foldedPaths = new Set();
  for (const entryPath of entries.keys()) {
    const folded = entryPath.normalize("NFC").toLocaleLowerCase("en-US");
    if (foldedPaths.has(folded)) throw new Error(`artifact observation contains an ambiguous path: ${entryPath}`);
    foldedPaths.add(folded);
  }
  const totalBytes = [...entries.values()].reduce((sum, entry) => sum + entry.bytes, 0);
  if (totalBytes > MAX_BYTES) throw new Error(`artifact observation exceeds ${MAX_BYTES} bytes`);
  const publicObservation = {
    schemaVersion: "serai.web-artifact-observation.v1",
    root,
    rootIdentity,
    directoryIdentities: [...directories.entries()].sort(([a], [b]) => compareCodeUnits(a, b)),
    entries: [...entries.values()].sort((a, b) => compareCodeUnits(a.path, b.path)),
    closureDigest: closureDigest(rootIdentity, directories, entries, input.snapshot.git),
    harnessIdentity: harnessIdentityFromEntries(entries),
    input: deepFreeze(input.snapshot),
    output: deepFreeze(output.output),
    provenance: provenance.parsed,
    provenanceSha256: provenance.sha256,
    report: report.parsed,
    reportPath,
    reportSha256: report.sha256,
    manifest: output.manifest,
    assetFacts: output.assetFacts
  };
  return deepFreeze(publicObservation);
}

function captureWebArtifactObservation(rootInput, reportPathInput, env = process.env, canonicalBudgets) {
  return captureWebArtifact(rootInput, reportPathInput, env, canonicalBudgets, true);
}

function captureWebArtifactEndState(rootInput, reportPathInput, env = process.env, canonicalBudgets) {
  const observation = captureWebArtifact(rootInput, reportPathInput, env, canonicalBudgets, false);
  return deepFreeze({
    root: observation.root,
    rootIdentity: observation.rootIdentity,
    directoryIdentities: observation.directoryIdentities,
    entries: observation.entries,
    closureDigest: observation.closureDigest,
    git: observation.input.git
  });
}

function computeCoreSourceSnapshot(rootInput) {
  const root = canonicalRoot(rootInput);
  const budget = createObservationBudget(root);
  const directories = new Map([[".", validateDirectory(root, "build input root")]]);
  const entries = new Map();
  const coreSourceFiles = listTree(root, "packages/core/src", directories, new Set(), budget);
  const membership = selectedMembership(root, [
    { relativeRoot: "packages/core/src", excludedDirs: new Set(), files: coreSourceFiles }
  ], CORE_INPUT_FILES);
  const snapshot = snapshotPaths(root, [...coreSourceFiles, ...CORE_INPUT_FILES], directories, entries, budget);
  assertSelectedMembershipStable(root, membership);
  assertObservationStable(root, directories, budget);
  return snapshot;
}

function computeWebBuildInputSnapshot(rootInput, env = process.env) {
  const input = collectInput(rootInput, env);
  assertInputClosureStable(input);
  return input.snapshot;
}

function computeWebBuildOutputSnapshot(rootInput) {
  const root = canonicalRoot(rootInput);
  const budget = createObservationBudget(root);
  const directories = new Map([[".", validateDirectory(root, "build output root")]]);
  const entries = new Map();
  return captureOutput(root, directories, entries, { canonical: 1024 * 1024 }, false, budget).output;
}

function measurementHarnessIdentity(rootInput) {
  const root = canonicalRoot(rootInput);
  const budget = createObservationBudget(root);
  const directories = new Map([[".", validateDirectory(root, "measurement harness root")]]);
  const entries = new Map();
  return snapshotPaths(root, [
    "apps/web/scripts/check-build-budgets.mjs",
    "apps/web/scripts/build-provenance.mjs",
    "apps/web/scripts/build-observation.cjs"
  ], directories, entries, budget).digest;
}

module.exports = {
  WEB_BUILD_PROVENANCE_SCHEMA,
  WEB_BUILD_PROVENANCE_PATH,
  WEB_BUILD_MANIFEST_PATH,
  WEB_BUILD_ID_PATH,
  captureWebArtifactObservation,
  captureWebArtifactEndState,
  computeCoreSourceSnapshot,
  computeWebBuildInputSnapshot,
  computeWebBuildOutputSnapshot,
  compareCodeUnits,
  REVIEW_ENVIRONMENT_REFUSAL,
  assertReviewEnvironment,
  ignoresDotenv,
  measurementHarnessIdentity,
  sha256,
  stableJson,
  trustedGitCandidates
};
