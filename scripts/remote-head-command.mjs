// How scripts/runtime-truth.mjs runs `--remote-command` / SERAI_REMOTE_HEAD_COMMAND.
//
// On POSIX the command goes to `sh -c` verbatim, always: that is how it has always run, and no
// classification of ours stands between the operator's command and the shell.
//
// A host without a POSIX `sh` (stock Windows) used to fail the remote-head check before the
// command was ever evaluated. There, a command that is one plain program plus arguments is split
// into argv and spawned directly; anything that needs shell syntax (operators, expansions,
// builtins, escapes) is refused with a named reason. No command line is ever composed for
// cmd.exe: its quoting rules differ from the POSIX form the operator wrote.

/** Characters `sh` passes through an unquoted word untouched (no expansion, globbing or operator). */
const PLAIN_UNQUOTED = /[A-Za-z0-9_@%+=:,./-]/u;

/**
 * First words a POSIX shell resolves itself instead of exec-ing a program found on PATH: special
 * and regular builtins, reserved words, and the common dash/bash/ksh/zsh additions. Spawning one
 * directly would look for a program of that name instead, so such a command is not plain.
 */
const SHELL_OWNED_WORDS = new Set([
  ".", ":", "[", "[[", "!", "{", "}",
  "alias", "autoload", "bg", "bind", "break", "builtin", "caller", "case", "cd", "chdir", "command",
  "compgen", "complete", "compopt", "continue", "coproc", "declare", "dirs", "disown", "do", "done",
  "echo", "elif", "else", "enable", "esac", "eval", "exec", "exit", "export", "false", "fc", "fg",
  "fi", "for", "function", "getopts", "hash", "help", "history", "if", "in", "jobs", "kill", "let",
  "local", "logout", "mapfile", "newgrp", "popd", "print", "printf", "pushd", "pwd", "read",
  "readarray", "readonly", "return", "select", "set", "setopt", "shift", "shopt", "source",
  "suspend", "test", "then", "time", "times", "trap", "true", "type", "typeset", "ulimit", "umask",
  "unalias", "unset", "unsetopt", "until", "wait", "whence", "while"
]);

/**
 * Split a command into argv when it is one plain program invocation; otherwise say why a shell is
 * needed. Used only where no POSIX shell exists (see {@link planRemoteHeadCommand}). Deliberately conservative: only spaces/tabs separate words, single quotes are literal,
 * double quotes are literal unless they hold `$`, a backtick or a backslash, and every other
 * unquoted character outside the plain set defers to the shell.
 *
 * @param {string} command
 * @returns {{ argv: string[] } | { needsShell: string }}
 */
export function splitPlainCommand(command) {
  const argv = [];
  let word = "";
  let inWord = false;
  let index = 0;
  while (index < command.length) {
    const char = command[index];
    if (char === " " || char === "\t") {
      if (inWord) argv.push(word);
      word = "";
      inWord = false;
      index += 1;
      continue;
    }
    if (char === "'" || char === '"') {
      const close = command.indexOf(char, index + 1);
      if (close < 0) return { needsShell: "an unterminated quote" };
      const body = command.slice(index + 1, close);
      if (char === '"' && /[$`\\]/u.test(body)) return { needsShell: "an expansion or escape inside double quotes" };
      word += body;
      inWord = true;
      index = close + 1;
      continue;
    }
    if (!PLAIN_UNQUOTED.test(char)) return { needsShell: `the unquoted character ${JSON.stringify(char)}` };
    word += char;
    inWord = true;
    index += 1;
  }
  if (inWord) argv.push(word);

  if (argv.length === 0) return { needsShell: "no program to run" };
  const program = argv[0];
  if (program === "") return { needsShell: "an empty program name" };
  if (program.includes("=")) return { needsShell: "a leading variable assignment" };
  if (SHELL_OWNED_WORDS.has(program)) return { needsShell: `the shell builtin or keyword ${JSON.stringify(program)}` };
  return { argv };
}

/**
 * Decide how the remote-head command is executed on `platform`: verbatim `sh -c` everywhere a
 * POSIX shell exists, a direct argv spawn of a plain command on win32, a refusal otherwise.
 *
 * @param {string} command
 * @param {NodeJS.Platform} [platform]
 * @returns {{ kind: "argv" | "shell", file: string, args: string[] } | { kind: "unsupported", reason: string }}
 */
export function planRemoteHeadCommand(command, platform = process.platform) {
  if (platform !== "win32") return { kind: "shell", file: "sh", args: ["-c", command] };
  const split = splitPlainCommand(command);
  if ("argv" in split) return { kind: "argv", file: split.argv[0], args: split.argv.slice(1) };
  return {
    kind: "unsupported",
    reason: `remote head command needs a POSIX shell (${split.needsShell}), which this platform does not provide: pass one plain program with its arguments`
  };
}

/**
 * Run the remote-head command through `exec(file, args)` (never a shell option, never a composed
 * command line). An unsupported command is not executed at all and reports `unsupported`.
 *
 * @template {{ ok: boolean, status: number | null, stdout: string, stderr: string }} Result
 * @param {string} command
 * @param {{ exec: (file: string, args: string[]) => Result, platform?: NodeJS.Platform }} options
 * @returns {Result | { ok: false, status: null, stdout: "", stderr: string, unsupported: string }}
 */
export function runRemoteHeadCommand(command, { exec, platform = process.platform }) {
  const plan = planRemoteHeadCommand(command, platform);
  if (plan.kind === "unsupported") {
    return { ok: false, status: null, stdout: "", stderr: plan.reason, unsupported: plan.reason };
  }
  return exec(plan.file, plan.args);
}
