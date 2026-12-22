import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { QueuedMessage, ThreadQueue } from "@shared/types";
import { TooltipProvider } from "@/components/ui/tooltip";
import { QueuePanel } from "./QueuePanel";

let queue: ThreadQueue;
vi.mock("./state", async (original) => ({ ...(await original<object>()), useThreadQueue: () => queue }));

const render = (count: number) => {
  const items = Array.from({ length: count }, (_, i): QueuedMessage => ({
    id: `m${i}`, threadId: "t", text: `Message ${i}`, attachments: [], createdAt: i, position: i, editor: null, sending: false,
  }));
  queue = { threadId: "t", items, paused: "You stopped the turn." };
  const panel = createElement(QueuePanel, { threadId: "t", codex: false, busy: false, canSend: true, onError: () => {} });
  return renderToStaticMarkup(createElement(TooltipProvider, null, panel));
};

it("scrolls a long queue in a list of its own, under a header that stays put", () => {
  const html = render(16);
  const [header, list] = html.split("<ol");
  expect(header).toContain("16 queued");
  expect(header).toContain("Resume");
  expect(header).not.toContain("overflow-y-auto");
  const classes = list.match(/class="([^"]*)"/)![1].split(" ");
  // Limited, more tightly on a phone, and it doesn't hand its scroll on.
  expect(classes).toEqual(expect.arrayContaining(["overflow-y-auto", "overscroll-contain", "max-h-24", "md:max-h-48"]));
  expect(list.match(/<li/g)).toHaveLength(16);
});

it("gives way to the text box when space is short, unless it holds one message", () => {
  const panel = (count: number) => render(count).match(/class="([^"]*)" aria-label="Queued messages"/)![1].split(" ");
  expect(panel(2)).not.toContain("shrink-0");
  expect(panel(2)).toContain("min-h-30");
  expect(panel(1)).toContain("shrink-0");
});
