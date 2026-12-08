import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

// Constructing file:// URLs by concatenation loses drive letters, UNC hosts,
// spaces and URL-reserved characters. Imported modules must not run their CLI.
//
// Node resolves the main module's own URL through symlinks but leaves argv[1] as
// it was typed, so the two are also compared after resolving both: a script
// reached through a symlinked checkout, directory or file is still the entrypoint.
// A path that cannot be resolved (it does not exist, or it is a synthetic path
// for another platform) is decided by the URL comparison alone.
export function isMainModule(metaUrl, argv1 = process.argv[1], urlOptions) {
  if (!argv1) return false;
  if (metaUrl === pathToFileURL(argv1, urlOptions).href) return true;
  try {
    return realpathSync(fileURLToPath(metaUrl, urlOptions)) === realpathSync(argv1);
  } catch {
    return false;
  }
}
