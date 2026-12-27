import { splitReply } from "@shared/messageRefs";
import { sendsInFlight } from "./attachmentFiles";
import { drafts, replyDraftKey, threadDraftKey } from "./drafts";

/**
 * Takes off the message a thread's composer is replying to, leaving the rest of the draft. Returns whether there was one
 * to take off: while the draft is being sent it's part of that message, and stays.
 */
export function removeReply(threadId: string): boolean {
  const key = replyDraftKey(threadId);
  if (!splitReply(drafts.get(key)).reply || sendsInFlight.get(threadDraftKey(threadId))) return false;
  drafts.set(key, "");
  return true;
}
