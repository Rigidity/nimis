import { expect, it } from "vitest";
import type { DashboardItem } from "@shared/dashboard";
import { noteLine, notesByPr, outcomes, type ReadyNote, suggestions } from "./notes";

const item = (id: string, body: object, extra: Partial<DashboardItem> = {}) => ({ id, body, state: "open", held: null, pr: null, createdAt: 0, ...extra }) as unknown as DashboardItem;
const ready = (extra: object = {}) => ({ kind: "ready", changed: "It", tested: "All", lookClosely: null, notReady: null, ...extra });

it("finds each PR's note whatever its case, leaving out held ones", () => {
  const notes = notesByPr([
    item("a", ready(), { pr: "Acme/App#1" }), item("held", ready(), { pr: "acme/app#2", held: { at: 1, note: null } }), item("s", { kind: "suggestion" }, { pr: "acme/app#3" }),
  ]);
  expect([...notes].map(([key, { id }]) => [key, id])).toEqual([["acme/app#1", "a"]]);
});

it("takes a PR's newest note, and none that was put away", () => {
  const pr = "acme/app#1";
  const both = notesByPr([item("old", ready(), { pr }), item("new", ready({ notReady: "a test is missing" }), { pr })]);
  expect(both.get(pr)?.id).toBe("new");
  expect(notesByPr([item("gone", ready(), { pr, state: "closed" })]).size).toBe(0);
});

it("lists results the longest waiting first", () => {
  const result = { kind: "outcome", title: "x", text: "y" };
  expect(outcomes([item("old", result), item("note", ready()), item("new", result), item("held", result, { held: { at: 1, note: null } })]).map((i) => i.id)).toEqual(["old", "new"]);
});

it("lists suggestions newest first", () => {
  const idea = { kind: "suggestion", title: "x" };
  expect(suggestions([item("old", idea, { createdAt: 1 }), item("note", ready()), item("new", idea, { createdAt: 2 })]).map((i) => i.id)).toEqual(["new", "old"]);
});

it("puts on the row only what the user has to know before opening it", () => {
  const line = (extra: object) => noteLine(item("a", ready(extra)) as ReadyNote);
  expect(line({})).toBe("");
  expect(line({ lookClosely: "rounding on refunds" })).toBe("Look closely: rounding on refunds");
});
