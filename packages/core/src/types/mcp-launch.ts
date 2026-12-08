export interface McpLaunchBuildContract {
  schemaVersion: 1;
  launchMode: "package" | "source-tsx";
  commit: string | null;
  builtAt: string | null;
  bundleSha256: string | null;
  distNewestAt: string | null;
  srcNewestAt: string | null;
  distStale: boolean;
  launchedAt: string;
}
