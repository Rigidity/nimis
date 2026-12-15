import { createHmac, randomBytes } from "node:crypto";

// A get_thread continuation must survive newer messages without allowing arbitrary
// seq lookups into filtered history. Bind each cursor to its thread, reply and position.
const cursorKey = randomBytes(32);
export function replyCursor(threadId: string, seq: number, offset: number) {
  const proof = createHmac("sha256", cursorKey).update(JSON.stringify([threadId, seq, offset])).digest("base64url");
  return { seq, offset, proof };
}

export function replyPage(text: string, threadId: string, seq: number, offset = 0) {
  if (offset > text.length) throw new Error();
  let end = Math.min(offset + 6000, text.length);
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  return {
    text: text.slice(offset, end),
    ...(end < text.length && { truncated: true, read_message: replyCursor(threadId, seq, end) }),
  };
}
