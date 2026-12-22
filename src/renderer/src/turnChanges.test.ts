import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { turnOf, turnSource, type TurnChanges } from "@shared/types";
import { LAST_TURN, pickedTurn, TurnLink, turnOption, TurnOptions, turnScope } from "./turnChanges";

const now = new Date(2026, 11, 22, 12).getTime();
const turn: TurnChanges = { seq: 7, at: new Date(2026, 11, 22, 9, 48).getTime(), files: 2, added: 12, removed: 3, prompt: "Fix the parser", problem: null, since: null, reopened: false, skipped: 1 };
const link = (changes?: TurnChanges) => renderToStaticMarkup(createElement(TurnLink, { turn: changes, onOpen: () => {} }));

it("names a turn by when it ended, how many files it changed and what it was asked", () => {
  expect(turnOption(turn, now)).toMatch(/^9:48\sAM · 3 files · Fix the parser$/);
  expect(turnOption({ ...turn, files: 1, skipped: 0, prompt: null }, now + 86_400_000)).toMatch(/^Dec 22, 9:48\sAM · 1 file · Continued on its own$/);
});

it("says whose edits it can't tell apart, and when it counts from before the turn", () => {
  expect(turnScope(turn, true)).toContain("project folder while this turn ran. Nimis can’t tell the agent’s edits from yours or another thread’s.");
  expect(turnScope({ ...turn, since: "last-turn" }, false)).toContain("worktree since an earlier turn. This can include changes from earlier turns");
  expect(turnScope({ ...turn, since: "commit" }, true)).toContain("since the last commit before this turn. This includes uncommitted work");
  expect(turnScope({ ...turn, since: "resumed" }, true)).toContain("since this turn first started, including while Nimis was closed.");
  expect(turnScope({ ...turn, since: "rollback" }, true)).toBe("What rolling back changed in the project folder.");
  expect(turnOption({ ...turn, since: "rollback" }, turn.at)).toContain("· Rolled back");
  expect(turnScope({ ...turn, reopened: true }, true)).toContain("while this turn ran, up to when Nimis opened again.");
});

it("offers the turns worth looking at, and follows the last one", () => {
  const quiet = { ...turn, seq: 9, files: 0, skipped: 0 };
  const failed = { ...quiet, seq: 8, problem: "Too much." };
  const options = (picked: string, turns?: TurnChanges[]) => renderToStaticMarkup(createElement(TurnOptions, { turns, picked }));
  expect(options("", [quiet, failed, turn]).match(/value="[^"]*"/g)).toEqual([LAST_TURN, "turn:8", "turn:7"].map((v) => `value="${v}"`));
  expect(options("", [quiet, failed, turn])).toContain("not recorded · Fix the parser");
  expect(options("turn:9", [quiet])).toContain('value="turn:9"');
  expect(options("", [])).toContain("none recorded");
  expect(pickedTurn(LAST_TURN, [quiet, turn])).toBe(quiet);
  expect(pickedTurn("turn:7", [quiet, turn])).toBe(turn);
  for (const other of ["", "turn:1", "acme/app#7"]) expect(pickedTurn(other, [quiet, turn])).toBeUndefined();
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
