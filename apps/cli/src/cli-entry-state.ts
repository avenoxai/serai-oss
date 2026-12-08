// Import this first from the executable. Library consumers may construct a fixture
// runtime, but a command must wait for its parsed filesystem root before opening a hub.
import { cliRuntimeEntry } from "./runtime-entry-state.js";
cliRuntimeEntry.command = true;
