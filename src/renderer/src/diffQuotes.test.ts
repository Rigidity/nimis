import { describe, it, expect } from "vitest";
import { diffQuotes, quoteBlock, readQuotes, reviewComments, saveQuotes, withoutQuotes } from "./diffQuotes";

describe("quoting rendered diff rows", () => {
  it("splits a drag across replacements and gaps without quoting hidden lines", () => {
    expect(
      diffQuotes(
        [
          { line: 3, removed: false, text: "context" },
          { line: 4, removed: true, text: "old" },
          { line: 4, removed: false, text: "  new" },
          { line: 5, removed: false, text: "more" },
          { line: 16, removed: false, text: "last" },
        ],
        "new.ts",
        "old.ts",
      ).map(quoteBlock),
    ).toEqual([
      "new.ts:3-3\n```\ncontext\n```",
      "old.ts:4-4 (removed)\n```\nold\n```",
      "new.ts:4-5\n```\n  new\nmore\n```",
      "new.ts:16-16\n```\nlast\n```",
    ]);
  });
  it("quotes split context once whether the drag reaches one or both copies", () => {
    const row = { line: 4, removed: false, text: "context" };
    expect(diffQuotes([row, row], "file")).toEqual(diffQuotes([row], "file"));
  });
  it("preserves blank lines and fences", () => {
    expect(
      diffQuotes(
        [
          { line: 1, removed: false, text: "" },
          { line: 2, removed: false, text: "  ```" },
        ],
        "a.md",
      ).map(quoteBlock),
    ).toEqual(["a.md:1-2\n````\n\n  ```\n````"]);
  });
});

it("quotes code as plain text", () => {
  expect(quoteBlock({ path: "a @b.ts", start: 1, removed: false, lines: ["@Injectable()", "x@y"] })).toBe("a @ b.ts:1-2\n```\n@ Injectable()\nx@y\n```");
});

it("keeps each review comment distinct from the file names and quoted code", () => {
  const quote = { path: "$file", start: 1, removed: false, lines: ["echo $HOME $5"] };
  const { text, plainNames } = reviewComments([
    { source: "turn", quotes: [quote], body: "See $one" },
    { source: "", quotes: [quote], body: "Use $two" },
  ]);
  expect(text).toBe("Review comments\n\nturn\n" + quoteBlock(quote) + "\nSee $one\n\n" + quoteBlock(quote) + "\nUse $two");
  expect(plainNames).toEqual(Array.from(text.matchAll(/\$(file|HOME|5)/g), m => m.index));
});

describe("quotes kept with a draft", () => {
  const quote = (start: number) => ({ path: "src/a.ts", start, removed: false, lines: ["one", "two"] });
  it("reads back what it saved, and nothing from an empty or unreadable draft", () => {
    expect(readQuotes(saveQuotes([quote(1), quote(5)]))).toEqual([quote(1), quote(5)]);
    expect(saveQuotes([])).toBe("");
    for (const saved of ["", "{", "{}", '["text"]', "null"]) expect(readQuotes(saved)).toEqual([]);
  });
  it("removes what was sent and keeps what was added meanwhile, one of two alike at a time", () => {
    expect(withoutQuotes([quote(1), quote(5)], [quote(1)])).toEqual([quote(5)]);
    expect(withoutQuotes([quote(1), quote(1)], [quote(1)])).toEqual([quote(1)]);
  });
});
