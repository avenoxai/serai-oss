import { fileURLToPath } from "node:url";

export function sourceTsconfigPath(metaUrl = import.meta.url, urlOptions) {
  return fileURLToPath(new URL("../tsconfig.source.json", metaUrl), urlOptions);
}

// Source launches must export an absolute config path to descendants, regardless
// of their cwd or an inherited config setting. Run this preload before TSX.
process.env.TSX_TSCONFIG_PATH = sourceTsconfigPath();
