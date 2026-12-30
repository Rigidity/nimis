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
  const create = (instructions: string, presetVersion: number | undefined = CODING_PRESET_VERSION) =>
    t.backend.createAssistant({ profile: { name: "Builder", instructions, presetVersion } });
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
  // Never replace an entry: assistants still have copies of it. Add each new one here too.
  expect(CODING_PRESETS).toEqual([
    { length: 4841, sha256: "966bf7df5d2a821c448deb3491def480597f2ca271feb03c827eb2f5d42fa7f4" },
    { length: 4879, sha256: "7da8b2504b5595446e9b13b16cc301f26e80c94f00a2bb9305357fd2bdb06dec" },
    { length: 4859, sha256: "bcf9bc8c5b99af6ab7888e498b57e17832ad53d1bde2691b0bc7f0f77ffaf66d" },
    { length: 5012, sha256: "dbb33a20236191cf9a51d60bd22676f126801b95f223d4f1aecc9ee90d9d0f3f" },
    { length: 5453, sha256: "b5158965ac5feafadd042c966f852aeca653ea5d0c9d7a8c0d7c213a95ccdc05" },
    { length: 5682, sha256: "059f39bb1a24b00e66e164dc01fe111a107fd6209141710f1b49d9b1e311f2af" },
    { length: 5763, sha256: "b8401379c1e6ddf5266dc0b3c9d84223037874b68af468fd2b03f6d52f324615" },
    { length: 6758, sha256: "7e8934784dcb787dd1b8ceb677ecdc1714930af24246718134c5f7245b7eaced" },
    { length: 6868, sha256: "a8f6b0747fbddfc2d3f18697686d0fc59f7053d06d6cddb3bea148a3aa5a9a70" },
    { length: 7001, sha256: "f5bb9972c2e65b3b64fbf7737148243f796999c9e0c10fd6a332e21fa74c5da8" },
    { length: 7075, sha256: "a470ea59276b6d205235eb751a9eb36db3e7040975d8a1574a4fbdabf4d582a4" },
    { length: 7333, sha256: "eb358485a375a06c43b31c68cb6571c2ff3e832c640bb7d678d62dc5fc0c0e40" },
    { length: 7397, sha256: "6eace1a612132b814ad539e7a56760697e51a1198430e8f7fb920c8926faac71" },
    { length: 7418, sha256: "f349f9e234501a135541b8616665c9301132b4fe7d989f97138cb1aed1105922" },
    { length: 7426, sha256: "b7780cb0462ad6293f29d85cd3f4e48cdfe480d0b09d5ca4caf37e0442d4b13f" },
    { length: 7481, sha256: "cc3a7c5e7234e039bf1f88a56a6238c44b54f0f70fb5169a4786b3cedd00d769" },
  ]);
  expect(CODING_PRESETS[0]).toEqual({ length: FIRST.length, sha256: hash(FIRST) });
});

it("follows the preset only when it's untouched and anything added starts on a new line", () => {
  for (const preset of [FIRST, ASSISTANT_INSTRUCTIONS]) {
    for (const added of ["", "\n", "\nPrefer small changes.", "\n\n## Mine\n- Ünïcode 🦊\n"]) {
      expect(followCodingPreset(preset + added, null)).toBe(ASSISTANT_INSTRUCTIONS + added);
      expect(followCodingPreset(preset + added, preset === FIRST ? 1 : CODING_PRESET_VERSION)).toBe(ASSISTANT_INSTRUCTIONS + added);
    }
    for (const text of [preset + " Unless I ask.", "Mine first.\n" + preset, preset.slice(0, -1), preset.replace("## Review", "## Reviews"), preset.replaceAll("\n", "\r\n")]) {
      expect(followCodingPreset(text, null)).toBeUndefined();
    }
  }
  for (const text of ["", "Summarize books."]) {
    expect(followCodingPreset(text, null)).toBeUndefined();
    expect(fromCodingPreset(text)).toBe(false);
  }
  // Text that matches an old preset but was written with a newer one is an edit of the newer one.
  expect(followCodingPreset(FIRST, CODING_PRESET_VERSION)).toBeUndefined();
  expect(followCodingPreset(ASSISTANT_INSTRUCTIONS, 1)).toBe(ASSISTANT_INSTRUCTIONS);
  expect(fromCodingPreset(EDITED)).toBe(true);
});

it("tells a trimmed copy from custom text that borrows a few lines", () => {
  const lines = ASSISTANT_INSTRUCTIONS.split("\n").filter(line => line.trim());
  const quarter = Math.ceil(lines.length / 4);
  expect(fromCodingPreset(["Mine.", ...lines.slice(0, quarter)].join("\n"))).toBe(true);
  expect(fromCodingPreset(["Mine.", ...lines.slice(0, quarter - 1)].join("\n"))).toBe(false);
});

it("keeps what follows the preset when an edited copy moves to the new one", () => {
  expect(adoptCodingPreset(EDITED)).toBe(ASSISTANT_INSTRUCTIONS + "\n\nPrefer small changes.");
  expect(adoptCodingPreset(adoptCodingPreset(EDITED))).toBe(adoptCodingPreset(EDITED));
  expect(adoptCodingPreset(FIRST.replace("Check queues", "Check all queues"))).toBe(ASSISTANT_INSTRUCTIONS);
  expect(adoptCodingPreset("Summarize books.")).toBe(ASSISTANT_INSTRUCTIONS);
  // Changing the preset's last line never costs the lines after it.
  for (const last of [" Unless I ask.", "\nPrefer small changes."]) {
    const lastLine = FIRST.slice(FIRST.lastIndexOf("\n") + 1);
    expect(adoptCodingPreset(FIRST.replace(lastLine, "Report once." + last) + "\n\n## Mine\nUse short answers."))
      .toBe(ASSISTANT_INSTRUCTIONS + "\nReport once." + last + "\n\n## Mine\nUse short answers.");
  }
});

it("gives a copy of an old preset the current one at its next session, and leaves the saved text alone", async () => {
  const t = await setUp();
  const old = FIRST + "\n\nPrefer small changes.";
  const { id, projectId: home } = await t.legacy(old);
  const current = ASSISTANT_INSTRUCTIONS + "\n\nPrefer small changes.";
  expect(t.backend.getAssistantInstructions(home)).toBe(current);
  expect(t.backend.getAssistantPresetUpdate(home)).toBeNull();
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
  const update = () => t.backend.getAssistantPresetUpdate(home);
  expect(t.backend.getAssistantInstructions(home)).toBe(EDITED);
  expect(update()).toBe("open");
  // Edits made without comparing it leave it open.
  await t.backend.startNewSession(id, undefined, EDITED + "\nUse short answers.");
  expect(t.backend.getAssistantInstructions(home)).toBe(EDITED + "\nUse short answers.");
  expect(update()).toBe("open");

  const events = t.events.length;
  expect(() => t.backend.keepAssistantInstructions(home, CODING_PRESET_VERSION - 1)).toThrow(/changed again/);
  expect(update()).toBe("open");
  t.backend.keepAssistantInstructions(home, CODING_PRESET_VERSION);
  expect(update()).toBeNull();
  expect(t.events.slice(events)).toContainEqual({ type: "assistant-settings-changed", threadId: id });
  expect(t.saved(home)).toBe(EDITED + "\nUse short answers.");

  // The next version of the preset asks again.
  t.store.compareCodingPreset(home, CODING_PRESET_VERSION - 1);
  expect(update()).toBe("open");
  await t.backend.startNewSession(id, undefined, adoptCodingPreset(EDITED), CODING_PRESET_VERSION);
  expect(update()).toBeNull();
  expect(t.backend.getAssistantInstructions(home)).toBe(ASSISTANT_INSTRUCTIONS + "\n\nPrefer small changes.");
  // Taking it and changing it in one go is done with it too.
  const tweaked = ASSISTANT_INSTRUCTIONS.replace("## Review", "## Reviews");
  await t.backend.startNewSession(id, undefined, tweaked, CODING_PRESET_VERSION);
  expect(t.backend.getAssistantInstructions(home)).toBe(tweaked);
  expect(update()).toBeNull();
  await t.backend.shutdown();
});

it("never puts back preset lines the user deleted, even when that leaves an older preset", async () => {
  const t = await setUp();
  const { id, projectId: home } = await t.create(ASSISTANT_INSTRUCTIONS);
  await t.backend.startNewSession(id, undefined, FIRST, CODING_PRESET_VERSION);
  expect(t.backend.getAssistantInstructions(home)).toBe(FIRST);
  expect(t.backend.getAssistantPresetUpdate(home)).toBeNull();
  // Nor when the version is left out, with no update waiting.
  const { id: other, projectId: otherHome } = await t.create(ASSISTANT_INSTRUCTIONS);
  await t.backend.startNewSession(other, undefined, FIRST);
  expect(t.backend.getAssistantInstructions(otherHome)).toBe(FIRST);
  // Nor by undoing the other edits of a copy, whether or not its version is known.
  for (const version of [null, 1]) {
    t.store.setSetting(`assistantInstructions:${home}`, EDITED);
    if (version) t.store.compareCodingPreset(home, version);
    await t.backend.startNewSession(id, undefined, FIRST);
    expect(t.backend.getAssistantInstructions(home)).toBe(FIRST);
    expect(t.backend.getAssistantPresetUpdate(home)).toBe("open");
  }
  await t.backend.startNewSession(id, undefined, FIRST, CODING_PRESET_VERSION);
  // Nor through a later edit that leaves the version out, or an update.
  t.store.compareCodingPreset(home, CODING_PRESET_VERSION - 1);
  expect(t.backend.getAssistantInstructions(home)).toBe(FIRST);
  expect(t.backend.getAssistantPresetUpdate(home)).toBe("open");
  await t.backend.startNewSession(id, undefined, FIRST + "\nMine.");
  expect(t.backend.getAssistantInstructions(home)).toBe(FIRST + "\nMine.");
  await t.backend.shutdown();
});

it("records the version when a session starts right away on a copy saved before versions were kept", async () => {
  const t = await setUp();
  for (const instructions of [FIRST, ASSISTANT_INSTRUCTIONS.replace("## Review", "## Reviews")]) {
    const { id, projectId: home } = await t.legacy(FIRST);
    await t.backend.startNewSession(id, undefined, instructions, CODING_PRESET_VERSION);
    expect(t.backend.getAssistantInstructions(home)).toBe(instructions);
    expect(t.backend.getAssistantPresetUpdate(home)).toBeNull();
  }
  await t.backend.shutdown();
});

it("shows the update for edits from a page opened before it, and follows a copy from one", async () => {
  const t = await setUp();
  for (const version of [1, undefined, 0, 1.5, CODING_PRESET_VERSION + 1]) {
    const { projectId: edited } = await t.backend.createAssistant({ profile: { name: "Edited", instructions: EDITED, presetVersion: version } });
    expect(t.backend.getAssistantInstructions(edited)).toBe(EDITED);
    expect(t.backend.getAssistantPresetUpdate(edited)).toBe("open");
    const { projectId: copy } = await t.backend.createAssistant({ profile: { name: "Copy", instructions: FIRST, presetVersion: version } });
    expect(t.backend.getAssistantInstructions(copy)).toBe(ASSISTANT_INSTRUCTIONS);
  }
  await t.backend.shutdown();
});

it("forgets the version when an older nimis saves other text", async () => {
  const t = await setUp();
  const { projectId: home } = await t.create("Summarize books.");
  t.store.setSetting(`assistantInstructions:${home}`, EDITED);
  expect(t.backend.getAssistantPresetUpdate(home)).toBe("open");
  t.store.setSetting(`assistantInstructions:${home}`, FIRST);
  expect(t.backend.getAssistantInstructions(home)).toBe(ASSISTANT_INSTRUCTIONS);
  t.store.setSetting(`assistantInstructions:${home}`, "Read books.");
  expect(t.backend.getAssistantInstructions(home)).toBe("Read books.");
  expect(t.backend.getAssistantPresetUpdate(home)).toBeNull();
  await t.backend.shutdown();
});

it("has no update for edits of the current preset, or for blank and custom instructions", async () => {
  const t = await setUp();
  const edited = ASSISTANT_INSTRUCTIONS.replace("## Review", "## Reviews");
  for (const instructions of [edited, "", "Summarize books."]) {
    const { projectId: home } = await t.create(instructions);
    expect(t.backend.getAssistantInstructions(home)).toBe(instructions);
    expect(t.backend.getAssistantPresetUpdate(home)).toBeNull();
  }
  for (const instructions of ["", "Summarize books."]) {
    const { id, projectId: home } = await t.legacy(instructions);
    expect(t.backend.getAssistantPresetUpdate(home)).toBeNull();
    // Text that stops being the preset stops hearing about it, even after an update was left open.
    t.store.setSetting(`assistantInstructions:${home}`, EDITED);
    expect(t.backend.getAssistantPresetUpdate(home)).toBe("open");
    await t.backend.startNewSession(id, undefined, instructions);
    expect(t.backend.getAssistantInstructions(home)).toBe(instructions);
    expect(t.backend.getAssistantPresetUpdate(home)).toBeNull();
  }
  // An assistant that never saved any follows the preset as before.
  const { projectId: home } = await t.create("");
  t.store.setSetting(`assistantInstructions:${home}`, null);
  expect(t.backend.getAssistantInstructions(home)).toBeNull();
  expect(t.backend.getAssistantPresetUpdate(home)).toBeNull();
  await t.backend.shutdown();
});

it("keeps every added line when a longer preset takes the text past the limit, and restores it", async () => {
  const t = await setUp();
  const added = "\n" + "x".repeat(MAX_INSTRUCTIONS - FIRST.length - 1);
  const { id, projectId: home } = await t.legacy(FIRST + added);
  const instructions = ASSISTANT_INSTRUCTIONS + added;
  expect(instructions.length).toBeGreaterThan(MAX_INSTRUCTIONS);
  expect(t.backend.getAssistantInstructions(home)).toBe(instructions);
  await t.backend.manageAssistant(id, "delete");
  await expect(t.backend.createAssistant({ profile: { name: "Builder", instructions: instructions + "x", assistantId: home } })).rejects.toThrow(/valid instructions/);
  await t.backend.createAssistant({ profile: { name: "Builder", instructions, assistantId: home, presetVersion: CODING_PRESET_VERSION } });
  expect(t.backend.getAssistantInstructions(home)).toBe(instructions);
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

it("keeps an edited copy and its waiting update when a deleted assistant is restored", async () => {
  const t = await setUp();
  const { id, projectId: home } = await t.legacy(EDITED);
  await t.backend.manageAssistant(id, "delete");
  await t.backend.createAssistant({ profile: { name: "Builder", instructions: EDITED, assistantId: home, presetVersion: CODING_PRESET_VERSION } });
  expect(t.saved(home)).toBe(EDITED);
  expect(t.backend.getAssistantPresetUpdate(home)).toBe("open");
  await t.backend.shutdown();
});

it("refuses to keep a copy that a session switch is about to replace", async () => {
  const t = await setUp();
  const { id, projectId: home } = await t.legacy(EDITED);
  t.backend.sendMessage(id, "hello");
  await waitFor(() => t.results(id).length === 1 && t.statusOf(id) === "idle", "first message");
  // The notes turn runs first, and the new instructions are saved after it.
  const events = t.events.length;
  await t.backend.startNewSession(id, undefined, adoptCodingPreset(EDITED), CODING_PRESET_VERSION);
  expect(t.saved(home)).toBe(EDITED);
  expect(() => t.backend.keepAssistantInstructions(home, CODING_PRESET_VERSION)).toThrow(/on its way/);
  // Any page learns that it's coming, even one opened now.
  expect(t.backend.getAssistantPresetUpdate(home)).toBe("saving");
  expect(t.events.slice(events)).toContainEqual({ type: "assistant-settings-changed", threadId: id });
  await waitFor(() => t.eventKinds(id).includes("new-session"), "new session");
  expect(t.saved(home)).toBe(adoptCodingPreset(EDITED));
  expect(t.backend.getAssistantPresetUpdate(home)).toBeNull();
  await t.backend.shutdown();
});

it("leaves the update open when a switch is called off, or keeps the instructions", async () => {
  const t = await setUp();
  for (const instructions of [adoptCodingPreset(EDITED), undefined]) {
    const { id, projectId: home } = await t.legacy(EDITED);
    t.backend.sendMessage(id, "hello");
    await waitFor(() => t.results(id).length === 1 && t.statusOf(id) === "idle", "first message");
    await t.backend.startNewSession(id, undefined, instructions, CODING_PRESET_VERSION);
    expect(t.backend.getAssistantPresetUpdate(home)).toBe(instructions === undefined ? "open" : "saving");
    const events = t.events.length;
    await t.backend.interruptThread(id);
    await waitFor(() => t.eventKinds(id).includes("error"), "switch called off");
    expect(t.backend.getAssistantPresetUpdate(home)).toBe("open");
    expect(t.events.slice(events)).toContainEqual({ type: "assistant-settings-changed", threadId: id });
    expect(t.saved(home)).toBe(EDITED);
  }
  await t.backend.shutdown();
});

it("has the update open again as soon as a switch saves another edit, before the old session stops", async () => {
  const t = await setUp();
  const { id, projectId: home } = await t.legacy(EDITED);
  t.backend.sendMessage(id, "hello");
  await waitFor(() => t.results(id).length === 1 && t.statusOf(id) === "idle", "first message");
  const seen: unknown[] = [];
  const push = t.events.push.bind(t.events);
  t.events.push = event => {
    if (event.type === "thread-event" && event.event.event.kind === "new-session") seen.push(t.backend.getAssistantPresetUpdate(home));
    return push(event);
  };
  await t.backend.startNewSession(id, undefined, EDITED + "\nMore.");
  expect(t.backend.getAssistantPresetUpdate(home)).toBe("saving");
  await waitFor(() => seen.length > 0, "new session");
  expect(seen).toEqual(["open"]);
  await t.backend.shutdown();
});

it("keeps following when the current preset is saved without a version, or kept with no update waiting", async () => {
  const t = await setUp();
  const { id, projectId: home } = await t.legacy(EDITED);
  t.store.compareCodingPreset(home, CODING_PRESET_VERSION - 1);
  await t.backend.startNewSession(id, undefined, ASSISTANT_INSTRUCTIONS + "\nMine.");
  expect(t.store.getValue(`assistantPreset:${home}`)).toMatchObject({ version: CODING_PRESET_VERSION });
  t.store.setSetting(`assistantInstructions:${home}`, FIRST);
  t.store.compareCodingPreset(home, 1);
  t.backend.keepAssistantInstructions(home, CODING_PRESET_VERSION);
  expect(t.backend.getAssistantInstructions(home)).toBe(ASSISTANT_INSTRUCTIONS);
  await t.backend.shutdown();
});

it("records the version when a running session updates its notes before the switch", async () => {
  const t = await setUp();
  const { id, projectId: home } = await t.legacy(EDITED);
  t.backend.sendMessage(id, "hello");
  await waitFor(() => t.results(id).length === 1 && t.statusOf(id) === "idle", "first message");
  // Deleting lines back to an older preset, with the new one compared, stays an edit.
  await t.backend.startNewSession(id, undefined, FIRST, CODING_PRESET_VERSION);
  await waitFor(() => t.eventKinds(id).includes("new-session"), "new session");
  expect(t.backend.getAssistantInstructions(home)).toBe(FIRST);
  expect(t.backend.getAssistantPresetUpdate(home)).toBeNull();
  await t.backend.shutdown();
});
