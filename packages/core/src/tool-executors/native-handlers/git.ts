import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, posix, relative, sep } from "node:path";
import { promisify } from "node:util";

import { canonicalGitPushUrl } from "../../approvals.js";
import { redactSecretsForEmbedding } from "../../encryption.js";
import type { ToolExecutionInput } from "../../tool-executors.js";
import { booleanField, enumField, stringArrayField, stringField } from "../field-parsers.js";

const execFileAsync = promisify(execFile);
const gitOperations = ["fetch", "ls-remote", "remote-v"] as const;
const allowedInputFields = new Set(["operation", "repoPath", "remote", "refspecs", "prune", "tags"]);
const maxOutputBytes = 1024 * 1024;
const displayControlCharacters = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

type GitOperation = (typeof gitOperations)[number];

function safeGitArgument(value: string, field: string): string {
  if (!value || value.startsWith("-") || /[\0\r\n]/u.test(value)) {
    throw new Error(`git.fetch ${field} must be a non-empty, non-option Git argument without control characters.`);
  }
  return value;
}

function sanitize(value: unknown): string {
  return redactSecretsForEmbedding(typeof value === "string" ? value : String(value ?? "")).text;
}

function rejectUnknownFields(toolInput: Record<string, unknown>): void {
  const unknown = Object.keys(toolInput).filter((field) => !allowedInputFields.has(field));
  if (unknown.length > 0) {
    throw new Error(`git.fetch does not accept input fields: ${unknown.sort().join(", ")}.`);
  }
}

function gitArgsForOperation(operation: GitOperation, toolInput: Record<string, unknown>): {
  args: string[];
  remote?: string;
  refspecs?: string[];
} {
  const remoteInput = stringField(toolInput, "remote");
  const refspecInputs = stringArrayField(toolInput, "refspecs");
  const prune = booleanField(toolInput, "prune");
  const tags = booleanField(toolInput, "tags");

  if (operation === "remote-v") {
    if (remoteInput !== undefined || refspecInputs !== undefined || prune !== undefined || tags !== undefined) {
      throw new Error("git.fetch remote-v accepts only operation and repoPath.");
    }
    return { args: ["remote", "-v"] };
  }

  const remote = safeGitArgument(remoteInput ?? "origin", "remote");
  const refspecs = (refspecInputs ?? []).map((refspec, index) => safeGitArgument(refspec, `refspecs[${index}]`));

  if (operation === "ls-remote") {
    if (prune !== undefined || tags !== undefined) {
      throw new Error("git.fetch ls-remote does not accept prune or tags.");
    }
    return { args: ["ls-remote", "--upload-pack=git-upload-pack", "--", remote, ...refspecs], remote, refspecs };
  }

  if (refspecs.some((refspec) => refspec.includes(":"))) {
    throw new Error("git.fetch fetch does not accept destination refspecs; remote refresh must not rewrite local branches or arbitrary refs.");
  }
  return {
    args: [
      "fetch",
      "--no-recurse-submodules",
      "--upload-pack=git-upload-pack",
      ...(prune === true ? ["--prune"] : []),
      ...(tags === true ? ["--tags"] : []),
      "--",
      remote,
      ...refspecs
    ],
    remote,
    refspecs
  };
}

const pushInputFields = new Set(["repoPath", "remote", "branch", "expectedSha", "pushUrl"]);
export { canonicalGitPushUrl } from "../../approvals.js";

/**
 * Git's own `transport_anonymize_url`: the exact form git prints on a porcelain `To <url>` line.
 * Comparing that line with the anonymized approved URL proves which destination git dialed.
 */
export function gitAnonymizedPushUrl(url: string): string {
  const colon = url.indexOf(":");
  const slash = url.indexOf("/");
  const at = url.indexOf("@");
  if (colon === -1 || (slash !== -1 && slash < colon) || at === -1) return url;
  const anonymous = url.slice(at + 1);
  const schemeEnd = url.indexOf("://");
  if (schemeEnd === -1) return anonymous.includes(":") ? anonymous : url;
  if (!/^[A-Za-z0-9+.-]*$/u.test(url.slice(0, schemeEnd))) return url;
  const pathStart = url.indexOf("/", schemeEnd + 3);
  if (pathStart !== -1 && pathStart < at) return url;
  return `${url.slice(0, schemeEnd + 3)}${anonymous}`;
}

function gitPushEnv(): NodeJS.ProcessEnv {
  // Inherited repository/config variables (GIT_DIR, GIT_CONFIG_COUNT/KEY/VALUE,
  // GIT_CONFIG_PARAMETERS, GIT_SSH_COMMAND, ...) override -C and repository config and can
  // redirect an approved push, so none of them reach the child. Credentials must come from
  // configured helpers or keys, never from GIT_* environment.
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_/i.test(key)) delete env[key];
  }
  return { ...env, GCM_INTERACTIVE: "never", GIT_TERMINAL_PROMPT: "0" };
}

type GitPushExecOptions = { encoding: "utf8"; env: NodeJS.ProcessEnv; maxBuffer: number; timeout: number };

/**
 * Per-push overrides for configuration the approval does not cover. `push.pushOption` values
 * reach the receiving host (GitLab merge_request.* / ci.variable, Gitea repo.private), so the
 * list is cleared. The ssh program is the default `ssh` whatever `core.sshCommand` names (an empty
 * value would make git run an empty command, not the default). No client hook runs, so
 * repository-supplied code neither executes during a governed publish nor writes to its report.
 * The push is never signed, so no `gpg.program` (or `gpg.<format>.program`) runs, and the `ext::`
 * transport, which runs an arbitrary command, is refused whatever `protocol.*.allow` says.
 */
const governedPushConfig = [
  "-c", "push.pushOption=", "-c", "core.sshCommand=ssh", "-c", "core.hooksPath=/dev/null",
  "-c", "push.gpgSign=false", "-c", "protocol.ext.allow=never"
] as const;
/**
 * Global and system configuration belongs to the host. Git also reports `unknown` for some
 * built-in files (Apple's osxkeychain helper); those need origin and filesystem checks.
 */
const hostConfigScopes = new Set(["global", "system"]);

function pathIsWithin(path: string, parent: string): boolean {
  const child = relative(parent, path);
  return child === "" || (!isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`));
}

const darwinCurrentUserHostConfigRoots = ["/Library/Developer", "/Applications/Xcode.app", "/usr"] as const;
/**
 * Not host-managed even though it sits under `/usr`: `/usr/local` is routinely owned and written
 * by the logged-in user (package managers install there), so a file in it is that user's file.
 */
const darwinCurrentUserExcludedRoots = ["/usr/local"] as const;

function posixPathIsWithin(path: string, parent: string): boolean {
  const child = posix.relative(parent, path);
  return child === "" || (!posix.isAbsolute(child) && child !== ".." && !child.startsWith("../"));
}

/**
 * Whether a current-user-owned config file with no reported scope counts as host configuration on
 * macOS. `resolvedFile` must already be a real path (no symlinks, no `..`). Only the toolchain
 * locations Apple's git reads built-in config from qualify; `/usr/local` never does. The exclusion
 * ignores letter case because the default macOS volume does.
 */
export function isDarwinCurrentUserHostConfigPath(resolvedFile: string): boolean {
  if (!posix.isAbsolute(resolvedFile) || posix.normalize(resolvedFile) !== resolvedFile) return false;
  const folded = resolvedFile.toLowerCase();
  if (darwinCurrentUserExcludedRoots.some((root) => posixPathIsWithin(folded, root))) return false;
  return darwinCurrentUserHostConfigRoots.some((root) => posixPathIsWithin(resolvedFile, root));
}

/**
 * Whether the owner of an unscoped config file makes it host configuration: root always does; the
 * current user does only on macOS and only in a toolchain location (never `/usr/local`). A host
 * without a numeric uid has no current-user case. `resolvedFile` must already be a real path.
 */
export function unscopedConfigOwnerIsHost(
  resolvedFile: string,
  ownerUid: number,
  host: { platform: string; uid: number | undefined }
): boolean {
  if (ownerUid === 0) return true;
  return host.platform === "darwin" && host.uid !== undefined && ownerUid === host.uid
    && isDarwinCurrentUserHostConfigPath(resolvedFile);
}

async function unknownOriginIsHostConfig(origin: string, repoPath: string): Promise<boolean> {
  if (!origin.startsWith("file:") || !isAbsolute(origin.slice(5))) return false;
  try {
    const file = origin.slice(5);
    const stat = await lstat(file);
    if (!stat.isFile() || (stat.mode & 0o022) !== 0) return false;
    const resolvedFile = await realpath(file);
    if (pathIsWithin(resolvedFile, await realpath(repoPath))) return false;
    return unscopedConfigOwnerIsHost(resolvedFile, stat.uid, { platform: process.platform, uid: process.getuid?.() });
  } catch {
    return false;
  }
}

/**
 * Keys that route a push through another program, proxy, resolver override or hook without
 * changing its URL. `http.(<url>.)curloptResolve` pins the approved host name to another address,
 * so it is refused rather than pinned: `-c http.curloptResolve=` resets only the unscoped list, and
 * a repository `http.<url>.curloptResolve` would still redirect.
 */
function routesAroundPushUrl(key: string, remote: string): boolean {
  return key === "core.sshcommand" || key === "core.gitproxy" || /^http\.(?:.+\.)?(?:proxy|curloptresolve)$/u.test(key)
    || key === `remote.${remote}.proxy` || key.startsWith("hook.");
}

/** git's boolean spellings for true; any other `sslVerify` value (or an empty one) is not a plain true. */
const gitTrueValues = new Set(["true", "yes", "on", "1"]);

/**
 * Keys that loosen how the approved host's TLS certificate is checked: a CA bundle or directory
 * other than the host's, or `sslVerify` set to anything but true. Defence in depth: with no
 * repository redirect left, abusing them still needs a network position, but they are not the
 * repository's to change.
 */
function weakensPushTls(key: string, value: string | undefined): boolean {
  if (/^http\.(?:.+\.)?(?:sslcainfo|sslcapath)$/u.test(key)) return true;
  // With --null, a bare `key` (no newline, no value) is git's implicit true.
  return /^http\.(?:.+\.)?sslverify$/u.test(key) && value !== undefined && !gitTrueValues.has(value.trim().toLowerCase());
}

/**
 * Keys that name a program git runs to obtain or store the push credential: `credential.helper`,
 * `credential.<url>.helper` (any URL subsection) and `core.askPass`. Such a program receives the
 * host credential, so it may come only from host configuration. They are refused rather than pinned:
 * `-c credential.helper=` would also drop the host's own helpers.
 */
function runsCredentialProgram(key: string): boolean {
  return key === "core.askpass" || /^credential\.(?:.+\.)?helper$/u.test(key);
}

function fetchRefspecWritesOutsideRemoteTracking(key: string, value: string | undefined, remote: string): boolean {
  const configuredRemote = /^remote\.(.+)\.fetch$/iu.exec(key)?.[1];
  if (configuredRemote !== remote || value === undefined) return false;
  const separator = value.indexOf(":");
  if (separator === -1) return false;
  const destination = value.slice(separator + 1);
  return destination !== `refs/remotes/${remote}` && !destination.startsWith(`refs/remotes/${remote}/`);
}

function nonHostRefusalReason(key: string, value: string | undefined, remote: string, toolLabel: "git.push" | "git.fetch", checkFetchRefspecs: boolean): string | undefined {
  if (routesAroundPushUrl(key, remote)) return toolLabel === "git.push" ? "it routes the push around the approved pushUrl" : "it overrides the fetch transport";
  if (runsCredentialProgram(key)) return "it runs a program that receives the host credential";
  if (weakensPushTls(key, value)) return toolLabel === "git.push" ? "it loosens TLS verification of the approved host" : "it loosens TLS verification of the remote host";
  if (checkFetchRefspecs && fetchRefspecWritesOutsideRemoteTracking(key, value, remote)) {
    return `it writes outside refs/remotes/${remote}`;
  }
  return undefined;
}

/**
 * Refuses repository- and worktree-level (or any non-host) configuration that sends the push
 * somewhere the approved pushUrl does not show: `git remote get-url` and git's `To` line both keep
 * printing the approved URL while an ssh command, git:// proxy, HTTP proxy or resolve override
 * carries the bytes. Repository-named credential programs and settings that loosen TLS
 * verification are refused too. Fetch destination mappings are checked only when fetching;
 * ls-remote lists refs without applying those mappings.
 */
async function refuseRepoTransportOverrides(repoPath: string, remote: string, options: GitPushExecOptions, toolLabel: "git.push" | "git.fetch", checkFetchRefspecs = false): Promise<void> {
  let fields: string[];
  try {
    const listing = await execFileAsync("git", ["-C", repoPath, "config", "--show-scope", "--show-origin", "--null", "--list"], options);
    fields = listing.stdout.split("\0");
  } catch {
    throw new Error(`${toolLabel} could not read the remote configuration.`);
  }
  // Each entry is `scope\0origin\0key[\nvalue]\0`, so a well-formed listing leaves one trailing field.
  if ((fields.length - 1) % 3 !== 0) throw new Error(`${toolLabel} could not read the remote configuration.`);
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const scope = fields[index] ?? "";
    const origin = fields[index + 1] ?? "";
    const entry = fields[index + 2] ?? "";
    const newline = entry.indexOf("\n");
    const key = newline === -1 ? entry : entry.slice(0, newline);
    const value = newline === -1 ? undefined : entry.slice(newline + 1);
    if (hostConfigScopes.has(scope) || (scope === "unknown" && await unknownOriginIsHostConfig(origin, repoPath))) continue;
    const reason = nonHostRefusalReason(key, value, remote, toolLabel, checkFetchRefspecs);
    if (!reason) continue;
    // An http.<url>.<name> or credential.<url>.<name> key embeds a URL, so name its shape rather than echo it.
    const urlScoped = /^(http|credential)\..+\.([a-z]+)$/u.exec(key);
    const setting = urlScoped ? `${urlScoped[1]}.<url>.${urlScoped[2]}` : key;
    const consequence = toolLabel === "git.push" ? "the approval cannot bind it" : "governed transport cannot trust it";
    throw new Error(`${toolLabel} refuses ${setting} from ${scope}-scope config (${sanitize(origin)}): ${reason}, so ${consequence}.`);
  }
}

/**
 * Confirms a governed push from git's own `--porcelain` report, which is exactly the
 * `To <anonymized url>` line, one status line for the pushed `<sha>:refs/heads/<branch>` refspec,
 * and `Done`. Client hooks are disabled for the push, so nothing else writes to git's stdout; any
 * other shape (for example hook output that forges a `To` line) is refused, never read as success.
 * The `To` line only names the URL git dialled, so it detects configuration drift after egress;
 * it cannot prove which host received the bytes.
 */
export function confirmGitPushPorcelain(stdout: string, expected: { destination: string; expectedSha: string; branch: string }): void {
  const lines = stdout.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const [to, status, done] = lines;
  if (lines.length !== 3 || !to?.startsWith("To ") || done !== "Done") {
    throw new Error("git.push could not confirm the push from git's porcelain report (unexpected output). The push may have run; inspect the destination before retrying.");
  }
  if (to.slice(3) !== gitAnonymizedPushUrl(expected.destination)) {
    throw new Error(`git.push reported a destination other than the approved pushUrl (${sanitize(to.slice(3))}); the remote configuration changed during the push. Inspect the destination before retrying.`);
  }
  // ' ' fast-forward, '*' new branch, '=' already up to date; '+' forced, '-' deleted and '!' rejected never count.
  const refspec = `${expected.expectedSha}:refs/heads/${expected.branch}\t`;
  if (!status || !" *=".includes(status[0] ?? "!") || status[1] !== "\t" || !status.slice(2).startsWith(refspec)) {
    throw new Error(`git.push porcelain status does not confirm a fast-forward of refs/heads/${expected.branch} to the approved commit. Inspect the destination before retrying.`);
  }
}

async function refuseRemoteHelper(repoPath: string, remote: string, options: GitPushExecOptions, toolLabel: "git.push" | "git.fetch"): Promise<void> {
  let remoteHelper: string | undefined;
  try {
    remoteHelper = (await execFileAsync("git", ["-C", repoPath, "config", "--get", `remote.${remote}.vcs`], options)).stdout;
  } catch (error) {
    if ((error as { code?: unknown }).code !== 1) throw new Error(`${toolLabel} could not read the remote configuration.`);
  }
  if (remoteHelper !== undefined) {
    throw new Error(`${toolLabel} refuses a remote that routes through a remote helper (remote.<name>.vcs).`);
  }
}

async function resolvedPushUrls(repoPath: string, remote: string, options: GitPushExecOptions): Promise<string[]> {
  try {
    const result = await execFileAsync("git", ["-C", repoPath, "remote", "get-url", "--push", "--all", remote], options);
    return result.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  } catch {
    throw new Error("git.push remote must be an explicit configured remote name.");
  }
}

async function handleGitPush(input: ToolExecutionInput, toolInput: Record<string, unknown>): Promise<unknown> {
  const unknown = Object.keys(toolInput).filter((field) => !pushInputFields.has(field));
  if (unknown.length) throw new Error(`git.push does not accept input fields: ${unknown.sort().join(", ")}.`);
  const repoPath = stringField(toolInput, "repoPath");
  const remote = stringField(toolInput, "remote");
  const branch = stringField(toolInput, "branch");
  const expectedSha = stringField(toolInput, "expectedSha");
  const pushUrl = stringField(toolInput, "pushUrl");
  if (!repoPath) throw new Error("git.push repoPath must be explicit.");
  if (displayControlCharacters.test(repoPath)) throw new Error("git.push repoPath cannot contain control characters.");
  // A relative path resolves against whichever process executes the approval, not the approver's repo.
  if (!isAbsolute(repoPath)) throw new Error("git.push repoPath must be an absolute path.");
  if (!remote || !/^[a-z0-9][a-z0-9._-]*$/i.test(remote) || remote === "." || remote === "..") {
    throw new Error("git.push remote must be an explicit configured remote name.");
  }
  if (!branch || !/^[a-z0-9][a-z0-9._/-]*$/i.test(branch)
    || branch.includes("..") || branch.includes("//") || branch.endsWith("/")
    || branch.split("/").some((part) => part.startsWith(".") || part.endsWith(".") || part.endsWith(".lock"))) {
    throw new Error("git.push branch must be a valid named branch.");
  }
  if (!expectedSha || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(expectedSha)) {
    throw new Error("git.push expectedSha must be the full lowercase commit SHA.");
  }
  // The approval binds the destination, not just the remote name: pushurl, insteadOf and
  // pushInsteadOf can all be rewritten after approval. The bound value is credential-free.
  if (pushUrl && displayControlCharacters.test(pushUrl)) throw new Error("git.push pushUrl cannot contain control characters.");
  if (!pushUrl) {
    throw new Error("git.push pushUrl must be the remote's resolved push URL (`git remote get-url --push --all <remote>`) without credentials.");
  }
  if (canonicalGitPushUrl(pushUrl) !== pushUrl) {
    throw new Error(`git.push pushUrl must not carry credentials; bind ${sanitize(canonicalGitPushUrl(pushUrl))} instead.`);
  }
  const timeout = Math.max(1_000, Math.min(input.timeoutMs ?? 30_000, 120_000));
  const options: GitPushExecOptions = { encoding: "utf8", env: gitPushEnv(), maxBuffer: maxOutputBytes, timeout };
  let actualSha: string;
  try {
    const result = await execFileAsync("git", ["-C", repoPath, "rev-parse", "--verify", `refs/heads/${branch}^{commit}`], options);
    actualSha = result.stdout.trim();
  } catch {
    throw new Error("git.push branch must exist locally.");
  }
  if (actualSha !== expectedSha) {
    throw new Error("git.push expectedSha does not match the current branch commit.");
  }
  await refuseRemoteHelper(repoPath, remote, options, "git.push");
  await refuseRepoTransportOverrides(repoPath, remote, options, "git.push");
  // Re-resolve immediately before the push: exactly one destination, equal to the approved one.
  const destinations = await resolvedPushUrls(repoPath, remote, options);
  if (destinations.length !== 1) {
    throw new Error("git.push refuses a remote with more than one push URL; the approval binds exactly one destination.");
  }
  const destination = destinations[0]!;
  const resolvedPushUrl = canonicalGitPushUrl(destination);
  if (resolvedPushUrl !== pushUrl) {
    throw new Error(`git.push destination drifted from the approved pushUrl; the remote now resolves to ${sanitize(resolvedPushUrl)}. Request a new approval for that destination.`);
  }
  let stdout: string;
  let stderr: string;
  try {
    // --receive-pack pins the remote program: remote.<name>.receivepack can otherwise send the
    // same URL's push into a different repository, or run a local command for path remotes.
    const result = await execFileAsync("git", ["-C", repoPath, ...governedPushConfig, "push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no", "--no-force", "--receive-pack=git-receive-pack", "--", remote, `${expectedSha}:refs/heads/${branch}`], options);
    stdout = result.stdout;
    stderr = result.stderr;
  } catch (error) {
    const failure = error as { message?: string; stderr?: string };
    throw new Error(`git.push failed: ${sanitize(failure.stderr || failure.message || error).slice(0, 4_000)}`);
  }
  // Git re-reads its configuration inside the push, so confirm from its own report what it dialled and updated.
  confirmGitPushPorcelain(stdout, { destination, expectedSha, branch });
  return { repoPath, remote, branch, expectedSha, pushUrl, stdout: sanitize(stdout), stderr: sanitize(stderr) };
}

export async function handleGit(input: ToolExecutionInput, toolInput: Record<string, unknown>): Promise<unknown> {
  if (input.tool.name !== "git.fetch" && input.tool.name !== "git.push") return undefined;

  if (input.tool.name === "git.push") return handleGitPush(input, toolInput);

  rejectUnknownFields(toolInput);
  const operation = enumField(toolInput, "operation", gitOperations, "fetch");
  const repoPath = stringField(toolInput, "repoPath") ?? process.cwd();
  if (displayControlCharacters.test(repoPath)) {
    throw new Error("git.fetch repoPath cannot contain control characters.");
  }
  const command = gitArgsForOperation(operation, toolInput);
  const timeout = Math.max(1_000, Math.min(input.timeoutMs ?? 30_000, 120_000));

  const options: GitPushExecOptions = {
    encoding: "utf8",
    env: gitPushEnv(),
    maxBuffer: maxOutputBytes,
    timeout
  };
  if (operation !== "remote-v") {
    await refuseRemoteHelper(repoPath, command.remote!, options, "git.fetch");
    await refuseRepoTransportOverrides(repoPath, command.remote!, options, "git.fetch", operation === "fetch");
  }

  try {
    // `ext::` runs an arbitrary command, so it is refused whatever repository `protocol.*.allow` says.
    const result = await execFileAsync("git", ["-C", repoPath, "-c", "protocol.ext.allow=never", "-c", "core.hooksPath=/dev/null", ...command.args], options);
    return {
      operation,
      repoPath,
      ...(command.remote ? { remote: command.remote } : {}),
      ...(command.refspecs ? { refspecs: command.refspecs } : {}),
      stdout: sanitize(result.stdout),
      stderr: sanitize(result.stderr)
    };
  } catch (error) {
    const failure = error as { message?: string; stderr?: string };
    const detail = sanitize(failure.stderr || failure.message || error);
    throw new Error(`git.fetch ${operation} failed: ${detail.slice(0, 4_000)}`);
  }
}
