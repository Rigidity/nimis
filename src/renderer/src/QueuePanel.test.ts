import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { referenceText, replyBlock } from "@shared/messageRefs";
import { SESSION_CHECK_PAUSE, USER_PAUSE, type QueuedMessage, type ThreadQueue } from "@shared/types";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { Missing } from "./firstLoad";
import { QueuePanel } from "./QueuePanel";
import { queueEdits } from "./queueEdits";
import { nextHadGone, queueHint } from "./queueView";

let queue: ThreadQueue | null;
let missing: Missing | null = null;

const render = (count: number, paused: string | null = null, text?: string) => {
  const items = Array.from({ length: count }, (_, i): QueuedMessage => ({
    id: `m${i}`, threadId: "t", text: text ?? `Message ${i}`, attachments: [], createdAt: i, position: i, editor: null, sending: false,
  }));
  queue = { threadId: "t", items, paused };
  return panel();
};
const panel = () => {
  const element = createElement(QueuePanel, { threadId: "t", load: { queue, missing }, codex: false, busy: false, canSend: true, onError: () => {} });
  return renderToStaticMarkup(createElement(TooltipProvider, null, element));
};

it("shows Resume for an empty session safety hold without claiming there are waiting updates", () => {
  const html = render(0, SESSION_CHECK_PAUSE);
  expect(html).toContain(SESSION_CHECK_PAUSE);
  expect(html).toContain("Resume");
  expect(html).not.toContain("Updates waiting");
  expect(render(1, SESSION_CHECK_PAUSE)).not.toContain("send individual messages");
  expect(render(0, "The turn was stopped.")).toBe("");
});

it("offers to pause a queue that's sending, and shows the user's own pause even with nothing queued", () => {
  expect(render(0)).toBe("");
  const sending = render(2);
  expect(sending).toMatch(/2 queued.*Pause<\/button>/);
  expect(sending).not.toContain("Resume");
  const held = render(2, USER_PAUSE);
  expect(held).toMatch(/Paused · 2 queued.*Queued messages wait until you resume.*Resume<\/button>/);
  expect(held).not.toMatch(/Pause<\/button>|text-warning/);
  expect(render(0, USER_PAUSE)).toMatch(/Paused<.*Messages from agents and Nimis wait until you resume.*Resume<\/button>/);
});

it("offers to keep a pause that would lift by itself", () => {
  const items = [{ id: "m", threadId: "t", text: "hi", attachments: [], createdAt: 1, position: 1, editor: null, sending: false }];
  queue = { threadId: "t", items, paused: "A turn failed.", lifts: true };
  expect(panel()).toMatch(/Keep paused<\/button>.*Resume<\/button>/);
  expect(render(1, "The turn was stopped.")).not.toMatch(/Keep paused|Pause<\/button>/);
});

it("says only what's true of the user's pause during setup and while sending now", () => {
  render(1, USER_PAUSE);
  expect(queueHint(queue!, true, true).text).toBe("This turn will finish. Queued messages wait until you resume.");
  expect(queueHint(queue!, true, false).text).toBe("Queued messages wait until you resume.");
  queue!.items[0].sending = true;
  expect(queueHint(queue!, true).text).toMatch(/Stopping the current turn/);
});

it("tells when the next message went before the pause", () => {
  render(2);
  const before = queue!;
  expect(nextHadGone(before, before)).toBe(false);
  expect(nextHadGone(before, { ...before, items: before.items.slice(1) })).toBe(true);
  expect(nextHadGone({ ...before, items: [] }, before)).toBe(false);
  expect(nextHadGone(null, before)).toBe(false);
});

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
  queueEdits.keep(queue!.items[1], { quote: "", text: "Message one", plainNames: [] });
  const [, first, second] = render(2).split("<li");
  expect(first).not.toContain("Continue editing");
  expect(second).toContain("Continue editing");
  // Changed since, by an agent or another window.
  expect(render(2, null, "Something else")).not.toContain("Continue editing");
});

it("shows answers from question cards as what the user said, until the message is edited", () => {
  render(1, null, "From Nimis: the user replied from the dashboard.");
  const said = (question: string, answer: string) => ({ answerId: question, itemId: question, kind: "answer" as const, question, answer });
  const show = (more: Partial<QueuedMessage>) => {
    queue = { ...queue!, items: [{ ...queue!.items[0]!, origin: { dashboard: [said("Hide it?", "Yes"), said("Which one?", "Both")] }, ...more }] };
    return renderToStaticMarkup(createElement(TooltipProvider, null, createElement(QueuePanel, { threadId: "t", load: { queue, missing }, codex: false, busy: false, canSend: true, onError: () => {} })));
  };
  expect(show({})).toContain("Hide it? → Yes\nWhich one? → Both");
  expect(show({ text: "Never mind", directEdit: true })).toContain("Never mind");
});

it("says why queued messages aren't listed, and offers to try again unless it already is", () => {
  queue = null;
  expect(panel()).toBe("");
  missing = { reason: "The database is busy.", retry: () => {} };
  const html = panel().replaceAll("&#x27;", "'");
  expect(html).toContain("Couldn't load this thread's queued messages. The database is busy.");
  expect(html).not.toContain('disabled=""');
  missing = { reason: "The database is busy." };
  expect(panel()).toContain('disabled=""');
});
