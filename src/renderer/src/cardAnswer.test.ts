import type { DashboardAnswer, DecidedForNow, QuestionBody, QuestionItem } from "@shared/dashboard";
import { describe, expect, it } from "vitest";
import { cardAction, type CardItem, cheapToKeep, costText, dropSent, freshDraft, openCard, readCardDraft, saveCardDraft, toCard, unfinished } from "./cardAnswer";
import { DraftStore, itemDraftKey } from "./drafts";

const body: QuestionBody = {
  kind: "question", question: "Should guests still see a booking after they cancel it?", context: "The email links to its page.",
  options: [{ label: "Keep it", consequence: "Their list gets longer." }, { label: "Hide it", consequence: "The link stops working." }],
  recommended: "Keep it", why: "the link keeps working.", held: "the emails only", carryingOn: "Receipts", decided: null,
};
const cheap: DecidedForNow = { costNow: "About one short turn.", costLater: null, until: "never", reached: null, step: null, reliedOnBy: [], instructed: false };
const saved: QuestionItem = {
  id: "q1", body, state: "open", revision: 1, threadId: "t", threadTitle: "Emails", projectId: "p", projectName: "Harbor", leadId: null, pr: null, toolUseId: null,
  stage: null, outdated: null, unconfirmed: false, answer: null, held: null, closed: null, createdAt: 1, updatedAt: 1,
};
const answer: DashboardAnswer = { id: "a1", itemId: "q1", revision: 1, kind: "answer", choice: "Keep it", note: "", device: null, client: "me", replaces: null, at: 1, delivery: "sent", problem: null, messageId: null };
const waiting = toCard(saved, { client: "me", paired: false });
const decided: CardItem = { ...waiting, id: "d1", body: { ...body, decided: cheap }, stage: "cheap" };
const store = () => new DraftStore(() => undefined);

describe("the main button", () => {
  it("sends nothing until something is picked or written, and says what it will do", () => {
    const fresh = freshDraft(waiting);
    expect(cardAction(waiting, fresh)).toMatchObject({ label: "Send answer", ready: false });
    expect(cardAction(waiting, { ...fresh, note: "  " }).ready).toBe(false);
    expect(cardAction(waiting, { ...fresh, picked: ["Hide it"] })).toMatchObject({ ready: true, answer: { choice: "Hide it", note: "" } });
    expect(cardAction(waiting, { ...fresh, note: " only for hosts " })).toMatchObject({ ready: true, answer: { choice: null, note: "only for hosts" } });
  });

  it("keeps a choice made for now, or changes it once another is picked or only words are sent", () => {
    const fresh = freshDraft(decided);
    expect(cardAction(decided, fresh)).toMatchObject({ label: "Keep it", ready: true });
    expect(cardAction(decided, { ...fresh, note: "for now" })).toMatchObject({ label: "Keep it, with this note" });
    expect(cardAction(decided, { ...fresh, picked: ["Hide it"] })).toMatchObject({ label: "Change to this", ready: true });
    expect(cardAction(decided, { ...fresh, picked: [], note: "ask each host" })).toMatchObject({ label: "Change to this", answer: { choice: null, note: "ask each host" } });
  });

  it("needs a question to ask back, and a different answer to change one", () => {
    expect(cardAction(waiting, { ...freshDraft(waiting), asking: true })).toMatchObject({ label: "Send question", ready: false });
    const earlier = answer;
    const same = freshDraft(waiting, earlier);
    expect(cardAction(waiting, same, earlier).ready).toBe(false);
    expect(cardAction(waiting, { ...same, picked: ["Hide it"] }, earlier)).toMatchObject({ label: "Change answer", ready: true });
  });

  it("waits until the user has read a new version", () => {
    const written = { ...freshDraft(waiting), picked: ["Hide it"], note: "after a week" };
    expect(cardAction({ ...waiting, revision: 2 }, written).ready).toBe(false);
    expect(cardAction({ ...decided, revision: 2 }, freshDraft(decided)).ready).toBe(false);
    expect(cardAction({ ...waiting, revision: 2 }, { ...written, asking: true }).ready).toBe(false);
  });
});

describe("a card's draft", () => {
  it("comes back as it was left, and goes once the card is as it was", () => {
    const drafts = store();
    const draft = { ...freshDraft(waiting), picked: ["Hide it"], note: "after a week" };
    saveCardDraft(waiting, draft, undefined, drafts);
    expect(readCardDraft(drafts.get(itemDraftKey("q1")), waiting)).toEqual(draft);
    saveCardDraft(waiting, freshDraft(waiting), undefined, drafts);
    expect(drafts.get(itemDraftKey("q1"))).toBe("");
  });

  it("keeps the words but not the pick once the question is reworded", () => {
    const drafts = store();
    saveCardDraft(waiting, { ...freshDraft(waiting), picked: ["Hide it"], note: "after a week" }, undefined, drafts);
    const read = readCardDraft(drafts.get(itemDraftKey("q1")), { ...waiting, revision: 2 });
    expect(read).toEqual({ revision: 1, picked: [], note: "after a week", asking: false });
  });

  it("starts from the earlier answer when changing one, and ignores a draft it can't read", () => {
    expect(readCardDraft("", waiting, { ...answer, choice: "Hide it", note: "soon" })).toMatchObject({ picked: ["Hide it"], note: "soon" });
    expect(readCardDraft("{", waiting)).toEqual(freshDraft(waiting));
  });

  it("goes once the item turns out to have been answered with just that, and only then", () => {
    const left = (draft: object, item: QuestionItem) => {
      const drafts = store();
      saveCardDraft(waiting, { ...freshDraft(waiting), ...draft }, undefined, drafts);
      dropSent([item], drafts);
      return !!drafts.get(itemDraftKey("q1"));
    };
    const answered = (more: Partial<DashboardAnswer> = {}): QuestionItem => ({ ...saved, state: "closed", answer: { ...answer, ...more } });
    expect([left({ picked: ["Keep it"] }, answered()), left({ picked: ["Keep it"], note: " hosts too " }, answered({ note: "hosts too" }))]).toEqual([false, false]);
    expect([left({ picked: ["Hide it"] }, answered()), left({ picked: ["Keep it"], note: "hosts too" }, answered()), left({ picked: ["Keep it"] }, saved)]).toEqual([true, true, true]);
    // A question back, though the agent has replied since. The same one typed again is a new one.
    const back = { kind: "ask-back" as const, choice: null, note: "Why?" };
    const replied: QuestionItem = { ...answered(back), state: "open", revision: 2 };
    expect([left({ asking: true, note: "Why?" }, replied), left({ note: "Why?" }, replied), left({ asking: true, note: "Why?", changes: "a1", revision: 2 }, replied)]).toEqual([false, true, true]);
  });

  it("outlives the thread that asked", () => {
    const drafts = store();
    saveCardDraft(waiting, { ...freshDraft(waiting), note: "after a week" }, undefined, drafts);
    drafts.discardThread("t");
    drafts.prune(new Set(), new Set());
    expect(drafts.get(itemDraftKey("q1"))).not.toBe("");
  });
});

it("sends several picks in the order they're listed, and finds them again in the answer", () => {
  const several: CardItem = { ...waiting, body: { ...body, multiSelect: true, options: ["Logs", "Logs, old", "Mail"].map((label) => ({ label, consequence: "" })) } };
  const action = cardAction(several, { ...freshDraft(several), picked: ["Mail", "Logs, old"], note: "soon" });
  expect(action).toMatchObject({ ready: true, answer: { choice: "Logs, old, Mail", note: "soon" } });
  expect(freshDraft(several, { ...answer, choice: "Logs, Mail", note: "" }).picked).toEqual(["Logs", "Mail"]);
  // One label can start another.
  expect(freshDraft(several, { ...answer, choice: "Logs, old, Mail", note: "" }).picked).toEqual(["Logs, old", "Mail"]);
});

it("keeps only open choices that are cheap, still current and untouched", () => {
  const drafts = store();
  const typed = { ...decided, id: "typed" };
  saveCardDraft(typed, { ...freshDraft(typed), note: "hm" }, undefined, drafts);
  const items: CardItem[] = [
    decided, typed, waiting,
    { ...decided, id: "soon", stage: "soon" },
    { ...decided, id: "hard", stage: "hard" },
    { ...decided, id: "old", outdated: "its PR closed" },
    { ...decided, id: "done", state: { is: "held", note: null } },
  ];
  expect(cheapToKeep(items, drafts).map((i) => i.id)).toEqual(["d1"]);
});

it("opens the next card once one goes, then the one before it, and stays put when others change", () => {
  const all = ["a", "b", "c"];
  expect(openCard(all, [], null)).toBe("a");
  expect(openCard(["new", ...all], all, "b")).toBe("b");
  expect(openCard(["a", "c"], all, "b")).toBe("c");
  expect(openCard(["a", "b"], all, "c")).toBe("b");
  expect(openCard([], all, "c")).toBeNull();
});

it("says what changing a choice costs now and once its limit passes", () => {
  const cost = (more: Partial<DecidedForNow>, stage: CardItem["stage"] = "cheap") =>
    costText({ stage, pr: "acme/harbor#212", decided: { ...cheap, costNow: "One turn.", costLater: "Files move too.", ...more } });
  expect(cost({ costLater: null })).toBe("One turn.");
  expect(cost({ until: "merge" })).toBe("Now: One turn. After #212 merges: Files move too.");
  expect(cost({ until: "merge", costNow: "One turn", costLater: "Files move too" })).toBe("Now: One turn. After #212 merges: Files move too.");
  expect(cost({ until: "merge" }, "soon")).toBe("Now: One turn. After #212 merges: Files move too. GitHub shows #212 can merge.");
  expect(cost({ until: "merge" }, "hard")).toBe("Files move too.");
  expect(cost({ until: "release" })).toContain("After it's released: Files");
  expect(cost({ until: "step", step: "import the notes" })).toContain("After this step: import the notes: Files");
});

describe("a saved item's card", () => {
  const closed = (reason: NonNullable<QuestionItem["closed"]>["reason"], note: string | null = null) => ({ state: "closed" as const, closed: { at: 2, reason, note } });
  const state = (more: Partial<QuestionItem>, paired = false) => toCard({ ...saved, ...more }, { client: "me", paired }).state;

  it("tells every state apart", () => {
    expect(state({})).toEqual({ is: "open" });
    expect(state({ held: { at: 1, note: "after launch" } })).toEqual({ is: "held", note: "after launch" });
    expect(state({ state: "asked-back", answer: { ...answer, kind: "ask-back", choice: null, note: "Why?" } })).toMatchObject({ is: "asked-back", answer: { note: "Why?" } });
    expect(state({ state: "changing", answer, unconfirmed: true })).toMatchObject({ is: "changing", unconfirmed: true });
    expect(state({ ...closed("answered"), answer })).toMatchObject({ is: "answered" });
    expect(state({ ...closed("kept"), answer })).toMatchObject({ is: "kept" });
    expect(state({ ...closed("changed"), answer })).toMatchObject({ is: "changed" });
    expect(state({ ...closed("chat", "keep it"), answer: { ...answer, kind: "chat" } })).toEqual({ is: "in-chat", quote: "keep it" });
    // Recorded by the thread coordinating it, and taken off this one's queue since.
    expect(state({ ...closed("chat", "keep it"), answer: { ...answer, kind: "chat", delivery: "unsent" } })).toMatchObject({ is: "answered", answer: { delivery: "unsent" } });
    expect(state(closed("withdrawn", "Not needed."))).toEqual({ is: "withdrawn", reason: "Not needed." });
    expect(state(closed("settled"))).toEqual({ is: "unanswered", reason: "settled" });
    expect(state(closed("unreviewed"))).toEqual({ is: "unanswered", reason: "unreviewed" });
  });

  it("is open again once asked again, though it still has the question back", () => {
    expect(state({ revision: 2, answer: { ...answer, kind: "ask-back" } })).toEqual({ is: "open" });
  });

  it("shows the agent's reply only under the question it was asked back", () => {
    const reply = (kind: DashboardAnswer["kind"], revision = 2, said: string | null = "Hosts see it too.") =>
      toCard({ ...saved, revision, body: { ...body, ...(said && { reply: said }) }, answer: { ...answer, kind, note: "And hosts?" } }, { client: "me", paired: false }).reply;
    expect(reply("ask-back")).toEqual({ asked: "And hosts?", answer: "Hosts see it too." });
    expect(reply("answer")).toBeNull();
    // Back on the user in the wording they asked about, so what it replied before isn't an answer to this.
    expect(reply("ask-back", 1)).toEqual({ asked: "And hosts?", answer: null });
    // Reworded again since without the reply: it did answer.
    expect(reply("ask-back", 3, null)).toBeNull();
  });

  it("is unfinished until it's answered and the thread has the answer", () => {
    const left = (more: Partial<QuestionItem>) => unfinished(toCard({ ...saved, ...more }, { client: "me", paired: false }));
    for (const more of [{}, { held: { at: 1, note: null } }, { state: "asked-back" as const, answer }, { state: "changing" as const, answer }]) expect(left(more)).toBe(true);
    for (const delivery of ["unsent", "saved", "queued"] as const) expect(left({ ...closed("answered"), answer: { ...answer, delivery } })).toBe(true);
    for (const delivery of ["sent", "quiet"] as const) expect(left({ ...closed("kept"), answer: { ...answer, delivery } })).toBe(false);
    expect(left(closed("withdrawn"))).toBe(false);
    expect(left({ ...closed("dismissed"), answer: { ...answer, delivery: "unsent" } })).toBe(false);
  });

  it("names where an answer was given, unless it was here", () => {
    const from = (more: Partial<DashboardAnswer>, paired = false) => (state({ ...closed("answered"), answer: { ...answer, ...more } }, paired) as { answer: { elsewhere?: string } }).answer.elsewhere;
    expect(from({})).toBeUndefined();
    expect(from({ device: "Pixel" })).toBeUndefined();
    expect(from({ client: "other", device: "Pixel" })).toBe("Pixel");
    expect(from({ client: "other" }, true)).toBe("your computer");
    expect(from({ client: "other" })).toBeUndefined();
  });
});
