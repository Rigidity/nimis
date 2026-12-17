// The thread's embedded browser page, as the backend and the agent's browser tools see it. Each host
// implements BrowserHost: the Electron app with a WebContentsView per thread (electronBrowser.ts), the
// browser sandbox with a stand-in that the panel shows in an iframe (src/sandbox/fakeBrowser.ts).
// Nothing here may import electron.

import type { BrowserNavigation, BrowserRect, BrowserState, BrowserViewport } from "@shared/types";

/** An element to act on: a ref from the latest snapshot, a CSS selector, or a point in the viewport. */
export type BrowserTarget = { ref: string } | { selector: string } | { x: number; y: number };

export interface BrowserScreenshot {
  /** Base64 image data. */
  data: string;
  mimeType: "image/png" | "image/jpeg";
  /** The image's size, which is the viewport's in CSS pixels, so its coordinates work as click targets. */
  width: number;
  height: number;
}

/**
 * A host's answer, now or later. In the app the pages live in the main process and the backend in its
 * own process, so every answer comes back later; the sandbox's stand-in answers at once.
 */
export type Awaitable<T> = T | Promise<T>;

export interface BrowserHost {
  /** Optional isolated page lifecycle. Hosts without in-memory profiles must omit both. */
  openTemporary?(id: string): Awaitable<void>;
  closeTemporary?(id: string): Awaitable<void>;
  /**
   * Opens a blank page for the thread if it has none, and returns its page either way. `partition` names the cookie and storage jar
   * it uses; threads of one project share theirs.
   */
  open(threadId: string, partition: string): Awaitable<BrowserState>;
  /** Closes the thread's page, if it has one. */
  close(threadId: string): Awaitable<void>;
  /** Inspection never opens a page. Reject an existing page in a different partition. */
  state(threadId: string, expectedPartition?: string): Awaitable<BrowserState | null>;
  /**
   * Navigates the page. Resolves when the page has loaded, or after `timeoutMs` if it's still
   * loading (which isn't an error: slow pages keep loading). Rejects for a URL the page won't open.
   */
  navigate(threadId: string, navigation: BrowserNavigation, timeoutMs: number, expectedPartition?: string): Promise<void>;
  /**
   * A text outline of the page for the agent: headings, text and the elements it can act on, each
   * of those with a ref (like `e12`) that click and type accept until the next snapshot.
   */
  snapshot(threadId: string, expectedPartition?: string): Promise<string>;
  screenshot(threadId: string, expectedPartition?: string): Promise<BrowserScreenshot>;
  /** Clicks the target like a user would; resolves with a short description of what was clicked. */
  click(threadId: string, target: BrowserTarget, expectedPartition?: string): Promise<string>;
  /** Types into the target (or whatever has focus), replacing its value when `clear` is set. */
  type(threadId: string, text: string, target: BrowserTarget | null, clear: boolean, expectedPartition?: string): Promise<string>;
  /** Presses a key, like "Enter", "Tab", "Escape", "ArrowDown" or "a", with optional modifiers ("Shift+Tab"). */
  press(threadId: string, key: string, expectedPartition?: string): Promise<void>;
  /** Scrolls the page (or the target's scroll container) by this many CSS pixels. */
  scroll(threadId: string, dx: number, dy: number, target: BrowserTarget | null, expectedPartition?: string): Promise<string>;
  /** Runs a JavaScript expression in the page and resolves with its value as JSON text. */
  evaluate(threadId: string, expression: string, expectedPartition?: string): Promise<string>;
  /** Resolves true once the page shows the text or has an element matching the selector, false at the timeout. */
  waitFor(threadId: string, condition: { text?: string; selector?: string }, timeoutMs: number, expectedPartition?: string): Promise<boolean>;
  /** The page's recent console messages (and errors), oldest first, in a detached copy. */
  consoleMessages(threadId: string, expectedPartition?: string): Awaitable<string[]>;
  clearConsole(threadId: string, expectedPartition?: string): Awaitable<void>;
  /** Shows the page at this spot in the window, or hides it. Only hosts that draw the page themselves use it. */
  place(threadId: string, rect: BrowserRect | null, expectedPartition?: string): Awaitable<void>;
  /** Sets how wide the page lays out (see BrowserViewport). Does nothing without a page. */
  setViewport(threadId: string, viewport: BrowserViewport, expectedPartition?: string): Awaitable<void>;
  /**
   * Resolves once the page has laid out at the size it's been given and drawn a frame since, so a
   * screenshot or a read of its size after a resize or a click sees the change. Gives up quietly after
   * a second or so (a hidden page draws nothing).
   */
  settle(threadId: string, expectedPartition?: string): Promise<void>;
}

/** Called by a host whenever a thread's page changes, opens or closes (null). */
export type BrowserListener = (threadId: string, state: BrowserState | null) => void;

export function assertBrowserPartition(actual: string, expected?: string): void {
  if (!actual || (expected !== undefined && expected !== actual)) throw new Error("Browser profile unavailable. Close the page and try again.");
}

/** The partition a project's threads share, so a login to a dev server carries over between them. */
export function browserPartition(projectId: string): string {
  if (!projectId.trim()) throw new Error("Browser profile unavailable.");
  return `persist:nimis-browser-${projectId}`;
}

/** The schemes a thread's page may load. Anything else (javascript:, chrome:, data: ...) is refused. */
export function allowedBrowserUrl(url: string): boolean {
  if (url === "about:blank") return true;
  try {
    return ["http:", "https:", "file:"].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

/**
 * Whether the page may go to `url`. Only the main frame is held to the allowed schemes; frames inside
 * the page (srcdoc, blob: and data: frames included) are the page's own business, and Chromium's.
 */
export function allowsNavigation(url: string, isMainFrame: boolean): boolean {
  return !isMainFrame || allowedBrowserUrl(url);
}

/**
 * Where a link that opens a new window (target=_blank, window.open) goes instead: the same page, for
 * a web page; nowhere otherwise, since a popup opened blank (for script to fill in) or at a file
 * would replace the page the user and agent were working on.
 */
export function popupTarget(url: string): string | null {
  return /^https?:/i.test(url) && allowedBrowserUrl(url) ? url : null;
}

/** JS dialogs are answered at once so they can't block the page (or the agent): alerts and leaving are accepted, confirms and prompts dismissed. */
export function acceptsDialog(type: string | undefined): boolean {
  return type === "alert" || type === "beforeunload";
}

/** Throws the error both hosts give for a URL the page may not load. */
export function assertAllowedUrl(url: string): void {
  if (!allowedBrowserUrl(url)) throw new Error(`The browser only opens http, https and file URLs, not ${url}.`);
}

/**
 * Waits up to `timeoutMs` for a load that resolves with why it failed (or null), and throws if it
 * failed in that time. A load still going at the timeout isn't an error; with no timeout this returns
 * at once, leaving the page to show any failure itself.
 */
export async function awaitLoad(failure: Promise<string | null>, timeoutMs: number): Promise<void> {
  if (timeoutMs <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const failed = await Promise.race([failure, new Promise<null>((r) => (timer = setTimeout(() => r(null), timeoutMs)))]);
  clearTimeout(timer);
  if (failed) throw new Error(`The page didn't load: ${failed}.`);
}

/** The error for a tool call on a thread whose page is gone. */
/** Whether an image `size` has the shape of a page's `viewport`, give or take rounding. */
export function sameShape(size: Size, viewport: Size): boolean {
  if (!size.height || !viewport.height) return false;
  const shape = viewport.width / viewport.height;
  return Math.abs(size.width / size.height - shape) <= 0.02 * shape;
}

/**
 * Whether a page whose window reports `size` (innerWidth × innerHeight) has laid out in the `bounds`
 * and at the `zoom` it was last given, give or take rounding, rather than still at an earlier size.
 */
export function laidOut(size: Size, bounds: Size, zoom: number): boolean {
  return Math.abs(size.width - bounds.width / zoom) <= 2 && Math.abs(size.height - bounds.height / zoom) <= 2;
}

interface Size {
  width: number;
  height: number;
}

export const NO_PAGE = "The thread has no browser page open.";

/** Console messages a page keeps, newest last. */
export const CONSOLE_LIMIT = 200;

/** Adds a console line, dropping the oldest past CONSOLE_LIMIT. */
export function pushConsole(buffer: string[], line: string): void {
  buffer.push(line.length > 2000 ? `${line.slice(0, 2000)}…` : line);
  if (buffer.length > CONSOLE_LIMIT) buffer.splice(0, buffer.length - CONSOLE_LIMIT);
}

/** The Chrome DevTools Protocol `Input.dispatchKeyEvent` fields for one key, without the event type. */
export interface KeyEventParams {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  /** Alt 1, Control 2, Meta 4, Shift 8, added together. */
  modifiers: number;
  /** What the key types, if anything (only without Control, Meta or Alt). */
  text?: string;
  /**
   * Editing commands the key runs. On macOS, Chromium runs shortcuts like Cmd+A through the system's
   * key bindings, which synthetic key events skip, so they're named here instead.
   */
  commands?: string[];
}

const MAC_COMMANDS: Record<string, string> = { a: "selectAll", c: "copy", x: "cut", v: "paste", z: "undo" };

const NAMED_KEYS: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9 },
  Escape: { code: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
  " ": { code: "Space", keyCode: 32, text: " " },
};
const KEY_ALIASES: Record<string, string> = { Esc: "Escape", Return: "Enter", Space: " ", Del: "Delete", Up: "ArrowUp", Down: "ArrowDown", Left: "ArrowLeft", Right: "ArrowRight" };
const MODIFIERS: Record<string, number> = { Alt: 1, Option: 1, Control: 2, Ctrl: 2, Meta: 4, Cmd: 4, Command: 4, Shift: 8 };

/**
 * Turns a key like "Enter", "a", "Shift+Tab" or "Control+ArrowLeft" into the fields of a CDP key
 * event. Throws for a key it doesn't know.
 */
export function keyEventParams(spec: string, mac = process.platform === "darwin"): KeyEventParams {
  // "+" on its own, or at the end ("Shift++"), is the plus key.
  const parts = spec === "+" ? ["+"] : spec.endsWith("++") ? [...spec.slice(0, -2).split("+"), "+"] : spec.split("+");
  let modifiers = 0;
  for (const m of parts.slice(0, -1)) {
    const bit = MODIFIERS[Object.keys(MODIFIERS).find((k) => k.toLowerCase() === m.trim().toLowerCase()) ?? ""];
    if (!bit) throw new Error(`Unknown modifier "${m}" in "${spec}". Use Alt, Control, Meta or Shift.`);
    modifiers |= bit;
  }
  const raw = parts.at(-1) ?? "";
  const named = Object.keys(NAMED_KEYS).find((k) => k.toLowerCase() === raw.toLowerCase()) ?? KEY_ALIASES[Object.keys(KEY_ALIASES).find((k) => k.toLowerCase() === raw.toLowerCase()) ?? ""];
  const types = (modifiers & ~8) === 0;
  if (named) {
    const k = NAMED_KEYS[named];
    return { key: named, code: k.code, windowsVirtualKeyCode: k.keyCode, modifiers, ...(k.text && types ? { text: k.text } : {}) };
  }
  const fn = /^F([1-9]|1[0-2])$/i.exec(raw);
  if (fn) return { key: `F${fn[1]}`, code: `F${fn[1]}`, windowsVirtualKeyCode: 111 + Number(fn[1]), modifiers };
  if ([...raw].length !== 1) throw new Error(`Unknown key "${raw}". Use a single character or a key name like Enter, Tab, Escape, Backspace or ArrowDown.`);
  const shifted = modifiers & 8 && /^[a-z]$/.test(raw) ? raw.toUpperCase() : raw;
  const upper = raw.toUpperCase();
  const letter = /^[A-Z]$/.test(upper);
  const digit = /^[0-9]$/.test(raw);
  const command = mac && modifiers === 4 ? MAC_COMMANDS[raw.toLowerCase()] : undefined;
  return {
    key: shifted,
    code: letter ? `Key${upper}` : digit ? `Digit${raw}` : "",
    windowsVirtualKeyCode: letter || digit ? upper.charCodeAt(0) : 0,
    modifiers,
    ...(types ? { text: shifted } : {}),
    ...(command ? { commands: [command] } : {}),
  };
}
