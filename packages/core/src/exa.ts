// DARK, SMOKE-SCRIPT ONLY. Nothing in the hub runtime calls this module: no tool executor, CLI
// verb, MCP tool or web route imports it, and nothing constructs `ExaSearchProvider`. It is
// exercised only by `test/exa.test.ts`; the live check of the Exa API and of a caller-supplied
// key is `scripts/smoke-exa.mjs` (`pnpm smoke:exa`), a self-contained raw fetch that does not
// import this file. The module stays exported from the package root as a ready adapter. Wiring
// it into a runtime path is a product decision (tool routing, policy, receipts), not an import.
//
// Exa web-search provider. Wraps the POST /search and POST /contents endpoints.
// Field names follow the raw-JSON (camelCase) contract documented at
// https://exa.ai/docs/reference/search-api-guide-for-coding-agents — the Python
// SDK uses snake_case, but this client speaks raw JSON so everything is camelCase.

export const EXA_BASE_URL = "https://api.exa.ai";
export const DEFAULT_EXA_SEARCH_TYPE: ExaSearchType = "auto";
export const DEFAULT_EXA_NUM_RESULTS = 10;
export const DEFAULT_EXA_TIMEOUT_MS = 30_000;
export const DEFAULT_EXA_MAX_RESULTS = 50;

export type ExaSearchType =
  | "auto"
  | "fast"
  | "instant"
  | "deep-lite"
  | "deep"
  | "deep-reasoning";

export interface ExaTextContentsOptions {
  /** Hard cap on extracted text length — always set this to control token cost. */
  maxCharacters?: number;
  /** "compact" (default) drops navbars/footers; "full" keeps everything. */
  verbosity?: "compact" | "full";
  /** Preserve HTML structure (useful for code blocks / tables). */
  includeHtmlTags?: boolean;
}

export interface ExaContentsOptions {
  /** Query-relevant excerpts — token-efficient, the default for agent workflows. */
  highlights?: boolean;
  /** Full text extraction. Pass `true` or an options object with a maxCharacters cap. */
  text?: boolean | ExaTextContentsOptions;
  /** LLM-written summary. Pass `true` or `{ query }` to bias toward a question. */
  summary?: boolean | { query?: string };
  /**
   * Max acceptable age of cached content, in hours. `0` = always livecrawl,
   * `-1` = never livecrawl (cache only), omit = livecrawl as fallback.
   */
  maxAgeHours?: number;
}

export interface ExaSearchRequest {
  query: string;
  /** Defaults to the provider's `defaultType` ("auto"). */
  type?: ExaSearchType;
  /** Defaults to the provider's `defaultNumResults` (10). */
  numResults?: number;
  contents?: ExaContentsOptions;
  /** JSON schema for grounded structured output (max nesting depth 2, max 10 props). */
  outputSchema?: Record<string, unknown>;
  includeDomains?: string[];
  excludeDomains?: string[];
  category?: string;
}

export interface ExaSearchResultItem {
  /** Exa returns the URL as the id. */
  id: string;
  url: string;
  title: string | null;
  publishedDate?: string | null;
  author?: string | null;
  highlights?: string[];
  text?: string;
  summary?: string;
}

export interface ExaGroundingEntry {
  field: string;
  citations: Array<{ url: string; title?: string }>;
  confidence?: string;
}

export interface ExaOutput {
  /** Structured object matching `outputSchema`, or a string for text schemas. */
  content: unknown;
  grounding?: ExaGroundingEntry[];
}

export interface ExaSearchResponse {
  requestId?: string;
  searchType?: string;
  results: ExaSearchResultItem[];
  /** Present only when `outputSchema` was supplied. */
  output?: ExaOutput;
  costDollars?: { total?: number };
}

export interface ExaContentsRequest {
  urls: string[];
  /** On /contents these live at the top level, not nested under `contents`. */
  highlights?: boolean;
  text?: boolean | ExaTextContentsOptions;
  summary?: boolean | { query?: string };
  maxAgeHours?: number;
}

export interface WebSearchProvider {
  readonly name: string;
  search(request: ExaSearchRequest): Promise<ExaSearchResponse>;
  getContents?(request: ExaContentsRequest): Promise<ExaSearchResponse>;
}

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface ExaSearchProviderOptions {
  apiKey?: string;
  baseUrl?: string;
  defaultType?: ExaSearchType;
  defaultNumResults?: number;
  timeoutMs?: number;
  maxResults?: number;
  fetch?: FetchLike;
}

export class ExaSearchProvider implements WebSearchProvider {
  readonly name = "exa";
  private readonly apiKey?: string;
  private readonly baseUrl: string;
  private readonly defaultType: ExaSearchType;
  private readonly defaultNumResults: number;
  private readonly timeoutMs: number;
  private readonly maxResults: number;
  private readonly fetchImpl: FetchLike;

  constructor(options: ExaSearchProviderOptions = {}) {
    this.apiKey = options.apiKey ?? process.env.EXA_API_KEY;
    this.baseUrl = (options.baseUrl ?? EXA_BASE_URL).replace(/\/$/, "");
    this.defaultType = options.defaultType ?? DEFAULT_EXA_SEARCH_TYPE;
    this.defaultNumResults = options.defaultNumResults ?? DEFAULT_EXA_NUM_RESULTS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_EXA_TIMEOUT_MS;
    this.maxResults = options.maxResults ?? DEFAULT_EXA_MAX_RESULTS;
    this.fetchImpl = options.fetch ?? fetch;
  }

  async search(request: ExaSearchRequest): Promise<ExaSearchResponse> {
    const body = {
      query: request.query,
      type: request.type ?? this.defaultType,
      numResults: request.numResults ?? this.defaultNumResults,
      contents: request.contents,
      outputSchema: request.outputSchema,
      includeDomains: request.includeDomains,
      excludeDomains: request.excludeDomains,
      category: request.category
    };
    return this.post("/search", body);
  }

  async getContents(request: ExaContentsRequest): Promise<ExaSearchResponse> {
    return this.post("/contents", request);
  }

  private async post(path: string, body: unknown): Promise<ExaSearchResponse> {
    if (!this.apiKey) {
      throw new Error("ExaSearchProvider requires EXA_API_KEY.");
    }

    const controller = new AbortController();
    const timeout = this.timeoutMs > 0
      ? setTimeout(() => controller.abort(), this.timeoutMs)
      : undefined;
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": this.apiKey
        },
        signal: controller.signal,
        // JSON.stringify drops undefined fields, so optional params fall away cleanly.
        body: JSON.stringify(body)
      });
    } finally {
      if (timeout) clearTimeout(timeout);
    }

    if (!response.ok) {
      throw new Error(`Exa ${path} request failed with ${response.status}: ${await response.text()}`);
    }

    return validateExaSearchResponse(await response.json(), path, this.maxResults);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function optionalStringOrNull(value: unknown): string | null | undefined {
  return typeof value === "string" || value === null ? value : undefined;
}

function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : undefined;
}

function validateResultItem(value: unknown, index: number): ExaSearchResultItem {
  if (!isRecord(value)) throw new Error(`Malformed Exa response: results[${index}] must be an object.`);
  if (typeof value.id !== "string") throw new Error(`Malformed Exa response: results[${index}].id must be a string.`);
  if (typeof value.url !== "string") throw new Error(`Malformed Exa response: results[${index}].url must be a string.`);
  if (!(typeof value.title === "string" || value.title === null)) {
    throw new Error(`Malformed Exa response: results[${index}].title must be a string or null.`);
  }
  return {
    id: value.id,
    url: value.url,
    title: value.title,
    publishedDate: optionalStringOrNull(value.publishedDate),
    author: optionalStringOrNull(value.author),
    highlights: stringArray(value.highlights),
    text: optionalString(value.text),
    summary: optionalString(value.summary)
  };
}

function validateExaSearchResponse(value: unknown, path: string, maxResults: number): ExaSearchResponse {
  if (!isRecord(value)) throw new Error(`Malformed Exa ${path} response: expected an object.`);
  if (!Array.isArray(value.results)) throw new Error(`Malformed Exa ${path} response: results must be an array.`);
  return {
    requestId: optionalString(value.requestId),
    searchType: optionalString(value.searchType),
    results: value.results.slice(0, Math.max(0, maxResults)).map(validateResultItem),
    output: isRecord(value.output) ? value.output as unknown as ExaOutput : undefined,
    costDollars: isRecord(value.costDollars) ? value.costDollars as ExaSearchResponse["costDollars"] : undefined
  };
}

/**
 * Offline/test double — returns canned results without touching the network.
 * Mirrors the DeterministicEmbeddingProvider pattern in embedding.ts.
 */
export class DeterministicWebSearchProvider implements WebSearchProvider {
  readonly name = "deterministic-test";

  constructor(private readonly results: ExaSearchResultItem[] = []) {}

  async search(request: ExaSearchRequest): Promise<ExaSearchResponse> {
    const limit = request.numResults ?? this.results.length;
    return {
      searchType: request.type ?? DEFAULT_EXA_SEARCH_TYPE,
      results: this.results.slice(0, limit)
    };
  }

  async getContents(request: ExaContentsRequest): Promise<ExaSearchResponse> {
    const urls = new Set(request.urls);
    return { results: this.results.filter((result) => urls.has(result.url)) };
  }
}
