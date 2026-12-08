import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

/** Resolve tsx through Node's package exports and return the URL required by `node --import`. */
export function resolveTsxLoaderUrl(): string {
  return loaderPathToFileUrl(createRequire(import.meta.url).resolve("tsx"));
}

export function loaderPathToFileUrl(path: string): string {
  return pathToFileURL(path).href;
}
