#!/usr/bin/env node

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isMainModule } from "./lib/script-entry.mjs";

/**
 * Reviewer custody, not "last thing that parsed" (G087).
 *
 * The extractor used to take the last parseable `--input '...'` on any line holding
 * the substring `task-complete`, with no check that the payload belonged to the task
 * under review and no complaint when two parseable completions disagreed. A log can
 * carry a sibling lane's echoed command, a prompt quoting the contract, or a
 * respawn's second drive — and silently handing the reviewer the wrong body is worse
 * than failing. The expected taskId is therefore REQUIRED, the line must actually be
 * the `task-complete --taskId <id>` command, and two DIFFERENT payloads for that task
 * are a hard error.
 */
export function requireExpectedTaskId(expectedTaskId) {
  const taskId = String(expectedTaskId ?? "").trim();
  if (!taskId) {
    throw new Error("extract-fleet-lane-report requires the expected taskId (custody check)");
  }
  return taskId;
}

const CODEX_SHELL_COMMAND_EVENT = /^\/bin\/(?:zsh|bash|sh)\s+-lc\s+["'][\s\S]+["']\s+in\s+\S+$/;

function isTaskCompleteCommandFor(line, taskId, source) {
  if (!line.includes("task-complete")) return false;
  // Raw Codex stderr is authoritative only when it is the real command-event format:
  // `/bin/zsh -lc "... task-complete ..." in <cwd>`. Claude commands arrive from a
  // structured assistant tool_use block, which supplies the equivalent authority.
  if (source === "codex-stderr" && !CODEX_SHELL_COMMAND_EVENT.test(line)) return false;
  const taskFlag = new RegExp(`--taskId(?:=|\\s+)['"]?${taskId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}['"]?(?![\\w-])`);
  return taskFlag.test(line) && line.includes("--input '");
}

function payloadFromCommandLine(line) {
  const inputStart = line.indexOf("--input '");
  const inputEnd = line.lastIndexOf("' --json");
  if (inputStart === -1 || inputEnd === -1 || inputEnd <= inputStart) return undefined;

  let raw = line.slice(inputStart + 9, inputEnd);
  raw = raw.replace(/\\(["\\$`])/g, "$1");
  raw = raw.split(`'"'"'`).join("'");
  try {
    return JSON.parse(raw);
  } catch {
    // Response envelopes can match the filter. Keep walking.
    return undefined;
  }
}

function completionsFromLines(lines, taskId, source) {
  const parsed = [];
  for (const line of lines) {
    if (!isTaskCompleteCommandFor(line, taskId, source)) continue;
    const payload = payloadFromCommandLine(line);
    if (payload !== undefined) parsed.push(payload);
  }
  return parsed;
}

function soleCompletion(parsed, taskId) {
  if (parsed.length === 0) throw new Error("no parseable task-complete input found");
  // A conductor respawn double-drive duplicates the SAME body; that is not a conflict.
  const distinct = [...new Set(parsed.map((payload) => JSON.stringify(payload)))];
  if (distinct.length > 1) {
    throw new Error(
      `conflicting task-complete payloads for task ${taskId}: ${distinct.length} distinct parseable completions`
    );
  }
  return parsed[parsed.length - 1];
}

export function parseTaskCompleteInput(logText, expectedTaskId) {
  const taskId = requireExpectedTaskId(expectedTaskId);
  return soleCompletion(completionsFromLines(String(logText).split("\n"), taskId, "codex-stderr"), taskId);
}

function claudeCompletions(logText, taskId) {
  const commands = [];
  for (const line of String(logText).split("\n")) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event?.type !== "assistant" || !Array.isArray(event?.message?.content)) continue;
    for (const block of event.message.content) {
      if (
        block?.type === "tool_use"
        && block.input
        && typeof block.input === "object"
        && typeof block.input.command === "string"
      ) {
        commands.push(block.input.command);
      }
    }
  }

  // Same custody rule across the whole stream: collect every authoritative completion
  // for this task, then insist they agree. Malformed and unrelated tool commands are
  // non-authoritative and drop out of the filter.
  return completionsFromLines(commands, taskId, "claude-tool-use");
}

export function parseClaudeTaskCompleteInput(logText, expectedTaskId) {
  const taskId = requireExpectedTaskId(expectedTaskId);
  return soleCompletion(claudeCompletions(logText, taskId), taskId);
}

export function siblingClaudeStdoutPath(logPath) {
  return logPath.endsWith(".err.log")
    ? `${logPath.slice(0, -".err.log".length)}.out.log`
    : undefined;
}

export function parseTaskCompleteFromLogFiles(logPath, expectedTaskId) {
  const taskId = requireExpectedTaskId(expectedTaskId);
  const stderrCandidates = completionsFromLines(
    readFileSync(logPath, "utf8").split("\n"),
    taskId,
    "codex-stderr"
  );
  const stdoutPath = siblingClaudeStdoutPath(logPath);
  const stdoutCandidates = stdoutPath && existsSync(stdoutPath)
    ? claudeCompletions(readFileSync(stdoutPath, "utf8"), taskId)
    : [];
  // Custody is one verdict across BOTH available streams. A valid A in stderr and
  // valid B in Claude stdout is a conflict, not a reason to prefer the first file.
  return soleCompletion([...stderrCandidates, ...stdoutCandidates], taskId);
}

export function renderTaskCompletion(parsed) {
  const report =
    typeof parsed?.report === "string"
      ? parsed.report
      : JSON.stringify(parsed, null, 2);
  const summary = typeof parsed?.summary === "string" ? parsed.summary : "";
  return `${report}\n\n## SUMMARY\n\n${summary}\n`;
}

function main(argv) {
  const [logPath, outPath, taskId] = argv;
  if (!logPath || !outPath || !taskId) {
    throw new Error("usage: extract-fleet-lane-report.mjs <err.log> <out.md> <taskId>");
  }
  const parsed = parseTaskCompleteFromLogFiles(logPath, taskId);
  const rendered = renderTaskCompletion(parsed);
  writeFileSync(outPath, rendered, "utf8");
  process.stdout.write(
    `${outPath} | report chars: ${
      typeof parsed.report === "string" ? parsed.report.length : 0
    }\n`
  );
}

if (isMainModule(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `[extract-fleet-lane-report] ${
        error instanceof Error ? error.message : String(error)
      }\n`
    );
    process.exitCode = 1;
  }
}
