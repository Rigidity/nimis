import { expect, it } from "vitest";
import { DraftStore, newBeadDraftKey, openDraftKey, scheduleDraftKey, templateDraftKey } from "./drafts";
import { readForm, writeForm } from "./keptForm";

const saved = { name: "Release", prompt: "Check it.", time: "09:00", route: { delivery: "worker" } };

it("keeps only the fields the user changed, so the rest follow what the form came from", () => {
  const kept = writeForm(saved, { ...saved, prompt: "Check the notes.", route: { ...saved.route } });
  expect(JSON.parse(kept)).toEqual({ prompt: "Check the notes." });
  expect(readForm({ ...saved, time: "10:00" }, kept)).toEqual({ ...saved, prompt: "Check the notes.", time: "10:00" });
});

it("keeps a whole new form once something in it has changed", () => {
  const kept = writeForm(saved, { ...saved, name: "" }, true);
  expect(readForm({ ...saved, time: "10:00" }, kept)).toEqual({ ...saved, name: "" });
});

it("keeps nothing of a form as it was opened, or changed back", () => {
  expect(writeForm(saved, { ...saved })).toBe("");
  expect(writeForm(saved, { ...saved }, true)).toBe("");
  expect(readForm(saved, "")).toEqual(saved);
});

it("opens as new when what was kept can't be read", () => {
  for (const kept of ["{", "null", "[1]", '"text"']) expect(readForm(saved, kept)).toEqual(saved);
});

it("drops a removed project's new task and a deleted schedule's edits, and no others", () => {
  const s = new DraftStore(() => undefined);
  const beads = [newBeadDraftKey("p1"), openDraftKey(newBeadDraftKey("p1")), newBeadDraftKey("p2")];
  const others = [scheduleDraftKey("new"), scheduleDraftKey("new:Morning briefing"), scheduleDraftKey("s1"), scheduleDraftKey("s2"), templateDraftKey("role"), openDraftKey("schedules")];
  for (const key of [...beads, ...others]) s.set(key, "x");
  s.prune(new Set(), new Set(["p2"]));
  expect(beads.map((k) => s.get(k))).toEqual(["", "", "x"]);
  expect(others.map((k) => s.get(k))).toEqual(["x", "x", "x", "x", "x", "x"]);
  s.pruneSchedules(["s2"]);
  expect(others.map((k) => s.get(k))).toEqual(["x", "x", "", "x", "x", "x"]);
});
