import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { armEnvironment } from "@serai/bench";
import { hubTokenAuthIsRequired } from "@serai/core";
import {
  assertL2LiveCellEnv,
  captureL2RunnerEnv,
  l2CellBootstrapEnv
} from "../src/bench/l2-bootstrap-env.js";

const COMPLETE_LIVE_ENV: NodeJS.ProcessEnv = {
  NEXT_PUBLIC_SUPABASE_URL: "https://bench.supabase.test",
  SUPABASE_SERVICE_ROLE_KEY: "service-role-FAKE_TEST_VALUE",
  SERAI_HUB_TOKEN_SECRET: "hub-secret-FAKE_TEST_VALUE",
  GEMINI_API_KEY: "gemini-FAKE_TEST_VALUE"
};

describe("L2 live cell environment", () => {
  const tempRoots: string[] = [];

  afterEach(() => {
    for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it("passes the invoking runner's resolved env without reading a repo .env", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "serai-l2-no-env-"));
    tempRoots.push(repoRoot);
    expect(existsSync(join(repoRoot, ".env"))).toBe(false);

    const captured = captureL2RunnerEnv({
      ...COMPLETE_LIVE_ENV,
      PATH: "/runner/bin",
      TSX_TSCONFIG_PATH: "tsconfig.source.json"
    });
    const env = l2CellBootstrapEnv({
      repoRoot,
      runEnv: captured,
      overrides: { SERAI_HUB_TOKEN: "cell-token-FAKE_TEST_VALUE", SERAI_SUPABASE_TIMEOUT_MS: "90000" }
    });

    expect(env).toMatchObject({
      ...COMPLETE_LIVE_ENV,
      PATH: "/runner/bin",
      SERAI_HUB_TOKEN: "cell-token-FAKE_TEST_VALUE",
      SERAI_SUPABASE_TIMEOUT_MS: "90000"
    });
  });

  it("fails before live spend with the missing variable named", () => {
    const { SUPABASE_SERVICE_ROLE_KEY: _missing, ...incomplete } = COMPLETE_LIVE_ENV;

    expect(() => assertL2LiveCellEnv(incomplete)).toThrow(
      /bench-l2 run aborted before agent spend.*SUPABASE_SERVICE_ROLE_KEY/s
    );
  });

  it("accepts the authoritative fallback names for grouped requirements", () => {
    expect(() =>
      assertL2LiveCellEnv({
        SUPABASE_URL: "https://bench.supabase.test",
        SUPABASE_SERVICE_ROLE_KEY: "service-role-FAKE_TEST_VALUE",
        SUPABASE_JWT_SECRET: "jwt-secret-FAKE_TEST_VALUE",
        GOOGLE_AI_API_KEY: "google-ai-FAKE_TEST_VALUE"
      })
    ).not.toThrow();
  });

  // Regression (v10 smoke, 2026-07-18): the runner used to mint SERAI_HUB_TOKEN into
  // hubful cells while the arm allowlist withheld the verify secret, so every governed
  // cell call died at "Cannot verify hub token" and the preflight DEMANDED the very
  // secret that made cells fail. Cells run token-less; the secret must not be required.
  it("does not require a hub-token secret for live cells", () => {
    const { SERAI_HUB_TOKEN_SECRET: _secret, ...withoutSecret } = COMPLETE_LIVE_ENV;

    expect(() => assertL2LiveCellEnv(withoutSecret)).not.toThrow();
  });

  it("keeps hubful cell envs token-less so hub-token auth is not required inside the cell", () => {
    const cellEnv = armEnvironment("hub-incumbent", {
      env: {
        ...COMPLETE_LIVE_ENV,
        PATH: "/runner/bin",
        HOME: "/runner/home",
        SERAI_HUB_TOKEN: "cell-token-FAKE_TEST_VALUE_should_not_leak_without_extraEnv"
      }
    });

    expect(cellEnv.SERAI_HUB_TOKEN).toBeUndefined();
    expect(cellEnv.SERAI_HUB_TOKEN_SECRET).toBeUndefined();
    expect(cellEnv.SUPABASE_JWT_SECRET).toBeUndefined();
    expect(hubTokenAuthIsRequired(cellEnv)).toBe(false);
  });
});
