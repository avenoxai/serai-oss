// Entry-check tests for scripts/lib/script-entry.mjs and the scripts that rely on it.
//
// A script that decides it is being imported runs nothing and exits 0. Node resolves the main
// module's own URL through symlinks but leaves process.argv[1] as typed, so a comparison that does
// not resolve both sides goes quiet whenever the checkout is reached through a link.
//
// Hermetic: every script runs from a COPY in a temp tree with no .env beside it, HOME pointed at
// that tree, a bare environment, and a preload that refuses any network request.
// Run: node --test scripts/script-entry.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, test } from "node:test";
import { isMainModule } from "./lib/script-entry.mjs";

const SCRIPTS = import.meta.dirname;
const NO_NETWORK = `globalThis.fetch = async (url) => { throw new Error("test: network request refused: " + String(url)); };\n`;

// A tree whose path needs URL escaping, reached directly and through a symlinked scripts directory.
function tree(t, files = []) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "script-entry-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "Serai checkout #1 100%");
  const scripts = join(root, "scripts");
  mkdirSync(join(scripts, "lib"), { recursive: true });
  cpSync(join(SCRIPTS, "lib", "script-entry.mjs"), join(scripts, "lib", "script-entry.mjs"));
  for (const file of files) {
    mkdirSync(dirname(join(scripts, file)), { recursive: true });
    cpSync(join(SCRIPTS, file), join(scripts, file));
  }
  writeFileSync(join(base, "no-network.mjs"), NO_NETWORK);
  const link = join(base, "scripts-link");
  let linked = true;
  try {
    symlinkSync(scripts, link, "dir");
  } catch (error) {
    if (process.platform !== "win32") throw error;
    linked = false;
  }
  return { base, root, scripts, link, linked };
}

function run(env, entry, args = [], options = {}) {
  return spawnSync(
    process.execPath,
    ["--import", pathToFileURL(join(env.base, "no-network.mjs")).href, entry, ...args],
    {
      encoding: "utf8",
      cwd: options.cwd ?? env.base,
      env: { PATH: process.env.PATH ?? "", HOME: env.base, USERPROFILE: env.base }
    }
  );
}

const PROBE = `import { isMainModule } from "./lib/script-entry.mjs";
export const loaded = true;
if (isMainModule(import.meta.url)) console.log("probe ran");
`;

describe("isMainModule through symlinks", () => {
  test("a script run through a symlinked directory reports that it ran", (t) => {
    const env = tree(t);
    writeFileSync(join(env.scripts, "probe.mjs"), PROBE);
    if (!env.linked) return t.skip("cannot create a directory symlink here");

    for (const [entry, cwd] of [
      [join(env.link, "probe.mjs"), env.base],
      [join("scripts-link", "probe.mjs"), env.base],
      ["probe.mjs", env.link]
    ]) {
      const result = run(env, entry, [], { cwd });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "probe ran\n", `${entry} from ${cwd}`);
    }
  });

  test("a script run through a symlink to the file itself reports that it ran", (t) => {
    const env = tree(t);
    writeFileSync(join(env.scripts, "probe.mjs"), PROBE);
    const alias = join(env.base, "alias with space.mjs");
    try {
      symlinkSync(join(env.scripts, "probe.mjs"), alias, "file");
    } catch (error) {
      if (process.platform === "win32") return t.skip(`cannot create a file symlink here: ${error.code}`);
      throw error;
    }
    const result = run(env, alias);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "probe ran\n");
  });

  test("a direct run still works, and an import still runs nothing", (t) => {
    const env = tree(t);
    const probe = join(env.scripts, "probe.mjs");
    writeFileSync(probe, PROBE);
    assert.equal(run(env, probe).stdout, "probe ran\n");

    const importer = join(env.base, "importer.mjs");
    writeFileSync(
      importer,
      `const probe = await import(${JSON.stringify(pathToFileURL(probe).href)});\nconsole.log("imported", probe.loaded);\n`
    );
    const imported = run(env, importer);
    assert.equal(imported.status, 0, imported.stderr);
    assert.equal(imported.stdout, "imported true\n");
    if (!env.linked) return;
    // Importing through the link from an entry reached through the link is still an import.
    const linkedImporter = join(env.link, "importer.mjs");
    writeFileSync(join(env.scripts, "importer.mjs"), `await import("./probe.mjs");\nconsole.log("imported");\n`);
    assert.equal(run(env, linkedImporter).stdout, "imported\n");
  });

  test("resolves both sides, and never matches a different or missing file", (t) => {
    const env = tree(t);
    const probe = join(env.scripts, "probe.mjs");
    const other = join(env.scripts, "other.mjs");
    writeFileSync(probe, PROBE);
    writeFileSync(other, PROBE);
    const url = pathToFileURL(probe).href;

    assert.equal(isMainModule(url, probe), true);
    assert.equal(isMainModule(url, other), false);
    assert.equal(isMainModule(url, join(env.scripts, "missing.mjs")), false);
    assert.equal(isMainModule(pathToFileURL(join(env.scripts, "missing.mjs")).href, probe), false);
    assert.equal(isMainModule(url, ""), false);
    assert.equal(isMainModule(url, undefined), process.argv[1] === probe);
    assert.equal(isMainModule("data:text/javascript,export{}", probe), false);
    assert.equal(isMainModule("not a url", probe), false);
    if (!env.linked) return;
    // The link on the invoked side, on the module side, and on both.
    const linkedProbe = join(env.link, "probe.mjs");
    assert.equal(isMainModule(url, linkedProbe), true);
    assert.equal(isMainModule(pathToFileURL(linkedProbe).href, probe), true);
    assert.equal(isMainModule(pathToFileURL(linkedProbe).href, linkedProbe), true);
    assert.equal(isMainModule(url, join(env.link, "other.mjs")), false);
    // A dangling link is not the module.
    const dangling = join(env.base, "dangling.mjs");
    symlinkSync(join(env.scripts, "gone.mjs"), dangling, "file");
    assert.equal(isMainModule(url, dangling), false);
  });
});

// Each script's cheapest path that proves its main ran, without touching anything outside the tree.
const CASES = [
  {
    file: "cloudflare-tunnel-ingress.mjs",
    args: [],
    status: 1,
    stderr: /Missing CLOUDFLARE_TUNNEL_TOKEN/u
  },
  {
    file: "extract-fleet-lane-report.mjs",
    args: [],
    status: 1,
    stderr: /usage: extract-fleet-lane-report\.mjs <err\.log> <out\.md> <taskId>/u
  },
  {
    file: "self-improve-runner.mjs",
    args: ["no-such-action"],
    status: 1,
    stderr: /\[self-improve-runner\] .*unknown action: no-such-action/u
  },
  {
    file: join("vault-stress", "generate.mjs"),
    args: [],
    status: 1,
    stderr: /Usage: node scripts\/vault-stress\/generate\.mjs <vault-root>/u
  },
  {
    file: "check-package-manager.mjs",
    args: [],
    status: 1,
    stderr: /Verification commands must run under pnpm@0\.0\.0-fixture; saw no pnpm user agent/u,
    prepare: (env) => writeFileSync(join(env.root, "package.json"), JSON.stringify({ packageManager: "pnpm@0.0.0-fixture" }))
  },
  {
    file: "reports-index.mjs",
    args: ["--help"],
    status: 0,
    stdout: /^usage: node scripts\/reports-index\.mjs /u
  }
];

describe("scripts that run only as the entrypoint", () => {
  for (const { file, args, status, stdout, stderr, prepare } of CASES) {
    const check = (result, how) => {
      // Exit 0 with no output would mean the entry check skipped the script entirely.
      assert.equal(result.status, status, `${file} ${how}: ${result.stderr}`);
      if (stderr) assert.match(result.stderr, stderr, `${file} ${how}`);
      if (stdout) assert.match(result.stdout, stdout, `${file} ${how}`);
      assert.doesNotMatch(result.stderr, /network request refused/u);
    };

    test(`${file} runs from a path that needs URL escaping`, (t) => {
      const env = tree(t, [file]);
      prepare?.(env);
      check(run(env, join(env.scripts, file), args), "directly");
    });

    test(`${file} runs when reached through a symlinked scripts directory`, (t) => {
      const env = tree(t, [file]);
      prepare?.(env);
      if (!env.linked) return t.skip("cannot create a directory symlink here");
      check(run(env, join(env.link, file), args), "through the link");
    });

    test(`${file} runs nothing when imported`, (t) => {
      const env = tree(t, [file]);
      prepare?.(env);
      const importer = join(env.base, "importer.mjs");
      writeFileSync(importer, `await import(${JSON.stringify(pathToFileURL(join(env.scripts, file)).href)});\nconsole.log("imported");\n`);
      const result = run(env, importer, args);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "imported\n");
      assert.equal(result.stderr, "");
    });
  }
});

// The self-improve runner is a protected lane path: a lane it supervises may not change it. Its
// entry decision therefore stays inside the file instead of coming from the shared helper, which
// lanes are free to claim.
test("the self-improve runner imports no other repository file", () => {
  const source = readFileSync(join(SCRIPTS, "self-improve-runner.mjs"), "utf8");
  const specifiers = [...source.matchAll(/\bfrom\s*["']([^"']+)["']|\bimport\s*\(?\s*["']([^"']+)["']/gu)].map(
    (match) => match[1] ?? match[2]
  );
  assert.ok(specifiers.length > 0);
  assert.deepEqual(specifiers.filter((specifier) => !specifier.startsWith("node:")), []);
});
