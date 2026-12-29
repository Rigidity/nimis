import { describe, expect, it } from "vitest";
import { timelineRows, type Item } from "./timelineItems";
import { FIRST_ROWS, firstShownRow, rowOfMessage, searchWindowStart } from "./timelineWindow";

it("keeps a folded match mounted when the preceding page loads", () => {
  const items: Item[] = [
    { kind: "user", key: "1", text: "Question" },
    { kind: "reasoning", key: "2.0", text: "Thinking" },
    { kind: "assistant-text", key: "2.1", text: "Progress", phase: "commentary" },
    { kind: "assistant-text", key: "3.0", text: "Answer", phase: "final_answer" },
  ];
  const group = (from: number) => timelineRows(items, from, null, "hide", new Set()).find(row => row.kind === "activity");
  const from = searchWindowStart(items, 2);
  expect(from).toBe(1);
  expect(group(from)?.key).toBe("2.0");
  expect(group(0)).toEqual(group(from));
  expect(searchWindowStart(items, 0)).toBe(0);
  expect(searchWindowStart(items, -1)).toBe(-1);
});

describe("firstShownRow", () => {
  it("mounts every row of a short thread", () => {
    expect(firstShownRow(0, undefined)).toBe(0);
    expect(firstShownRow(FIRST_ROWS, "bottom")).toBe(0);
  });

  it("mounts only the latest rows of a long thread opened at the bottom", () => {
    expect(firstShownRow(500, undefined)).toBe(500 - FIRST_ROWS);
    expect(firstShownRow(500, "bottom")).toBe(500 - FIRST_ROWS);
  });

  it("brings back the rows a thread had when it was left scrolled up", () => {
    expect(firstShownRow(500, { from: 120 })).toBe(120);
  });

  it("stays inside the rows there are", () => {
    expect(firstShownRow(10, { from: 120 })).toBe(9);
  });
});

describe("rowOfMessage", () => {
  const items = [{ key: "3" }, { key: "12.0" }, { key: "12.1" }, { key: "120" }];

  it("finds the first row of a message", () => {
    expect(rowOfMessage(items, 3)).toBe(0);
    expect(rowOfMessage(items, 12)).toBe(1);
    expect(rowOfMessage(items, 120)).toBe(3);
  });

  it("is -1 for a message that isn't there", () => {
    expect(rowOfMessage(items, 7)).toBe(-1);
  });
});
