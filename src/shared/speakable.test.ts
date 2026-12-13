import { describe, expect, it } from "vitest";
import { shortenPaths, speakableText, speechPieces } from "./speakable";

describe("speakableText", () => {
  it("summarizes code blocks and reads the table between them", () => {
    const md = ["Here's the fix:", "", "```ts", "const a = 1;", "const b = 2;", "```", "", "| a | b |", "|---|---|", "| 1 | 2 |", "| 3 | 4 |", "", "```", "x", "```"].join("\n");
    expect(speakableText(md)).toBe("Here's the fix:\n\nA code block, 2 lines.\n\na 1, b 2.\n\na 3, b 4.\n\nA line of code.");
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
    expect(speakableText("a | b\n---|---\nx | y\n\n- [x] **Done\n  today**\n- [ ] Next")).toBe("a x, b y.\n\nDone today.\n\nNext.");
  });

  it("reads a three-row merge update by subject with spoken links and status", () => {
    const md = [
      "| **Area** | PR | Status | Checks |",
      "| --- | --- | --- | --- |",
      "| **Speech** | [#167][speech] | Merged | Passed |",
      "| [Timeline](https://github.com/org/repo/pull/166) | #166 | *In review* | Running |",
      "| Voice shortcut | https://github.com/org/repo/pull/168 | Blocked | `typecheck` failed |",
      "",
      "[speech]: https://github.com/org/repo/pull/167",
    ].join("\n");
    const rows = [
      "Speech, pull request 167, Merged, Checks Passed.",
      "Timeline, pull request 166, In review, Checks Running.",
      "Voice shortcut, pull request 168, Blocked, Checks typecheck failed.",
    ];
    expect(speakableText(md)).toBe(rows.join("\n\n"));
    expect(speechPieces(speakableText(md))).toEqual(rows);
  });

  it("keeps comparison headers aligned across empty, short and extra cells", () => {
    const md = [
      "| Metric | Before | After |",
      "|---|---|---|",
      "| Latency | 3 s | 1 s |",
      "| Errors | | 0 |",
      "| | 2 | 4 | unexpected |",
      "| Warnings | 1 |",
      "| | | |",
    ].join("\n");
    expect(speakableText(md)).toBe([
      "Latency, Before 3 s, After 1 s.",
      "Errors, After 0.",
      "Row 3, Before 2, After 4, column 4 unexpected.",
      "Warnings, Before 1.",
    ].join("\n\n"));
    expect(speakableText("Task | Status\n---|---")).toBe("No entries for Task, Status.");
  });

  it("keeps paths distinct when table subjects or comparisons share a filename", () => {
    const md = "File | Status\n---|---\n`src/main/index.ts` | Failed\nsrc/renderer/index.ts | Passed";
    expect(speakableText(md)).toBe("src/main/index.ts, Failed.\n\nsrc/renderer/index.ts, Passed.");
    expect(speakableText("Before | After\n---|---\nsrc/main/util.ts | src/shared/util.ts"))
      .toBe("Before src/main/util.ts, After src/shared/util.ts.");
  });

  it("speaks standalone symbols, empty tables and punctuated cells", () => {
    expect(speakableText("| | |\n|-|-|")).toBe("Empty table.");
    expect(speakableText("Task | PR | Checks\n---|---|---\nVoice | — | ✅\nFix it! | 42 | ❌"))
      .toBe("Voice, pull request not specified, Checks check mark.\n\nFix it! pull request 42, Checks cross mark.");
  });

  it("keeps every large-table row independently skippable, including long cells and late failures", () => {
    const rows = Array.from({ length: 60 }, (_, i) => `Job ${i} | Passed`);
    rows[30] = `Job 30 | ${"still waiting ".repeat(70)}on tests`;
    rows[59] = "Job 59 | Blocked by a merge conflict";
    const text = speakableText(["Task | Status", "---|---", ...rows].join("\n"));
    const starts = [0];
    const pieces = speechPieces(text, (index) => starts.push(index));
    expect(starts).toHaveLength(60);
    expect(pieces.every((piece) => piece.length <= 400)).toBe(true);
    for (const [i, start] of starts.entries()) {
      expect(pieces.slice(start, starts[i + 1]).join(" ")).toBe(rows[i].replace(" |", ",") + ".");
    }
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
