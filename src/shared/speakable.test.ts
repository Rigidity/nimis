import { describe, expect, it } from "vitest";
import { shortenPaths, speakableText, speechPieces } from "./speakable";

describe("speakableText", () => {
  it("names code blocks and tables instead of reading them", () => {
    const md = ["Here's the fix:", "", "```ts", "const a = 1;", "const b = 2;", "```", "", "| a | b |", "|---|---|", "| 1 | 2 |", "| 3 | 4 |", "", "```", "x", "```"].join("\n");
    expect(speakableText(md)).toBe("Here's the fix:\n\nA code block, 2 lines.\n\nA table with 2 rows.\n\nA line of code.");
  });

  it("reads a code block left open to the end as one", () => {
    expect(speakableText("Look:\n```\na\nb")).toBe("Look:\n\nA code block, 2 lines.");
  });

  it("reads links as their text and bare addresses as their site, keeping the sentence's end", () => {
    expect(speakableText("See [PR #12](https://github.com/x/y/pull/12) and https://www.example.com/a/b.")).toBe("See pull request 12 and a link to example.com.");
    expect(speakableText("Docs: <https://docs.rs/x>")).toBe("Docs: a link to docs.rs.");
  });

  it("reads visible labels across nested styles, line breaks and reference links", () => {
    const md = [
      "**[Fix audio](https://github.com/x/y/pull/12)** landed.",
      "[**Fast\n*fix***](https://example.com/a_(b)) and [the guide][docs].",
      "",
      "[docs]: https://example.com/guide",
    ].join("\n");
    expect(speakableText(md)).toBe("Fix audio landed. Fast fix and the guide.");
  });

  it("uses image descriptions, including linked images, and skips hidden destinations", () => {
    expect(speakableText("[![A **small** cat](cat.png)](https://example.org) and ![a dog][dog]\n\n[dog]: dog.png")).toBe("A small cat and a dog.");
  });

  it("reads pull numbers in prose, labels and bare URLs without guessing titles", () => {
    const url = "https://github.com/org/repo/pull/42";
    expect(speakableText(`PR #42, PR 43 and pull request #44. [PR #45 — Fix audio](${url}).`))
      .toBe("pull request 42, pull request 43 and pull request 44. pull request 45 — Fix audio.");
    expect(speakableText(`See ${url}/files?view=1#diff and <${url}>.`)).toBe("See pull request 42 and pull request 42.");
    expect(speakableText(`[#42](${url}) and PR [#42](${url}).`)).toBe("pull request 42 and pull request 42.");
    expect(speakableText(`[**#42**](${url}) and github.com/org/repo/pull/43.`)).toBe("pull request 42 and pull request 43.");
    expect(speakableText("Issue #42 on https://github.com/org/repo/issues/42.")).toBe("Issue #42 on a link to github.com.");
  });

  it("uses local reference definitions for PR numbers without relabeling issues", () => {
    const md = "[#42][pr] and [#43][issue].\n\n[pr]: https://github.com/org/repo/pull/42\n[issue]: https://github.com/org/repo/issues/43";
    expect(speakableText(md)).toBe("pull request 42 and #43.");
  });

  it("keeps URL punctuation and omits credentials and redundant PR prefixes", () => {
    expect(speakableText("PR https://github.com/org/repo/pull/42 and github.com/org/repo/pull/43/files. Next."))
      .toBe("pull request 42 and pull request 43. Next.");
    expect(speakableText("See https://user:secret@example.com/path.")).toBe("See a link to example.com.");
  });

  it("reads HTML block content without comments, hidden text or scripts", () => {
    const html = "<details>\n<summary>Fix &amp; test</summary>\nDone<!-- note --><script>skip()</script><span hidden>secret</span>\n</details>";
    expect(speakableText(html)).toBe("Fix & test Done.");
    expect(speakableText("Done <span hidden>**secret** <span>more</span></span><script>skip()</script> today.")).toBe("Done today.");
    expect(speakableText('See <img alt="the chart"> and <b>results</b>.')).toBe("See the chart and results.");
  });

  it("preserves literal symbols, escaped punctuation, unfinished markup and inline code", () => {
    expect(speakableText("## C#\n\nC++ and 2 * 3 * 4, \\*literal\\*, **unfinished")).toBe("C#.\n\nC++ and 2 * 3 * 4, *literal*, **unfinished.");
    expect(speakableText("Compute `a/b/c + foo`.")).toBe("Compute a/b/c + foo.");
    expect(speakableText("Match `*.ts` and `src/**/*.js`. Use `Vec<T>`, `PR #12`, `a => b` and `**x**`."))
      .toBe("Match *.ts and src/**/*.js. Use Vec<T>, PR #12, a => b and **x**.");
  });

  it("recognizes GFM tables without outer pipes, tasks and wrapped list items", () => {
    expect(speakableText("a | b\n---|---\nx | y\n\n- [x] **Done\n  today**\n- [ ] Next")).toBe("A table with one row.\n\nDone today.\n\nNext.");
  });

  it("drops markup, and ends headings and list items as sentences", () => {
    const md = "## Summary\n\n- **Fixed** the `race`\n- Added *a* test\n1. ~~Old~~ step -> done\n> Quoted\n---\nsnake_case_name stays";
    expect(speakableText(md)).toBe("Summary.\n\nFixed the race.\n\nAdded a test.\n\nOld step to done.\n\nQuoted.\n\nsnake_case_name stays.");
  });

  it("joins a paragraph's lines into one", () => {
    expect(speakableText("The worktree is removed\nonly after the merge.\n\nNext.")).toBe("The worktree is removed only after the merge.\n\nNext.");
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
  it("starts fresh after each paragraph while grouping sentences within it", () => {
    expect(speechPieces(speakableText("First. Second.\n\nThird. Fourth.\n\nFifth."))).toEqual(["First.", "Second.", "Third. Fourth.", "Fifth."]);
  });

  it.each([120, 280, 400])("removes formatting before splitting across %i characters", (length) => {
    const words = "word ".repeat(length / 5);
    const pieces = speechPieces(speakableText(`**First. ${words}\n[more](https://example.org) text. ${words}end**`));
    expect(pieces.join(" ")).toBe(`First. ${words}more text. ${words}end.`);
    expect(pieces.every((piece) => piece.length <= 400)).toBe(true);
  });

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
