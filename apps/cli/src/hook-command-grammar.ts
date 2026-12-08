/** Split the limited shell syntax used by Serai-owned hook commands. */
export function splitShellWords(value: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "\"" | "'" | undefined;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index] ?? "";
    if (quote) {
      if (char === quote) quote = undefined;
      else current += char;
      continue;
    }
    // shellQuote emits an apostrophe as '\'' between single-quoted segments.
    if (char === "\\" && value[index + 1] === "'") {
      current += "'";
      index += 1;
      continue;
    }
    if (char === "\"" || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }
  if (current) tokens.push(current);
  return tokens;
}

export function isNodeLikeRuntime(token: string | undefined): boolean {
  // The installer writes process.execPath, which hosted runtimes may name node.real. Accept
  // that exact running executable, not every path or bare command with the same renamed basename.
  if (token === process.execPath) return true;
  const name = token?.split(/[\\/]/).pop();
  return name === "node" || name === "node.exe" || name === "tsx" || name === "bun";
}

export function isSeraiHookLauncher(token: string | undefined): boolean {
  const name = token?.split(/[\\/]/).pop();
  return name === "hub" || name === "hub-hook";
}

export function isSeraiHookScript(token: string | undefined): boolean {
  const normalized = token?.replace(/\\/g, "/");
  const name = normalized?.split("/").pop();
  return Boolean(
    name === "dev-hook.mjs"
    || name === "hub-launcher.mjs"
    || name === "hub-hook-launcher.mjs"
    || name === "hub-hook.js"
    || name === "hub-hook.ts"
    || normalized?.endsWith("/src/index.ts")
    || normalized?.endsWith("/dist/index.js")
  );
}

/** Match a hook subcommand only in a recognized Serai-owned command shape. */
export function commandHasHookPrefix(command: string, expectedTokens: readonly string[]): boolean {
  const tokens = splitShellWords(command.trim());
  if (tokens.length === 0 || expectedTokens.length === 0) return false;
  const maxStart = tokens.length - expectedTokens.length;
  for (let start = 0; start <= maxStart; start += 1) {
    if (!expectedTokens.every((token, offset) => tokens[start + offset] === token)) continue;
    if (start === 0) return true;
    if (start === 1) return isSeraiHookLauncher(tokens[0]);
    if (start === 2 && isNodeLikeRuntime(tokens[0])) return isSeraiHookScript(tokens[1]);
    return false;
  }
  return false;
}
