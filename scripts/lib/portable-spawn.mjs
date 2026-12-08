import { spawn as nodeSpawn, spawnSync as nodeSpawnSync } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";

function isFile(file) {
  try { return statSync(file).isFile(); } catch { return false; }
}

// Windows cannot exec a .cmd shim. Launch the underlying Node entry point so
// multiline --eval, quotes and shell metacharacters remain literal argv values.
export function pnpmCommand(args, {
  platform = process.platform,
  env = process.env,
  execPath = process.execPath,
  pathApi = platform === "win32" ? path.win32 : path,
  fileExists = isFile
} = {}) {
  const entry = env.npm_execpath;
  if (entry && /^pnpm\.(?:c?js)$/iu.test(pathApi.basename(entry))) {
    return { command: execPath, args: [entry, ...args] };
  }
  if (platform !== "win32") return { command: "pnpm", args };

  const searchPath = Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1] ?? "";
  for (const rawDirectory of searchPath.split(pathApi.delimiter)) {
    const directory = rawDirectory.replace(/^"|"$/gu, "");
    if (!directory) continue;
    // npm global installs and Corepack put the shim beside these entry points.
    for (const suffix of ["node_modules/pnpm/bin/pnpm.cjs", "node_modules/corepack/dist/pnpm.js"]) {
      const candidate = pathApi.join(directory, suffix);
      if (fileExists(candidate)) return { command: execPath, args: [candidate, ...args] };
    }
    const executable = pathApi.join(directory, "pnpm.exe");
    if (fileExists(executable)) return { command: executable, args };
  }
  throw new Error("Cannot resolve pnpm on Windows: run this command through pnpm or install pnpm/Corepack on PATH.");
}

export function portableCommand(command, args, options = {}) {
  if ((options.platform ?? process.platform) !== "win32") return { command, args };
  if (/^pnpm(?:\.cmd)?$/iu.test(command)) return pnpmCommand(args, options);
  if (command === "node") return { command: options.execPath ?? process.execPath, args };
  return { command, args };
}

export function spawn(command, args, options = {}, dependencies = {}) {
  const invocation = portableCommand(command, args, { ...dependencies, env: options.env ?? process.env });
  return nodeSpawn(invocation.command, invocation.args, options);
}

export function spawnSync(command, args, options = {}, dependencies = {}) {
  let invocation;
  try {
    invocation = portableCommand(command, args, { ...dependencies, env: options.env ?? process.env });
  } catch (error) {
    return { error, status: null, signal: null, stdout: "", stderr: "" };
  }
  return nodeSpawnSync(invocation.command, invocation.args, options);
}
