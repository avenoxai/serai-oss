import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeClientError, logClientError } from "../lib/client-error-log";

// w10-blocked-reason-text. The client error boundaries and the graph client used to hand the caught
// error straight to `console.error(tag, error)`: message, stack and every own field in the browser
// console. `lib/client-error-log.ts` is now the one writer for those sites: fixed tag plus the
// error's class name and Next's digest, both only when identifier-shaped.

// Assembled at runtime: a credential-shaped literal must not sit in a tracked file.
const FAKE_SECRET = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
const HOSTILE = `fetch /api/graph failed: upstream echoed ${FAKE_SECRET} from /Users/operator/.serai/agent.json`;

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function loggedText(): string {
  return inspect(consoleError.mock.calls, { depth: 10, breakLength: Infinity, maxStringLength: Infinity });
}

describe("describeClientError", () => {
  it("keeps the class name and the digest of a server-boundary error", () => {
    const error = Object.assign(new TypeError(HOSTILE), { digest: "2874610593" });
    expect(describeClientError(error)).toEqual({ name: "TypeError", digest: "2874610593" });
  });

  it("omits the digest when Next did not attach one", () => {
    expect(describeClientError(new Error(HOSTILE))).toEqual({ name: "Error" });
  });

  it.each([
    ["a message-shaped name", { name: HOSTILE, digest: "abc" }, { digest: "abc" }],
    ["a digest carrying a path", { name: "Error", digest: "NEXT_REDIRECT;replace;/login?next=/app;307;" }, { name: "Error" }],
    ["a digest carrying a secret", { name: "Error", digest: FAKE_SECRET + " leaked" }, { name: "Error" }],
    ["an over-long digest", { name: "Error", digest: "a".repeat(65) }, { name: "Error" }],
    ["an empty digest", { name: "Error", digest: "" }, { name: "Error" }],
    ["non-string fields", { name: 7, digest: { nested: FAKE_SECRET } }, {}],
    ["an object with only a message", { message: HOSTILE }, {}]
  ])("drops %s", (_label, error, expected) => {
    expect(describeClientError(error)).toEqual(expected);
  });

  it.each([
    ["a string", HOSTILE],
    ["undefined", undefined],
    ["null", null],
    ["a number", 42]
  ])("returns an empty detail for %s", (_label, error) => {
    expect(describeClientError(error)).toEqual({});
  });

  it("does not throw when reading the fields throws", () => {
    const hostile = new Proxy({}, {
      get() {
        throw new Error(HOSTILE);
      }
    });
    expect(describeClientError(hostile)).toEqual({});
  });
});

describe("logClientError", () => {
  it("writes exactly the tag and the detail, never the error, its message, stack or own fields", () => {
    const error = Object.assign(new Error(HOSTILE), {
      digest: "9f3c1a",
      response: { body: HOSTILE },
      cause: new Error(HOSTILE)
    });

    logClientError("Hub page error", error);

    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith("Hub page error", { name: "Error", digest: "9f3c1a" });
    expect(consoleError.mock.calls[0]).toHaveLength(2);
    const text = loggedText();
    expect(text).not.toContain("FAKE_TEST_TOKEN");
    expect(text).not.toContain("/Users/operator");
    expect(text).not.toContain("fetch /api/graph failed");
    expect(text).not.toContain("client-error-log.test");
  });

  it("writes the tag with an empty detail for a non-object throw", () => {
    logClientError("[graph-client] version-head continuation failed", HOSTILE);
    expect(consoleError).toHaveBeenCalledWith("[graph-client] version-head continuation failed", {});
    expect(loggedText()).not.toContain("FAKE_TEST_TOKEN");
  });
});

describe("client error sites log through lib/client-error-log", () => {
  const helper = read("../lib/client-error-log.ts");

  it("the helper is a client module and holds the only console call, with no core import", () => {
    expect(helper.startsWith('"use client";')).toBe(true);
    const code = helper.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(code.match(/\bconsole\b/g)).toHaveLength(1);
    expect(code).toContain("console.error(tag, describeClientError(error));");
    expect(code).not.toMatch(/\bimport\b/);
  });

  it.each([
    ["app/error.tsx", 'logClientError("App route error", error);'],
    ["app/global-error.tsx", 'logClientError("Global app error", error);'],
    ["app/app/error.tsx", 'logClientError("Hub page error", error);'],
    ["app/app/graph/graph-client.tsx", 'logClientError("[graph-client] version-head continuation failed", completionError);']
  ])("%s logs a fixed line through the helper and has no direct console use", (file, call) => {
    const source = read(`../${file}`);
    const code = source.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(source).toContain('import { logClientError } from "@/lib/client-error-log";');
    expect(code).toContain(call);
    expect(code).not.toMatch(/\bconsole\b/);
  });

  it.each([
    ["app/error.tsx"],
    ["app/global-error.tsx"],
    ["app/app/error.tsx"]
  ])("%s still shows the digest as the on-page reference", (file) => {
    expect(read(`../${file}`)).toContain("ref: {error.digest}");
  });
});
