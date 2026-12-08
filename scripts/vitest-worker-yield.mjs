import { setImmediate } from "node:timers/promises";
import { afterEach } from "vitest";

// Vitest 3.2.7 sends onTaskUpdate without awaiting its reply. Its sequential runner only
// awaits microtasks between synchronous cases, so a busy worker can leave acknowledged IPC
// unread for the entire file and exceed birpc's 60s deadline. Yield a real event-loop turn
// after each case (also under fake test timers), without changing any timeout or error policy.
// A single long synchronous case still needs an async subprocess or smaller work units.
afterEach(async () => { await setImmediate(); });
