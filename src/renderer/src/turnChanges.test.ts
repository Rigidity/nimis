import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { turnOf, turnSource, type TurnChanges } from "@shared/types";
import { TurnLink, turnOption, turnScope } from "./turnChanges";

const now = new Date(2026, 11, 22, 12).getTime();
const turn: TurnChanges = { seq: 7, at: new Date(2026, 11, 22, 9, 48).getTime(), files: 2, added: 12, removed: 3, prompt: "Fix the parser", problem: null, since: null, skipped: 1 };
const link = (changes?: TurnChanges) => renderToStaticMarkup(createElement(TurnLink, { turn: changes, onOpen: () => {} }));

it("names a turn by when it ended, how many files it changed and what it was asked", () => {
  expect(turnOption(turn, now)).toMatch(/^9:48\sAM · 3 files · Fix the parser$/);
  expect(turnOption({ ...turn, files: 1, skipped: 0, prompt: null }, now + 86_400_000)).toMatch(/^Dec 22, 9:48\sAM · 1 file · Continued on its own$/);
});

it("says whose edits it can't tell apart, and when it counts from before the turn", () => {
  expect(turnScope(turn, true)).toContain("project folder while this turn ran. Nimis can’t tell the agent’s edits from yours or another thread’s.");
  expect(turnScope({ since: "last-turn" }, false)).toMatch(/worktree since the turn before ended/);
  expect(turnScope({ since: "commit" }, true)).toMatch(/since the commit this turn started from/);
});

it("links only to turns that changed something", () => {
  expect(link(turn)).toContain("3 files");
  expect(link(turn)).toContain("+12");
  expect(link({ ...turn, files: 0 })).toContain("1 file");
  expect(link({ ...turn, files: 0, skipped: 0 })).toBe("");
  expect(link(undefined)).toBe("");
});

it("tells a turn's review source from the others", () => {
  expect(turnOf(turnSource(12))).toBe(12);
  for (const other of ["", "committed", "acme/turn:1#2", "turn:0", "turn:1x", "a".repeat(40)]) expect(turnOf(other)).toBeNull();
});
