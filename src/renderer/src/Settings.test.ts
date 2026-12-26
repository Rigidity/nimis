import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import type { Project, Settings, Thread } from "@shared/types";
import type { SettingsSection } from "./Settings";

// Rendering to text has no store to subscribe to, only what's in it.
vi.mock("react", async (original) => ({ ...await original<typeof import("react")>(), useSyncExternalStore: (_: unknown, get: () => unknown) => get() }));
vi.mock("./httpBridge", () => ({ viaHttp: vi.fn(() => false) }));
const listens = { addEventListener() {}, removeEventListener() {} };
beforeEach(() => void vi.stubGlobal("window", { nimis: {}, ...listens, matchMedia: () => ({ matches: false, ...listens }) }));

const saved = {
  providers: ["claude"], defaultModel: "claude-opus-5-6", utilityModel: "claude-haiku-5-5", defaultEffort: "medium", defaultPermissionMode: "auto",
  questionModes: { agents: "decide", own: "ask" }, editor: "vscode", terminal: "terminal", ntfyTopic: "", ntfyToken: "",
  phoneQuietHours: { enabled: false, start: "22:00", end: "07:00" }, workerModels: { enabled: false, simple: [], complex: [], allowedModels: [] },
  usageStopPercent: null, buildSlots: null, bypassAsks: "ask", relaunchPolicy: "ask", voiceModel: "turbo", readAloud: true, routineUpdates: {},
  collapseToolCalls: "routine", intermediateText: "show", cleanUpAfterHours: 72, clearBuildAfterHours: 72, assistantProfiles: true, assistantHandoff: true,
  resolveConflicts: true, notifyPrActivity: false,
} as unknown as Settings;

const home = (id: string) => ({ id, name: `Home ${id}`, path: `/homes/${id}`, assistant: true, defaultAssistant: id === "a" }) as unknown as Project;
const assistant = (id: string) => ({
  id: `thread-${id}`, assistant: true, assistantId: id, projectId: id, title: `Assistant ${id}`, provider: "claude", model: "claude-opus-5-6",
  permissionMode: "auto", status: "idle", links: [], settledAt: null,
}) as unknown as Thread;

/** What the page shows before anything loads, and the names of the settings on it. */
async function page(section: SettingsSection, settings: Partial<Settings> = {}, assistants: string[] = [], homes = assistants) {
  const { SettingsView } = await import("./Settings");
  const nothing = () => {};
  const html = renderToStaticMarkup(createElement(SettingsView, {
    section, settings: { ...saved, ...settings }, projects: homes.map(home), threads: assistants.map(assistant), onPlan: true, usage: {} as never,
    syncSettings: async () => saved, desktops: { state: undefined, error: "", refresh: nothing }, onSection: nothing, onOpenThread: nothing,
    onOpenPeer: nothing, onOpenProject: nothing, onOpenUsageHistory: nothing,
  }));
  return { html, rows: [...html.matchAll(/data-slot="label"[^>]*>([^<]+)</g)].map((m) => m[1].replaceAll("&#x27;", "'")) };
}

it("lists each page's settings in order", async () => {
  expect((await page("general")).rows).toEqual([
    "Claude Code", "Codex", "Model", "Reasoning effort", "Permissions", "Assistant, agents and schedules", "Threads you start", "Editor", "Terminal",
    "Resume interrupted threads", "Name threads automatically", "Model for names and summaries", "Branch prefix", "Worktrees folder", "Clones folder",
  ]);
  expect((await page("github")).rows).toEqual([
    "Link issues and PRs automatically", "Settle threads when their PRs are done", "PR problems", "Commit and PR writing", "Jira site",
  ]);
  expect((await page("usage")).rows).toEqual([
    "Stop a provider's work near its weekly limit", "Usage history", "Choose workers' models by task", "Take turns at heavy builds and tests",
    "Risky actions in Bypass", "Automatic relaunches",
  ]);
  expect((await page("voice", {}, ["a"])).rows).toEqual([
    "Dictation", "Words to listen for", "Enable read aloud", "Voice", "Summarize long hands-free replies", "Read new replies aloud",
  ]);
  const storage = await page("storage");
  expect(storage.rows).toEqual(["Clean up settled threads", "Clear idle build output"]);
  // One card for all of it, which "Free up space" goes to.
  expect(storage.html.match(/Disk usage/g)).toHaveLength(1);
  expect((await page("disk")).html).toBe(storage.html);
  expect(storage.html).toMatch(/id="section-disk".*Disk usage.*Build output.*Worktrees/s);
});

it("shows the phone notification token once there's an address", async () => {
  const rows = async (settings: Partial<Settings>) => (await page("notifications", settings)).rows;
  const all = ["Show desktop notifications", "Play a sound", "Show alert previews", "Phone notification address (ntfy)", "Access token", "Phone quiet hours", "Allow wake-up alarms"];
  expect(await rows({ ntfyTopic: "https://ntfy.sh/a" })).toEqual(all);
  expect(await rows({})).toEqual(all.filter((row) => row !== "Access token"));
  // One that's saved can always be seen and cleared.
  expect(await rows({ ntfyToken: "tk" })).toEqual(all);
});

it("offers a choice of assistants only when there's something to choose", async () => {
  const one = ["Enable assistant", "Instructions", "Memory", "New session", "Embedded browser", "Automatic handoff", "Routine updates", "Reset or delete"];
  const single = await page("assistant", {}, ["a"]);
  expect(single.rows).toEqual(one);
  expect(single.html).toContain("Add another assistant");
  expect(single.html).toMatch(/Its home folder is <code[^>]*>\/homes\/a</);
  const two = await page("assistant", {}, ["a", "b"]);
  expect(two.rows).toEqual(["Assistant", ...one]);
  expect(two.html).toContain("Applies to all assistants.");
  expect(two.html).not.toContain("Add another assistant");
  // A home whose assistant was deleted can be set up again, or another added.
  expect((await page("assistant", {}, [], ["a"])).rows).toEqual(["Assistant", "Name", "Instructions", "Model", "Permissions", "Home folder"]);
  expect((await page("assistant")).rows).toEqual(["Name", "Instructions", "Model", "Permissions", "Home folder"]);
});
