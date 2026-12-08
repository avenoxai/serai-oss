// Module-local state: an independent library module graph must not inherit a
// previous executable's startup decision (including reloads in a fixture host).
export const cliRuntimeEntry = { command: false };
