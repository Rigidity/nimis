import { describe, expect, it } from "vitest";
import type { Settings, Thread } from "@shared/types";
import { findSettings, SETTINGS_SECTIONS } from "./settingsIndex";

const all = { voiceModel: "turbo", readAloud: true, ntfyTopic: "https://ntfy.sh/a", ntfyToken: "" } as Settings;
const assistant = { id: "a", assistant: true, links: [] } as unknown as Thread;
const find = (query: string, settings: Partial<Settings> = {}, threads: Thread[] = [assistant]) => findSettings(query, { settings: { ...all, ...settings }, threads });
const labels = (query: string) => find(query).map((s) => s.label);

describe("findSettings", () => {
  it.each([
    ["dark mode", "Theme"],
    ["night mode", "Theme"],
    ["wallpaper", "Background image"],
    ["microphone", "Dictation"],
    ["speech to text", "Dictation"],
    ["text to speech", "Enable read aloud"],
    ["quiet hours", "Phone quiet hours"],
    ["do not disturb", "Phone quiet hours"],
    ["how do I turn off the sound", "Play a sound"],
    ["mute", "Play a sound"],
    ["alarm", "Allow wake-up alarms"],
    ["disk", "Disk usage"],
    ["free up space", "Disk usage"],
    ["merge conflicts", "PR problems"],
    ["failed checks", "PR problems"],
    ["prs", "PR problems"],
    ["budget", "Stop a provider's work near its weekly limit"],
    ["spending", "Usage history"],
    ["bypass", "Risky actions in Bypass"],
    ["default model", "Model for new threads"],
    ["thinking", "Reasoning effort for new threads"],
    ["vscode", "Editor"],
    ["steer assistant", "Messages to running assistants"],
    ["queue worker", "Messages to running workers"],
    ["suggestions", "Suggest replies"],
    ["restart", "Resume interrupted threads"],
    ["upgrade", "Run from a branch"],
    ["laptop", "Linked computers"],
    ["qr code", "Remote access"],
    ["tailscale", "Remote access"],
    ["siri", "Siri voice shortcut"],
    ["personal preferences", "Assistant memory"],
    // What some were called before.
    ["utility model", "Model for names and summaries"],
    ["ntfy topic", "Phone notification address (ntfy)"],
    ["transcription", "Dictation"],
    ["heavy builds", "Take turns at heavy builds and tests"],
  ])("finds “%s” at or near the top", (query, label) => {
    expect(labels(query).slice(0, 3)).toContain(label);
  });

  // Where Enter goes, for words that would otherwise lead to the opposite, or to a setting that only mentions them.
  it.each([
    ["speech to text", "Dictation"],
    ["dictate", "Dictation"],
    ["text to speech", "Enable read aloud"],
    ["read out loud", "Enable read aloud"],
    ["make it dark", "Theme"],
    ["switch to dark mode", "Theme"],
    ["darkmode", "Theme"],
    ["colour scheme", "Theme"],
    ["notify me", "Show desktop notifications"],
    ["how do I get notifications on my phone", "Phone notification address (ntfy)"],
    ["wake me up", "Allow wake-up alarms"],
    ["login", "Claude Code"],
    ["api key", "Claude Code"],
    ["rate limit", "Stop a provider's work near its weekly limit"],
    ["failing checks", "PR problems"],
    ["connect phone", "Remote access"],
    ["pairing", "Remote access"],
    ["connect computer", "Linked computers"],
    ["update app", "Run from a branch"],
    ["from a branch", "Run from a branch"],
    ["glasses", "Even G2 glasses"],
    ["hey even", "Even G2 glasses"],
    ["custom agent", "Even G2 glasses"],
    ["hey nimis", "Even Hub"],
    ["visual studio code", "Editor"],
    ["stop asking for permission", "Permissions for new threads"],
    ["voice typing", "Dictation"],
    ["bedtime", "Phone quiet hours"],
    ["tailnet", "Remote access"],
    ["second computer", "Linked computers"],
    ["system prompt", "Assistant instructions"],
    ["how much have I spent", "Usage history"],
    ["check for updates", "Run from a branch"],
  ])("finds “%s” first", (query, label) => {
    expect(labels(query)[0]).toBe(label);
  });

  it("finds pages by their names, old ones too", () => {
    for (const { label } of SETTINGS_SECTIONS) expect(labels(label), label).toContain(label);
    expect(find("GitHub and Jira")[0]).toMatchObject({ label: "Pull requests", section: "github" });
    expect(find("GitHub and Jira")[0].show).toEqual({});
    // Before the settings with the name in theirs.
    for (const name of ["Assistant", "Voice", "Notifications"]) expect(labels(name)[0]).toBe(name);
    expect(labels("update")[0]).toBe("Storage and updates");
  });

  it("needs every word that says something, in full or its start", () => {
    expect(labels("micro")).toContain("Dictation");
    expect(labels("notifications sounds")).toContain("Play a sound");
    expect(labels("dark microphone")).toEqual([]);
    // Not letters scattered over other words, which nearly anything has.
    expect(labels("dkmd")).toEqual([]);
    expect(labels("")).toEqual([]);
    expect(labels("  ")).toEqual([]);
    // Not only a word to leave out: it starts one.
    expect(labels("the")).toContain("Theme");
  });

  it("goes to what a setting needs first, and says so", () => {
    expect(find("copy replies", {}, [])[0]).toMatchObject({ section: "remote-access", show: { row: "Even Hub" } });
    expect(find("Copy glasses replies to your phone")[0]).toMatchObject({ section: "remote-access", show: { row: "Even Hub" } });
    expect(find("even hub", {}, [])[0]).toMatchObject({ section: "remote-access", show: { row: "Even Hub" } });
    expect(find("siri", {}, [])[0]).toMatchObject({ hint: "Set up an assistant first", section: "assistant", show: {} });
    expect(find("vocabulary", { voiceModel: "off" })[0]).toMatchObject({ hint: "Turn on dictation first", section: "voice", show: { row: "Dictation" } });
    expect(find("vocabulary")[0]).toMatchObject({ hint: "Voice", show: { row: "Words to listen for" } });
    expect(find("access token", { ntfyTopic: "" })[0]).toMatchObject({ hint: "Add a notification address first", show: { row: "Phone notification address (ntfy)" } });
  });

  it("can settle for half the words, when nothing has them all", () => {
    const loose = (query: string) => findSettings(query, { settings: all, threads: [assistant] }, true).map((s) => s.label);
    expect(labels("banner that covers my screen")).toEqual([]);
    expect(loose("banner covers")).toContain("Show desktop notifications");
    expect(loose("dark zebra")).toContain("Theme");
    expect(loose("dark zebra quilt")).toEqual([]);
    expect(loose("zebra")).toEqual([]);
  });

  it("gives each result its own id", () => {
    const ids = "abcdefghijklmnopqrstuvwxyz".split("").flatMap((letter) => find(letter).map((s) => s.id));
    const settings = SETTINGS_SECTIONS.flatMap((s) => [s.id, ...s.settings.map((x) => `${s.id}:${x.row}`)]);
    expect(new Set(ids)).toEqual(new Set(settings));
    expect(new Set(settings).size).toBe(settings.length);
  });
});
