import { describe, expect, it } from "vitest";
import {
  DeterministicWebSearchProvider,
  ExaSearchProvider,
  type ExaSearchResultItem
} from "../src/exa.js";

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" }
  });
}

describe("ExaSearchProvider", () => {
  it("throws when no API key is configured", async () => {
    const provider = new ExaSearchProvider({ apiKey: "", fetch: async () => jsonResponse({ results: [] }) });
    await expect(provider.search({ query: "anything" })).rejects.toThrow(/EXA_API_KEY/);
  });

  it("posts to /search with auth header and camelCase defaults", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    const provider = new ExaSearchProvider({
      apiKey: "exa_test_key",
      fetch: async (url, init) => {
        capturedUrl = String(url);
        capturedInit = init;
        return jsonResponse({ requestId: "req_1", searchType: "auto", results: [] });
      }
    });

    await provider.search({ query: "React hooks best practices" });

    expect(capturedUrl).toBe("https://api.exa.ai/search");
    expect(capturedInit?.method).toBe("POST");
    expect((capturedInit?.headers as Record<string, string>)["x-api-key"]).toBe("exa_test_key");

    const body = JSON.parse(String(capturedInit?.body));
    expect(body.query).toBe("React hooks best practices");
    expect(body.type).toBe("auto");
    expect(body.numResults).toBe(10);
    // Optional params must not leak in as undefined keys.
    expect("contents" in body).toBe(false);
    expect("outputSchema" in body).toBe(false);
  });

  it("validates, caps, and abort-signals successful responses", async () => {
    let capturedSignal: AbortSignal | undefined;
    const provider = new ExaSearchProvider({
      apiKey: "exa_test_key",
      maxResults: 2,
      fetch: async (_url, init) => {
        capturedSignal = init?.signal as AbortSignal | undefined;
        return jsonResponse({
          requestId: "req_cap",
          results: [
            { id: "https://one.dev", url: "https://one.dev", title: "One", highlights: ["a"] },
            { id: "https://two.dev", url: "https://two.dev", title: "Two" },
            { id: "https://three.dev", url: "https://three.dev", title: "Three" }
          ]
        });
      }
    });

    const response = await provider.search({ query: "anything" });

    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(response.results.map((item) => item.url)).toEqual(["https://one.dev", "https://two.dev"]);
  });

  it("rejects malformed 200 responses instead of blind-casting them", async () => {
    const provider = new ExaSearchProvider({
      apiKey: "exa_test_key",
      fetch: async () => jsonResponse({ requestId: "req_bad" })
    });

    await expect(provider.search({ query: "x" })).rejects.toThrow(/Malformed Exa \/search response: results must be an array/);
  });

  it("forwards overrides and contents config verbatim", async () => {
    let body: Record<string, unknown> = {};
    const provider = new ExaSearchProvider({
      apiKey: "exa_test_key",
      fetch: async (_url, init) => {
        body = JSON.parse(String(init?.body));
        return jsonResponse({ results: [] });
      }
    });

    await provider.search({
      query: "GPU companies",
      type: "deep",
      numResults: 3,
      contents: { highlights: true, text: { maxCharacters: 2000 } },
      includeDomains: ["arxiv.org"]
    });

    expect(body.type).toBe("deep");
    expect(body.numResults).toBe(3);
    expect(body.contents).toEqual({ highlights: true, text: { maxCharacters: 2000 } });
    expect(body.includeDomains).toEqual(["arxiv.org"]);
  });

  it("surfaces non-2xx responses with status and body", async () => {
    const provider = new ExaSearchProvider({
      apiKey: "exa_test_key",
      fetch: async () => new Response("rate limited", { status: 429 })
    });

    await expect(provider.search({ query: "x" })).rejects.toThrow(/Exa \/search request failed with 429: rate limited/);
  });

  it("posts known URLs to /contents", async () => {
    let capturedUrl = "";
    let body: Record<string, unknown> = {};
    const provider = new ExaSearchProvider({
      apiKey: "exa_test_key",
      fetch: async (url, init) => {
        capturedUrl = String(url);
        body = JSON.parse(String(init?.body));
        return jsonResponse({ results: [] });
      }
    });

    await provider.getContents({ urls: ["https://example.com/a"], highlights: true });

    expect(capturedUrl).toBe("https://api.exa.ai/contents");
    expect(body.urls).toEqual(["https://example.com/a"]);
    expect(body.highlights).toBe(true);
  });
});

describe("DeterministicWebSearchProvider", () => {
  const sample: ExaSearchResultItem[] = [
    { id: "https://a.dev", url: "https://a.dev", title: "A" },
    { id: "https://b.dev", url: "https://b.dev", title: "B" }
  ];

  it("returns canned results without a network call", async () => {
    const provider = new DeterministicWebSearchProvider(sample);
    const response = await provider.search({ query: "anything", numResults: 1 });
    expect(response.results).toHaveLength(1);
    expect(response.results[0]?.url).toBe("https://a.dev");
  });

  it("filters /contents results to the requested URLs", async () => {
    const provider = new DeterministicWebSearchProvider(sample);
    const response = await provider.getContents({ urls: ["https://b.dev"] });
    expect(response.results.map((r) => r.url)).toEqual(["https://b.dev"]);
  });
});
