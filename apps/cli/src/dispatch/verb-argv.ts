// Where a verb ends and its arguments begin in the raw oclif argv. Dependency-free on purpose:
// every CLI handler that reads a positional imports this, so it must not pull the runtime store,
// core, or the dispatcher in behind it.

/** At most this many argv tokens can spell one verb (`skill-improvements list` is two). */
const MAX_VERB_TOKENS = 4;

function verbSegment(token: string): string {
  return token.replaceAll(":", "-");
}

/**
 * Where the verb sits in the raw oclif argv a handler receives: `[begin, end)`, so the verb's own
 * arguments start at `end`. Every spelling the dispatcher accepts is located by matching tokens,
 * never by a fixed index:
 * - the canonical colon token, `hub memory:delete <id>` (one token);
 * - the spaced parent form, `hub memory delete <id>` (two tokens);
 * - a flat or dashed verb, `hub join <code>`, `hub skill-get <slug>` (one token);
 * - a spaced form of a dashed verb, `hub skill-improvements list` for `skill-improvements:list`.
 *
 * Reading a positional at a fixed index (argv[2] "because the verb is two tokens") was the
 * 2026-09 bug class: the colon spelling put the id at argv[1], so it was refused, or a flag's
 * VALUE landed at argv[2] and became the target of a governed write. Returns undefined when the
 * verb is not found at all (a label minted by an alias mapping, such as `log` for `worklog append`).
 */
export function locateVerbTokens(argv: readonly string[], command: string): { begin: number; end: number } | undefined {
  const wanted = verbSegment(command);
  for (let begin = 0; begin < argv.length; begin += 1) {
    let joined = "";
    for (let index = begin; index < Math.min(argv.length, begin + MAX_VERB_TOKENS); index += 1) {
      const token = argv[index]!;
      if (token.startsWith("-")) break;
      joined = joined ? `${joined}-${verbSegment(token)}` : verbSegment(token);
      if (joined === wanted) return { begin, end: index + 1 };
      if (!wanted.startsWith(`${joined}-`)) break;
    }
    // Only a leading flag region (`--json`, or `--workspace ws`) may precede the verb. Stop at the
    // first ordinary token that is not the verb, so a later positional VALUE that happens to equal
    // the verb's name can never be mistaken for it.
    const token = argv[begin]!;
    const previous = begin > 0 ? argv[begin - 1]! : "";
    const isFlagValue = previous.startsWith("--") && !previous.includes("=");
    if (!token.startsWith("-") && !isFlagValue) break;
  }
  return undefined;
}

/** Index of the first token after the verb; a verb that cannot be located is treated as one token. */
export function verbArgvStart(argv: readonly string[], command: string): number {
  return locateVerbTokens(argv, command)?.end ?? 1;
}

/**
 * The `offset`-th positional after the verb, or undefined when that slot is empty or holds a flag.
 * Only the slot directly after the verb counts: a flag there means "no positional" rather than a
 * guess past it, because which flags take a value is not knowable here, and guessing is exactly
 * how `hub operation:link-dataset --dataset growth` made `growth` the target of a governed write.
 */
export function positionalAfterVerb(argv: readonly string[], command: string, offset = 0): string | undefined {
  const value = argv[verbArgvStart(argv, command) + offset];
  return value && !value.startsWith("--") ? value : undefined;
}
