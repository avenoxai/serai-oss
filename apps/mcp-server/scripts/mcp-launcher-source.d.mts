export interface McpLauncherSourceOptions {
  /** Directory, relative to the emitted launcher, for Node's compile cache. */
  compileCacheDir?: string;
}

export declare function mcpLauncherSource(target: string, options?: McpLauncherSourceOptions): string;

/** How long a bundle and a source file that share one stamp stay untrusted, in milliseconds. */
export declare const MCP_BUNDLE_TIE_SETTLE_MS: number;
