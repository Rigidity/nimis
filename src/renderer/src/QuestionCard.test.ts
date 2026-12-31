import type { DashboardAnswer, DecidedForNow, QuestionBody } from "@shared/dashboard";
import { createElement, type FunctionComponent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { type CardItem, type CardState, toCard } from "./cardAnswer";
import { drafts, itemDraftKey } from "./drafts";
import { SavedQuestion } from "./dashboard/Questions";
import * as toolImages from "./ToolImages";
import { type CardActions, ItemCard } from "./QuestionCard";

const body: QuestionBody = {
  kind: "question", question: "Should guests still see a booking after they cancel it?", context: "The email links to its page.",
  options: [{ label: "Keep it", consequence: "Their list gets longer." }, { label: "Hide it", consequence: "The link stops working." }],
  recommended: "Keep it", why: "the link keeps working.", held: "the emails only", carryingOn: "Receipts", decided: null,
};
const cheap: DecidedForNow = { costNow: "About one short turn.", costLater: null, until: "never", reached: null, step: null, reliedOnBy: [], instructed: false };
const item = toCard({
  id: "q1", body, state: "open", revision: 1, threadId: "t", threadTitle: "Cancellation emails", projectId: "p", projectName: "Harbor", leadId: null, pr: null, toolUseId: null,
  stage: null, outdated: null, unconfirmed: false, answer: null, closed: null, createdAt: Date.now(), updatedAt: Date.now(),
}, { client: "me", paired: false });
const decidedItem = (more: Partial<DecidedForNow> = {}): CardItem => ({ ...item, id: "d1", body: { ...body, held: null, carryingOn: null, decided: { ...cheap, ...more } }, stage: "cheap" });
const decided = decidedItem();
const answer: DashboardAnswer = { id: "a1", itemId: "q1", revision: 1, kind: "answer", choice: "Keep it", note: "", device: null, client: "me", replaces: null, at: 1, delivery: "sent", problem: null, messageId: null };
const none = async () => true;
const actions: CardActions = { answer: none, resend: none, start: none, reopen: none, dismiss: none, openThread: () => {} };

function html<P extends object>(component: FunctionComponent<P>, props: P) {
  return renderToStaticMarkup(createElement(component, props));
}
const text = (markup: string) => markup.replace(/<[^>]*>/g, " ").replaceAll("&#x27;", "'").replace(/\s+/g, " ");
const card = (state: CardState, from = item) => html(ItemCard, { item: { ...from, state }, actions, who: "Claude" });

afterEach(() => { for (const id of ["q1", "q2", "d1", "d2"]) drafts.set(itemDraftKey(id), ""); });

it("shows a waiting question with what each choice means, the recommendation, and what's held", () => {
  const shown = text(card({ is: "open" }));
  expect(shown).toContain("Keep it Recommended Their list gets longer.");
  expect(shown).toContain("Why “Keep it”: the link keeps working.");
  expect(shown).toMatch(/Held until you answer the emails only Carrying on Receipts/);
  expect(shown).not.toMatch(/Put on hold|Ask back|Send answer/);
  expect(shown).toContain("Claude has a question now");
  // Nothing is picked for the user, and nothing can be sent yet.
  expect(card({ is: "open" })).not.toContain('aria-checked="true"');
  expect(card({ is: "open" })).toMatch(/<button[^>]*aria-label="Send"[^>]*disabled=""/);
});

it("keeps image previews separate from answer controls and describes unavailable images", () => {
  const illustrated = { ...item, images: [
    { file: "question.png", option: null, alt: "Current booking" },
    { file: "keep.png", option: "Keep it", alt: "Booking marked cancelled" },
  ] };
  const markup = card({ is: "open" }, illustrated);
  expect(text(markup)).toContain("Loading image. Current booking");
  expect(markup).toMatch(/Keep it.*?<\/label>.*?Loading image. .*?Booking marked cancelled.*?Hide it/);
  expect(markup).not.toContain('aria-checked="true"');
  expect(markup).not.toContain(".png");
  const url = vi.spyOn(toolImages, "useImageUrl").mockReturnValue("data:image/png;base64,AAAA");
  const ready = card({ is: "open" }, illustrated);
  expect(ready).toMatch(/<div(?=[^>]*role="radiogroup")(?=[^>]*tabindex="-1")/i);
  expect(ready).toMatch(/<button(?=[^>]*role="radio")(?=[^>]*tabindex="0")(?=[^>]*value="Keep it")/i);
  expect(ready).toMatch(/<button[^>]*type="button"[^>]*aria-label="Enlarge question image: Current booking"/);
  expect(ready).toMatch(/<\/label><button[^>]*type="button"[^>]*aria-label="Enlarge Keep it image: Booking marked cancelled"/);
  expect(ready).toContain('alt="Booking marked cancelled"');
  url.mockReturnValue(null);
  expect(text(card({ is: "open" }, illustrated))).toContain("Image unavailable. Current booking");
  url.mockRestore();
  const gone = text(card({ is: "open" }, { ...illustrated, threadId: null }));
  expect(gone).toContain("Image unavailable. Current booking");
  expect(gone).toContain("Image unavailable. Booking marked cancelled");
});

it("shows the stored previews on desktop and phone, then removes them on a text-only revision", () => {
  const { state: _, reply: __, ...fields } = item;
  const question = { ...fields, state: "open" as const, body: { ...body, context: "Compare ![example](/tmp/example.png)" } };
  const images = [
    { file: "overview.png", option: null, alt: "Both layouts" },
    { file: "hide.png", option: "Hide it", alt: "Short list" },
  ];
  const url = vi.spyOn(toolImages, "useImageUrl").mockReturnValue("data:image/png;base64,AAAA");
  try {
    for (const paired of [false, true]) {
      const me = { client: "me", paired };
      const show = (card: CardItem) => html(SavedQuestion, { item: card, actions, open: true, onToggle: () => {} });
      const markup = show(toCard({ ...question, images }, me));
      expect(markup).toContain("Enlarge question image: Both layouts");
      expect(markup).toContain("Enlarge Hide it image: Short list");
      expect(markup).toContain("![example](/tmp/example.png)");
      expect(markup).toContain("max-sm:flex-col");
      expect(markup).toMatch(/Enlarge Hide it image:[^>]*max-sm:self-stretch[^>]*sm:w-\[31%\]/);
      expect(markup.match(/<img [^>]*max-sm:w-full max-sm:max-h-64/g)).toHaveLength(2);
      expect(show(toCard({ ...question, revision: 2 }, me))).not.toContain("<img ");
    }
    expect(url.mock.calls.map(([image]) => image)).toEqual([false, true].flatMap(() =>
      images.map(({ file }) => ({ kind: "file", threadId: "t", name: file }))));
  } finally {
    url.mockRestore();
  }
});

it("marks a choice made for now without picking it, and says how its cost grows", () => {
  const markup = card({ is: "open" }, decided);
  expect(markup).not.toContain('aria-checked="true"');
  expect(text(markup)).toContain("Keep it Chosen for now");
  expect(text(markup)).toContain("Cheap to change. About one short turn.");
  const later = decidedItem({ costNow: "One turn.", costLater: "Files move too.", until: "merge" as const, reliedOnBy: [{ label: "Search filters" }], instructed: true });
  const soon = text(card({ is: "open" }, { ...later, stage: "soon", pr: "acme/harbor#212" }));
  expect(soon).toContain("Changing this gets harder soon. Now: One turn. After #212 merges: Files move too.");
  expect(soon).toMatch(/Relies on it Search filters The agent says you told it to decide this\./);
  expect(text(card({ is: "open" }, { ...later, stage: "hard" }))).toContain("Harder to change now. Files move too.");
});

it("won't send an answer to wording the user hasn't read, and keeps what they wrote", () => {
  drafts.set(itemDraftKey("q1"), JSON.stringify({ revision: 1, picked: ["Hide it"], note: "after a week" }));
  const markup = html(ItemCard, { item: { ...item, revision: 2 }, actions, who: "Claude" });
  expect(text(markup)).toContain("This is the new version, and what you wrote is still here.");
  expect(markup).toContain("after a week</textarea>");
  expect(markup).not.toContain('aria-checked="true"');
  expect(markup).toMatch(/<button[^>]*aria-label="Send"[^>]*disabled=""/);
});

it("names the card, its choices and its notices for a screen reader", () => {
  const named = (markup: string, tag: RegExp) => {
    const ids = /aria-labelledby="([^"]+)"/.exec(tag.exec(markup)![0])![1];
    return text(new RegExp(`id="${ids}"[^>]*>(.*?)</(?:h3|span)>`).exec(markup)![1]).trim();
  };
  const markup = card({ is: "open" });
  expect(named(markup, /<form[^>]*>/)).toBe(body.question);
  expect(named(markup, /<[^>]*role="radiogroup"[^>]*>/)).toBe(body.question);
  expect(named(markup, /<button[^>]*role="radio"[^>]*>/)).toContain("Keep it");
  // There before it has anything to say, or it wouldn't be read out.
  expect(markup).toContain('role="status"');
  expect(text(html(ItemCard, { item: { ...item, outdated: "its PR was closed" }, actions, who: "Claude" }))).toContain("May be out of date: its PR was closed");
});

it("says what became of an answer, and what can be done about it", () => {
  const noted = { ...answer, note: "call it Cancelled" };
  expect(text(card({ is: "answered", answer: { ...noted, elsewhere: "Pixel" } }))).toMatch(/Keep it call it Cancelled .* Already answered on Pixel .*Change/);
  expect(text(card({ is: "answered", answer: { ...noted, delivery: "saved" } }))).toContain("Will be sent when you resume the thread.");
  expect(text(card({ is: "answered", answer: { ...noted, delivery: "queued" } }))).toContain("In the thread’s queue.");
  const unsent: CardState = { is: "answered", answer: { ...noted, delivery: "unsent", problem: "It was taken out of the queue." } };
  expect(text(card(unsent))).toMatch(/Not sent\. It was taken out of the queue\..* Send Start a thread for this Put away Change/);
  expect(text(card(unsent, { ...item, threadId: null }))).toMatch(/queue\. Start a thread for this Put away Change/);
  // A question back has to be asked again or dropped by answering.
  expect(text(card({ is: "asked-back", answer: { ...noted, delivery: "unsent" } }))).not.toContain("Put away");
  expect(text(card({ is: "put-away", answer: { ...noted, delivery: "unsent" } }))).toMatch(/Put away\. It wasn’t sent\. .*Send Start a thread for this Change/);
  expect(text(card({ is: "put-away", answer: { ...noted, kind: "change" } }))).toContain("The thread never said it made this change.");
  expect(text(card(unsent, { ...item, projectId: null }))).not.toContain("Start a thread");
  expect(text(card({ is: "changing", answer: noted, unconfirmed: false }))).toContain("Being changed");
  expect(text(card({ is: "changing", answer: noted, unconfirmed: true }))).toContain("The thread finished without saying it made this change.");
  expect(text(card({ is: "changing", answer: noted, unconfirmed: true }))).toContain("Put away");
  expect(text(card({ is: "changing", answer: noted, unconfirmed: false }))).not.toContain("Put away");
  expect(text(card({ is: "asked-back", answer: { ...answer, kind: "ask-back", choice: null, note: "What do hosts see?" } }))).toMatch(/You asked the agent What do hosts see\?.*Answer now/);
  expect(text(card({ is: "in-chat", quote: "keep it" }))).toMatch(/Answered in the chat “keep it” .*Undo/);
  expect(text(card({ is: "unanswered", reason: "unreviewed" }, decided))).toMatch(/Decided for you, not reviewed .*Change/);
  // An answer in the user's own words is the title, not repeated as a note.
  expect(text(card({ is: "changed", answer: { ...answer, choice: null, note: "Ask each host" } })).match(/Ask each host/g)).toHaveLength(1);
});

it("shows a native question moved here: several picks or none, no recommendation, and the agent's reply", () => {
  const native = { ...body, recommended: null, why: null, held: null, carryingOn: null };
  const several = card({ is: "open" }, { ...item, body: { ...native, multiSelect: true }, reply: { asked: "And hosts?", answer: "They see it too." } });
  expect(several.match(/role="checkbox"/g)).toHaveLength(2);
  expect(text(several)).toMatch(/You said: And hosts\? They see it too\. .*Pick any/);
  expect(text(several)).not.toMatch(/Why|Recommended/);
  expect(text(card({ is: "open" }, { ...item, reply: { asked: "And hosts?", answer: null } }))).toContain("stopped without answering that");
  const words = card({ is: "open" }, { ...item, body: { ...native, options: [] } });
  expect(words).toContain('placeholder="Your answer…"');
  expect(words).not.toMatch(/role="(?:radio|checkbox)/);
});

it("keeps an answer started here in view when another device answered first", () => {
  drafts.set(itemDraftKey("q1"), JSON.stringify({ revision: 1, picked: ["Hide it"], note: "" }));
  expect(text(card({ is: "answered", answer: { ...answer, elsewhere: "Pixel" } })))
    .toMatch(/Already answered on Pixel What you started here wasn’t sent\. .*Discard mine Change/);
  drafts.set(itemDraftKey("q1"), JSON.stringify({ revision: 1, picked: [], note: "after a week" }));
  expect(text(card({ is: "withdrawn", reason: null }))).toMatch(/No longer needed .*What you started here wasn’t sent: “after a week” .*Discard mine/);
});

it("lists a question in one line until it's opened, saying when something in it is unsent", () => {
  drafts.set(itemDraftKey("q1"), JSON.stringify({ revision: 1, picked: [], note: "hm" }));
  const listed = (open: boolean) => html(SavedQuestion, { item, actions, open, onToggle: () => {} });
  expect(listed(false)).not.toContain("<form");
  expect(text(listed(false))).toMatch(/cancel it\? Harbor · Cancellation emails · waiting on this: the emails only · asked just now Not sent yet/);
  expect(listed(true)).toContain("<form");
  // The same title, without what only a closed line has to say, or saying again that there's a question.
  expect(text(listed(true))).toMatch(/cancel it\? Harbor · Cancellation emails · asked just now Open/);
  expect(text(listed(true))).not.toContain("has a question");
  drafts.set(itemDraftKey("q1"), "");
  const held = (what: string) => text(html(SavedQuestion, { item: { ...item, body: { ...item.body, held: what } }, actions, open: false, onToggle: () => {} }));
  expect(held("The refund rules")).toContain("waiting on this: the refund rules");
  expect(held("CSV import")).toContain("waiting on this: CSV import");
});

it("lists an answered question by what was asked, with what became of it, and the rest once it's opened", () => {
  const listed = (open: boolean, answered: CardItem) => text(html(SavedQuestion, { item: answered, actions, open, onToggle: () => {} }));
  const unsent: CardItem = { ...item, state: { is: "answered", answer: { ...answer, delivery: "unsent", problem: "It was taken out of the queue." } } };
  expect(listed(false, unsent)).toMatch(/cancel it\? Harbor · Cancellation emails · Keep it Not sent\. It was taken out of the queue\. Open/);
  expect(listed(false, unsent)).not.toContain("Put away");
  expect(listed(true, unsent)).toMatch(/Open .*Not sent\..*Send Start a thread for this Put away Change/);
  expect(listed(true, unsent).match(/cancel it\?/g)).toHaveLength(1);
  // Without a thread there's nothing to open.
  expect(listed(false, { ...unsent, threadId: null })).not.toContain("Open");
});
