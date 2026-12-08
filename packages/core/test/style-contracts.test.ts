import { describe, expect, it } from "vitest";
import {
  isStyleContractId,
  parseFleetStyleContractMode,
  parseLaneStyleContractSetting,
  resolveLaneStyleContract,
  STYLE_CONTRACT_IDS
} from "../src/style-contracts.js";

describe("parseLaneStyleContractSetting", () => {
  it("returns undefined for missing or empty values", () => {
    expect(parseLaneStyleContractSetting(undefined, "lane 0")).toBeUndefined();
    expect(parseLaneStyleContractSetting(null, "lane 0")).toBeUndefined();
    expect(parseLaneStyleContractSetting("   ", "lane 0")).toBeUndefined();
  });

  it.each([["auto"], ["off"], ["terse-v1"], ["TERSE-V1"], [" Off "]])(
    "accepts %s (case/whitespace-insensitive)",
    (value) => {
      expect(parseLaneStyleContractSetting(value, "lane 0")).toBe(value.trim().toLowerCase());
    }
  );

  it("rejects unknown contract ids with the lane context in the message", () => {
    expect(() => parseLaneStyleContractSetting("caveman-ultra", "fleet lane 3")).toThrow(
      /fleet lane 3 styleContract 'caveman-ultra' is not recognized; expected one of: auto, off, terse-v1/
    );
  });

  it("rejects non-string values", () => {
    expect(() => parseLaneStyleContractSetting(42, "fleet lane 1")).toThrow(
      /fleet lane 1 styleContract must be a string/
    );
  });
});

describe("parseFleetStyleContractMode", () => {
  it("defaults to auto for missing or blank input", () => {
    expect(parseFleetStyleContractMode(undefined, "fleet")).toBe("auto");
    expect(parseFleetStyleContractMode(null, "fleet")).toBe("auto");
    expect(parseFleetStyleContractMode("", "fleet")).toBe("auto");
  });

  it.each([["auto"], ["on"], ["off"], ["ON"]])("accepts %s", (value) => {
    expect(parseFleetStyleContractMode(value, "fleet")).toBe(value.toLowerCase());
  });

  it("rejects unknown modes", () => {
    expect(() => parseFleetStyleContractMode("terse-v1", "fleet")).toThrow(
      /fleet styleContract mode 'terse-v1' is not recognized; expected auto, on, or off/
    );
  });
});

describe("resolveLaneStyleContract", () => {
  it("defaults ON for read-only report-class roles", () => {
    for (const laneRole of ["qa", "explorer", "librarian", "planner", "code-reviewer", "gate-reviewer"]) {
      const resolved = resolveLaneStyleContract({ laneRole });
      expect(resolved, laneRole).toBeDefined();
      expect(resolved?.id).toBe("terse-v1");
      expect(resolved?.text).toContain("byte-exact");
    }
  });

  it("defaults OFF for writable executor lanes", () => {
    expect(resolveLaneStyleContract({ laneRole: "executor" })).toBeUndefined();
  });

  it("defaults OFF when no role or category is given", () => {
    expect(resolveLaneStyleContract({})).toBeUndefined();
  });

  it("lane-local off wins over fleet mode on", () => {
    expect(resolveLaneStyleContract({ laneRole: "qa", laneSetting: "off", fleetMode: "on" })).toBeUndefined();
  });

  it("lane-local explicit id wins over fleet mode off", () => {
    const resolved = resolveLaneStyleContract({ laneRole: "executor", laneSetting: "terse-v1", fleetMode: "off" });
    expect(resolved?.id).toBe("terse-v1");
  });

  it("fleet mode on forces the contract for writable lanes", () => {
    expect(resolveLaneStyleContract({ laneRole: "executor", fleetMode: "on" })?.id).toBe("terse-v1");
  });

  it("fleet mode off suppresses the read-only role default", () => {
    expect(resolveLaneStyleContract({ laneRole: "qa", fleetMode: "off" })).toBeUndefined();
  });

  it("the terse-v1 text keeps the epistemic escape clause", () => {
    const resolved = resolveLaneStyleContract({ laneRole: "qa" });
    expect(resolved?.text).toMatch(/state your confidence explicitly/);
    expect(resolved?.text).toMatch(/security warnings/);
  });
});

describe("isStyleContractId", () => {
  it("accepts every registered id and rejects others", () => {
    for (const id of STYLE_CONTRACT_IDS) expect(isStyleContractId(id)).toBe(true);
    expect(isStyleContractId("off")).toBe(false);
    expect(isStyleContractId("auto")).toBe(false);
    expect(isStyleContractId("")).toBe(false);
  });
});
