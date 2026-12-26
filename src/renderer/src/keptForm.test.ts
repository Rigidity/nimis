import { expect, it, vi } from "vitest";
import { DraftStore, newThreadDraftKey, openDraftKey, scheduleDraftKey, templateDraftKey } from "./drafts";
import { isSaving, readForm, saveForm, writeForm } from "./keptForm";

const saved = { name: "Release", prompt: "Check it.", time: "09:00", route: { delivery: "worker" } };

it("keeps only the fields the user changed, so the rest follow what the form came from", () => {
  const kept = writeForm(saved, { ...saved, prompt: "Check the notes.", route: { ...saved.route } });
  expect(JSON.parse(kept).fields).toEqual({ prompt: "Check the notes." });
  expect(readForm({ ...saved, time: "10:00" }, kept)).toEqual({ ...saved, prompt: "Check the notes.", time: "10:00" });
});

it("leaves a group of settings alone when it was changed elsewhere since", () => {
  const kept = writeForm(saved, { ...saved, prompt: "Check the notes.", route: { delivery: "thread" } });
  expect(readForm({ ...saved, time: "10:00" }, kept)).toEqual({ ...saved, prompt: "Check the notes.", time: "10:00", route: { delivery: "thread" } });
  const now = { ...saved, route: { delivery: "assistant" } };
  expect(readForm(now, kept)).toEqual({ ...now, prompt: "Check the notes." });
});

it("keeps fields that make one choice together, so a time offered then doesn't move", () => {
  const cron = { name: "Release", repeat: "daily", onceAt: "16:20", time: "09:00" };
  const together = ["repeat", "onceAt", "time"] as const;
  const kept = writeForm(cron, { ...cron, repeat: "once" }, together);
  expect(readForm({ ...cron, onceAt: "18:20", name: "Notes" }, kept)).toEqual({ ...cron, repeat: "once", onceAt: "16:20", name: "Notes" });
  expect(JSON.parse(writeForm(cron, { ...cron, name: "Notes" }, together)).fields).toEqual({ name: "Notes" });
  expect(writeForm(cron, { ...cron }, together)).toBe("");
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
  for (const kept of ["{", "null", "[1]", '"text"', '{"fields":[1]}', '{"fields":null}']) expect(readForm(saved, kept)).toEqual(saved);
});

it("forgets a form once it's saved", async () => {
  const s = new DraftStore(() => undefined);
  s.save("form", { text: "typed" });
  const done = vi.fn();
  await saveForm("form", async () => "saved", done, s);
  expect(done).toHaveBeenCalledWith("saved");
  expect(s.get("form")).toBe("");
});

it("keeps a form that couldn't be saved, to try again", async () => {
  const s = new DraftStore(() => undefined);
  s.save("form", { text: "typed" });
  const done = vi.fn();
  await expect(saveForm("form", () => Promise.reject(new Error("busy")), done, s)).rejects.toThrow("busy");
  expect(done).not.toHaveBeenCalled();
  expect(s.get("form")).toBe("typed");
  expect(isSaving("form")).toBe(false);
});

it("saves a form left and opened again only once, and keeps what was typed meanwhile", async () => {
  const s = new DraftStore(() => undefined);
  s.save("form", { text: "typed" });
  let resolve = () => {};
  const promise = new Promise<void>((r) => { resolve = r; });
  const send = vi.fn(() => promise);
  const done = vi.fn();
  const first = saveForm("form", send, done, s);
  expect(isSaving("form")).toBe(true);
  await saveForm("form", send, done, s);
  expect(send).toHaveBeenCalledTimes(1);
  s.save("form", { text: "typed, and more" });
  resolve();
  await first;
  expect(done).not.toHaveBeenCalled();
  expect(s.get("form")).toBe("typed, and more");
  expect(isSaving("form")).toBe(false);
});

it("drops a removed project's new thread and a deleted schedule's edits, and no others", () => {
  const s = new DraftStore(() => undefined);
  const threads = [newThreadDraftKey("p1"), openDraftKey(newThreadDraftKey("p1")), newThreadDraftKey("p2")];
  const others = [scheduleDraftKey("new"), scheduleDraftKey("new:Morning briefing"), scheduleDraftKey("s1"), scheduleDraftKey("s2"), templateDraftKey("role"), openDraftKey("schedules")];
  for (const key of [...threads, ...others]) s.set(key, "x");
  s.prune(new Set(), new Set(["p2"]));
  expect(threads.map((k) => s.get(k))).toEqual(["", "", "x"]);
  expect(others.map((k) => s.get(k))).toEqual(["x", "x", "x", "x", "x", "x"]);
  s.pruneSchedules(["s2"]);
  expect(others.map((k) => s.get(k))).toEqual(["x", "x", "", "x", "x", "x"]);
});
