import { describe, expect, it } from "vitest";
import { parseReply } from "./speakable";
import { replyChoice, clipHeadline, HEADLINE_CHARS, HEADLINE_INPUT_CHARS, headlineInput, readHeadline, replyHeadline } from "./headline";

describe("replyHeadline", () => {
  it("takes the first sentence that says something", () => {
    expect(replyHeadline("PR #244 is merged. Nothing else is waiting on you.")).toBe("PR #244 is merged.");
  });

  it("skips filler openers, generic headings and lead-ins", () => {
    expect(replyHeadline("Done.\n\nThe tests pass and the PR is open.")).toBe("The tests pass and the PR is open.");
    expect(replyHeadline("## Summary\n\nTwo threads finished; one needs your review.")).toBe("Two threads finished; one needs your review.");
    expect(replyHeadline("Here's what I found:\n\n- The cache is stale\n- It never refreshes")).toBe("The cache is stale");
    expect(replyHeadline("All set! Three PRs are green.")).toBe("Three PRs are green.");
  });

  it("uses the reply's visible wording, without markdown, code blocks or tables", () => {
    const md = "```ts\nconst x = 1;\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nFixed **the [login loop](https://example.com)** in `auth.ts`.";
    expect(replyHeadline(md)).toBe("Fixed the login loop in auth.ts.");
  });

  it("falls back to the first sentence when all of it is filler, and to nothing with no prose", () => {
    expect(replyHeadline("Done.")).toBe("Done.");
    expect(replyHeadline("```\ncode\n```")).toBe("");
    expect(replyHeadline("")).toBe("");
  });

  it("skips headings, which label rather than answer, unless there's nothing else", () => {
    expect(replyHeadline("## Plan\nI looked through the repository. More.")).toBe("I looked through the repository.");
    expect(replyHeadline("# Release notes\n\n```\nlog\n```")).toBe("Release notes");
  });

  it("doesn't end a sentence at an abbreviation or before a lowercase word", () => {
    expect(replyHeadline("Fixed it (see the diff vs. main) and pushed. Done.")).toBe("Fixed it (see the diff vs. main) and pushed.");
    expect(replyHeadline("Updated the docs, tests, etc. and pushed the fix. Next.")).toBe("Updated the docs, tests, etc. and pushed the fix.");
    expect(replyHeadline("e.g. the cache. It works.")).toBe("e.g. the cache.");
  });

  it("keeps a question as the headline", () => {
    expect(replyHeadline("Should I merge PR #12 now, or wait for review?")).toBe("Should I merge PR #12 now, or wait for review?");
  });

  it("cuts a long sentence at a word", () => {
    const headline = replyHeadline(`${"word ".repeat(40)}end.`);
    expect(headline.length).toBeLessThanOrEqual(HEADLINE_CHARS);
    expect(headline).toMatch(/word…$/);
  });
});

describe("clipHeadline", () => {
  it("makes one line and ends a colon lead-in as a sentence", () => {
    expect(clipHeadline("  Two\nthings:  ")).toBe("Two things.");
  });
});

describe("the headline model's prompt and answer", () => {
  it("clips a long reply and says it goes on", () => {
    const input = headlineInput("x".repeat(HEADLINE_INPUT_CHARS + 50));
    expect(input).toContain("[The reply goes on.]");
    expect(input.length).toBeLessThan(HEADLINE_INPUT_CHARS + 100);
  });

  it("reads the first line, without quotes, markdown or a label", () => {
    expect(readHeadline('\n"PR #244 merged; nothing waiting"\nmore')).toBe("PR #244 merged; nothing waiting");
    expect(readHeadline("Headline: **Two PRs need review**")).toBe("Two PRs need review");
    expect(readHeadline("# Tests pass")).toBe("Tests pass");
  });

  it("gives none for an empty or wordless answer", () => {
    expect(readHeadline("")).toBeNull();
    expect(readHeadline("  \n ...")).toBeNull();
  });
});

describe("replyChoice", () => {
  const read = (md: string) => replyChoice(parseReply(md), md);
  const marker = "**Your choice:** CSV or JSON?";
  it("requires an explicit final paragraph, independent of punctuation", () => {
    expect(read("Done.\n\n" + marker + "\n")).toBe("CSV or JSON?");
    expect(read("**Your choice:** Pick `CSV` or **JSON**")).toBe("Pick CSV or JSON");
  });
  it.each([
    "Why? It's cached. Want more?", "# Which?", "Ready？", "Your choice: CSV?", "**Your choice:** ",
    "> " + marker, "- " + marker, "    " + marker, "`" + marker + "`", "Example: " + marker,
    "~~~\n" + marker + "\n~~~", "Example\n" + marker, marker + "\n\nAlready resolved.",
    marker + "\nMore", marker + "x".repeat(500),
  ])("ignores %s", md => expect(read(md)).toBeUndefined());
});
