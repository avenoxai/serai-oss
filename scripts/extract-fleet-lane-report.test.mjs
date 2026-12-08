import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  parseClaudeTaskCompleteInput,
  parseTaskCompleteFromLogFiles,
  parseTaskCompleteInput,
  renderTaskCompletion,
  requireExpectedTaskId,
  siblingClaudeStdoutPath
} from "./extract-fleet-lane-report.mjs";

const TASK = "11111111-1111-4111-8111-111111111111";
const OTHER_TASK = "22222222-2222-4222-8222-222222222222";

function shellEchoEscape(value) {
  return value
    .replace(/["\\$`]/g, "\\$&")
    .split("'")
    .join(`'"'"'`);
}

function completeCommand(taskId, payload) {
  return `hub task-complete --taskId ${taskId} --surface codex --input '${shellEchoEscape(JSON.stringify(payload))}' --json`;
}

function codexCommandEvent(taskId, payload) {
  return `/bin/zsh -lc "${completeCommand(taskId, payload)}" in /tmp/fleet-lane`;
}

test("recovers the task's completion from a lane error log", () => {
  const input = {
    report: "It's $safe with `ticks` and a \\\\ slash",
    summary: "complete"
  };
  const log = [
    "noise",
    `hub task-complete --taskId ${TASK} --input 'not-json' --json`,
    codexCommandEvent(TASK, input),
    "response task-complete --input envelope"
  ].join("\n");

  assert.deepEqual(parseTaskCompleteInput(log, TASK), input);
  assert.equal(
    renderTaskCompletion(input),
    `${input.report}\n\n## SUMMARY\n\ncomplete\n`
  );
});

test("requires the expected taskId — custody is not optional", () => {
  const log = codexCommandEvent(TASK, { report: "r", summary: "s" });
  for (const missing of [undefined, "", "   ", null]) {
    assert.throws(() => parseTaskCompleteInput(log, missing), /requires the expected taskId/);
    assert.throws(() => parseClaudeTaskCompleteInput("", missing), /requires the expected taskId/);
    assert.throws(() => requireExpectedTaskId(missing), /requires the expected taskId/);
  }
});

test("ignores a sibling lane's completion for a different task", () => {
  const mine = { report: "mine", summary: "mine" };
  const log = [
    codexCommandEvent(OTHER_TASK, { report: "sibling", summary: "sibling" }),
    codexCommandEvent(TASK, mine),
    codexCommandEvent(OTHER_TASK, { report: "sibling again", summary: "sibling" })
  ].join("\n");

  assert.deepEqual(parseTaskCompleteInput(log, TASK), mine);
  assert.throws(
    () => parseTaskCompleteInput(codexCommandEvent(OTHER_TASK, mine), TASK),
    /no parseable task-complete input found/
  );
});

test("rejects a line that only mentions task-complete without the command flags", () => {
  const prompt = `Then complete with: hub task-complete --taskId <taskId> --input '<result-json>' --json (contract)`;
  assert.throws(() => parseTaskCompleteInput(prompt, TASK), /no parseable task-complete input found/);
});

test("rejects prose containing fully substituted task-complete flags", () => {
  const payload = { report: "not authoritative", summary: "prose" };
  const prose = `The operator can run ${completeCommand(TASK, payload)} after review.`;
  assert.throws(() => parseTaskCompleteInput(prose, TASK), /no parseable task-complete input found/);
  const commandEventQuotedInProse = `${codexCommandEvent(TASK, payload)} is the command to run later.`;
  assert.throws(
    () => parseTaskCompleteInput(commandEventQuotedInProse, TASK),
    /no parseable task-complete input found/
  );
});

test("does not match a taskId that is only a PREFIX of the flag value", () => {
  const log = codexCommandEvent(`${TASK}-suffix`, { report: "not mine", summary: "x" });
  assert.throws(() => parseTaskCompleteInput(log, TASK), /no parseable task-complete input found/);
});

test("accepts --taskId=<id> and quoted flag spellings", () => {
  const payload = { report: "equals form", summary: "ok" };
  const encoded = shellEchoEscape(JSON.stringify(payload));
  assert.deepEqual(
    parseTaskCompleteInput(`/bin/zsh -lc "hub task-complete --taskId=${TASK} --input '${encoded}' --json" in /tmp/lane`, TASK),
    payload
  );
  assert.deepEqual(
    parseTaskCompleteInput(`/bin/zsh -lc 'hub task-complete --taskId "${TASK}" --input '${encoded}' --json' in /tmp/lane`, TASK),
    payload
  );
});

test("tolerates a respawn double-drive that repeats the SAME payload", () => {
  const payload = { report: "one body", summary: "done" };
  const log = [codexCommandEvent(TASK, payload), "noise", codexCommandEvent(TASK, payload)].join("\n");
  assert.deepEqual(parseTaskCompleteInput(log, TASK), payload);
});

test("throws when two DIFFERENT completions for the task disagree", () => {
  const log = [
    codexCommandEvent(TASK, { report: "first body", summary: "done" }),
    codexCommandEvent(TASK, { report: "second, different body", summary: "done" })
  ].join("\n");

  assert.throws(
    () => parseTaskCompleteInput(log, TASK),
    /conflicting task-complete payloads for task 11111111-1111-4111-8111-111111111111: 2 distinct/
  );
});

test("fails clearly when no command echo contains parseable JSON", () => {
  assert.throws(
    () => parseTaskCompleteInput(`/bin/zsh -lc "hub task-complete --taskId ${TASK} --input 'not-json' --json" in /tmp/lane`, TASK),
    /no parseable task-complete input/
  );
});

test("recovers the task's completion from Claude assistant tool-use blocks", () => {
  const latest = { report: "Claude's escaped \\\\ report", summary: "complete" };
  const stream = [
    "not-json",
    JSON.stringify({ type: "system", message: { content: [] } }),
    JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "working" },
          { type: "tool_use", input: { command: completeCommand(OTHER_TASK, { report: "sibling", summary: "x" }) } }
        ]
      }
    }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", input: { command: "git status" } }] } }),
    "{malformed",
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", input: { command: completeCommand(TASK, latest) } }] }
    }),
    JSON.stringify({ type: "result", result: "truncated and non-authoritative" })
  ].join("\n");

  assert.deepEqual(parseClaudeTaskCompleteInput(stream, TASK), latest);
});

test("throws on disagreeing Claude tool-use completions for the same task", () => {
  const stream = [
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", input: { command: completeCommand(TASK, { report: "a", summary: "s" }) } }] }
    }),
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", input: { command: completeCommand(TASK, { report: "b", summary: "s" }) } }] }
    })
  ].join("\n");

  assert.throws(() => parseClaudeTaskCompleteInput(stream, TASK), /conflicting task-complete payloads/);
});

test("falls back from legacy stderr to the sibling Claude stdout JSONL", () => {
  const root = mkdtempSync(join(tmpdir(), "serai-extract-lane-"));
  try {
    const errPath = join(root, "lane-a.err.log");
    const outPath = join(root, "lane-a.out.log");
    const input = { report: "from stdout", summary: "done" };
    writeFileSync(errPath, "no completion here\n", "utf8");
    writeFileSync(outPath, `${JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", input: { command: completeCommand(TASK, input) } }] }
    })}\n`, "utf8");

    assert.equal(siblingClaudeStdoutPath(errPath), outPath);
    assert.deepEqual(parseTaskCompleteFromLogFiles(errPath, TASK), input);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a stderr CONFLICT is a verdict, not a reason to read the sibling stdout", () => {
  const root = mkdtempSync(join(tmpdir(), "serai-extract-conflict-"));
  try {
    const errPath = join(root, "lane-a.err.log");
    const outPath = join(root, "lane-a.out.log");
    writeFileSync(errPath, [
      codexCommandEvent(TASK, { report: "a", summary: "s" }),
      codexCommandEvent(TASK, { report: "b", summary: "s" })
    ].join("\n"), "utf8");
    writeFileSync(outPath, `${JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", input: { command: completeCommand(TASK, { report: "c", summary: "s" }) } }] }
    })}\n`, "utf8");

    assert.throws(() => parseTaskCompleteFromLogFiles(errPath, TASK), /conflicting task-complete payloads/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("throws when stderr A conflicts with Claude stdout B for the same task", () => {
  const root = mkdtempSync(join(tmpdir(), "serai-extract-cross-stream-conflict-"));
  try {
    const errPath = join(root, "lane-a.err.log");
    const outPath = join(root, "lane-a.out.log");
    writeFileSync(errPath, `${codexCommandEvent(TASK, { report: "stderr A", summary: "done" })}\n`, "utf8");
    writeFileSync(outPath, `${JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", input: { command: completeCommand(TASK, { report: "stdout B", summary: "done" }) } }] }
    })}\n`, "utf8");

    assert.throws(
      () => parseTaskCompleteFromLogFiles(errPath, TASK),
      /conflicting task-complete payloads for task 11111111-1111-4111-8111-111111111111: 2 distinct/
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("keeps the stable missing-completion error across malformed Claude events", () => {
  assert.throws(
    () => parseClaudeTaskCompleteInput([
      "{bad",
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", input: { command: "echo no" } }] } }),
      JSON.stringify({ type: "result", result: `hub task-complete --taskId ${TASK} --input 'not-json' --json` })
    ].join("\n"), TASK),
    /no parseable task-complete input found/
  );
});
