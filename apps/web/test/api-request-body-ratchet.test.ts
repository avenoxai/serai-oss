import { readdirSync, readFileSync, statSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const apiRoot = fileURLToPath(new URL("../app/api/", import.meta.url));

function routeFiles(dir = apiRoot): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = `${dir}/${entry}`;
    return statSync(path).isDirectory() ? routeFiles(path) : entry === "route.ts" ? [path] : [];
  });
}

describe("API request body security ratchet", () => {
  it("does not buffer unauthenticated route bodies through bare request.json() or request.text()", () => {
    const offenders = routeFiles()
      .filter((file) => readFileSync(file, "utf8").split("\n").some((line) => {
        const trimmed = line.trim();
        return !trimmed.startsWith("//") && /\brequest\.(?:json|text)\s*\(/.test(line);
      }))
      .map((file) => relative(apiRoot, file).split("\\").join("/"))
      .sort();

    expect(offenders).toEqual([]);
  });
});
