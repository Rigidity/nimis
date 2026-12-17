// The browser tools a thread's session gets, whose tools act on that thread's embedded page through
// a BrowserHost, so the user watches the agent work in the same page they can click into themselves.
// FakeRunner calls these same handlers.

import { z } from "zod";
import { BROWSER_SERVER, type BrowserNavigation, type BrowserViewport, DESKTOP_VIEWPORT_WIDTH, isBrowserViewport, MAX_VIEWPORT_WIDTH, MIN_VIEWPORT_WIDTH, normalizeUrl, viewportLabel } from "@shared/types";
import { type BrowserHost, type BrowserTarget, browserPartition } from "./browser";
import { browserInspectionTools } from "./browserInspectionTools";
import type { AgentTool, AgentToolResult, ToolServer } from "./runner";

export const BROWSER_INSTRUCTIONS = [
  "Explain actions in the shared live browser. Navigate, then snapshot for refs. Navigation and snapshots invalidate old refs.",
  `Use screenshots for layout. Default width ≥ ${DESKTOP_VIEWPORT_WIDTH}px. Use set_viewport for mobile.`,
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
 * The browser tools for one thread. An interactive tool opens the thread's page if it has none, which (through
 * the host's listener) opens the panel showing it.
 */
export function browserTools(threadId: string, owner: string, host: BrowserHost, currentOwner: () => string | undefined): ToolServer {
  const partition = browserPartition(owner);
  // Revalidate before every IPC request, including follow-up reads and submit.
  // An already dispatched native operation can still finish.
  const checkedPartition = () => {
    if (currentOwner() !== owner) throw new Error("Browser profile unavailable.");
    return partition;
  };
  /** Runs a tool against the thread's page, opening one first if it has none, and turns errors into tool errors. */
  const run =
    <A,>(act: (args: A) => Promise<Result>) =>
    async (args: A): Promise<Result> => {
      try {
        await host.open(threadId, checkedPartition());
        return await act(args);
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err));
      }
    };
  const where = async () => {
    const s = await host.state(threadId, checkedPartition());
    return s ? `${s.title ? `"${s.title}" ` : ""}at ${s.url}${s.loading ? " (still loading)" : ""}` : "no page";
  };

  const tools = [
    tool(
      "navigate",
      `Navigate or use history. Waits up to ${NAVIGATE_TIMEOUT_MS / 1000}s.`,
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
        await host.navigate(threadId, navigation, NAVIGATE_TIMEOUT_MS, checkedPartition());
        return text(`The page is ${await where()}.`);
      }),
      { annotations: { openWorldHint: true } },
    ),
    tool(
      "snapshot",
      "Get page text and element refs for click and type.",
      {},
      run(async () => text(await host.snapshot(threadId, checkedPartition()))),
      { annotations: { readOnlyHint: true } },
    ),
    tool(
      "screenshot",
      "Capture the visible page in clickable pixel coordinates.",
      {},
      run(async () => {
        const shot = await host.screenshot(threadId, checkedPartition());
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
      "Click a ref, CSS selector or viewport point.",
      {
        ...targetShape,
        x: z.number().optional().describe("With y: a point in the viewport to click, in CSS pixels."),
        y: z.number().optional(),
      },
      run(async (input: { ref?: string; selector?: string; x?: number; y?: number }) => {
        const target = targetOf(input);
        if (!target) return failure("Say what to click: a ref, a selector, or x and y.");
        const clicked = await host.click(threadId, target, checkedPartition());
        return text(`Clicked ${clicked}. The page is ${await where()}.`);
      }),
    ),
    tool(
      "type",
      "Type into a ref, CSS selector or focused element.",
      {
        ...targetShape,
        text: z.string().describe("The text to type."),
        clear: z.boolean().optional().describe("Replace what the field holds instead of adding to it."),
        submit: z.boolean().optional().describe("Press Enter afterwards."),
      },
      run(async (input: { ref?: string; selector?: string; text: string; clear?: boolean; submit?: boolean }) => {
        const typedInto = await host.type(threadId, input.text, targetOf(input), input.clear ?? false, checkedPartition());
        if (input.submit) await host.press(threadId, "Enter", checkedPartition());
        return text(`Typed into ${typedInto}${input.submit ? " and pressed Enter" : ""}.`);
      }),
    ),
    tool(
      "press_key",
      'Press a key or chord such as Enter or Shift+Tab.',
      { key: z.string().describe("The key, with optional modifiers joined by +.") },
      run(async ({ key }: { key: string }) => {
        await host.press(threadId, key, checkedPartition());
        return text(`Pressed ${key}.`);
      }),
    ),
    tool(
      "scroll",
      "Scroll page or matching container in CSS pixels. Positive dy moves down.",
      {
        ...targetShape,
        dx: z.number().optional().describe("Pixels to scroll right (negative: left)."),
        dy: z.number().optional().describe("Pixels to scroll down (negative: up). Defaults to 600."),
      },
      run(async (input: { ref?: string; selector?: string; dx?: number; dy?: number }) => {
        const scrolled = await host.scroll(threadId, input.dx ?? 0, input.dy ?? (input.dx === undefined ? 600 : 0), targetOf(input), checkedPartition());
        return text(`Scrolled ${scrolled}.`);
      }),
    ),
    tool(
      "evaluate",
      "Runs a JavaScript expression in the page and returns its value as JSON. Promises are awaited.",
      { expression: z.string().describe("The expression, like document.title or (async () => { ... })().") },
      run(async ({ expression }: { expression: string }) => text(await host.evaluate(threadId, expression, checkedPartition()))),
    ),
    tool(
      "wait_for",
      "Wait for text, selector or elapsed time.",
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
        const found = await host.waitFor(threadId, { text: input.text, selector: input.selector }, timeout, checkedPartition());
        return found ? text(`The page shows ${what}.`) : failure(`The page didn't show ${what} within ${timeout} ms.`);
      }),
      { annotations: { readOnlyHint: true } },
    ),
    tool(
      "set_viewport",
      `Set CSS width, desktop (default ≥ ${DESKTOP_VIEWPORT_WIDTH}px) or fit to panel. Screenshots use layout size. Height capped by device shape except in fit mode.`,
      {
        width: z
          .union([z.enum(["desktop", "fit"]), z.number().int().min(MIN_VIEWPORT_WIDTH).max(MAX_VIEWPORT_WIDTH)])
          .describe(`"desktop", "fit", or a width from ${MIN_VIEWPORT_WIDTH} to ${MAX_VIEWPORT_WIDTH}.`),
      },
      run(async ({ width }: { width: BrowserViewport }) => {
        if (!isBrowserViewport(width)) return failure(`The width is "desktop", "fit" or a whole number from ${MIN_VIEWPORT_WIDTH} to ${MAX_VIEWPORT_WIDTH}.`);
        await host.setViewport(threadId, width, checkedPartition());
        await host.settle(threadId, checkedPartition());
        return text(`The page's viewport is now: ${viewportLabel(width)}.`);
      }),
    ),
    ...browserInspectionTools(threadId, checkedPartition, host),
  ];
  return { name: BROWSER_SERVER, instructions: BROWSER_INSTRUCTIONS, tools };
}
