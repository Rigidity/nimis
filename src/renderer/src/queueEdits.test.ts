import { describe, expect, it } from "vitest";
import { replyBlock } from "@shared/messageRefs";
import type { QueuedMessage } from "@shared/types";
import { DraftStore, queueEditKey } from "./drafts";
import { QueueEdits } from "./queueEdits";
import { queueDraft } from "./queueView";

const item = (patch: Partial<QueuedMessage> = {}): QueuedMessage => ({ id: "m", threadId: "t", text: "hi", attachments: [], position: 1, createdAt: 0, editor: null, sending: false, ...patch });
const typed = (text: string, quote = "") => ({ quote, text, plainNames: [] });
const setUp = () => {
  const store = new DraftStore(() => undefined);
  return { store, edits: new QueueEdits(store) };
};
const quote = replyBlock({ threadId: "x", seq: 3, title: "Login", author: "Claude", sent: "Tue", text: "It expires early." });
const quoted = item({ text: quote + "\n\nWhy?" });

describe("an unsaved queue edit", () => {
  it("comes back as it was typed, with its quote kept or removed, on its own message only", () => {
    const { edits } = setUp();
    for (const edit of [typed("Why now?", quote), typed("Why?")]) {
      edits.keep(quoted, edit);
      expect(edits.find(quoted)).toEqual(edit);
    }
    expect(edits.find({ ...quoted, id: "other" })).toBeNull();
    expect(edits.find({ ...quoted, threadId: "other" })).toBeNull();
    edits.forget(quoted);
    expect(edits.find(quoted)).toBeNull();
  });

  it("isn't kept when nothing that saving would change has changed", () => {
    const { edits } = setUp();
    for (const m of [quoted, item({ text: " spaced \n" }), item({ text: "" })]) {
      edits.keep(m, queueDraft(m));
      expect(edits.find(m)).toBeNull();
    }
    edits.keep(item(), typed("hi there"));
    edits.keep(item(), typed("hi \n"));
    expect(edits.find(item())).toBeNull();
  });

  it("isn't restored over a message changed since, or from what can't be read", () => {
    const { store, edits } = setUp();
    edits.keep(item(), typed("hi there"));
    expect(edits.find(item({ text: "hello" }))).toBeNull();
    for (const text of ["x", "null", "{}"]) {
      store.save(queueEditKey("t", "m"), { text });
      expect(edits.find(item())).toBeNull();
    }
  });

  it("comes back over the message as saved from there, and is handed over when that went without it", () => {
    const { store, edits } = setUp();
    edits.keep(item(), { ...typed("hi there, all"), sent: "hi there" });
    for (const text of ["hi", "hi there"]) expect(edits.find(item({ text }))).toEqual(typed("hi there, all"));
    expect(edits.find(item({ text: "hello" }))).toBeNull();
    expect(edits.prune("t", ["m"])).toEqual([]);
    expect(edits.prune("t", [])).toEqual(["hi there, all"]);
    expect(edits.prune("t", [])).toEqual([]);
    // Saved after all, though that wasn't known.
    edits.keep(item(), { ...typed("hi there"), sent: "hi there" });
    expect(edits.find(item({ text: "hi there" }))).toBeNull();
    // Typed back to what it was before the save.
    edits.keep(item(), { ...typed("hi"), sent: "hi there" });
    expect(edits.find(item({ text: "hi there" }))).toEqual(typed("hi"));
    edits.keep(item({ id: "same" }), { ...typed("hi there"), sent: "hi there" });
    edits.keep(item({ id: "unsaved" }), typed("hi all"));
    store.save(queueEditKey("t", "broken"), { text: "x" });
    expect(edits.prune("t", ["m"])).toEqual([]);
  });

  it("goes once saved, unless more was typed while the save was on its way", () => {
    const { edits } = setUp();
    edits.keep(item(), typed("hi there"));
    edits.saved(item(), typed("hi there"));
    expect(edits.find(item())).toBeNull();
    const next = item({ text: "hi there" });
    edits.keep(next, typed("hi there, all"));
    edits.saved(item(), typed("hi there"));
    expect(edits.find(next)).toEqual(typed("hi there, all"));
  });
});
