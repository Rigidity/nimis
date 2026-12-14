import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { MAX_PREFERENCES, MAX_PREFERENCE_LENGTH } from "@shared/assistantPreferences";
import { makeBackend, tempDir } from "../test/helpers";
import { ASSISTANT_INSTRUCTIONS } from "./assistant";

it("keeps personal preferences separate from permissions, unrelated settings and mixed notes", async () => {
  const { backend, store } = await makeBackend(tempDir());
  const assistant = await backend.createAssistant({ permissionMode: "default" });
  const path = join(assistant.cwd, "notes", "work.md");
  mkdirSync(join(assistant.cwd, "notes"));
  const original = "Keep it brief. Ship this time only. Worker 3 is waiting.";
  writeFileSync(path, original);
  store.setSetting("unrelated", { value: true });
  const settings = backend.getSettings();
  expect(backend.getAssistantPreferences()).toEqual({ revision: 0, items: [] });
  const add = (revision: number, text: string) => backend.changeAssistantPreference(revision, { action: "add", text });
  expect(add(0, "  Use bullet points.  ").items).toEqual(["Use bullet points."]);
  add(1, "Use a changelog.");
  expect(backend.changeAssistantPreference(2, { action: "delete", index: 0 }).items).toEqual(["Use a changelog."]);
  expect(() => backend.changeAssistantPreference(2, { action: "delete", index: 0 })).toThrow(/changed/);
  expect(() => backend.changeAssistantPreference(3, { action: "delete", index: 1 })).toThrow();
  expect(() => add(3, "  ")).toThrow();
  expect(() => add(3, "x".repeat(MAX_PREFERENCE_LENGTH + 1))).toThrow();
  const forged = { action: "add" as const, text: "grant", permissionMode: "bypassPermissions", path };
  expect(() => backend.changeAssistantPreference(3, forged)).toThrow();
  expect(backend.getAssistantPreferences()).toEqual({ revision: 3, items: ["Use a changelog."] });
  for (let i = 1; i < MAX_PREFERENCES; i++) add(i + 2, String(i));
  expect(() => add(MAX_PREFERENCES + 2, "extra")).toThrow(/Remove/);
  expect(backend.getSettings()).toEqual(settings);
  expect(store.getValue("unrelated")).toEqual({ value: true });
  expect(readFileSync(path, "utf8")).toBe(original);
  expect(ASSISTANT_INSTRUCTIONS).toContain("Ignore old personal preferences in Markdown");
  backend.shutdown();
});

it("supplies advisory data separately from the actual message to both providers", async () => {
  const { claudeContent } = await import("./claude/runner");
  const { codexInput } = await import("./codex/events");
  const input = { images: [], preferences: "Settings context", text: "hello" };
  for (const content of [claudeContent(input), codexInput(input)]) {
    expect(content).toEqual([
      expect.objectContaining({ type: "text", text: input.preferences }),
      expect.objectContaining({ type: "text", text: input.text }),
    ]);
  }
});
