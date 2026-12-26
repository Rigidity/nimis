import { expect, it } from "vitest";
import type { DashboardItem } from "@shared/dashboard";
import { notesByPr } from "@shared/dashboard";
import { outcomes, suggestions } from "./notes";

const item = (id: string, body: object, extra: Partial<DashboardItem> = {}) => ({ id, body, state: "open", pr: null, createdAt: 0, ...extra }) as unknown as DashboardItem;
const ready = (extra: object = {}) => ({ kind: "ready", changed: "It", tested: "All", lookClosely: null, notReady: null, ...extra });

it("finds each PR's note whatever its case", () => {
  const notes = notesByPr([
    item("a", ready(), { pr: "Acme/App#1" }), item("s", { kind: "suggestion" }, { pr: "acme/app#3" }),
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
  expect(outcomes([item("old", result), item("note", ready()), item("new", result), item("gone", result, { state: "closed" })]).map((i) => i.id)).toEqual(["old", "new"]);
});

it("lists suggestions newest first", () => {
  const idea = { kind: "suggestion", title: "x" };
  expect(suggestions([item("old", idea, { createdAt: 1 }), item("note", ready()), item("new", idea, { createdAt: 2 })]).map((i) => i.id)).toEqual(["new", "old"]);
});
