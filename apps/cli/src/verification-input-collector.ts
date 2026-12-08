/**
 * Host collection for Orvant C4, inspired by karantina.py:29,87,98,116 and
 * skills/orvant/scripts/core.py:1113 (MIT notice in this package's NOTICE).
 * Kept off boot/hook graphs. Future governed runner integration loads this lazily.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { isVerificationInputPath, verificationCacheKey } from "@serai/core/verification";
import type { VerificationInputFile, VerificationInputManifest } from "@serai/core/verification";

export interface VerificationCollectionInput {
  /** Host-admitted project root; collection refuses a nested or symlinked root. */
  repoRoot: string;
  identity: Omit<VerificationInputManifest, "files">;
  files: Omit<VerificationInputFile, "digest">[];
  /** Baseline reads immutable objects; pre/post observations read actual executed bytes. */
  observation: "pinned" | "worktree";
}

const runFile = promisify(execFile);
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const refusal = () => new Error("Verification input collection refused.");
const missing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException)?.code ?? "");

/** Read-only, bounded collection. It grants no execution, review or baseline-update authority.
 * Digest checks detect observed drift, not concurrent same-user filesystem substitution.
 */
export async function collectVerificationInputManifest(input: VerificationCollectionInput): Promise<VerificationInputManifest> {
  try {
    if (!input || !["pinned", "worktree"].includes(input.observation) || typeof input.repoRoot !== "string" ||
      !Array.isArray(input.files)) throw refusal();
    // Validate all identity/selector bounds before launching a child or opening project files.
    // Do not read private source bodies from malformed requests.
    const selected = input.files.map((file) => {
      if (!file || Object.keys(file).length !== 3 || !isVerificationInputPath(file.path) ||
        file.source !== (file.role === "input" ? "head" : "base")) throw refusal();
      return { ...file, digest: "0".repeat(64) };
    });
    verificationCacheKey({ ...input.identity, files: selected });
    const identity = { ...input.identity, inputVersions: input.identity.inputVersions.map((version) => ({ ...version })) };
    const declarations = selected.map(({ digest: _digest, ...file }) => file);
    const observation = input.observation;
    const root = resolve(input.repoRoot);
    if ((await lstat(root)).isSymbolicLink() || await realpath(root) !== root) throw refusal();
    // No inherited Git routing, replacement refs, user/system configuration or shell.
    const git = async (args: string[]): Promise<Buffer> => {
      const result = await runFile("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], {
        cwd: root, encoding: "buffer", maxBuffer: MAX_FILE_BYTES, timeout: 10_000,
        env: { PATH: process.env.PATH, HOME: root, LANG: "C", GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1", GIT_LITERAL_PATHSPECS: "1" }
      });
      return result.stdout;
    };
    // Git prints the toplevel with forward slashes on Windows (C:/a/b); resolve() yields the native form.
    // Only an absolute answer is normalized: resolve() would complete an empty or relative one
    // from this process's working directory, and that directory is not Git's answer.
    const toplevel = (await git(["rev-parse", "--show-toplevel"])).toString("utf8").trim();
    if (!isAbsolute(toplevel) || resolve(toplevel) !== root) throw refusal();
    for (const revision of new Set([identity.executionBase, identity.executionHead])) {
      if ((await git(["rev-parse", "--verify", `${revision}^{commit}`])).toString("utf8").trim() !== revision) throw refusal();
    }
    if (observation === "worktree") {
      identity.executionHead = (await git(["rev-parse", "--verify", "HEAD^{commit}"])).toString("utf8").trim();
    }
    let totalBytes = 0;
    const hashBytes = (bytes: Buffer): string => {
      totalBytes += bytes.length;
      if (bytes.length > MAX_FILE_BYTES || totalBytes > MAX_TOTAL_BYTES) throw refusal();
      return createHash("sha256").update(bytes).digest("hex");
    };
    const pinnedDigest = async (file: Omit<VerificationInputFile, "digest">): Promise<string | null> => {
      const revision = file.source === "base" ? identity.executionBase : identity.executionHead;
      const parts = file.path.split("/");
      let blob: string | undefined;
      // Check every ancestor in the immutable tree; never hash a symlink target as a verifier.
      for (let i = 1; i <= parts.length; i++) {
        const prefix = parts.slice(0, i).join("/");
        const entry = (await git(["ls-tree", "-z", "--full-tree", revision, "--", prefix])).toString("utf8");
        if (!entry) return null;
        const match = /^(\d{6}) (blob|tree) ([a-f0-9]{40})\t([^\0]+)\0$/.exec(entry);
        if (!match || match[4] !== prefix) throw refusal();
        if (i < parts.length) { if (match[1] !== "040000" || match[2] !== "tree") throw refusal(); }
        else {
          if (!["100644", "100755"].includes(match[1]!) || match[2] !== "blob") throw refusal();
          blob = match[3];
        }
      }
      if (!blob) throw refusal();
      return hashBytes(await git(["cat-file", "blob", blob]));
    };
    const workingDigest = async (file: Omit<VerificationInputFile, "digest">): Promise<string | null> => {
      const parts = file.path.split("/");
      try {
        for (let i = 1; i <= parts.length; i++) {
          const info = await lstat(join(root, ...parts.slice(0, i)));
          if (info.isSymbolicLink() || (i < parts.length ? !info.isDirectory() : !info.isFile())) throw refusal();
        }
        const handle = await open(join(root, file.path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const before = await handle.stat();
          if (!before.isFile() || before.size > MAX_FILE_BYTES) throw refusal();
          // Bounded read even if the file grows after stat; avoid readFile's unbounded allocation.
          const chunks: Buffer[] = []; let size = 0;
          while (true) {
            const chunk = Buffer.alloc(Math.min(64 * 1024, MAX_FILE_BYTES + 1 - size));
            const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
            if (bytesRead === 0) break;
            size += bytesRead; if (size > MAX_FILE_BYTES) throw refusal();
            chunks.push(chunk.subarray(0, bytesRead));
          }
          const after = await handle.stat();
          if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw refusal();
          return hashBytes(Buffer.concat(chunks, size));
        } finally { await handle.close(); }
      } catch (error) { if (missing(error)) return null; throw error; }
    };
    const files: VerificationInputFile[] = [];
    for (const file of declarations) {
      const digest = observation === "pinned" ? await pinnedDigest(file) : await workingDigest(file);
      files.push({ ...file, digest });
    }
    if (observation === "worktree" &&
      (await git(["rev-parse", "--verify", "HEAD^{commit}"])).toString("utf8").trim() !== identity.executionHead) throw refusal();
    return { ...identity, files };
  } catch { throw refusal(); } // Child stderr/path/content never enters support-facing diagnostics.
}
