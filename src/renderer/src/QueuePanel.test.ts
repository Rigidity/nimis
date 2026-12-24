import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { referenceText, replyBlock } from "@shared/messageRefs";
import type { QueuedMessage, ThreadQueue } from "@shared/types";
import { TooltipProvider } from "@/components/ui/tooltip";
import { drafts, queueEditKey } from "./drafts";
import { QueuePanel } from "./QueuePanel";
import { keepEdit } from "./queueView";

let queue: ThreadQueue;
vi.mock("./state", async (original) => ({ ...(await original<object>()), useThreadQueue: () => queue }));

const render = (count: number, paused: string | null = null, text?: string) => {
  const items = Array.from({ length: count }, (_, i): QueuedMessage => ({
    id: `m${i}`, threadId: "t", text: text ?? `Message ${i}`, attachments: [], createdAt: i, position: i, editor: null, sending: false,
  }));
  queue = { threadId: "t", items, paused };
  const panel = createElement(QueuePanel, { threadId: "t", codex: false, busy: false, canSend: true, onError: () => {} });
  return renderToStaticMarkup(createElement(TooltipProvider, null, panel));
};

it("scrolls a long queue in a list of its own, under a header that stays put", () => {
  const html = render(16, "You stopped the turn.");
  const [header, list] = html.split("<ol");
  expect(header).toContain("16 queued");
  expect(header).toContain("Resume");
  expect(header).not.toContain("overflow-y-auto");
  const classes = list.match(/class="([^"]*)"/)![1].split(" ");
  // Limited, more tightly on a phone, and it doesn't hand its scroll on.
  expect(classes).toEqual(expect.arrayContaining(["overflow-y-auto", "overscroll-contain", "max-h-24", "md:max-h-48"]));
  expect(list.match(/<li/g)).toHaveLength(16);
});

it("gives way to the text box when space is short, unless its long paused notice would leave the list no room", () => {
  const panel = (paused: string | null) => render(2, paused).match(/class="([^"]*)" aria-label="Queued messages"/)![1].split(" ");
  expect(panel(null)).toContain("min-h-20");
  expect(panel(null)).not.toContain("shrink-0");
  expect(panel("You stopped the turn.")).toContain("shrink-0");
});

it("shows what a queued message quotes as it'll look once sent", () => {
  const quoted = { threadId: "gone", seq: 3, title: "Login", author: "Claude", sent: "Tue, Dec 22, 2026, 3:14 PM EST", text: "It expires early." };
  const html = render(1, null, `${replyBlock(quoted)}\n\nWhy, given ${referenceText({ ...quoted, text: "the logs" })}?`);
  const text = html.replace(/<svg.*?<\/svg>/g, "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  expect(text).toMatch(/Claude · unavailable It expires early\. Why, given Login the logs unavailable \?/);
  expect(text).not.toMatch(/\[Replying|\[Message|seq 3/);
});

it("offers an unsaved edit again on its own message only", () => {
  render(2);
  drafts.save(queueEditKey("t", "m1"), { text: keepEdit(queue.items[1], { quote: "", text: "Message one", plainNames: [] }) });
  const [, first, second] = render(2).split("<li");
  expect(first).not.toContain("Continue editing");
  expect(second).toContain("Continue editing");
  // Changed since, by an agent or another window.
  expect(render(2, null, "Something else")).not.toContain("Continue editing");
});
