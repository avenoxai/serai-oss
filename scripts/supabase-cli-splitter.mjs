// Offline oracle for the Supabase CLI statement splitter (`pkg/parser/state.go` + `token.go`,
// ported from CLI v2.67.1 — the version the exact-migration lane runs).
// Source: https://github.com/supabase/cli, Copyright (c) 2021 Supabase, Inc. and contributors,
// MIT License; the full notice is in the repository NOTICE.
//
// Why this exists: `supabase db push` splits each migration file into statements with a small
// state machine and sends every statement over the extended query protocol, which rejects a
// statement holding more than one command with SQLSTATE 42601 ("cannot insert multiple commands
// into a prepared statement"). The splitter has no word-boundary check on its BEGIN ATOMIC
// detection: when it reads a `c` and the text so far ends in `atomic` (any case), it stops
// splitting on `;` until the text ends in `end`. An identifier such as
// `memories_atomic_live_subject_idx` or `reconcile_memory_atomic(` therefore glues the rest of the
// file into one statement. The migration then fails live, mid-queue, after the code that depends
// on it has already shipped (2026-07-13, 2026-07-20, 2026-09-18).
//
// The remedy is the house recipe: one top-level `do $migration$ … $migration$;` whose body
// `execute`s each command (see 20260912000400_atomic_resource_version_cas.sql). This module lets a
// test prove a migration splits cleanly BEFORE anyone points the CLI at the live database.

const BEGIN_ATOMIC = "atomic";
const END_ATOMIC = "end";

const LETTER = /\p{L}/u;
const DIGIT = /\p{Nd}/u;

class ReadyState {
  next(rune, data) {
    switch (rune) {
      case "$":
        return new TagState(data.length - rune.length);
      case "'":
      case '"':
        return new QuoteState(rune);
      case "-":
        return new CommentState();
      case "/":
        return new BlockState();
      case "\\":
        return new EscapeState();
      case ";":
        return null;
      case "(":
        return new AtomicState(this, ")");
      case "c":
      case "C": {
        const offset = data.length - BEGIN_ATOMIC.length;
        if (offset >= 0 && data.slice(offset).toLowerCase() === BEGIN_ATOMIC) {
          return new AtomicState(this, END_ATOMIC);
        }
        return this;
      }
      default:
        return this;
    }
  }
}

class CommentState {
  next(rune, data) {
    if (rune === "-") return new DollarState("\n");
    return new ReadyState().next(rune, data);
  }
}

class BlockState {
  constructor() {
    this.depth = 0;
  }

  next(rune, data) {
    const window = data.slice(-2);
    if (window === "/*") {
      this.depth += 1;
      return this;
    }
    if (this.depth === 0) return new ReadyState().next(rune, data);
    if (window === "*/") {
      this.depth -= 1;
      if (this.depth === 0) return new ReadyState();
    }
    return this;
  }
}

class QuoteState {
  constructor(delimiter) {
    this.delimiter = delimiter;
    this.escape = false;
  }

  next(rune, data) {
    if (this.escape) {
      if (rune === this.delimiter) {
        this.escape = false;
        return this;
      }
      return new ReadyState().next(rune, data);
    }
    if (rune === this.delimiter) this.escape = true;
    return this;
  }
}

class DollarState {
  constructor(delimiter) {
    this.delimiter = delimiter;
  }

  next(_rune, data) {
    return data.endsWith(this.delimiter) ? new ReadyState() : this;
  }
}

class TagState {
  constructor(offset) {
    this.offset = offset;
  }

  next(rune, data) {
    if (rune === "$") return new DollarState(data.slice(this.offset));
    if (LETTER.test(rune) || DIGIT.test(rune) || rune === "_") return this;
    return new ReadyState().next(rune, data);
  }
}

class EscapeState {
  next() {
    return new ReadyState();
  }
}

class AtomicState {
  constructor(prev, delimiter) {
    this.prev = prev;
    this.delimiter = delimiter;
  }

  next(rune, data) {
    const current = this.prev.next(rune, data);
    if (current !== null) this.prev = current;
    if (this.prev instanceof ReadyState) {
      const window = data.slice(-this.delimiter.length);
      if (window.toLowerCase() === this.delimiter.toLowerCase()) return new ReadyState();
    }
    return this;
  }
}

/** The statements the CLI would send, in order (`SplitAndTrim`: drop trailing `;`, trim, skip empty). */
export function cliSplit(sql) {
  const tokens = [];
  let data = "";
  let state = new ReadyState();
  for (const rune of sql) {
    data += rune;
    state = state.next(rune, data);
    if (state === null) {
      tokens.push(data);
      data = "";
      state = new ReadyState();
    }
  }
  if (data.length > 0) tokens.push(data);
  return tokens.map((token) => token.replace(/;+$/u, "").trim()).filter((token) => token.length > 0);
}

/**
 * An independent PostgreSQL command counter for ONE CLI statement: splits on top-level `;`,
 * skipping quotes, dollar-quoted bodies and comments. Deliberately shares no code with the port
 * above — it is the reference the port is judged against.
 */
export function realCommands(statement) {
  const commands = [];
  let buffer = "";
  let index = 0;
  const flush = () => {
    const text = buffer.trim();
    if (text) commands.push(text);
    buffer = "";
  };
  while (index < statement.length) {
    const char = statement[index];
    if (statement.startsWith("--", index)) {
      buffer += " ";
      const newline = statement.indexOf("\n", index);
      index = newline === -1 ? statement.length : newline;
      continue;
    }
    if (statement.startsWith("/*", index)) {
      buffer += " ";
      let depth = 1;
      index += 2;
      while (index < statement.length && depth > 0) {
        if (statement.startsWith("/*", index)) {
          depth += 1;
          index += 2;
        } else if (statement.startsWith("*/", index)) {
          depth -= 1;
          index += 2;
        } else {
          index += 1;
        }
      }
      continue;
    }
    if (char === "'" || char === '"') {
      let cursor = index + 1;
      while (cursor < statement.length) {
        if (statement[cursor] === char) {
          if (statement[cursor + 1] === char) {
            cursor += 2;
            continue;
          }
          break;
        }
        cursor += 1;
      }
      buffer += statement.slice(index, cursor + 1);
      index = cursor + 1;
      continue;
    }
    if (char === "$") {
      const tag = /^\$[\p{L}\p{Nd}_]*\$/u.exec(statement.slice(index))?.[0];
      if (tag) {
        const close = statement.indexOf(tag, index + tag.length);
        const end = close === -1 ? statement.length : close + tag.length;
        buffer += statement.slice(index, end);
        index = end;
        continue;
      }
    }
    if (char === ";") {
      flush();
      index += 1;
      continue;
    }
    buffer += char;
    index += 1;
  }
  flush();
  return commands;
}

/** Every CLI statement that would reach the transport holding more than one command. */
export function findMultiCommandStatements(sql) {
  return cliSplit(sql)
    .map((statement, index) => ({ index, commands: realCommands(statement) }))
    .filter((entry) => entry.commands.length > 1)
    .map((entry) => ({
      index: entry.index,
      commandCount: entry.commands.length,
      startsWith: entry.commands[0].replace(/\s+/gu, " ").slice(0, 120)
    }));
}

/**
 * Pipeline transactions are atomic but are not explicit transaction blocks.
 * PostgreSQL rejects these commands at top level (25P01). LOCK in a DO body
 * is accepted and its relation lock survives the body until the file commits.
 * Do not change cliSplit: it also defines recorded migration content hashes.
 */
export function findTransactionBlockStatements(sql) {
  return cliSplit(sql).flatMap((statement, index) => realCommands(statement)
    .filter((command) => /^(?:lock|savepoint|release)\b/iu.test(command)
      || /^rollback\s+(?:(?:work|transaction)\s+)?to\b/iu.test(command)
      || /^set\s+transaction\s+snapshot\b/iu.test(command)
      || (/^declare\b/iu.test(command)
        && !/^declare\s+(?:"(?:[^"]|"")*"|[^\s"]+)\s+(?:(?:binary|asensitive|insensitive|scroll|no\s+scroll)\s+)*cursor\s+with\s+hold\b/iu.test(command)))
    .map((command) => ({ index, startsWith: command.replace(/\s+/gu, " ").slice(0, 120) })));
}
