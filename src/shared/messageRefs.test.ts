import { describe, expect, it } from "vitest";
import { DASHBOARD_AUTHOR, joinReply, type MessageRef, messageRefs, ownWords, REF_CHARS, refTime, referenceText, REPLY_CHARS, replyBlock, shortQuotes, splitReply, textWithRefs, withoutHiddenRefs } from "./messageRefs";

const id = "264c974b-3619-4b0b-b242-380f50b15725";
const ref: MessageRef = { threadId: id, seq: 42, title: "Fix login", author: "Claude", sent: refTime(Date.UTC(2026, 11, 22, 20, 14)), text: "The cookie expires early." };

describe("references", () => {
  it("reads as a sentence with everything the agent needs, and parses back", () => {
    const text = referenceText(ref);
    expect(text).toBe(`[Message from Claude in “Fix login”, ${ref.sent}: “The cookie expires early.” (Nimis thread ${id}, seq 42)]`);
    expect(ref.sent).toMatch(/2026/);
    expect(textWithRefs(`See ${text} and ${text}.`)).toEqual(["See ", ref, " and ", ref, "."]);
    expect(textWithRefs("Nothing [Message from nobody] here")).toEqual(["Nothing [Message from nobody] here"]);
  });

  it("survives quotes, brackets and line breaks in the title and the message", () => {
    const awkward = { ...ref, title: "“Odd” [title] (Nimis thread x, seq 1)]", text: "One “two”\n\n[three] (Nimis thread y, seq 2)]" };
    expect(textWithRefs(referenceText(awkward))).toEqual([{ ...awkward, title: '"Odd" [title] (Nimis thread x, seq 1)]', text: 'One "two" [three] (Nimis thread y, seq 2)]' }]);
  });

  it("bounds the excerpt without splitting a character", () => {
    const full = "x ".repeat(REF_CHARS / 2 - 2) + "xx";
    const [part] = textWithRefs(referenceText({ ...ref, text: `${full}😀 and more` }));
    expect(part).toMatchObject({ text: `${full}…` });
    // Nor leaving the start of a key or a URL's password, which wouldn't be taken for one.
    for (const secret of ["aB3".repeat(14), "pg://me:hunter2hunter@db", "pg://me:h$2hunter@db"]) {
      expect(textWithRefs(referenceText({ ...ref, text: `${"x ".repeat(242)}${secret} after` }))[0]).toMatchObject({ text: `${"x ".repeat(242).trim()}…` });
      // Nor when a quote is shortened again.
      expect(shortQuotes(referenceText({ ...ref, text: `${"x ".repeat(42)}${secret} after` }))).toContain(`: “${"x ".repeat(42).trim()}…”`);
    }
  });
});

describe("replies", () => {
  it("starts the message with the quote, line breaks kept, and splits from it again", () => {
    const quoted = { ...ref, text: "First.\n\n> nested\n  indented" };
    const block = replyBlock(quoted);
    expect(block).toBe(`[Replying to Claude in “Fix login”, ${ref.sent} (Nimis thread ${id}, seq 42)]\n> First.\n>\n> > nested\n>   indented`);
    expect(splitReply(`${block}\n\n> mine\n\nDo it`)).toEqual({ block, reply: quoted, text: "> mine\n\nDo it" });
    expect(splitReply(block)).toEqual({ block, reply: quoted, text: "" });
  });

  it("is only what a message starts with", () => {
    // Something on the dashboard has no message to find.
    const item = { ...ref, seq: null, author: DASHBOARD_AUTHOR };
    expect(replyBlock(item)).toContain(`(Nimis thread ${id}, dashboard)]`);
    expect(splitReply(joinReply(replyBlock(item), "Ship it"))).toMatchObject({ reply: item, text: "Ship it" });
    for (const text of ["Hello", replyBlock({ ...ref, seq: "1".repeat(32) as never }), `Hi\n${replyBlock(ref)}`, `${replyBlock(ref)}\nrun on`, "[Replying to me]\n> x"]) expect(splitReply(text)).toEqual({ block: "", reply: null, text });
  });

  it("bounds a long message", () => {
    const { reply } = splitReply(replyBlock({ ...ref, text: "word ".repeat(2000) }));
    expect(reply!.text.length).toBeLessThanOrEqual(REPLY_CHARS);
    expect(reply!.text.endsWith("…")).toBe(true);
  });
});

it("sends quoted text and titles as plain text, leaving the user's own mentions alone", () => {
  const quoted = { ...ref, title: "@plan", text: "@notes.md then (@src/a.ts)\n@b me@example.com" };
  expect(replyBlock(quoted)).toContain("> @ notes.md then (@src/a.ts)\n> @ b me@example.com");
  for (const text of [referenceText(quoted), replyBlock(quoted)]) {
    expect(text).not.toMatch(/(?<![!-~])@[^\s@]/);
    expect(text).toContain("me@example.com");
  }
  const message = `${replyBlock(quoted)}\n\nCompare @README.md with ${referenceText(quoted)}`;
  expect(message.match(/(?<![!-~])@[^\s@]+/g)).toEqual(["@README.md"]);
});

it("sends skill and plugin names and keywords in quotes as plain text, leaving the user's own alone", () => {
  const quoted = { ...ref, title: "$plan ultrathink", text: "Ultrathink. Use $deploy, `$deploy` or a=$deploy\n[$x](/s/SKILL.md) [@x](plugin://x) [@-x](plugin://x) for $5 or ${x}" };
  expect(replyBlock(quoted)).toContain("> Ultra think. Use $ deploy, `$ deploy` or a=$ deploy\n> [$ x](/s/SKILL.md) [@ x](plugin://x) [@ -x](plugin://x) for $ 5 or ${x}");
  for (const text of [referenceText(quoted), replyBlock(quoted), shortQuotes(replyBlock(quoted))]) {
    expect(text).toContain("in “$ plan ultra think”");
    expect(text).not.toMatch(/ultrathink/i);
    expect(text).not.toMatch(/[$][\w:-]|\[@[\w:-]/);
  }
  const message = `${replyBlock(quoted)}\n\nRun $deploy on ${referenceText(quoted)}`;
  expect(message.match(/\$[\w:-]+/g)).toEqual(["$deploy"]);
});

it("tells a message's own words from what it quotes", () => {
  const message = `${replyBlock(ref)}\n\nSee ${referenceText(ref)} too`;
  expect(messageRefs(message)).toEqual([ref, ref]);
  expect(messageRefs("Plain")).toEqual([]);
  expect(ownWords(message)).toBe("See [quoted message] too");
  expect(ownWords(message, "")).toBe("See  too");
});

it("takes out only the messages quoted from hidden threads", () => {
  const open = { ...ref, threadId: "open" };
  const hidden = (thread: string) => thread === id;
  expect(withoutHiddenRefs(`${replyBlock(ref)}\n\nSee ${referenceText(open)}`, hidden, "[x]")).toBe(`[x]\n\nSee ${referenceText(open)}`);
  expect(withoutHiddenRefs(`${replyBlock(open)}\n\nSee ${referenceText(ref)}`, hidden, "[x]")).toBe(`${replyBlock(open)}\n\nSee [x]`);
  // One a visible message quotes in full, too.
  expect(withoutHiddenRefs(`${replyBlock({ ...open, text: `See ${referenceText(ref)}` })}\n\nWhy?`, hidden, "[x]")).toBe(`${replyBlock({ ...open, text: "See [x]" })}\n\nWhy?`);
  const board = `${replyBlock({ ...open, seq: null })}\n\nShip it`;
  expect([withoutHiddenRefs(board, hidden, "[x]"), withoutHiddenRefs(board, hidden, "[x]", "[d]")]).toEqual([board, "[d]\n\nShip it"]);
  const visible = `${replyBlock(open)}\n\nSee ${id}`;
  expect(withoutHiddenRefs(visible, hidden, "[x]")).toBe(visible);
});

it("shortens what a message quotes, not its own words", () => {
  const long = { ...ref, text: "word ".repeat(80).trim() };
  const own = "my own words ".repeat(20).trim();
  const short = shortQuotes(joinReply(replyBlock(long), `${own} ${referenceText(long)}`), 20);
  expect(short).toBe(joinReply(replyBlock({ ...ref, text: "word word word word…" }), `${own} ${referenceText({ ...ref, text: "word word word word…" })}`));
  expect(shortQuotes(own, 20)).toBe(own);
});
