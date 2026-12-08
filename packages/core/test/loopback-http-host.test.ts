import { describe, expect, it } from "vitest";
import { normalizeProviderMcpServerForAcp } from "../src/acp.js";
import { isLoopbackHttpHost, validateMcpRuntimeDescriptor } from "../src/mcp-config.js";

// C3 / DEC0924-A-LOCALHOST: plaintext `http:` MCP endpoints are allowed only for loopback hosts.
// A `*.localhost` subdomain used to count as loopback by suffix, but Node resolves names through
// the system resolver, which is not obliged to pin `.localhost` to loopback (a wildcard dev DNS,
// a corporate resolver or a hosts entry can send it anywhere). The rule is now LITERAL: exactly
// the name `localhost`, an IPv4 literal in 127.0.0.0/8, or the IPv6 loopback `::1`. Nothing is
// trusted by suffix, by a root dot (`localhost.`, rejected on main too), or by containing the word.
describe("isLoopbackHttpHost", () => {
  it.each([
    "localhost",
    "LOCALHOST",
    "127.0.0.1",
    "127.0.0.2",
    "127.255.255.255",
    "::1",
    "[::1]"
  ])("treats %s as loopback", (host) => {
    expect(isLoopbackHttpHost(host)).toBe(true);
  });

  it.each([
    "localhost.",
    "LOCALHOST.",
    "foo.localhost",
    "app.localhost",
    "FOO.LOCALHOST.",
    "a.b.localhost",
    ".localhost",
    "localhost.evil.com",
    "localhost.localdomain",
    "evil-localhost",
    "localhost..",
    "",
    "128.0.0.1",
    "127.0.0.256",
    "127.0.0",
    "127.0.0.1.evil.com",
    "0.0.0.0",
    "[::2]",
    "[::ffff:7f00:1]",
    "example.test"
  ])("does not treat %j as loopback", (host) => {
    expect(isLoopbackHttpHost(host)).toBe(false);
  });

  it("classifies URL-parsed hostnames by the same rule", () => {
    const hostOf = (url: string) => new URL(url).hostname;
    expect(isLoopbackHttpHost(hostOf("http://LOCALHOST:3000/mcp"))).toBe(true);
    expect(isLoopbackHttpHost(hostOf("http://LOCALHOST.:3000/mcp"))).toBe(false);
    expect(isLoopbackHttpHost(hostOf("http://[::1]:3000/mcp"))).toBe(true);
    expect(isLoopbackHttpHost(hostOf("http://foo.localhost:3000/mcp"))).toBe(false);
    expect(isLoopbackHttpHost(hostOf("http://localhost.evil.com/mcp"))).toBe(false);
  });
});

describe("plaintext MCP endpoints on .localhost subdomains", () => {
  it("rejects a streamable-http descriptor on a .localhost subdomain", () => {
    expect(() =>
      validateMcpRuntimeDescriptor({ transport: "streamable-http", url: "http://foo.localhost:3333/mcp", headerKeys: [] })
    ).toThrow(/https unless it targets a loopback host/);
  });

  it("rejects a streamable-http descriptor on the root-dotted localhost.", () => {
    expect(() =>
      validateMcpRuntimeDescriptor({ transport: "streamable-http", url: "http://localhost.:3333/mcp", headerKeys: [] })
    ).toThrow(/https unless it targets a loopback host/);
  });

  it("still accepts the literal loopback names over plaintext", () => {
    for (const url of ["http://localhost:3333/mcp", "http://127.0.0.1:3333/mcp", "http://[::1]:3333/mcp"]) {
      expect(validateMcpRuntimeDescriptor({ transport: "streamable-http", url, headerKeys: [] })).toMatchObject({
        transport: "streamable-http",
        url
      });
    }
  });

  it("accepts a .localhost subdomain over https", () => {
    expect(validateMcpRuntimeDescriptor({ transport: "streamable-http", url: "https://foo.localhost/mcp", headerKeys: [] })).toMatchObject({
      url: "https://foo.localhost/mcp"
    });
  });

  it("rejects an ACP provider HTTP MCP server on a .localhost subdomain", () => {
    expect(() => normalizeProviderMcpServerForAcp({
      name: "subdomain-plaintext",
      transport: "http",
      url: "http://app.localhost:3333/mcp",
      headerKeys: []
    })).toThrowError(/subdomain-plaintext url must use https unless it targets a loopback host/);
  });
});
