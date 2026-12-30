import { describe, expect, it } from "vitest";
import { UNREAD_PAUSE, type QueuedMessage, type ThreadQueue } from "@shared/types";
import { replyBlock } from "@shared/messageRefs";
import { editedNames, joinMessage } from "@shared/plainNames";
import { editHold, queueDraft, queueHint } from "./queueView";

const item = (patch: Partial<QueuedMessage> = {}): QueuedMessage => ({ id: "m", threadId: "t", text: "hi", attachments: [], position: 1, createdAt: 0, editor: null, sending: false, ...patch });
const queue = (items: QueuedMessage[], paused: string | null = null): ThreadQueue => ({ threadId: "t", items, paused });

describe("queueHint", () => {
  it("says why a paused queue waits, as a warning", () => {
    expect(queueHint(queue([item()], "You stopped the turn."), true)).toEqual({ text: "Paused: You stopped the turn. Automatic delivery is paused. You can still send individual messages.", tone: "warning" });
  });

  it("says what to do first when something the user sent went unread", () => {
    expect(queueHint(queue([item()], UNREAD_PAUSE), false)).toEqual({ text: "Paused: Something you sent wasn't read. Send it again if you still want it, then resume.", tone: "warning" });
  });

  it("doesn't suggest sending an outdated scheduled message", () => {
    expect(queueHint(queue([item({ staleSchedule: true })], "Schedule changed."), false).text).not.toContain("individual messages");
  });

  it("doesn't offer individual sends without a worktree", () => {
    expect(queueHint(queue([item()], "Setup failed."), false, false).text).toBe("Paused: Setup failed. Automatic delivery is paused.");
  });

  it("says a message is being sent now, wherever it is in the queue", () => {
    expect(queueHint(queue([item(), item({ id: "n", sending: true })]), true).text).toMatch(/Stopping the current turn/);
  });

  it("says the queue waits on a first message being edited", () => {
    expect(queueHint(queue([item({ editor: "e" }), item({ id: "n" })]), false).text).toBe("Waiting for you to finish editing the first message.");
    expect(queueHint(queue([item({ editor: "e" })]), true).text).toMatch(/wait until you're done/);
  });

  it("says why thread updates are held for a fresh session, until a turn runs or the hold ends", () => {
    const held = { ...queue([item()]), holdingForHandoff: true };
    expect(queueHint(held, false)).toEqual({ text: "Waiting up to 10 minutes for background work before moving to a fresh session. Your messages still send right away.", tone: "muted" });
    expect(queueHint(held, true).text).toMatch(/one at a time/);
    expect(queueHint({ ...held, holdingForHandoff: false }, false).text).toBe("Sending…");
  });

  it("explains automatic retries until the scheduling computer reconnects", () => {
    const offline = { ...queue([item()]), waitingForCreator: true as const };
    expect(queueHint(offline, false).text).toMatch(/computer.*retries/);
    expect(queueHint({ ...offline, paused: "Stopped." }, false).text).toContain("Paused");
  });

  it("says an idle thread's queue is being sent", () => {
    expect(queueHint(queue([item()]), false)).toEqual({ text: "Sending…", tone: "muted" });
    expect(queueHint(queue([item()]), false, true, "Waiting to resume: this computer is low on memory").text).toBe("Waiting to resume: this computer is low on memory.");
  });

  it("otherwise says messages go one turn at a time", () => {
    expect(queueHint(queue([item(), item({ id: "n", editor: "e" })]), true).text).toMatch(/one at a time/);
  });
});

describe("editHold", () => {
  const opened = queue([item()]);
  const edit = (claimed = false) => ({ id: "m", answered: true, claimed, openedWith: opened });

  it("waits for its own hold to show up, without closing over the one it's taking over", () => {
    expect(editHold(edit(), opened, "me")).toEqual({ claimed: false, closed: false, takenOver: false });
    expect(editHold(edit(), queue([item({ editor: "other" })]), "me")).toEqual({ claimed: false, closed: false, takenOver: false });
    expect(editHold(edit(), queue([item({ editor: "me" })]), "me")).toEqual({ claimed: true, closed: false, takenOver: false });
  });

  it("isn't fooled by its own earlier hold still showing when it reopens the message", () => {
    const reopened = queue([item({ editor: "me" })]);
    const again = { id: "m", answered: true, claimed: false, openedWith: reopened };
    expect(editHold(again, reopened, "me").claimed).toBe(false);
    expect(editHold(again, queue([item({ editor: null })]), "me")).toEqual({ claimed: false, closed: false, takenOver: false });
    expect(editHold(again, queue([item({ editor: "me" })]), "me")).toEqual({ claimed: true, closed: false, takenOver: false });
  });

  it("doesn't take a hold for its own before its opening was answered, as it can be an earlier one", () => {
    const waiting = { ...edit(), answered: false };
    expect(editHold(waiting, queue([item({ editor: "me" })]), "me")).toEqual({ claimed: false, closed: false, takenOver: false });
    expect(editHold(waiting, queue([]), "me").closed).toBe(true);
  });

  it("closes quietly when its hold is let go, as when a save lands before the save call returns", () => {
    expect(editHold(edit(true), queue([item({ editor: null })]), "me")).toEqual({ claimed: true, closed: true, takenOver: false });
  });

  it("closes quietly when the message is gone", () => {
    expect(editHold(edit(true), queue([]), "me")).toEqual({ claimed: true, closed: true, takenOver: false });
    expect(editHold(edit(), queue([]), "me").closed).toBe(true);
  });

  it("says it was taken over only when another editor holds the message", () => {
    expect(editHold(edit(true), queue([item({ editor: "other" })]), "me")).toEqual({ claimed: true, closed: true, takenOver: true });
  });

  it("does nothing with no editor open or no queue yet", () => {
    expect(editHold(null, opened, "me")).toEqual({ claimed: false, closed: false, takenOver: false });
    expect(editHold(edit(), undefined, "me").closed).toBe(false);
  });
});

it("edits repeated names beside a queued reply and keeps the remaining occurrence", () => {
  const quote = replyBlock({ threadId: "t", seq: 1, text: "hello", title: "t", sent: "now", author: "Claude" });
  const text = quote + "\n\n$docs\n$docs";
  const draft = queueDraft(item({ text, fromUser: true, origin: { plainNames: [text.lastIndexOf("$")] } }));
  expect(draft).toEqual({ quote, text: "$docs\n$docs", plainNames: [6] });
  expect(editedNames(draft, "$docs", 5)).toEqual([]);
  const remaining = { text: "$docs", plainNames: editedNames(draft, "$docs", 0) };
  expect(joinMessage([quote, remaining]).plainNames).toEqual([quote.length + 2]);
  expect(queueDraft(item({ text })).plainNames).toEqual([0, 6]);
});
