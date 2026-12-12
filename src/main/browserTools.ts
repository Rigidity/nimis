// The browser tools a thread's session gets, whose tools act on that thread's embedded page through
// a BrowserHost, so the user watches the agent work in the same page they can click into themselves.
// FakeRunner calls these same handlers.

import { z } from "zod";
import { BROWSER_SERVER, type BrowserNavigation, type BrowserViewport, DESKTOP_VIEWPORT_WIDTH, isBrowserViewport, MAX_VIEWPORT_WIDTH, MIN_VIEWPORT_WIDTH, normalizeUrl, viewportLabel } from "@shared/types";
import { type BrowserHost, type BrowserTarget, browserPartition } from "./browser";
import type { AgentTool, AgentToolResult, ToolServer } from "./runner";

export const BROWSER_INSTRUCTIONS = [
  "These tools drive a web browser embedded in nimis next to this conversation. The user sees the same page live and can click and type in it too, so tell them what you're doing there.",
  "Start with navigate (for example to the dev server you started), then snapshot to read the page and get element refs, which click and type take. Refs last until the next snapshot or navigation. Take a screenshot when how the page looks matters.",
  `The page lays out at desktop width (${DESKTOP_VIEWPORT_WIDTH} CSS pixels or more), scaled to fit the user's panel, whatever its size; use set_viewport to check a narrower layout, like a phone's.`,
].join(" ");

/** How long navigate waits for a page to load before reporting that it's still loading. */
const NAVIGATE_TIMEOUT_MS = 15_000;
/** How long wait_for waits by default, and at most. */
const WAIT_DEFAULT_MS = 5000;
const WAIT_LIMIT_MS = 30_000;

type Result = AgentToolResult;

/** A browser tool; `run` gets arguments already checked against `shape`. */
function tool<A>(
  name: string,
  description: string,
  shape: z.ZodRawShape,
  run: (args: A) => Promise<Result>,
  extras: { annotations?: { readOnlyHint?: boolean; openWorldHint?: boolean } } = {},
): AgentTool {
  return { name, description, shape, readOnly: extras.annotations?.readOnlyHint, openWorld: extras.annotations?.openWorldHint, run: (args) => run(args as A) };
}

const text = (t: string): Result => ({ content: [{ type: "text", text: t }] });
const failure = (t: string): Result => ({ content: [{ type: "text", text: t }], isError: true });

const targetShape = {
  ref: z.string().optional().describe("An element ref from the latest snapshot, like e12."),
  selector: z.string().optional().describe("A CSS selector, used when there's no ref."),
};

/** The one target the input names, an error if it names more than one, or null for none. */
function targetOf(input: { ref?: string; selector?: string; x?: number; y?: number }): BrowserTarget | null {
  const named = [input.ref !== undefined, input.selector !== undefined, input.x !== undefined || input.y !== undefined].filter(Boolean).length;
  if (named > 1) throw new Error("Give only one of ref, selector, or x and y.");
  if (input.ref !== undefined) return { ref: input.ref };
  if (input.selector !== undefined) return { selector: input.selector };
  if (input.x !== undefined || input.y !== undefined) {
    if (input.x === undefined || input.y === undefined) throw new Error("Give both x and y.");
    return { x: input.x, y: input.y };
  }
  return null;
}

/**
 * The browser tools for one thread. A tool opens the thread's page if it has none, which (through
 * the host's listener) opens the panel showing it.
 */
export function browserTools(threadId: string, projectId: string, host: BrowserHost): ToolServer {
  /** Runs a tool against the thread's page, opening one first if it has none, and turns errors into tool errors. */
  const run =
    <A,>(act: (args: A) => Promise<Result>) =>
    async (args: A): Promise<Result> => {
      try {
        await host.open(threadId, browserPartition(projectId));
        return await act(args);
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err));
      }
    };
  const where = async () => {
    const s = await host.state(threadId);
    return s ? `${s.title ? `"${s.title}" ` : ""}at ${s.url}${s.loading ? " (still loading)" : ""}` : "no page";
  };

  const tools = [
    tool(
      "navigate",
      `Loads a URL in the embedded browser, or goes back, forward or reloads. Waits for the page to load (up to ${NAVIGATE_TIMEOUT_MS / 1000} seconds).`,
      {
        url: z.string().optional().describe("The URL to load, like http://localhost:5173 or example.com."),
        action: z.enum(["back", "forward", "reload"]).optional().describe("Instead of a URL: go back, go forward or reload."),
      },
      run(async ({ url, action }: { url?: string; action?: "back" | "forward" | "reload" }) => {
        if ((url === undefined) === (action === undefined)) return failure("Give either a url or an action.");
        let navigation: BrowserNavigation;
        if (url !== undefined) {
          const normalized = normalizeUrl(url);
          if (!normalized) return failure(`"${url}" isn't a URL.`);
          navigation = { kind: "url", url: normalized };
        } else {
          navigation = { kind: action! };
        }
        await host.navigate(threadId, navigation, NAVIGATE_TIMEOUT_MS);
        return text(`The page is ${await where()}.`);
      }),
      { annotations: { openWorldHint: true } },
    ),
    tool(
      "snapshot",
      "Reads the page as text: its headings, text and the elements you can act on, each with a ref for click and type.",
      {},
      run(async () => text(await host.snapshot(threadId))),
      { annotations: { readOnlyHint: true } },
    ),
    tool(
      "screenshot",
      "Takes a screenshot of what the page shows. Its pixel coordinates are the page's, so you can click at a point in it.",
      {},
      run(async () => {
        const shot = await host.screenshot(threadId);
        return {
          content: [
            { type: "image", data: shot.data, mimeType: shot.mimeType },
            { type: "text", text: `Screenshot of the page ${await where()}, ${shot.width}×${shot.height}.` },
          ],
        };
      }),
      { annotations: { readOnlyHint: true } },
    ),
    tool(
      "click",
      "Clicks an element (by ref or CSS selector) or a point in the viewport, like a user would.",
      {
        ...targetShape,
        x: z.number().optional().describe("With y: a point in the viewport to click, in CSS pixels."),
        y: z.number().optional(),
      },
      run(async (input: { ref?: string; selector?: string; x?: number; y?: number }) => {
        const target = targetOf(input);
        if (!target) return failure("Say what to click: a ref, a selector, or x and y.");
        const clicked = await host.click(threadId, target);
        return text(`Clicked ${clicked}. The page is ${await where()}.`);
      }),
    ),
    tool(
      "type",
      "Types text into an element (by ref or CSS selector), or into whatever has focus.",
      {
        ...targetShape,
        text: z.string().describe("The text to type."),
        clear: z.boolean().optional().describe("Replace what the field holds instead of adding to it."),
        submit: z.boolean().optional().describe("Press Enter afterwards."),
      },
      run(async (input: { ref?: string; selector?: string; text: string; clear?: boolean; submit?: boolean }) => {
        const typedInto = await host.type(threadId, input.text, targetOf(input), input.clear ?? false);
        if (input.submit) await host.press(threadId, "Enter");
        return text(`Typed into ${typedInto}${input.submit ? " and pressed Enter" : ""}.`);
      }),
    ),
    tool(
      "press_key",
      'Presses a key in the page, like "Enter", "Tab", "Escape", "ArrowDown", "Backspace" or "a", optionally with modifiers ("Shift+Tab", "Meta+a").',
      { key: z.string().describe("The key, with optional modifiers joined by +.") },
      run(async ({ key }: { key: string }) => {
        await host.press(threadId, key);
        return text(`Pressed ${key}.`);
      }),
    ),
    tool(
      "scroll",
      "Scrolls the page, or the scrollable element containing a ref or selector, by some CSS pixels. Positive dy scrolls down.",
      {
        ...targetShape,
        dx: z.number().optional().describe("Pixels to scroll right (negative: left)."),
        dy: z.number().optional().describe("Pixels to scroll down (negative: up). Defaults to 600."),
      },
      run(async (input: { ref?: string; selector?: string; dx?: number; dy?: number }) => {
        const scrolled = await host.scroll(threadId, input.dx ?? 0, input.dy ?? (input.dx === undefined ? 600 : 0), targetOf(input));
        return text(`Scrolled ${scrolled}.`);
      }),
    ),
    tool(
      "evaluate",
      "Runs a JavaScript expression in the page and returns its value as JSON. Promises are awaited.",
      { expression: z.string().describe("The expression, like document.title or (async () => { ... })().") },
      run(async ({ expression }: { expression: string }) => text(await host.evaluate(threadId, expression))),
    ),
    tool(
      "wait_for",
      "Waits until the page shows some text or has an element matching a selector, or (with neither) just waits.",
      {
        text: z.string().optional().describe("Text to wait for."),
        selector: z.string().optional().describe("A CSS selector to wait for."),
        timeout_ms: z.number().optional().describe(`How long to wait at most, in milliseconds. Defaults to ${WAIT_DEFAULT_MS}; at most ${WAIT_LIMIT_MS}.`),
      },
      run(async (input: { text?: string; selector?: string; timeout_ms?: number }) => {
        const timeout = Math.min(Math.max(input.timeout_ms ?? WAIT_DEFAULT_MS, 0), WAIT_LIMIT_MS);
        if (input.text === undefined && input.selector === undefined) {
          await new Promise((r) => setTimeout(r, timeout));
          return text(`Waited ${timeout} ms.`);
        }
        const what = input.text !== undefined ? `the text "${input.text}"` : `an element matching ${input.selector}`;
        const found = await host.waitFor(threadId, { text: input.text, selector: input.selector }, timeout);
        return found ? text(`The page shows ${what}.`) : failure(`The page didn't show ${what} within ${timeout} ms.`);
      }),
      { annotations: { readOnlyHint: true } },
    ),
    tool(
      "set_viewport",
      `Sets how wide the page lays out: "desktop" (${DESKTOP_VIEWPORT_WIDTH} CSS pixels or more, the default), a width in CSS pixels (390 for a phone, 768 for a tablet), or "fit" (as wide as the user's panel, which is often narrow). The user's panel scales the page to fit. Except for "fit", the page is no taller than a real screen that wide (5:4 for desktop, so 1280×1024 at 1280 wide; a phone or tablet in portrait), and screenshots show it at the size it lays out at.`,
      {
        width: z
          .union([z.enum(["desktop", "fit"]), z.number().int().min(MIN_VIEWPORT_WIDTH).max(MAX_VIEWPORT_WIDTH)])
          .describe(`"desktop", "fit", or a width from ${MIN_VIEWPORT_WIDTH} to ${MAX_VIEWPORT_WIDTH}.`),
      },
      run(async ({ width }: { width: BrowserViewport }) => {
        if (!isBrowserViewport(width)) return failure(`The width is "desktop", "fit" or a whole number from ${MIN_VIEWPORT_WIDTH} to ${MAX_VIEWPORT_WIDTH}.`);
        await host.setViewport(threadId, width);
        await host.settle(threadId);
        return text(`The page's viewport is now: ${viewportLabel(width)}.`);
      }),
    ),
    tool(
      "console_messages",
      "Lists the page's recent console messages and uncaught errors, oldest first.",
      { clear: z.boolean().optional().describe("Empty the list after reading it.") },
      run(async ({ clear }: { clear?: boolean }) => {
        const lines = await host.consoleMessages(threadId, clear ?? false);
        return text(lines.length ? lines.join("\n") : "No console messages.");
      }),
      { annotations: { readOnlyHint: true } },
    ),
  ];
  return { name: BROWSER_SERVER, instructions: BROWSER_INSTRUCTIONS, tools };
}
