import { homedir } from "node:os";
import { grantCodebaseBypass } from "../bypass-marker.js";

/** Local owner consent. Runs before enrollment, runtime construction, or hub traffic. */
export function handleBypassCommand(
  flags: { grant?: unknown; homeDir?: unknown },
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform
) {
  if (typeof flags.grant !== "string" || !flags.grant.trim()) {
    throw Object.assign(new Error("Usage: hub bypass --grant <path>"), { code: "invalid_arguments" });
  }
  const grantHome = typeof flags.homeDir === "string" && flags.homeDir ? flags.homeDir : home;
  return { granted: true, ...grantCodebaseBypass(flags.grant, grantHome, platform) };
}
