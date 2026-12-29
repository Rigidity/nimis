import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { type MessageRef, refTime, referenceText, replyBlock } from "@shared/messageRefs";
import type { StoredEvent, Thread, ThreadEvent } from "@shared/types";
import { withSenderNote } from "@shared/threadRefs";
import { LinksContext, TextWithLinks } from "./Links";
import { quotesMissing } from "./MessageRefs";
import { quoteMessage } from "./messageQuotes";
import { ThreadNavContext } from "./ThreadRefs";
import { Timeline } from "./Timeline";

const sent = "Tue, Dec 22, 2026, 3:14 PM EST";
const ref = (threadId: string, text: string): MessageRef => ({ threadId, seq: 7, title: "Old name", author: "the user", sent, text });
const nav = {
  threads: [{ id: "here", title: "Login work", status: "idle" } as Thread], tasks: {}, projects: [], open: () => {},
  elsewhere: [{ known: [{ id: "away", title: "Offline work" }], where: "Studio" }],
};
const show = (text: string) => renderToStaticMarkup(createElement(ThreadNavContext.Provider, { value: nav },
  createElement(LinksContext.Provider, { value: { repo: "acme/app", links: [], jiraSites: [] } }, createElement(TextWithLinks, { text }))));
const words = (html: string) => html.replace(/<svg.*?<\/svg>/g, "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();

describe("a sent message", () => {
  it("shows a reference as a chip with the thread's current name, among its text and links", () => {
    const html = show(`Fix ${referenceText(ref("here", "Login fails"))} in https://github.com/acme/app/pull/12`);
    expect(words(html)).toBe("Fix Login work Login fails in #12");
    expect(html).toContain('title="You in &quot;Login work&quot;, ' + sent);
    expect(html.match(/<button/g)).toHaveLength(1);
  });

  it("shows the message it replies to first", () => {
    const html = show(`${replyBlock(ref("here", "Login fails\nevery time"))}\n\nSince when?`);
    expect(words(html)).toBe("You Login fails every time Since when?");
    expect(html).toContain('aria-label="Replying to You. Show the message"');
  });

  it("keeps the excerpt and says so when the source is gone or out of reach", () => {
    for (const [id, name, why] of [["gone", "Old name", "This message was deleted, or can&#x27;t be opened from this computer"], ["away", "Offline work", "On Studio, which is offline"]]) {
      const html = show(`${replyBlock(ref(id, "Login fails"))}\n\nSee ${referenceText(ref(id, "the logs"))}`);
      expect(words(html)).toBe(`You · unavailable Login fails See ${name} the logs unavailable`);
      expect(html).toContain(why);
      expect(html).not.toContain("<button");
    }
  });
});

const events = (...list: ThreadEvent[]) => list.map((event, i): StoredEvent => ({ threadId: "t", seq: i + 1, at: 1_000_000 * (i + 1), event }));
const switched: ThreadEvent = { kind: "provider-switched", from: { provider: "claude", model: null }, provider: "codex", model: null };

describe("quoteMessage", () => {
  const all = events(
    { kind: "user", fromUser: true, text: `${replyBlock(ref("here", "earlier"))}\n\nMy question`, sentAt: 5 },
    { kind: "reply", blocks: [{ type: "text", text: "**One**" }, { type: "tool", id: "x", name: "Read", input: {} }, { type: "text", text: "Two" }] },
    switched,
    { kind: "reply", blocks: [{ type: "text", text: "Three" }] },
    { kind: "user", text: withSenderNote("Go on", "other") },
    { kind: "user", fromUser: true, text: "", attachments: [{ kind: "file", name: "log.txt", path: "/log.txt", size: 1 }] },
    { kind: "user", directEdit: true, text: "Edited" },
    { kind: "user", fromUser: true, text: `Compare ${referenceText(ref("elsewhere", "secret plan"))}` },
    { kind: "reply", blocks: [{ type: "text", text: `You said ${referenceText(ref("elsewhere", "secret plan"))}` }] },
  );
  const quote = (seq: number, selected: string | null = null) => quoteMessage({ threadId: "t", title: "Work", agent: "Codex", events: all }, seq, selected);

  it("names who wrote it and when, and takes all of the message unless part is selected", () => {
    expect(quote(1)).toEqual({ threadId: "t", title: "Work", seq: 1, author: "the user", sent: refTime(5), text: "My question" });
    expect(quote(2)).toMatchObject({ author: "Claude", text: "**One**\n\nTwo", sent: refTime(2_000_000) });
    expect(quote(2, "One")).toMatchObject({ seq: 2, text: "One" });
    expect(quote(4)).toMatchObject({ author: "Codex", text: "Three" });
    expect(quote(5)).toMatchObject({ author: "another thread", text: "Go on" });
    expect(quote(6)).toMatchObject({ text: "Attached: log.txt" });
    // What a message quotes isn't passed on: the new quote wouldn't say which thread it's from.
    expect(quote(7)).toMatchObject({ author: "the user", text: "Edited" });
    expect([quote(8)!.text, quote(9)!.text]).toEqual(["Compare [quoted message]", "You said [quoted message]"]);
    expect([quote(3), quote(99)]).toEqual([null, null]);
  });

  it("names the agent that wrote a reply the thread went back past, to another provider", () => {
    const reply = (text: string): ThreadEvent => ({ kind: "reply", blocks: [{ type: "text", text }] });
    const history = events(reply("One"), switched, reply("Two"),
      { kind: "rolled-back", to: 1, prompt: null, from: { provider: "codex", model: null }, provider: "claude", model: null }, reply("Three"));
    const author = (seq: number) => quoteMessage({ threadId: "t", title: "Work", agent: "Claude", events: history }, seq, null)!.author;
    expect([1, 3, 5].map(author)).toEqual(["Claude", "Codex", "Claude"]);
  });
});

it("offers Reply and the menu on this computer's messages, not on a linked desktop's or where nothing can be sent", () => {
  const noop = () => {};
  const render = (extra: object) => renderToStaticMarkup(createElement(Timeline, {
    threadId: "t", title: "Work", agent: "Claude", loaded: true, running: false, settingUp: false, compacting: false, readAloud: false, collapseToolCalls: "routine",
    events: events({ kind: "user", fromUser: true, text: "Hi" }, { kind: "reply", blocks: [{ type: "text", text: "Hello" }] }), approvals: [], forks: [], forkSeqs: new Set<number>(),
    onFork: noop, onOpenLocal: noop, onOpenThread: noop, onError: noop, loadOutput: undefined, openAgent: null, onOpenAgent: noop, agentPanel: null, onReply: noop, ...extra,
  }));
  const count = (html: string) => [html.match(/ Reply<\/button>/g)?.length ?? 0, html.match(/aria-label="Message actions"/g)?.length ?? 0];
  expect(count(render({}))).toEqual([2, 2]);
  expect(count(render({ onReply: undefined }))).toEqual([0, 2]);
  expect(count(render({ paired: { partial: null, tasks: new Set<string>() } }))).toEqual([0, 0]);
});

it("asks before sending only when a quoted message can't be opened", () => {
  const quoting = (id: string) => [replyBlock(ref(id, "x")), `See ${referenceText(ref(id, "x"))}`].map((text) => quotesMissing(text, nav));
  expect(quoting("here")).toEqual([false, false]);
  expect(quoting("gone")).toEqual([true, true]);
  expect(quoting("away")).toEqual([true, true]);
  expect(quotesMissing("Nothing quoted", nav)).toBe(false);
  // What Nimis quoted from the dashboard isn't a message to look for.
  expect(quotesMissing(replyBlock({ ...ref("gone", "x"), seq: null }), nav)).toBe(false);
});
