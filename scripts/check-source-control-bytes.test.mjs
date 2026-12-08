import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const scanner = resolve("scripts/check-source-control-bytes.mjs");

function withRepository(run) {
  const root = mkdtempSync(join(tmpdir(), "serai-source-control-bytes-"));
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function track(root, path, contents) {
  writeFileSync(join(root, path), contents);
  execFileSync("git", ["add", "--", path], { cwd: root });
}

function scan(root) {
  return spawnSync(process.execPath, [scanner], { cwd: root, encoding: "utf8" });
}

test("rejects NUL and other disallowed C0 bytes without printing source contents", () => {
  withRepository((root) => {
    track(root, "nul.ts", Buffer.from("private-before\0private-after"));
    track(root, "escape.cjs", Buffer.from([0x61, 0x1b, 0x62]));

    const result = scan(root);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /"nul\.ts":14/u);
    assert.match(result.stderr, /"escape\.cjs":1/u);
    assert.doesNotMatch(result.stderr, /private-before|private-after/u);
    assert.equal(result.stdout, "");
  });
});

test("allows source formatting controls and valid non-ASCII text", () => {
  withRepository((root) => {
    track(root, "valid.tsx", "const greeting = \"Merhaba, 世界 👋\";\r\n\t// allowed\n");

    const result = scan(root);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout, "");
  });
});

test("scans only tracked TypeScript and script sources", () => {
  withRepository((root) => {
    track(root, "tracked.txt", Buffer.from([0x00]));
    writeFileSync(join(root, "untracked.mjs"), Buffer.from([0x00]));
    track(root, "tracked.mjs", "export const safe = true;\n");

    const result = scan(root);

    assert.equal(result.status, 0, result.stderr);
  });
});

test("quotes paths with spaces and newlines and reports byte offsets", () => {
  withRepository((root) => {
    const path = "odd name\nline.mjs";
    track(root, path, Buffer.from([0x61, 0x62, 0x03, 0x63]));

    const result = scan(root);

    assert.equal(result.status, 1);
    assert.equal(result.stderr, `Disallowed source control byte: ${JSON.stringify(path)}:2\n`);
    assert.equal(result.stdout, "");
  });
});

test("rejects every forbidden C0 byte at its exact offset without modifying files", () => {
  withRepository((root) => {
    const bytes = Buffer.from(Array.from({ length: 32 }, (_, byte) => byte));
    track(root, "controls.ts", bytes);

    const result = scan(root);

    assert.equal(result.status, 1);
    const forbidden = [...bytes].filter((byte) => ![9, 10, 13].includes(byte));
    assert.equal(result.stderr, forbidden.map((offset) =>
      `Disallowed source control byte: "controls.ts":${offset}\n`).join(""));
    assert.deepEqual(readFileSync(join(root, "controls.ts")), bytes);
  });
});

test("allows escaped NUL text in nested tracked sources and empty repositories", () => {
  withRepository((root) => {
    assert.equal(scan(root).status, 0);
    mkdirSync(join(root, "nested"));
    track(root, "nested/escaped.ts", 'export const separator = "\\0";\n');

    const result = scan(root);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
  });
});

test("fails closed when tracked sources cannot be read", () => {
  withRepository((root) => {
    track(root, "missing.ts", "export {};\n");
    rmSync(join(root, "missing.ts"));

    const result = scan(root);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /ENOENT/u);
    assert.equal(result.stdout, "");
  });
});

test("fails closed outside a git repository", () => {
  const root = mkdtempSync(join(tmpdir(), "serai-source-control-bytes-no-git-"));
  try {
    const result = scan(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /git ls-files failed with exit code/u);
    assert.equal(result.stdout, "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const corrupt of [true, false]) {
  test(`quality-fast ${corrupt ? "rejects corrupt sources before" : "lets clean sources reach"} package checks`, () => {
    withRepository((root) => {
      mkdirSync(join(root, "scripts"));
      copyFileSync(scanner, join(root, "scripts/check-source-control-bytes.mjs"));
      copyFileSync(resolve("scripts/quality-fast.mjs"), join(root, "scripts/quality-fast.mjs"));
      writeFileSync(join(root, "scripts/check-package-manager.mjs"), "export function ensurePinnedPnpm() {}\n");
      // Execute the real scanner; own the two unrelated source guards as exact argv stubs.
      // Unexpected commands still fail, and package work remains behind a sentinel.
      writeFileSync(join(root, "scripts/quality-lib.mjs"), `
        import { execFileSync } from "node:child_process";
        const sourceOnlyChecks = [
          ["--import", "tsx", "scripts/check-gate-pins.mjs"],
          ["scripts/gen-cli-reference.mjs", "--check"]
        ];
        export function run(command, args) {
          if (command === "node" && JSON.stringify(args) === JSON.stringify(["scripts/check-source-control-bytes.mjs"])) {
            return execFileSync(command, args, { stdio: "inherit" });
          }
          const guard = sourceOnlyChecks.findIndex(expected => JSON.stringify(args) === JSON.stringify(expected));
          if (command !== "node" || guard < 0) throw new Error("UNEXPECTED_SOURCE_CHECK");
          process.stderr.write("SOURCE_ONLY_CHECK:" + guard + "\\n");
        }
        export function runPnpm() { throw new Error("PACKAGE_CHECKS_REACHED"); }
        export function runDiffCheck() { throw new Error("UNEXPECTED_DIFF_CHECK"); }
      `);
      track(root, "fixture.ts", corrupt ? Buffer.from([0x61, 0x00]) : "export {};\n");

      const result = spawnSync(process.execPath, ["scripts/quality-fast.mjs"], { cwd: root, encoding: "utf8" });

      assert.equal(result.status, 1);
      if (corrupt) {
        assert.match(result.stderr, /Disallowed source control byte: "fixture\.ts":1/u);
        assert.doesNotMatch(result.stderr, /SOURCE_ONLY_CHECK:|PACKAGE_CHECKS_REACHED/u);
      } else {
        assert.match(result.stderr, /PACKAGE_CHECKS_REACHED/u);
        assert.doesNotMatch(result.stderr, /Disallowed source control byte/u);
        assert.deepEqual([...result.stderr.matchAll(/^SOURCE_ONLY_CHECK:(\d+)$/gmu)].map(match => Number(match[1])), [0, 1]);
      }
    });
  });
}
