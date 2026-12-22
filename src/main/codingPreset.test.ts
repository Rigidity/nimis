import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { adoptCodingPreset, ASSISTANT_INSTRUCTIONS, CODING_PRESETS, CODING_PRESET_VERSION } from "@shared/assistantPreset";
import { MAX_INSTRUCTIONS } from "@shared/assistantPreferences";
import { makeBackend, makeProject, waitFor } from "../test/helpers";
import { followCodingPreset, fromCodingPreset } from "./codingPreset";
import { sessionPrompt } from "./runner";

/** The first preset that assistants saved copies of. */
const FIRST = readFileSync(join(import.meta.dirname, "../test/codingPreset1.txt"), "utf8");
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const EDITED = FIRST.replace("Check queues, snoozes and pauses.", "Check queues only.") + "\n\nPrefer small changes.";

async function setUp() {
  const t = await makeProject();
  const create = (instructions: string) => t.backend.createAssistant({ profile: { name: "Builder", instructions } });
  /** As an older nimis left it: the text alone, saved before versions were kept. */
  const legacy = async (instructions: string) => {
    const thread = await create("");
    t.store.setSetting(`assistantInstructions:${thread.projectId}`, instructions);
    return thread;
  };
  const saved = (home: string) => t.store.getValue(`assistantInstructions:${home}`);
  return { ...t, create, legacy, saved };
}

it("lists every preset, ending with the current one", () => {
  const current = { length: ASSISTANT_INSTRUCTIONS.length, sha256: hash(ASSISTANT_INSTRUCTIONS) };
  expect(CODING_PRESETS.at(-1), "The preset changed. Append its length and hash to CODING_PRESETS, keeping the ones there.").toEqual(current);
  expect(CODING_PRESETS.slice(0, 4).map(p => p.sha256.slice(0, 8))).toEqual(["966bf7df", "7da8b250", "bcf9bc8c", "dbb33a20"]);
  expect(CODING_PRESETS[0]).toEqual({ length: FIRST.length, sha256: hash(FIRST) });
  // Otherwise deleting the new last lines would look like a copy of the old preset, and undo itself.
  for (const { length, sha256 } of CODING_PRESETS.slice(0, -1)) {
    expect(ASSISTANT_INSTRUCTIONS[length] === "\n" && hash(ASSISTANT_INSTRUCTIONS.slice(0, length)) === sha256,
      "Add new lines before the preset's last line, not after it.").toBe(false);
  }
});

it("follows the preset only when it's untouched and anything added starts on a new line", () => {
  for (const preset of [FIRST, ASSISTANT_INSTRUCTIONS]) {
    for (const added of ["", "\n", "\nPrefer small changes.", "\n\n## Mine\n- Ünïcode 🦊\n"]) {
      expect(followCodingPreset(preset + added)).toBe(ASSISTANT_INSTRUCTIONS + added);
    }
    for (const text of [preset + " Unless I ask.", "Mine first.\n" + preset, preset.slice(0, -1), preset.replace("## Review", "## Reviews"), preset.replaceAll("\n", "\r\n")]) {
      expect(followCodingPreset(text)).toBeUndefined();
    }
  }
  for (const text of ["", "Summarize books."]) {
    expect(followCodingPreset(text)).toBeUndefined();
    expect(fromCodingPreset(text)).toBe(false);
  }
  expect(fromCodingPreset(EDITED)).toBe(true);
});

it("keeps what follows the preset when an edited copy moves to the new one", () => {
  expect(adoptCodingPreset(EDITED)).toBe(ASSISTANT_INSTRUCTIONS + "\n\nPrefer small changes.");
  expect(adoptCodingPreset(adoptCodingPreset(EDITED))).toBe(adoptCodingPreset(EDITED));
  expect(adoptCodingPreset(FIRST.replace("Check queues", "Check all queues"))).toBe(ASSISTANT_INSTRUCTIONS);
  expect(adoptCodingPreset("Summarize books.")).toBe(ASSISTANT_INSTRUCTIONS);
});

it("gives a copy of an old preset the current one at its next session, and leaves the saved text alone", async () => {
  const t = await setUp();
  const old = FIRST + "\n\nPrefer small changes.";
  const { id, projectId: home } = await t.legacy(old);
  const current = ASSISTANT_INSTRUCTIONS + "\n\nPrefer small changes.";
  expect(t.backend.getAssistantInstructions(home)).toBe(current);
  expect(t.backend.getAssistantPresetUpdated(home)).toBe(false);
  await t.backend.startNewSession(id);
  t.backend.sendMessage(id, "hello");
  await waitFor(() => t.results(id).length === 1, "first message");
  expect(sessionPrompt(t.runnerThreads.at(-1)!)).toContain(current);
  // An older nimis still finds the text it saved.
  expect(t.saved(home)).toBe(old);
  await t.backend.shutdown();
  const next = await makeBackend(t.dir);
  expect(next.backend.getAssistantInstructions(home)).toBe(current);
  await next.backend.shutdown();
});

it("never rewrites an edited copy, and offers the update until the user keeps theirs or takes it", async () => {
  const t = await setUp();
  const { id, projectId: home } = await t.legacy(EDITED);
  const updated = () => t.backend.getAssistantPresetUpdated(home);
  expect(t.backend.getAssistantInstructions(home)).toBe(EDITED);
  expect(updated()).toBe(true);
  // Other edits leave it open, even one that puts back a line both presets have.
  const restored = EDITED.replace("Check queues only.", "Check queues, snoozes and pauses.").replace("## Review", "## Reviews");
  await t.backend.startNewSession(id, undefined, restored);
  expect(t.backend.getAssistantInstructions(home)).toBe(restored);
  expect(updated()).toBe(true);
  await t.backend.startNewSession(id, undefined, EDITED + "\nUse short answers.");
  expect(t.backend.getAssistantInstructions(home)).toBe(EDITED + "\nUse short answers.");
  expect(updated()).toBe(true);

  const events = t.events.length;
  expect(() => t.backend.keepAssistantInstructions(home, CODING_PRESET_VERSION - 1)).toThrow(/changed again/);
  expect(updated()).toBe(true);
  t.backend.keepAssistantInstructions(home, CODING_PRESET_VERSION);
  expect(updated()).toBe(false);
  expect(t.events.slice(events)).toContainEqual({ type: "assistant-settings-changed", threadId: id });
  expect(t.saved(home)).toBe(EDITED + "\nUse short answers.");

  // The next version of the preset asks again.
  t.store.setSetting(`assistantPresetReviewed:${home}`, CODING_PRESET_VERSION - 1);
  expect(updated()).toBe(true);
  await t.backend.startNewSession(id, undefined, adoptCodingPreset(EDITED));
  expect(updated()).toBe(false);
  expect(t.backend.getAssistantInstructions(home)).toBe(ASSISTANT_INSTRUCTIONS + "\n\nPrefer small changes.");
  await t.backend.shutdown();
});

it("asks again after an older nimis saves an edited copy, and never about custom text it saves", async () => {
  const t = await setUp();
  const { projectId: home } = await t.create("Summarize books.");
  t.store.setSetting(`assistantInstructions:${home}`, EDITED);
  expect(t.backend.getAssistantPresetUpdated(home)).toBe(true);
  t.store.setSetting(`assistantPresetReviewed:${home}`, CODING_PRESET_VERSION - 1);
  t.store.setSetting(`assistantInstructions:${home}`, "Summarize books.");
  expect(t.backend.getAssistantPresetUpdated(home)).toBe(false);
  await t.backend.shutdown();
});

it("has no update for edits of the current preset, or for blank and custom instructions", async () => {
  const t = await setUp();
  const edited = ASSISTANT_INSTRUCTIONS.replace("## Review", "## Reviews");
  for (const instructions of [edited, "", "Summarize books."]) {
    const { projectId: home } = await t.create(instructions);
    expect(t.backend.getAssistantInstructions(home)).toBe(instructions);
    expect(t.backend.getAssistantPresetUpdated(home)).toBe(false);
  }
  for (const instructions of ["", "Summarize books."]) {
    const { id, projectId: home } = await t.legacy(instructions);
    expect(t.backend.getAssistantPresetUpdated(home)).toBe(false);
    // Text that stops being the preset stops hearing about it, even after an update was left open.
    t.store.setSetting(`assistantInstructions:${home}`, EDITED);
    expect(t.backend.getAssistantPresetUpdated(home)).toBe(true);
    await t.backend.startNewSession(id, undefined, instructions);
    expect(t.backend.getAssistantInstructions(home)).toBe(instructions);
    expect(t.backend.getAssistantPresetUpdated(home)).toBe(false);
  }
  // An assistant that never saved any follows the preset as before.
  const { projectId: home } = await t.create("");
  t.store.setSetting(`assistantInstructions:${home}`, null);
  expect(t.backend.getAssistantInstructions(home)).toBeNull();
  expect(t.backend.getAssistantPresetUpdated(home)).toBe(false);
  await t.backend.shutdown();
});

it("keeps every added line when a longer preset takes the text past the limit", async () => {
  const t = await setUp();
  const added = "\n" + "x".repeat(MAX_INSTRUCTIONS - FIRST.length - 1);
  const { projectId: home } = await t.legacy(FIRST + added);
  expect(t.backend.getAssistantInstructions(home)).toBe(ASSISTANT_INSTRUCTIONS + added);
  expect(t.saved(home)).toBe(FIRST + added);
  await t.backend.shutdown();
});

it("restores a deleted assistant with the current preset and the user's lines", async () => {
  const t = await setUp();
  const { id, projectId: home } = await t.legacy(FIRST + "\nPrefer small changes.");
  await t.backend.manageAssistant(id, "delete");
  const instructions = t.backend.getAssistantInstructions(home)!;
  expect(instructions).toBe(ASSISTANT_INSTRUCTIONS + "\nPrefer small changes.");
  await t.backend.createAssistant({ profile: { name: "Builder", instructions, assistantId: home } });
  expect(t.backend.getAssistantInstructions(home)).toBe(instructions);
  await t.backend.shutdown();
});
