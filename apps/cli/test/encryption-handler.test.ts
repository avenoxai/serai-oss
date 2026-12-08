import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { handleEncryptCommand, resolveEncryptPlaintext } from "../src/handlers/encryption.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

const scratchDirs: string[] = [];

afterEach(() => {
  while (scratchDirs.length > 0) {
    const dir = scratchDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function scratchFile(contents: string): string {
  const dir = mkdtempSync(join(tmpdir(), "serai-encrypt-handler-"));
  scratchDirs.push(dir);
  const path = join(dir, "corpus.txt");
  writeFileSync(path, contents, "utf8");
  return path;
}

function encrypt(flags: Record<string, unknown>) {
  return handleEncryptCommand({
    flags: { keyScope: "workspace", resourceType: "context", sensitivity: "secret", surface: "cli", ...flags },
    runtimeStore: new InMemoryHubStore(createDemoDataset()),
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR
  }) as { plaintextSource: string; sealedPayload: { ciphertext?: string }; encrypted: Record<string, unknown> };
}

// G151: `hub encrypt` read plaintext ONLY from --content, so a restricted corpus had to transit
// process argv (and every tool-call log along the way) before it could be encrypted — and an
// omitted --content silently sealed a demo string instead of failing. `hub secret set` already
// refuses argv plaintext and reads fd 0; this pins the same posture on the other secret path.
describe("resolveEncryptPlaintext", () => {
  it("prefers --stdin over every other source", () => {
    const path = scratchFile("from file");
    // fd 0 under the runner is not the operator's pipe, so pin the PRECEDENCE rather than the
    // bytes: whatever fd 0 yields, the resolver must never fall through to the file or to argv.
    let resolved: { plaintext: string; plaintextSource: string } | undefined;
    let failure: unknown;
    try {
      resolved = resolveEncryptPlaintext({ stdin: true, contentFile: path, content: "from argv" });
    } catch (error) {
      failure = error;
    }

    if (resolved) {
      expect(resolved.plaintextSource).toBe("stdin");
      expect(resolved.plaintext).not.toBe("from file");
      expect(resolved.plaintext).not.toBe("from argv");
    } else {
      // A read failure on fd 0 is still the stdin branch — it must not be the "no input" throw.
      expect(String(failure)).not.toMatch(/encrypt requires plaintext/);
    }
  });

  it("reads --contentFile when --stdin is absent", () => {
    const path = scratchFile("restricted corpus body\nsecond line\n");

    expect(resolveEncryptPlaintext({ contentFile: path, content: "from argv" })).toEqual({
      plaintext: "restricted corpus body\nsecond line\n",
      plaintextSource: "content-file"
    });
  });

  it("falls back to --content last", () => {
    expect(resolveEncryptPlaintext({ content: "inline excerpt" })).toEqual({
      plaintext: "inline excerpt",
      plaintextSource: "argv"
    });
  });

  it.each([
    ["no input at all", {}],
    ["an empty --content", { content: "" }],
    ["a null --content", { content: null }]
  ])("throws instead of sealing a demo string for %s", (_label, flags) => {
    expect(() => resolveEncryptPlaintext(flags)).toThrow(/encrypt requires plaintext/);
    expect(() => resolveEncryptPlaintext(flags)).toThrow(/--stdin.*--contentFile.*--content/s);
  });

  it("propagates a missing --contentFile as a read error rather than a silent fallback", () => {
    expect(() => resolveEncryptPlaintext({ contentFile: join(tmpdir(), "serai-absent-corpus-file.txt"), content: "x" }))
      .toThrow(/ENOENT/);
  });
});

describe("handleEncryptCommand", () => {
  it("seals --contentFile input and labels the source without echoing the plaintext", () => {
    const secretBody = "restricted corpus that must never enter argv";
    const result = encrypt({ contentFile: scratchFile(secretBody) });

    expect(result.plaintextSource).toBe("content-file");
    expect(JSON.stringify(result)).not.toContain(secretBody);
    expect(result.sealedPayload.ciphertext).toBeTruthy();
  });

  it("labels an argv-sourced payload honestly", () => {
    expect(encrypt({ content: "inline excerpt" }).plaintextSource).toBe("argv");
  });

  it("refuses to encrypt with no plaintext supplied", () => {
    expect(() => encrypt({})).toThrow(/encrypt requires plaintext/);
  });
});
