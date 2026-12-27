import { refTime, replyBlock } from "@shared/messageRefs";
import { expect, it } from "vitest";
import { sendsInFlight } from "./attachmentFiles";
import { drafts, quotesDraftKey, replyDraftKey, threadDraftKey } from "./drafts";
import { removeReply } from "./replyDraft";

const block = replyBlock({ threadId: "5f0c2b52-6d0f-4a86-9d0e-0a4f6a1f7c11", seq: 4, title: "Fix login", author: "Claude", sent: refTime(0), text: "Done." });

it("takes off only the reply, and only from its own thread", () => {
  drafts.set(replyDraftKey("a"), block);
  drafts.set(threadDraftKey("a"), "My draft");
  drafts.set(quotesDraftKey("a"), "[1]");
  drafts.set(replyDraftKey("b"), block);
  expect(removeReply("a")).toBe(true);
  expect(["a", "b"].map((id) => drafts.get(replyDraftKey(id)))).toEqual(["", block]);
  expect([drafts.get(threadDraftKey("a")), drafts.get(quotesDraftKey("a"))]).toEqual(["My draft", "[1]"]);
  expect(removeReply("a")).toBe(false);
});

it("leaves the reply while its message is being sent", () => {
  drafts.set(replyDraftKey("c"), block);
  sendsInFlight.start(threadDraftKey("c"));
  expect(removeReply("c")).toBe(false);
  expect(drafts.get(replyDraftKey("c"))).toBe(block);
  sendsInFlight.finish(threadDraftKey("c"));
  expect(removeReply("c")).toBe(true);
});
