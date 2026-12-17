// What the main process and the backend process (backendProcess.ts) agree on, besides the calls
// themselves. Kept apart from backendProcess.ts, which starts listening as soon as it's loaded.

import type { BrowserHost } from "./browser";

/** What the main process sends besides calls: a new window's port to the backend. */
export const WINDOW_PORT = "window-port";

/** The browser host's methods, which the main process runs on its pages when the backend asks. */
export const BROWSER_METHODS = [
  "openTemporary",
  "closeTemporary",
  "open",
  "close",
  "state",
  "navigate",
  "snapshot",
  "screenshot",
  "click",
  "type",
  "press",
  "scroll",
  "evaluate",
  "waitFor",
  "consoleMessages",
  "clearConsole",
  "place",
  "setViewport",
  "settle",
] as const satisfies readonly (keyof BrowserHost)[];
