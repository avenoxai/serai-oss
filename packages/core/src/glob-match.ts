function globToRegExp(pattern: string, globstarMatchesLineBreaks: boolean): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    const next = pattern[index + 1];
    const afterNext = pattern[index + 2];
    if (char === "*" && next === "*" && afterNext === "/") {
      source += "(?:.*/)?";
      index += 2;
      continue;
    }
    if (char === "*" && next === "*") {
      source += ".*";
      index += 1;
      continue;
    }
    if (char === "*") {
      source += "[^/]*";
      continue;
    }
    if (char === "?") {
      source += "[^/]";
      continue;
    }
    source += char.replace(/[\\^$+?.()|[\]{}]/g, "\\$&");
  }
  return new RegExp(`^${source}$`, globstarMatchesLineBreaks ? "s" : "");
}

/** Match a POSIX relative path; only ** crosses path segments. */
export function matchesGlob(pattern: string, relPath: string, globstarMatchesLineBreaks = true): boolean {
  if (!pattern || !relPath) return false;
  if (pattern.endsWith("/**") && relPath === pattern.slice(0, -3)) return true;
  return globToRegExp(pattern, globstarMatchesLineBreaks).test(relPath);
}

export function matchesAnyGlob(globs: readonly string[], relPath: string): boolean {
  return globs.some((pattern) => matchesGlob(pattern, relPath));
}
