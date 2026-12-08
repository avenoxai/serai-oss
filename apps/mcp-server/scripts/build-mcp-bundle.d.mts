/** Deterministic, timestamp-free description of the emitted bundle's shape. */
export interface McpBundleManifest {
  kind: "serai-mcp-bundle-manifest.v1";
  /** Output-relative name of the entry chunk. */
  entry: string;
  /** Chunks reached from the entry by static `import` statements — the cold-start parse set. */
  eagerChunks: string[];
  /** Chunks reachable only through a `dynamic-import` edge. */
  lazyChunks: string[];
  eagerBytes: number;
  lazyBytes: number;
  totalBytes: number;
  /** Specifiers esbuild left as real import edges (expected: Node builtins only). */
  externalImports: string[];
  /** Every `src/tools/<name>.ts` module mapped to the chunk that contains it. */
  toolModuleChunks: Record<string, string>;
}

export interface BuildMcpBundleOptions {
  outdir?: string;
  launcherOutfile?: string;
  /** Whitespace/syntax minification only; identifiers are never minified. */
  minify?: boolean;
  log?: (message: string) => void;
}

export type CoreDistFreshness = { ok: true } | { ok: false; message: string };

export declare const MCP_BUNDLE_ENTRY: string;
export declare const MCP_BUNDLE_OUTDIR: string;
export declare const MCP_BUNDLE_ENTRY_OUTPUT: string;
export declare const MCP_BUNDLE_MANIFEST: string;
export declare const MCP_LAUNCHER_OUTFILE: string;
export declare const MCP_BUNDLE_EXTERNALS: readonly string[];
export declare const MCP_BUNDLE_RUNTIME_REQUIRES: readonly string[];

export declare function inspectCoreDistFreshness(root?: string): CoreDistFreshness;
export declare function buildMcpBundle(options?: BuildMcpBundleOptions): Promise<McpBundleManifest>;
