import { describe, expect, it } from "vitest";
import {
  ENVIRONMENT_SCOPES,
  SCOPE_ENV_COOKIE,
  SCOPE_PROJECT_COOKIE,
  SCOPE_WORKSPACE_COOKIE,
  isEnvironmentScope
} from "../lib/scope-cookies";

describe("apps/web scope-cookies", () => {
  it("exposes stable cookie names", () => {
    expect(SCOPE_WORKSPACE_COOKIE).toBe("serai_workspace_id");
    expect(SCOPE_PROJECT_COOKIE).toBe("serai_project_id");
    expect(SCOPE_ENV_COOKIE).toBe("serai_env");
  });

  it("declares exactly the three canonical environments in order", () => {
    expect(ENVIRONMENT_SCOPES).toEqual(["Demo", "Staging", "Production"]);
  });

  it("isEnvironmentScope accepts every canonical environment", () => {
    for (const env of ENVIRONMENT_SCOPES) {
      expect(isEnvironmentScope(env)).toBe(true);
    }
  });

  it.each([
    ["staging", false],
    ["", false],
    [42, false],
    [null, false],
    [undefined, false],
    ["Demo", true]
  ])("isEnvironmentScope(%p) returns %p", (value, expected) => {
    expect(isEnvironmentScope(value)).toBe(expected);
  });
});
