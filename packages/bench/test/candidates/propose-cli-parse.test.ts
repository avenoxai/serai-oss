import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeOfflineProposal } from "../../src/candidates/propose-cli.js";

const fixtureRoots: string[] = [];
afterEach(() => { for (const root of fixtureRoots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function malformedRequest(text: string): { root: string; request: string } {
  const root = mkdtempSync(join(tmpdir(), "serai-offline-proposal-parse-"));
  fixtureRoots.push(root);
  const request = join(root, "request.json");
  writeFileSync(request, text);
  return { root, request };
}

function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to throw");
}

describe("writeOfflineProposal error handling", () => {
  it.each([
    ["truncated object", "{ bad json "],
    ["empty file", ""],
    ["trailing text", '{"workspaceId":"ws_test"} trailing']
  ])("names the request for a %s and stays a SyntaxError carrying the parser's error", (_name, text) => {
    const { root, request } = malformedRequest(text);

    const error = thrownBy(() => writeOfflineProposal(request, join(root, "out")));

    expect(error).toBeInstanceOf(SyntaxError);
    expect((error as SyntaxError).message).toBe("Invalid offline proposal request: JSON parse failed");
    expect((error as SyntaxError).cause).toBeInstanceOf(SyntaxError);
    // Nothing is created for a request that never parsed.
    expect(readdirSync(root)).toEqual(["request.json"]);
  });

  it("leaves a request that parses but is refused to the request validator", () => {
    const { root, request } = malformedRequest('{"activate":true}');

    const error = thrownBy(() => writeOfflineProposal(request, join(root, "out")));

    expect(error).not.toBeInstanceOf(SyntaxError);
    expect((error as Error).message).toMatch(/unknown field/);
    expect(readdirSync(root)).toEqual(["request.json"]);
  });
});
