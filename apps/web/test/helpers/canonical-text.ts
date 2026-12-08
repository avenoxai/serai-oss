import { readFileSync } from "node:fs";

/**
 * Read a checked-in text file the way git stored it.
 *
 * Git for Windows checks text files out with CRLF by default, so a byte comparison against an LF
 * constant reports drift for a document that did not drift, and `split("\n")` leaves a `\r` on
 * every line. Only that checkout artefact is undone, and only on win32: everywhere else the bytes
 * on disk are the bytes in the tree, so a carriage return there is real content and a drift guard
 * must still see it.
 */
export function readCanonicalText(path: string, platform: NodeJS.Platform = process.platform): string {
  const text = readFileSync(path, "utf8");
  return platform === "win32" ? text.replace(/\r\n/g, "\n") : text;
}
