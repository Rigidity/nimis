import { describe, expect, it } from "vitest";
import { shortenPaths, speakableText, speechPieces } from "./speakable";

describe("speakableText", () => {
  it("names code blocks and tables instead of reading them", () => {
    const md = ["Here's the fix:", "", "```ts", "const a = 1;", "const b = 2;", "```", "", "| a | b |", "|---|---|", "| 1 | 2 |", "| 3 | 4 |", "", "```", "x", "```"].join("\n");
    expect(speakableText(md)).toBe("Here's the fix:\nA code block, 2 lines.\nA table with 2 rows.\nA line of code.");
  });

  it("reads a code block left open to the end as one", () => {
    expect(speakableText("Look:\n```\na\nb")).toBe("Look:\nA code block, 2 lines.");
  });

  it("reads links as their text and bare addresses as their site, keeping the sentence's end", () => {
    expect(speakableText("See [PR #12](https://github.com/x/y/pull/12) and https://www.example.com/a/b.")).toBe("See PR #12 and a link to example.com.");
    expect(speakableText("Docs: <https://docs.rs/x>")).toBe("Docs: a link to docs.rs.");
  });

  it("drops markup, and ends headings and list items as sentences", () => {
    const md = "## Summary\n\n- **Fixed** the `race`\n- Added *a* test\n1. ~~Old~~ step -> done\n> Quoted\n---\nsnake_case_name stays";
    expect(speakableText(md)).toBe("Summary.\nFixed the race.\nAdded a test.\nOld step to done.\nQuoted.\nsnake_case_name stays.");
  });

  it("joins a paragraph's lines into one", () => {
    expect(speakableText("The worktree is removed\nonly after the merge.\n\nNext.")).toBe("The worktree is removed only after the merge.\nNext.");
  });

  it("shortens file paths to the file's name", () => {
    expect(speakableText("Changed `src/main/backend.ts:120` and src/renderer/src/App.tsx")).toBe("Changed backend.ts and App.tsx.");
  });

  it("is empty for a reply with nothing to say", () => {
    expect(speakableText("\n\n---\n")).toBe("");
  });
});

describe("shortenPaths", () => {
  it("leaves what isn't clearly a path", () => {
    expect(shortenPaths("and/or, read/write, src/main, 12/10/2026")).toBe("and/or, read/write, src/main, 12/10/2026");
  });

  it("shortens rooted paths, deep ones, and ones naming a file", () => {
    expect(shortenPaths("~/code/app ./x /etc/hosts a/b/c lib/util.ts:3:4")).toBe("app x hosts c util.ts");
  });
});

describe("speechPieces", () => {
  it("speaks the first sentence alone, then a few at a time", () => {
    const sentence = "This sentence is about sixty characters long, more or less ok.";
    const pieces = speechPieces(Array.from({ length: 10 }, () => sentence).join(" "));
    expect(pieces[0]).toBe(sentence);
    expect(pieces.length).toBeGreaterThan(2);
    // The second is shorter, so it's ready soon after a short first one.
    expect(pieces[1]!.length).toBeLessThanOrEqual(120);
    for (const piece of pieces.slice(2)) expect(piece.length).toBeLessThanOrEqual(280);
    expect(pieces[2]!.length).toBeGreaterThan(120);
    expect(pieces.join(" ")).toBe(Array.from({ length: 10 }, () => sentence).join(" "));
  });

  it("cuts a sentence that's too long at a comma or a space", () => {
    const long = `${"word ".repeat(60)}then, ${"more ".repeat(60)}end.`;
    const pieces = speechPieces(`Short. ${long}`);
    expect(pieces[0]).toBe("Short.");
    for (const piece of pieces) expect(piece.length).toBeLessThanOrEqual(400);
    expect(pieces.join(" ").replace(/\s+/g, " ")).toBe(`Short. ${long}`.replace(/\s+/g, " "));
  });

  it("has no pieces for no text", () => {
    expect(speechPieces("")).toEqual([]);
  });
});
