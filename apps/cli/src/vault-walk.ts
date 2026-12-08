import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import {
  matchesAnyGlob,
  mergeContextSourceExcludeGlobs,
  obsidianFrontmatterMetadata,
  parseObsidianLinks,
  redactSecretsForEmbedding,
  sha256,
  splitObsidianFrontmatter,
  type CurrentVaultManifest,
  type CurrentVaultManifestEntry
} from "@serai/core";

export interface VaultWalkFile {
  path: string;
  absolutePath: string;
  body: string;
  title: string;
  metadata: Record<string, unknown>;
  entry: CurrentVaultManifestEntry;
}

export interface VaultWalkSkip {
  path: string;
  reason: string;
  detail?: string;
}

export interface VaultWalkResult {
  root: string;
  manifest: CurrentVaultManifest;
  files: VaultWalkFile[];
  skipped: VaultWalkSkip[];
  warnings: string[];
}

export interface WalkVaultOptions {
  maxBytes?: number;
  includeGlobs?: string[];
  excludeGlobs?: string[];
  // Top-level folders to skip entirely — the hub-owned export namespace lives here so an exported
  // note can never round-trip back into the hub as a source-managed document.
  excludeTopDirs?: string[];
}

const DEFAULT_MAX_BYTES = 1024 * 1024;
const SKIP_DIRS = new Set([".git", "node_modules"]);

function vaultRel(root: string, path: string): string {
  return relative(root, path).replace(/\\/g, "/");
}

function shouldSkipDir(name: string): boolean {
  return SKIP_DIRS.has(name) || name.startsWith(".obsidian") || name === "private";
}

function skipReasonForNonMarkdown(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".canvas")) return "canvas";
  if (lower.endsWith(".excalidraw")) return "excalidraw";
  return "attachment";
}

function titleFromBody(path: string, body: string, frontmatter: Record<string, unknown> | null): string {
  const frontmatterTitle = frontmatter?.title;
  if (typeof frontmatterTitle === "string" && frontmatterTitle.trim()) return frontmatterTitle.trim();
  for (const line of body.split("\n")) {
    const h1 = /^#\s+(.+?)\s*$/.exec(line)?.[1]?.trim();
    if (h1) return h1;
  }
  return basename(path).replace(/\.md$/i, "");
}

function embeddedAttachmentSkips(notePath: string, body: string): VaultWalkSkip[] {
  return parseObsidianLinks(body)
    .filter((link) => link.embedded && /\.[A-Za-z0-9]{1,12}$/i.test(link.documentTarget) && !/\.md$/i.test(link.documentTarget))
    .map((link) => ({
      // Key the skip by the ATTACHMENT target, not the embedding note's path: the note itself was
      // imported (it is in walk.files), so keying by notePath made the persisted skipped map report
      // a synced note as skipped and inflated vaultStatus().skippedCount. The note goes in detail.
      path: link.documentTarget,
      reason: "embedded-attachment",
      detail: notePath
    }));
}

export function walkVault(rootPath: string, opts: WalkVaultOptions = {}): VaultWalkResult {
  const root = resolve(rootPath);
  const rootReal = realpathSync(root);
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const excludeTopDirs = new Set(opts.excludeTopDirs ?? []);
  const excludeGlobs = mergeContextSourceExcludeGlobs(opts.excludeGlobs);
  const files: VaultWalkFile[] = [];
  const skipped: VaultWalkSkip[] = [];
  const warnings: string[] = [];

  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const absolutePath = join(dir, entry.name);
      const relPath = vaultRel(root, absolutePath);
      if (entry.isDirectory()) {
        if (shouldSkipDir(entry.name)) continue;
        if (dir === root && excludeTopDirs.has(entry.name)) continue;
        visit(absolutePath);
        continue;
      }

      const stat = lstatSync(absolutePath);
      if (stat.isSymbolicLink()) {
        let real: string | undefined;
        try {
          real = realpathSync(absolutePath);
        } catch {
          // Broken links are still unsafe for import.
        }
        skipped.push({ path: relPath, reason: "symlink", detail: real && real.startsWith(rootReal) ? "symlinked file skipped" : "symlink escapes or cannot be resolved" });
        continue;
      }
      if (!stat.isFile()) continue;
      if (!relPath.toLowerCase().endsWith(".md")) {
        skipped.push({ path: relPath, reason: skipReasonForNonMarkdown(relPath) });
        continue;
      }
      if (stat.size > maxBytes) {
        skipped.push({ path: relPath, reason: "too-large", detail: `${stat.size} bytes exceeds ${maxBytes}` });
        continue;
      }
      // POSIX filenames can contain backslashes. Match actual filesystem segments,
      // and retain exclusions on the legacy display path as an additional floor.
      const globPath = relative(root, absolutePath).split(sep).join("/");
      const excludedByGlob =
        matchesAnyGlob(excludeGlobs, globPath) ||
        (globPath !== relPath && matchesAnyGlob(excludeGlobs, relPath));
      // The default Markdown include is already enforced by the case-insensitive file-type
      // floor above; preserve its existing .MD support while applying narrower caller globs.
      if (
        (opts.includeGlobs !== undefined && !opts.includeGlobs.includes("**/*.md") && !matchesAnyGlob(opts.includeGlobs, globPath)) ||
        excludedByGlob
      ) {
        skipped.push({ path: relPath, reason: "excluded-by-glob" });
        continue;
      }

      const raw = readFileSync(absolutePath, "utf8");
      const parsed = splitObsidianFrontmatter(raw);
      const metadata = obsidianFrontmatterMetadata(parsed);
      const secretProbe = redactSecretsForEmbedding(`${parsed.raw ?? ""}\n${parsed.body}`);
      if (secretProbe.redacted) {
        skipped.push({ path: relPath, reason: "secret", detail: secretProbe.types.join(", ") });
        continue;
      }
      const title = titleFromBody(relPath, parsed.body, parsed.data);
      const bodyHash = sha256(parsed.body);
      const frontmatterHash = parsed.raw === null ? undefined : sha256(parsed.raw);
      const manifestEntry: CurrentVaultManifestEntry = {
        contentHash: bodyHash,
        bodyHash,
        frontmatterHash,
        byteLength: Buffer.byteLength(raw, "utf8"),
        title,
        aliases: parsed.normalized.aliases,
        tags: parsed.normalized.tags,
        stableChunkKeys: []
      };
      files.push({
        path: relPath,
        absolutePath,
        body: parsed.body,
        title,
        metadata: {
          ...metadata,
          vault: {
            path: relPath,
            bodyHash,
            frontmatterHash
          }
        },
        entry: manifestEntry
      });
      skipped.push(...embeddedAttachmentSkips(relPath, parsed.body));
      if (parsed.parseError) warnings.push(`${relPath}: malformed frontmatter imported as body-only metadata`);
    }
  };

  visit(root);
  files.sort((left, right) => left.path.localeCompare(right.path));
  const manifest: CurrentVaultManifest = {};
  for (const file of files) manifest[file.path] = file.entry;
  return { root, manifest, files, skipped, warnings };
}
