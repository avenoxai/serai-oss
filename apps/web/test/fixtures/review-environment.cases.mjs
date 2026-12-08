// Run directly with node --test, or via review-environment.test.ts under Vitest.
// Real config/provenance/launcher subprocesses; only pnpm's compilers are fake.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { afterEach, test } from "node:test";

const webSource = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const roots = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function write(root, name, bytes) {
  const target = path.join(root, name);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, bytes);
}
function cleanEnv(home, extra = {}) {
  return {
    PATH: `${path.join(home, "bin")}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}/usr/bin${path.delimiter}/bin`,
    HOME: home, XDG_CONFIG_HOME: home, TMPDIR: home,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Serai Test", GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Serai Test", GIT_COMMITTER_EMAIL: "test@example.invalid",
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
    NODE_ENV: "test", ...extra
  };
}
function child(f, args, extra = {}, cwd = f.root) {
  const result = spawnSync(process.execPath, args, {
    cwd, env: cleanEnv(f.home, extra), encoding: "utf8", timeout: 15000
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.signal, null, `child signal: ${result.signal}\n${result.stderr}`);
  return result;
}
function success(result) { assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`); return result; }
function json(result) { return JSON.parse(success(result).stdout.trim()); }
function events(f) {
  const file = path.join(f.home, "children.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
}
function noDotenvReads(f) {
  const file = path.join(f.home, "dotenv-reads.txt");
  assert.equal(existsSync(file) ? readFileSync(file, "utf8") : "", "", "dotenv was opened/read");
}
const isolation = { SERAI_IGNORE_DOTENV: "1", SERAI_FORCE_DEMO: "1" };
function protectedEnv(f, extra = {}) {
  return { ...isolation, NODE_OPTIONS: `--import=${pathToFileURL(path.join(f.home, "no-dotenv.mjs")).href}`, ...extra };
}
function config(f, env = {}) {
  const url = pathToFileURL(path.join(f.root, "apps/web/next.config.mjs")).href;
  return child(f, ["--input-type=module", "-e", `await import(${JSON.stringify(url)}); console.log(JSON.stringify({
    key: process.env.SUPABASE_SERVICE_ROLE_KEY ?? null,
    fixture: process.env.SERAI_FORCE_DEMO ?? null,
    harmless: process.env.NEXT_PUBLIC_REVIEW_LABEL ?? null,
    blank: process.env.REVIEW_BLANK ?? null,
    value: process.env.REVIEW_VALUE ?? null,
    flag: process.env.SERAI_IGNORE_DOTENV ?? null
  }));`], env);
}
function snapshot(f, env = {}) {
  return child(f, ["--input-type=module", "-e", `import { computeWebBuildInputSnapshot } from ${JSON.stringify(pathToFileURL(path.join(f.root, "apps/web/scripts/build-provenance.mjs")).href)};
    console.log(JSON.stringify(computeWebBuildInputSnapshot(${JSON.stringify(f.root)}, process.env)));`], env);
}
function build(f, env = {}) { return child(f, ["apps/web/scripts/build-with-provenance.mjs"], env); }
function fixture({ spacedRoot = false } = {}) {
  // realpath: on macOS the temp root is a symlink (/var -> /private/var), and a
  // child's process.cwd()/import.meta.url are resolved, so an unresolved root
  // would not equal the directory the launcher pins for Next.
  const outer = realpathSync(mkdtempSync(path.join(tmpdir(), "serai-review-env-")));
  roots.push(outer);
  const root = path.join(outer, spacedRoot ? "repo with spaces # %" : "repo"), home = path.join(outer, "home");
  mkdirSync(home);
  for (const name of ["next.config.mjs", "scripts/build-with-provenance.mjs", "scripts/build-provenance.mjs", "scripts/build-observation.cjs", "scripts/next-with-environment.mjs"]) {
    const target = path.join(root, "apps/web", name);
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(path.join(webSource, name), target);
  }
  write(root, "scripts/lib/script-entry.mjs", readFileSync(path.resolve(webSource, "../../scripts/lib/script-entry.mjs")));
  write(root, "scripts/lib/portable-spawn.mjs", readFileSync(path.resolve(webSource, "../../scripts/lib/portable-spawn.mjs")));
  write(root, ".gitignore", "apps/web/.next/\n.env*\n");
  write(root, "package.json", "{}\n");
  write(root, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  write(root, "pnpm-workspace.yaml", "packages: []\n");
  write(root, "tsconfig.base.json", "{}\n");
  write(root, "apps/web/package.json", '{"dependencies":{},"devDependencies":{}}\n');
  write(root, "apps/web/app/page.tsx", "export default function Page(){return null}\n");
  write(root, "packages/core/package.json", "{}\n");
  write(root, "packages/core/tsconfig.json", "{}\n");
  write(root, "packages/core/src/index.ts", "export const fixture = true;\n");
  write(root, "packages/core/dist/index.js", "export const fixture = true;\n");
  for (const args of [["init", "-q"], ["add", "."], ["commit", "-qm", "synthetic fixture"]]) {
    success(spawnSync("git", args, { cwd: root, env: cleanEnv(home), encoding: "utf8" }));
  }
  // Observe read attempts even when the original config catches read errors.
  // The trap covers both ESM named fs imports and the observer's open/read path.
  write(home, "no-dotenv.mjs", `import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { syncBuiltinESMExports } from "node:module";
const append = fs.appendFileSync.bind(fs);
function guard(p) {
  if (typeof p === "number") return;
  const name = path.basename(p instanceof URL ? fileURLToPath(p) : String(p));
  if (name === ".env" || name.startsWith(".env.")) {
    append(path.join(process.env.HOME, "dotenv-reads.txt"), name + "\\n");
    throw new Error("FAKE_TEST_DOTENV_READ_FORBIDDEN");
  }
}
for (const name of ["readFileSync", "openSync"]) {
  const original = fs[name].bind(fs);
  fs[name] = function (p, ...args) { guard(p); return original(p, ...args); };
}
for (const name of ["readFile", "open"]) {
  const original = fs.promises[name].bind(fs.promises);
  fs.promises[name] = async function(p, ...args) { guard(p); return original(p, ...args); };
}
syncBuiltinESMExports();
`);
  // A `#!<node>` shebang would embed the absolute interpreter path, which can
  // exceed the kernel's 127-byte shebang limit under a deep checkout. Keep the
  // shebang short and pass the interpreter and script as arguments instead.
  write(home, "bin/pnpm", `#!/bin/sh
exec ${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(home, "pnpm-impl.cjs"))} "$@"
`);
  write(home, "pnpm-impl.cjs", `const fs = require("node:fs"), path = require("node:path");
const { pathToFileURL } = require("node:url");
(async () => {
  const args = process.argv.slice(2);
  const core = args.join(" ") === "--filter @serai/core build";
  if (!core && (args[0] !== "exec" || args[1] !== "next" || !["build", "dev"].includes(args[2]))) throw new Error("unexpected fake compiler invocation");
  const record = { phase: core ? "core" : "next", args, cwd: process.cwd(),
    flag: process.env.SERAI_IGNORE_DOTENV ?? null, fixture: process.env.SERAI_FORCE_DEMO ?? null,
    harmless: process.env.NEXT_PUBLIC_REVIEW_LABEL ?? null,
    key: process.env.SUPABASE_SERVICE_ROLE_KEY ?? null };
  let config;
  if (!core) {
    config = (await import(pathToFileURL(path.join(process.cwd(), "next.config.mjs")))).default;
    record.keyAfterConfig = process.env.SUPABASE_SERVICE_ROLE_KEY ?? null;
    record.digest = process.env.SERAI_WEB_BUILD_INPUT_DIGEST ?? null;
  }
  fs.appendFileSync(path.join(process.env.HOME, "children.jsonl"), JSON.stringify(record) + "\\n");
  if (core && process.env.FAKE_TEST_CREATE_LOCAL_ENV === "1") fs.writeFileSync(path.join(process.cwd(), "apps/web/.env.local"), "FAKE_TEST_LATE_ENV=never-read\\n");
  const failure = Number(core ? process.env.FAKE_TEST_CORE_EXIT : process.env.FAKE_TEST_NEXT_EXIT) || 0;
  if (failure) { process.exitCode = failure; return; }
  if (!core && args[2] === "build") {
    const out = path.join(process.cwd(), ".next");
    fs.mkdirSync(path.join(out, "static/chunks"), { recursive: true });
    fs.writeFileSync(path.join(out, "BUILD_ID"), await config.generateBuildId());
    fs.writeFileSync(path.join(out, "static/chunks/app.js"), "FAKE_TEST_COMPILED_OUTPUT");
    fs.writeFileSync(path.join(out, "app-build-manifest.json"), JSON.stringify({ pages: { "/app/layout": ["static/chunks/app.js"] } }));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
`);
  chmodSync(path.join(home, "bin/pnpm"), 0o755);
  return { root, home };
}

for (const flag of [undefined, "", "0", "true", "01"]) {
  test(`default config behavior is preserved for flag ${JSON.stringify(flag)}`, () => {
    const f = fixture();
    write(f.root, ".env", "# comment\nSUPABASE_SERVICE_ROLE_KEY=FAKE_TEST_DOTENV_KEY\nNEXT_PUBLIC_REVIEW_LABEL=from-dotenv\nREVIEW_BLANK=replaced\nREVIEW_VALUE=a=b\nINVALID_LINE\n");
    const extra = { NEXT_PUBLIC_REVIEW_LABEL: "explicit-fixture", REVIEW_BLANK: "" };
    if (flag !== undefined) extra.SERAI_IGNORE_DOTENV = flag;
    assert.deepEqual(json(config(f, extra)), { key: "FAKE_TEST_DOTENV_KEY", fixture: null, harmless: "explicit-fixture", blank: "", value: "a=b", flag: flag ?? null });
  });
}
test("explicit isolation never reads root dotenv and retains explicit fixture values", () => {
  const f = fixture();
  write(f.root, ".env", "SUPABASE_SERVICE_ROLE_KEY=FAKE_TEST_DOTENV_KEY\nNEXT_PUBLIC_REVIEW_LABEL=wrong\n");
  assert.deepEqual(json(config(f, protectedEnv(f, { NEXT_PUBLIC_REVIEW_LABEL: "fixture", REVIEW_BLANK: "" }))), {
    key: null, fixture: "1", harmless: "fixture", blank: "", value: null, flag: "1"
  });
  noDotenvReads(f);
});
test("a dotenv file cannot opt itself out after it has already been read", () => {
  const f = fixture();
  write(f.root, ".env", "SERAI_IGNORE_DOTENV=1\nSUPABASE_SERVICE_ROLE_KEY=FAKE_TEST_DOTENV_KEY\n");
  assert.equal(json(config(f)).key, "FAKE_TEST_DOTENV_KEY");
});
test("missing optional dotenv does not select fixtures implicitly", () => {
  const f = fixture();
  const result = json(config(f));
  assert.equal(result.fixture, null);
  assert.equal(result.key, null);
});
test("isolation is not a scrubber: explicit caller values remain explicit", () => {
  const f = fixture();
  assert.equal(json(config(f, protectedEnv(f, { SUPABASE_SERVICE_ROLE_KEY: "FAKE_TEST_EXPLICIT_KEY" }))).key, "FAKE_TEST_EXPLICIT_KEY");
  noDotenvReads(f);
});
test("dev launcher reaches the real config in a child with a fixed checked directory", () => {
  const f = fixture();
  write(f.root, ".env", "SUPABASE_SERVICE_ROLE_KEY=FAKE_TEST_DOTENV_KEY\n");
  success(child(f, ["apps/web/scripts/next-with-environment.mjs", "dev", "--port", "3199"], protectedEnv(f, { NEXT_PUBLIC_REVIEW_LABEL: "fixture" })));
  assert.deepEqual(events(f).map(e => ({ flag: e.flag, fixture: e.fixture, key: e.keyAfterConfig, harmless: e.harmless, args: e.args })), [{
    flag: "1", fixture: "1", key: null, harmless: "fixture",
    args: ["exec", "next", "dev", path.join(f.root, "apps/web"), "--port", "3199"]
  }]);
  noDotenvReads(f);
});
test("isolation launcher does not become a production start command", () => {
  const f = fixture();
  const result = child(f, ["apps/web/scripts/next-with-environment.mjs", "start"], protectedEnv(f));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /supports only dev and build, not production startup/);
  assert.deepEqual(events(f), []);
});
for (const name of [".env", ".env.local", ".env.production", ".env.production.local", ".env.test.local", ".env.example"]) {
  test(`local ${name} is refused before config/build reads or child execution`, () => {
    const f = fixture();
    write(f.root, `apps/web/${name}`, "SUPABASE_SERVICE_ROLE_KEY=FAKE_TEST_LOCAL_KEY\n");
    write(f.root, "apps/web/.next/serai-build-provenance.v1.json", "old-marker");
    for (const invoke of [() => build(f, protectedEnv(f)), () => child(f, ["apps/web/scripts/next-with-environment.mjs", "dev"], protectedEnv(f)), () => snapshot(f, protectedEnv(f))]) {
      const result = invoke();
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /apps\/web contains \.env or \.env\.\* entries/);
      assert.doesNotMatch(result.stderr, /FAKE_TEST_LOCAL_KEY/);
    }
    assert.equal(readFileSync(path.join(f.root, "apps/web/.next/serai-build-provenance.v1.json"), "utf8"), "old-marker");
    assert.deepEqual(events(f), []);
    noDotenvReads(f);
  });
}
for (const extra of [{}, { NEXT_PUBLIC_SUPABASE_URL: "https://fixture.invalid" }, { NEXT_PUBLIC_SUPABASE_ANON_KEY: "FAKE_TEST_ANON_KEY" }, { SUPABASE_SERVICE_ROLE_KEY: "FAKE_TEST_SERVICE_KEY", SUPABASE_URL: "https://fixture.invalid" }]) {
  test(`missing real backend settings fail without fallback (${Object.keys(extra).join(",") || "empty"})`, () => {
    const f = fixture();
    write(f.root, ".env", "NEXT_PUBLIC_SUPABASE_URL=https://fixture.invalid\nNEXT_PUBLIC_SUPABASE_ANON_KEY=FAKE_TEST_DOTENV_ANON\n");
    const result = build(f, protectedEnv(f, { SERAI_FORCE_DEMO: "", ...extra }));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /non-fixture review requires the web auth settings/);
    // The preflight must not claim to have verified store selection: it checks
    // the auth wall only (lib/data-source.ts selects the store separately).
    assert.match(result.stderr, /checks the Supabase auth wall only/);
    assert.match(result.stderr, /no automatic demo fallback/);
    assert.doesNotMatch(result.stderr, /FAKE_TEST_.*KEY|FAKE_TEST_DOTENV_ANON/);
    assert.deepEqual(events(f), []);
    noDotenvReads(f);
  });
}
test("fixture review refuses a durable store path without opening it", () => {
  const f = fixture();
  const result = build(f, protectedEnv(f, { SERAI_STORE_PATH: path.join(f.home, "must-not-exist.jsonl") }));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /fixture review must not use SERAI_STORE_PATH/);
  assert.equal(existsSync(path.join(f.home, "must-not-exist.jsonl")), false);
  assert.deepEqual(events(f), []);
});
test("build executes real core/Next child boundaries and verifies isolated provenance", () => {
  const f = fixture();
  write(f.root, ".env", "SUPABASE_SERVICE_ROLE_KEY=FAKE_TEST_DOTENV_KEY\n");
  const env = protectedEnv(f, { NEXT_PUBLIC_REVIEW_LABEL: "fixture" });
  success(build(f, env));
  const children = events(f);
  assert.deepEqual(children.map(e => [e.phase, e.flag, e.fixture, e.harmless, e.key]), [["core", "1", "1", "fixture", null], ["next", "1", "1", "fixture", null]]);
  assert.equal(children[1].keyAfterConfig, null);
  assert.match(children[1].digest, /^[a-f0-9]{64}$/);
  const verified = json(child(f, ["apps/web/scripts/build-provenance.mjs", "verify", "--root", f.root], env));
  assert.equal(verified.ok, true);
  assert.equal(verified.currentOutput.buildId, children[1].digest);
  write(f.root, ".env", "SUPABASE_SERVICE_ROLE_KEY=FAKE_TEST_CHANGED_KEY\n");
  assert.equal(json(child(f, ["apps/web/scripts/build-provenance.mjs", "verify", "--root", f.root], env)).ok, true);
  noDotenvReads(f);
});
test("normal build still reads synthetic root dotenv in its config subprocess", () => {
  const f = fixture();
  write(f.root, ".env", "SUPABASE_SERVICE_ROLE_KEY=FAKE_TEST_DOTENV_KEY\n");
  success(build(f));
  assert.equal(events(f).find(e => e.phase === "next").keyAfterConfig, "FAKE_TEST_DOTENV_KEY");
  const env = { SERAI_FORCE_DEMO: "1" };
  const before = json(snapshot(f, env));
  write(f.root, ".env", "SUPABASE_SERVICE_ROLE_KEY=FAKE_TEST_CHANGED_KEY\n");
  assert.notEqual(json(snapshot(f, env)).digest, before.digest);
});
test("isolation is bound into provenance even when no dotenv exists", () => {
  const f = fixture();
  const normal = json(snapshot(f, { SERAI_FORCE_DEMO: "1" }));
  const isolated = json(snapshot(f, protectedEnv(f)));
  assert.notEqual(normal.environment.digest, isolated.environment.digest);
  success(build(f, protectedEnv(f)));
  const wrongMode = child(f, ["apps/web/scripts/build-provenance.mjs", "verify", "--root", f.root], { SERAI_FORCE_DEMO: "1" });
  assert.equal(wrongMode.status, 1);
  assert.match(wrongMode.stdout, /input digest does not match/);
});
test("root dotenv symlinks and mode variants are not read during isolation", () => {
  const f = fixture();
  write(f.home, "synthetic-secret.txt", "FAKE_TEST_SYMLINK_TARGET\n");
  for (const name of [".env", ".env.local", ".env.test", ".env.test.local"]) symlinkSync(path.join(f.home, "synthetic-secret.txt"), path.join(f.root, name));
  success(build(f, protectedEnv(f)));
  noDotenvReads(f);
});
test("dotenv created by the core child is refused before Next or input observation", () => {
  const f = fixture();
  const result = build(f, protectedEnv(f, { FAKE_TEST_CREATE_LOCAL_ENV: "1" }));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /apps\/web contains \.env or \.env\.\* entries/);
  assert.deepEqual(events(f).map(e => e.phase), ["core"]);
  noDotenvReads(f);
});
for (const phase of ["core", "next"]) {
  test(`nonzero ${phase} child cannot produce a successful attestation`, () => {
    const f = fixture();
    const env = protectedEnv(f, { [`FAKE_TEST_${phase.toUpperCase()}_EXIT`]: "17" });
    write(f.root, "apps/web/.next/serai-build-provenance.v1.json", "old-marker");
    const result = build(f, env);
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(`failed during ${phase}-build`));
    assert.equal(existsSync(path.join(f.root, "apps/web/.next/serai-build-provenance.v1.json")), false);
    noDotenvReads(f);
  });
}
test("explicit real settings are preserved and a failing child does not become demo", () => {
  const f = fixture();
  const result = build(f, protectedEnv(f, {
    SERAI_FORCE_DEMO: "", NEXT_PUBLIC_SUPABASE_URL: "https://fixture.invalid",
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "FAKE_TEST_EXPLICIT_ANON", FAKE_TEST_NEXT_EXIT: "19"
  }));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /failed during next-build/);
  assert.deepEqual(events(f).map(e => e.fixture), ["", ""]);
  noDotenvReads(f);
});
test("a review refusal stays a one-liner while an unexpected failure keeps its stack", () => {
  const f = fixture();
  const refusal = child(f, ["apps/web/scripts/next-with-environment.mjs", "start"], protectedEnv(f));
  assert.equal(refusal.status, 1);
  assert.match(refusal.stderr, /supports only dev and build/);
  assert.doesNotMatch(refusal.stderr, /\n\s+at /);

  const g = fixture();
  rmSync(path.join(g.root, "packages/core/dist/index.js"));
  const crash = build(g, protectedEnv(g));
  assert.equal(crash.status, 1);
  assert.match(crash.stderr, /packages\/core\/dist is missing/);
  assert.match(crash.stderr, /\n\s+at /, "an unexpected build crash must keep its stack");
});
for (const kind of ["missing", "not-a-directory"]) {
  test(`a checkout whose web workspace is ${kind} has nothing to refuse`, () => {
    const f = fixture();
    const observer = path.join(f.root, "apps/web/scripts/build-observation.cjs");
    const target = kind === "missing"
      ? path.join(f.root, "no-such-workspace")
      : path.join(f.root, "package.json");
    const result = child(f, ["-e", `const { assertReviewEnvironment } = require(${JSON.stringify(observer)});
      assertReviewEnvironment(${JSON.stringify(target)}, { SERAI_IGNORE_DOTENV: "1", SERAI_FORCE_DEMO: "1" });
      console.log("no-refusal");`], protectedEnv(f));
    assert.equal(success(result).stdout.trim(), "no-refusal");
  });
}
test("package dev is guarded while build stays on the provenance entrypoint", () => {
  const pkg = JSON.parse(readFileSync(path.join(webSource, "package.json"), "utf8"));
  assert.equal(pkg.scripts.dev, "node scripts/next-with-environment.mjs dev");
  assert.equal(pkg.scripts.build, "node scripts/build-with-provenance.mjs");
});
test("normal dev passes arguments through and retains default dotenv loading", () => {
  const f = fixture();
  write(f.root, ".env", "SUPABASE_SERVICE_ROLE_KEY=FAKE_TEST_DOTENV_KEY\n");
  success(child(f, ["apps/web/scripts/next-with-environment.mjs", "dev", "--port", "3199"]));
  const [event] = events(f);
  assert.deepEqual(event.args, ["exec", "next", "dev", "--port", "3199"]);
  assert.equal(event.keyAfterConfig, "FAKE_TEST_DOTENV_KEY");
});
for (const kind of ["directory", "symlink"]) {
  test(`workspace dotenv ${kind} is refused by name without inspecting its target`, () => {
    const f = fixture();
    const name = path.join(f.root, "apps/web/.env.local");
    if (kind === "directory") mkdirSync(name);
    else symlinkSync(path.join(f.home, "nonexistent-target"), name);
    const result = build(f, protectedEnv(f));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /apps\/web contains \.env or \.env\.\* entries/);
    assert.deepEqual(events(f), []);
    noDotenvReads(f);
  });
}
// prland-0923 L5 review: a fixture review is the credential-free mode, yet the preflight refused
// only SERAI_STORE_PATH. An inherited SUPABASE_SERVICE_ROLE_KEY reaches the real project through
// routes that build their own service-role client without consulting the demo flags
// (app/api/waitlist, app/api/agents/claim, lib/owner-api-key-auth.ts), so a "credential-free"
// review launched from an ordinary shell could write to production.
test("fixture review refuses an inherited service-role key before any child or input read", () => {
  const f = fixture();
  const env = protectedEnv(f, { SUPABASE_SERVICE_ROLE_KEY: "FAKE_TEST_SERVICE_KEY", SUPABASE_URL: "https://fixture.invalid" });
  write(f.root, "apps/web/.next/serai-build-provenance.v1.json", "old-marker");
  for (const invoke of [() => build(f, env), () => child(f, ["apps/web/scripts/next-with-environment.mjs", "dev"], env), () => snapshot(f, env)]) {
    const result = invoke();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /fixture review must not carry SUPABASE_SERVICE_ROLE_KEY/);
    assert.doesNotMatch(result.stderr, /FAKE_TEST_SERVICE_KEY/);
  }
  assert.equal(readFileSync(path.join(f.root, "apps/web/.next/serai-build-provenance.v1.json"), "utf8"), "old-marker");
  assert.deepEqual(events(f), []);
  noDotenvReads(f);
});
for (const selector of [{ SERAI_FORCE_DEMO: "", SERAI_RUNTIME_MODE: "demo" }, { SERAI_FORCE_DEMO: "", SERAI_WEB_DEMO: "1" }, { SERAI_FORCE_DEMO: "", VEGRUN_FORCE_DEMO: "1" }]) {
  test(`every fixture selector refuses the service-role key (${Object.keys(selector).filter((key) => selector[key]).join(",")})`, () => {
    const f = fixture();
    const result = child(f, ["apps/web/scripts/next-with-environment.mjs", "dev"], protectedEnv(f, { ...selector, SUPABASE_SERVICE_ROLE_KEY: "FAKE_TEST_SERVICE_KEY" }));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /fixture review must not carry SUPABASE_SERVICE_ROLE_KEY/);
    assert.deepEqual(events(f), []);
  });
}
test("an explicitly blank service-role key is not a credential", () => {
  const f = fixture();
  success(build(f, protectedEnv(f, { SUPABASE_SERVICE_ROLE_KEY: "" })));
  noDotenvReads(f);
});
test("the refusal is fixture-only: a non-isolated or explicit real-backend review keeps its key", () => {
  const f = fixture();
  success(child(f, ["apps/web/scripts/next-with-environment.mjs", "dev"], { SERAI_FORCE_DEMO: "1", SUPABASE_SERVICE_ROLE_KEY: "FAKE_TEST_SERVICE_KEY" }));
  success(child(f, ["apps/web/scripts/next-with-environment.mjs", "dev"], protectedEnv(f, {
    SERAI_FORCE_DEMO: "", NEXT_PUBLIC_SUPABASE_URL: "https://fixture.invalid",
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "FAKE_TEST_EXPLICIT_ANON", SUPABASE_SERVICE_ROLE_KEY: "FAKE_TEST_SERVICE_KEY"
  })));
  assert.deepEqual(events(f).map((event) => event.key), ["FAKE_TEST_SERVICE_KEY", "FAKE_TEST_SERVICE_KEY"]);
});
// prland-0923 round 2 (R29-1): refusing only the service-role key left the inherited PUBLIC pair.
// Under SERAI_RUNTIME_MODE=demo and SERAI_WEB_DEMO=1 the auth wall (detectDataSource) honours
// neither selector, so NEXT_PUBLIC_SUPABASE_URL + ANON_KEY built a real SSR client against the
// real project; under every selector `next dev` inlines them into the browser bundle, whose login
// form calls the real GoTrue. One launcher case per fixture selector, refused before any child.
const FIXTURE_SELECTORS = [
  { SERAI_FORCE_DEMO: "1" },
  { SERAI_FORCE_DEMO: "", SERAI_RUNTIME_MODE: "demo" },
  { SERAI_FORCE_DEMO: "", SERAI_WEB_DEMO: "1" },
  { SERAI_FORCE_DEMO: "", VEGRUN_FORCE_DEMO: "1" }
];
const selectorLabel = (selector) => Object.entries(selector).filter(([, value]) => value).map(([key, value]) => `${key}=${value}`).join(",");
for (const selector of FIXTURE_SELECTORS) {
  test(`fixture review (${selectorLabel(selector)}) refuses the inherited Supabase public URL and anon key`, () => {
    const f = fixture();
    const result = child(f, ["apps/web/scripts/next-with-environment.mjs", "dev"], protectedEnv(f, {
      ...selector,
      NEXT_PUBLIC_SUPABASE_URL: "https://fake-test-project.invalid",
      NEXT_PUBLIC_SUPABASE_ANON_KEY: "FAKE_TEST_ANON_KEY"
    }));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /fixture review must not carry NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY/);
    assert.doesNotMatch(result.stderr, /FAKE_TEST_ANON_KEY|fake-test-project/);
    assert.deepEqual(events(f), []);
    noDotenvReads(f);
  });
}
const FIXTURE_REFUSED_CREDENTIALS = [
  "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY", "SUPABASE_JWT_SECRET", "SERAI_HUB_TOKEN_SECRET"
];
test("every fixture selector refuses every production auth credential, by name only", () => {
  const { assertReviewEnvironment, REVIEW_ENVIRONMENT_REFUSAL } = createRequire(import.meta.url)(path.join(webSource, "scripts/build-observation.cjs"));
  const emptyWebRoot = mkdtempSync(path.join(tmpdir(), "serai-review-web-"));
  roots.push(emptyWebRoot);
  for (const selector of FIXTURE_SELECTORS) {
    for (const name of FIXTURE_REFUSED_CREDENTIALS) {
      const env = { SERAI_IGNORE_DOTENV: "1", ...selector, [name]: "FAKE_TEST_CREDENTIAL_VALUE" };
      assert.throws(() => assertReviewEnvironment(emptyWebRoot, env), (error) => {
        assert.equal(error.code, REVIEW_ENVIRONMENT_REFUSAL, `${selectorLabel(selector)} ${name}`);
        assert.match(error.message, new RegExp(`must not carry ${name}\\b`));
        assert.doesNotMatch(error.message, /FAKE_TEST_CREDENTIAL_VALUE/);
        return true;
      });
      // An explicitly blank value is not a credential.
      assert.doesNotThrow(() => assertReviewEnvironment(emptyWebRoot, { SERAI_IGNORE_DOTENV: "1", ...selector, [name]: "" }));
    }
  }
});
// prland-0923 round 3 (N29-1): NEXT_PUBLIC_SERAI_PERF_* is not a credential, but `next dev`
// inlines it into the browser bundle and web-vitals.tsx then beacons from the review to the
// operator's endpoint. Refused by prefix in every fixture mode, by name, value never echoed.
const PERF_BEACON_SETTINGS = { NEXT_PUBLIC_SERAI_PERF_REPORTING: "1", NEXT_PUBLIC_SERAI_PERF_ENDPOINT: "https://fake-test-beacon.invalid/v" };
test("every fixture selector refuses inherited performance-beacon settings, by name only", () => {
  const { assertReviewEnvironment, REVIEW_ENVIRONMENT_REFUSAL } = createRequire(import.meta.url)(path.join(webSource, "scripts/build-observation.cjs"));
  const emptyWebRoot = mkdtempSync(path.join(tmpdir(), "serai-review-web-"));
  roots.push(emptyWebRoot);
  for (const selector of FIXTURE_SELECTORS) {
    for (const [name, value] of [...Object.entries(PERF_BEACON_SETTINGS), ["NEXT_PUBLIC_SERAI_PERF_SAMPLE_RATE", "0.5"]]) {
      assert.throws(() => assertReviewEnvironment(emptyWebRoot, { SERAI_IGNORE_DOTENV: "1", ...selector, [name]: value }), (error) => {
        assert.equal(error.code, REVIEW_ENVIRONMENT_REFUSAL, `${selectorLabel(selector)} ${name}`);
        assert.match(error.message, new RegExp(`must not carry ${name}\\b`));
        assert.doesNotMatch(error.message, /fake-test-beacon|0\.5/);
        return true;
      });
      assert.doesNotThrow(() => assertReviewEnvironment(emptyWebRoot, { SERAI_IGNORE_DOTENV: "1", ...selector, [name]: "" }));
    }
  }
  // A non-fixture review is a real deployment configuration; its perf settings are its own.
  assert.doesNotThrow(() => assertReviewEnvironment(emptyWebRoot, {
    SERAI_IGNORE_DOTENV: "1", NEXT_PUBLIC_SUPABASE_URL: "https://fake-test-project.invalid",
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "FAKE_TEST_ANON_KEY", ...PERF_BEACON_SETTINGS
  }));
});
test("the dev launcher refuses a fixture review that would beacon, before any child starts", () => {
  const f = fixture();
  const result = child(f, ["apps/web/scripts/next-with-environment.mjs", "dev"], protectedEnv(f, PERF_BEACON_SETTINGS));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /fixture review must not carry NEXT_PUBLIC_SERAI_PERF_ENDPOINT, NEXT_PUBLIC_SERAI_PERF_REPORTING/);
  assert.doesNotMatch(result.stderr, /fake-test-beacon/);
  assert.deepEqual(events(f), []);
  noDotenvReads(f);
});
// prland-0923 round 2 (R29-2): the workspace dotenv refusal compared names case-sensitively, but
// macOS APFS is case-insensitive: `.ENV` is what `statSync("<dir>/.env")` finds, and @next/env
// then reads it after the preflight passed.
for (const name of [".ENV", ".Env.Local", ".env.LOCAL"]) {
  test(`workspace dotenv ${name} is refused regardless of case`, () => {
    const f = fixture();
    write(f.root, `apps/web/${name}`, "SUPABASE_SERVICE_ROLE_KEY=FAKE_TEST_CASE_KEY\n");
    const result = child(f, ["apps/web/scripts/next-with-environment.mjs", "dev"], protectedEnv(f));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /apps\/web contains \.env or \.env\.\* entries/);
    assert.doesNotMatch(result.stderr, /FAKE_TEST_CASE_KEY/);
    assert.deepEqual(events(f), []);
    noDotenvReads(f);
  });
}


test("Windows dev launcher preserves arguments, checked directory, environment and child exit status", async () => {
  const f = fixture();
  const { runNextWithEnvironment } = await import(pathToFileURL(path.join(f.root, "apps/web/scripts/next-with-environment.mjs")).href);
  const entry = path.join(f.home, "pnpm.cjs");
  const output = path.join(f.home, "windows-argv.json");
  writeFileSync(entry, `require("node:fs").writeFileSync(${JSON.stringify(output)}, JSON.stringify({
    args: process.argv.slice(2), cwd: process.cwd(), flag: process.env.SERAI_IGNORE_DOTENV,
    fixture: process.env.SERAI_FORCE_DEMO
  })); process.exitCode = 7;`);
  const argument = 'two words & %PATH% ! ^ | < > "quoted"\nsecond line';
  const webRoot = path.join(f.root, "apps/web");
  const code = runNextWithEnvironment({ args: ["dev", "--label", argument], webRoot,
    env: cleanEnv(f.home, { ...isolation, npm_execpath: entry }), platform: "win32" });
  assert.equal(code, 7);
  assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), {
    args: ["exec", "next", "dev", webRoot, "--label", argument], cwd: webRoot, flag: "1", fixture: "1"
  });
});


test("build and provenance entrypoints execute from paths with URL-reserved characters", () => {
  const f = fixture({ spacedRoot: true });
  const outcome = build(f, protectedEnv(f));
  success(outcome);
  assert.equal(events(f).length, 2);
  const result = child(f, ["apps/web/scripts/build-provenance.mjs", "--root", f.root], protectedEnv(f));
  // This is a CLI invocation, not a silent import. A malformed request still
  // has to execute its validator and fail rather than quietly returning zero.
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^expected command: verify\r?\n$/u);
  noDotenvReads(f);
});


for (const [name, args, message] of [
  ["build-image.mjs", [], /^Web image build failed during input-digest: image build input missing: apps\/web\/postcss\.config\.mjs\r?\n$/u],
  ["check-build-budgets.mjs", ["--unknown-fixture-option"], /Error: Unknown argument: --unknown-fixture-option/u]
]) {
  test(`${name} validator executes from paths with URL-reserved characters`, () => {
    const f = fixture({ spacedRoot: true });
    copyFileSync(path.join(webSource, "scripts", name), path.join(f.root, "apps/web/scripts", name));
    const result = child(f, [`apps/web/scripts/${name}`, ...args], { NEXT_PUBLIC_REVIEW_LABEL: "fixture" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  });
}
