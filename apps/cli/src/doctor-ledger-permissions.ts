/**
 * `hub doctor` finding for a local SQLite governance ledger that other accounts on the machine can
 * reach. A ledger the store creates is owner-only (file 0600, a parent directory it had to create
 * 0700), but a ledger or directory that already existed keeps the mode it was given, so a file
 * first created under a permissive umask stays readable by its group or by everyone. Doctor only
 * reports it: nothing here, and nothing on the open path, changes a mode the operator may have
 * chosen. POSIX only — Windows permission bits do not describe who can read a file.
 */
import { statSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { shellQuote } from "./hub-invocation.js";

/** Where the permission bits come from. Injected in tests; the default is this host's filesystem. */
export interface LedgerPermissionHost {
  platform: NodeJS.Platform;
  /** `st_mode` of the path (symlinks followed), or undefined when it is absent or unreadable. */
  mode: (path: string) => number | undefined;
}

export interface SqliteLedgerPermissionFinding {
  level: "warning";
  code: "sqlite-ledger-file-permissions" | "sqlite-ledger-directory-permissions";
  path: string;
  /** Permission bits found, as four octal digits. */
  mode: string;
  expectedMode: "0600" | "0700";
  detail: string;
  /** The exact command that removes the access. Never run by doctor. */
  fix: string;
}

export interface SqliteLedgerPermissionReport {
  path: string;
  findings: SqliteLedgerPermissionFinding[];
}

const GROUP_OR_OTHER_BITS = 0o077;

const defaultHost: LedgerPermissionHost = {
  platform: process.platform,
  mode: (path) => {
    try {
      return statSync(path).mode;
    } catch {
      return undefined;
    }
  }
};

function octal(mode: number): string {
  return (mode & 0o7777).toString(8).padStart(4, "0");
}

/**
 * The permission findings for the local SQLite ledger the runtime is configured to use, or
 * undefined when there is nothing to report: another backend, no path, Windows, a ledger that does
 * not exist yet (the store creates it owner-only), or modes that already exclude group and other.
 */
export function inspectSqliteLedgerPermissions(
  input: { storeMode?: string | undefined; storePath?: string | undefined; cwd?: string },
  host: LedgerPermissionHost = defaultHost
): SqliteLedgerPermissionReport | undefined {
  if (host.platform === "win32") return undefined;
  if (input.storeMode !== "sqlite" || !input.storePath?.trim()) return undefined;
  const path = resolve(input.cwd ?? process.cwd(), input.storePath);
  const fileMode = host.mode(path);
  if (fileMode === undefined) return undefined;
  const findings: SqliteLedgerPermissionFinding[] = [];
  if ((fileMode & GROUP_OR_OTHER_BITS) !== 0) {
    findings.push({
      level: "warning",
      code: "sqlite-ledger-file-permissions",
      path,
      mode: octal(fileMode),
      expectedMode: "0600",
      detail: `SQLite governance ledger ${path} has mode ${octal(fileMode)}: its group or other accounts on this machine can access it. Expected 0600 (owner only).`,
      fix: `chmod 600 ${shellQuote(path)}`
    });
  }
  const directory = dirname(path);
  const directoryMode = host.mode(directory);
  if (directoryMode !== undefined && (directoryMode & GROUP_OR_OTHER_BITS) !== 0) {
    findings.push({
      level: "warning",
      code: "sqlite-ledger-directory-permissions",
      path: directory,
      mode: octal(directoryMode),
      expectedMode: "0700",
      detail: `SQLite governance ledger directory ${directory} has mode ${octal(directoryMode)}: its group or other accounts on this machine can access it. Expected 0700 (owner only); if the directory is shared on purpose, move the ledger into an owner-only directory instead.`,
      fix: `chmod 700 ${shellQuote(directory)}`
    });
  }
  return findings.length > 0 ? { path, findings } : undefined;
}

/**
 * Attach the findings to a doctor report. They are warnings: a clean `proceed` becomes
 * `proceed-with-info` so a caller reading only the verdict still learns there is something to
 * read, and a `stop` (or an already informational verdict) is left exactly as it was.
 */
export function withSqliteLedgerPermissions<Report extends { verdict?: "proceed" | "proceed-with-info" | "stop" }>(
  report: Report,
  sqliteLedger: SqliteLedgerPermissionReport | undefined
): Report & { sqliteLedger?: SqliteLedgerPermissionReport } {
  if (!sqliteLedger || sqliteLedger.findings.length === 0) return report;
  return {
    ...report,
    ...(report.verdict === "proceed" ? { verdict: "proceed-with-info" as const } : {}),
    sqliteLedger
  };
}
