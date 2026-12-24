import { beforeEach, expect, it, vi } from "vitest";
import * as preset from "@shared/assistantPreset";
import { comparedVersion, keptMine, takePreset } from "./CodingPresetUpdate";
import { DraftStore } from "./drafts";
import { keepRequest, keptRequest } from "./requestedSession";

const CURRENT = preset.ASSISTANT_INSTRUCTIONS;
const VERSION = preset.CODING_PRESET_VERSION;
vi.mock("@shared/assistantPreset", async (original) => ({ ...(await original<typeof preset>()) }));
beforeEach(() => void Object.assign(preset, { ASSISTANT_INSTRUCTIONS: CURRENT, CODING_PRESET_VERSION: VERSION }));
const update = () => void Object.assign(preset, { ASSISTANT_INSTRUCTIONS: "A newer preset.", CODING_PRESET_VERSION: VERSION + 1 });

const before = { instructions: "Old.", model: "claude-opus-5-6" };
const request = { edit: { draft: "New.", replaced: { draft: "Mine." } }, model: "claude-haiku-5-5", before };

function stores() {
  const items = new Map<string, string>();
  const storage = {
    getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key), key: (i: number) => [...items.keys()][i] ?? null, get length() { return items.size; },
  };
  return { items, open: () => new DraftStore(() => storage) };
}

it("offers the changes a new session was asked for again after a restart, while nothing was saved since", () => {
  const { open } = stores();
  expect(keepRequest("a", request, open())).toBe(true);
  expect(keptRequest("a", before, open())).toEqual({ edit: request.edit, model: request.model });
  expect(keptRequest("other", before, open())).toBeUndefined();
});

it("drops only what was saved since, for good", () => {
  const { items, open } = stores();
  keepRequest("a", request, open());
  const model = { ...before, model: "claude-sonnet-5-6" };
  expect(keptRequest("a", model, open())).toEqual({ edit: request.edit, model: undefined });
  expect(keptRequest("a", before, open())?.model).toBeUndefined();
  expect(keptRequest("a", { ...model, instructions: "New." }, open())).toBeUndefined();
  expect(items.size).toBe(0);
});

it("keeps blank instructions, and nothing for a new session without changes", () => {
  const { items, open } = stores();
  keepRequest("a", { edit: { draft: "" }, before }, open());
  expect(keptRequest("a", before, open())?.edit.draft).toBe("");
  expect(keepRequest("a", { edit: {}, model: before.model, before }, open())).toBe(false);
  expect(items.size).toBe(0);
});

it("follows a new Coding preset that came with the restart", () => {
  const { open } = stores();
  keepRequest("a", { edit: { draft: CURRENT + "\n\nMine." }, before: { ...before, instructions: CURRENT } }, open());
  update();
  expect(keptRequest("a", { ...before, instructions: "A newer preset." }, open())?.edit).toEqual({ draft: "A newer preset.\n\nMine." });
});

it("still offers a new Coding preset for an edit inside the one before", () => {
  const { open } = stores();
  const now = { ...before, instructions: "A newer preset." };
  // Text added to the last line counts as an edit of the preset, as it does for a saved copy.
  for (const draft of [CURRENT.replace("Nimis", "It"), CURRENT + " Mine."]) {
    Object.assign(preset, { ASSISTANT_INSTRUCTIONS: CURRENT, CODING_PRESET_VERSION: VERSION });
    keepRequest("a", { edit: { draft }, before: { ...before, instructions: CURRENT } }, open());
    update();
    const { edit } = keptRequest("a", now, open())!;
    expect(edit).toEqual({ draft, version: VERSION });
    expect(comparedVersion(false, edit)).toBe(VERSION);
    // However often it's offered, until the user takes the new one or keeps theirs.
    expect(keptRequest("a", now, open())!.edit).toEqual(edit);
    expect(comparedVersion(false, takePreset(edit, "A newer preset."))).toBe(VERSION + 1);
    expect(comparedVersion(false, keptMine(edit))).toBe(VERSION + 1);
  }
});

it("doesn't tie later edits to the preset a new model was asked for with", () => {
  const { open } = stores();
  keepRequest("a", { edit: {}, model: "claude-haiku-5-5", before }, open());
  update();
  expect(keptRequest("a", before, open())).toEqual({ edit: {}, model: "claude-haiku-5-5" });
});

it("goes with the assistant's thread, also when that's deleted or reset from another device", () => {
  const { items, open } = stores();
  keepRequest("a", request, open());
  open().prune(new Set(["a"]), new Set());
  expect(items.size).toBe(1);
  open().prune(new Set(["b"]), new Set());
  expect(items.size).toBe(0);
});
