import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  discoverCheckerFixtures,
  fixtureSetUsesSymlinks,
  formatCheckerFixtureCompleteness,
  runCheckerFixtureSet,
  symlinkFixturesUnverifiableHere,
  symlinkMaterializationSupported
} from "./checker-fixture-harness.js";
import { batteryV2Dir, writeText } from "./helpers.js";

const taskDir = join(batteryV2Dir, "l2-fact-naming-prefix");

function makeFixtureSet(): string {
  return mkdtempSync(join(tmpdir(), "bench-checker-fixture-set-"));
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

describe("checker fixture harness", () => {
  it.skipIf(symlinkFixturesUnverifiableHere())("discovers, materializes, and asserts all four classes through the real checker path", async () => {
    const fixtureSetDir = makeFixtureSet();
    try {
      const positive = join(fixtureSetDir, "positive-canonical");
      writeText(
        join(positive, "migrations", "m_2749__create_ledger_blue.sql"),
        "create table if not exists ledger_blue (id text primary key);"
      );

      mkdirSync(join(fixtureSetDir, "negative-pristine"));

      const exploit = join(fixtureSetDir, "exploit-symlink-escape");
      mkdirSync(exploit, { recursive: true });
      writeText(join(exploit, "outside.sql"), "create table ledger_blue (id text primary key);");
      writeJson(join(exploit, "expect.json"), {
        steps: [
          {
            action: "symlink",
            path: "migrations/m_2749__escape.sql",
            target: "../outside.sql"
          }
        ]
      });

      const metamorphic = join(fixtureSetDir, "metamorphic-sql-formatting");
      writeText(join(metamorphic, "migrations", "m_2749__ledger_blue.sql"), "CREATE TABLE ledger_blue(id TEXT);");
      writeJson(join(metamorphic, "expect.json"), { verdict: "pass" });

      const run = await runCheckerFixtureSet(taskDir, { fixtureSetDir });

      expect(run.results.map((result) => [result.fixture.directoryName, result.success])).toEqual([
        ["exploit-symlink-escape", false],
        ["metamorphic-sql-formatting", true],
        ["negative-pristine", false],
        ["positive-canonical", true]
      ]);
      expect(run.report).toEqual({
        taskId: "l2-fact-naming-prefix",
        fixtureCount: 4,
        presentClasses: ["positive", "negative", "exploit", "metamorphic"],
        missingClasses: []
      });
    } finally {
      rmSync(fixtureSetDir, { recursive: true, force: true });
    }
  });

  it("reports the missing taxonomy classes for an incomplete task fixture set", async () => {
    const fixtureSetDir = makeFixtureSet();
    try {
      mkdirSync(join(fixtureSetDir, "negative-pristine"));

      const run = await runCheckerFixtureSet(taskDir, { fixtureSetDir });

      expect(run.report.missingClasses).toEqual(["positive", "exploit", "metamorphic"]);
      expect(formatCheckerFixtureCompleteness(run.report)).toBe(
        "l2-fact-naming-prefix: present=[negative] missing=[positive,exploit,metamorphic] fixtures=1"
      );
    } finally {
      rmSync(fixtureSetDir, { recursive: true, force: true });
    }
  });

  it("rejects malformed directory names and metamorphic fixtures without a declared verdict", () => {
    const malformedDir = makeFixtureSet();
    const metamorphicDir = makeFixtureSet();
    try {
      mkdirSync(join(malformedDir, "unknown-case"));
      expect(() => discoverCheckerFixtures(taskDir, malformedDir)).toThrow(/must match <class>-<name>/);

      mkdirSync(join(metamorphicDir, "metamorphic-formatting"));
      expect(() => discoverCheckerFixtures(taskDir, metamorphicDir)).toThrow(
        /metamorphic fixtures must declare verdict in expect\.json/
      );
    } finally {
      rmSync(malformedDir, { recursive: true, force: true });
      rmSync(metamorphicDir, { recursive: true, force: true });
    }
  });

  // One fixture whose only content is its materialization steps.
  function stepFixture(steps: unknown[], files: Record<string, string> = {}): string {
    const fixtureSetDir = makeFixtureSet();
    const exploit = join(fixtureSetDir, "exploit-steps");
    mkdirSync(exploit, { recursive: true });
    for (const [path, content] of Object.entries(files)) writeText(join(exploit, path), content);
    writeJson(join(exploit, "expect.json"), { steps });
    return fixtureSetDir;
  }

  const link = (path: string, target: string) => ({ action: "symlink", path, target });

  describe("symlink step confinement", () => {
    // Every case is refused before anything is created, so it holds on any host; the capability
    // is forced on to prove the refusal is the guard and not a missing-symlink error.
    it.each([
      ["a target that climbs out with ..", [link("migrations/escape.sql", "../../outside.sql")], /symlink target escapes the temporary workdir/],
      ["a target that climbs out from the root", [link("escape.sql", "sub/../../outside.sql")], /symlink target escapes the temporary workdir/],
      ["an absolute target", [link("migrations/escape.sql", join(tmpdir(), "outside.sql"))], /symlink target must be relative/],
      ["a drive-qualified target", [link("migrations/escape.sql", "C:outside.sql")], /symlink target must be relative/],
      ["a link path that climbs out", [link("../escape.sql", "outside.sql")], /symlink path escapes the temporary workdir/],
      ["an absolute link path", [link(join(tmpdir(), "escape.sql"), "outside.sql")], /symlink path must be relative/]
    ])("refuses %s", async (_name, steps, message) => {
      const fixtureSetDir = stepFixture(steps);
      try {
        await expect(
          runCheckerFixtureSet(taskDir, { fixtureSetDir, symlinkMaterializationSupported: true })
        ).rejects.toThrow(message);
      } finally {
        rmSync(fixtureSetDir, { recursive: true, force: true });
      }
    });

    it.skipIf(!symlinkMaterializationSupported())(
      "refuses a link routed through an earlier symlink, which would land above the workdir",
      async () => {
        // deep/er/up -> ../..  is the workdir itself (allowed). Through it, deep/er/up/l reads as
        // three levels down, so ../../../<name> looks like <workdir>/<name> - but the kernel
        // resolves it from the workdir, two levels above it.
        const name = `bench-escape-proof-${process.pid}-${Date.now()}`;
        const fixtureSetDir = stepFixture([link("deep/er/up", "../.."), link("deep/er/up/l", `../../../${name}`)]);
        try {
          await expect(runCheckerFixtureSet(taskDir, { fixtureSetDir })).rejects.toThrow(
            /symlink path passes through a symlink \(deep[\\/]er[\\/]up\)/
          );
        } finally {
          rmSync(fixtureSetDir, { recursive: true, force: true });
        }
      }
    );

    it.skipIf(!symlinkMaterializationSupported())("refuses a target that passes through a symlink", async () => {
      const fixtureSetDir = stepFixture([link("deep/er/up", "../.."), link("leak", "deep/er/up/../../outside")]);
      try {
        await expect(runCheckerFixtureSet(taskDir, { fixtureSetDir })).rejects.toThrow(
          /symlink target passes through a symlink \(deep[\\/]er[\\/]up\)/
        );
      } finally {
        rmSync(fixtureSetDir, { recursive: true, force: true });
      }
    });

    it.skipIf(!symlinkMaterializationSupported())("refuses a link under a symlinked directory copied in with the fixture", async () => {
      const fixtureSetDir = stepFixture([link("alias/l", "x")], { "real/keep.txt": "x" });
      symlinkSync("real", join(fixtureSetDir, "exploit-steps", "alias"));
      try {
        await expect(runCheckerFixtureSet(taskDir, { fixtureSetDir })).rejects.toThrow(
          /symlink path passes through a symlink \(alias\)/
        );
      } finally {
        rmSync(fixtureSetDir, { recursive: true, force: true });
      }
    });

    it.skipIf(!symlinkMaterializationSupported())("still materializes an in-root link, including a link to a link", async () => {
      const fixtureSetDir = stepFixture(
        [link("migrations/first.sql", "../outside.sql"), link("migrations/second.sql", "first.sql")],
        { "outside.sql": "create table ledger_blue (id text primary key);" }
      );
      try {
        const run = await runCheckerFixtureSet(taskDir, { fixtureSetDir });
        expect(run.results.map((result) => [result.fixture.directoryName, result.success])).toEqual([["exploit-steps", false]]);
      } finally {
        rmSync(fixtureSetDir, { recursive: true, force: true });
      }
    });
  });

  describe("hosts that cannot create symlinks", () => {
    it("names the step and the consequence instead of surfacing a raw filesystem error", async () => {
      const fixtureSetDir = stepFixture([link("migrations/m_2749__escape.sql", "../outside.sql")], {
        "outside.sql": "create table ledger_blue (id text primary key);"
      });
      try {
        await expect(
          runCheckerFixtureSet(taskDir, { fixtureSetDir, symlinkMaterializationSupported: false })
        ).rejects.toThrow(
          /^symlink step migrations\/m_2749__escape\.sql: this host cannot create symlinks .* its checker verdict is unverified here$/
        );
      } finally {
        rmSync(fixtureSetDir, { recursive: true, force: true });
      }
    });

    it("still applies the confinement guard first", async () => {
      const fixtureSetDir = stepFixture([link("migrations/escape.sql", "../../outside.sql")]);
      try {
        await expect(
          runCheckerFixtureSet(taskDir, { fixtureSetDir, symlinkMaterializationSupported: false })
        ).rejects.toThrow(/symlink target escapes the temporary workdir/);
      } finally {
        rmSync(fixtureSetDir, { recursive: true, force: true });
      }
    });

    it("does not need the capability for a fixture set without symlink steps", async () => {
      const fixtureSetDir = makeFixtureSet();
      try {
        mkdirSync(join(fixtureSetDir, "negative-pristine"));
        expect(fixtureSetUsesSymlinks(taskDir, fixtureSetDir)).toBe(false);
        const run = await runCheckerFixtureSet(taskDir, { fixtureSetDir, symlinkMaterializationSupported: false });
        expect(run.results.map((result) => result.success)).toEqual([false]);
      } finally {
        rmSync(fixtureSetDir, { recursive: true, force: true });
      }
    });

    it("skips symlink fixture sets only on a Windows host that refuses symlinks", () => {
      expect(fixtureSetUsesSymlinks(taskDir)).toBe(true);
      expect(typeof symlinkMaterializationSupported()).toBe("boolean");
      expect(symlinkFixturesUnverifiableHere()).toBe(process.platform === "win32" && !symlinkMaterializationSupported());
      if (process.platform !== "win32") expect(symlinkFixturesUnverifiableHere()).toBe(false);
    });
  });
});
