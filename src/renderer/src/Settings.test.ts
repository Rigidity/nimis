import { readFileSync } from "node:fs";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { DesktopState } from "@shared/desktop";
import type { Project, RemoteAccessState, Settings, Thread } from "@shared/types";
import { findSettings, SETTINGS_SECTIONS, type SettingsSection } from "./settingsIndex";

// Rendering to text has no store to subscribe to, only what's in it.
vi.mock("react", async (original) => ({ ...await original<typeof import("react")>(), useSyncExternalStore: (_: unknown, get: () => unknown) => get() }));
/** The menus and checkboxes last rendered, by their label or id. */
const controls = new Map<string, { value: unknown; change: (value: never) => void }>();
vi.mock("./OptionSelect", async (original) => ({
  ...await original<typeof import("./OptionSelect")>(),
  OptionSelect: (p: { label: string; value: unknown; onChange: () => void }) => { controls.set(p.label, { value: p.value, change: p.onChange }); return null; },
}));
vi.mock("@/components/ui/checkbox", () => ({
  Checkbox: (p: { id: string; checked: unknown; onCheckedChange: () => void }) => { controls.set(p.id, { value: p.checked, change: p.onCheckedChange }); return null; },
}));
// These load what they show, so here they only say they're on the page, and what's inside them.
vi.mock("./RemoteAccess", () => ({ RemoteAccessCard: () => "[remote access]" }));
const token = { createdAt: 1, lastUsedAt: null };
let tokens: Pick<RemoteAccessState, "glasses" | "hub">;
beforeEach(() => { tokens = { glasses: token, hub: null }; });
vi.mock("./Assistant", async (original) => ({
  ...await original<typeof import("./Assistant")>(),
  VoiceShortcutCard: () => "[Siri]",
  GlassesCard: () => "[glasses]",
  HubCard: ({ children }: { children: (state: typeof tokens) => ReactNode }) => ["[Even Hub]", children(tokens)],
}));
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

const local = { device: "", id: "0123456789", localName: "Desk", features: [], jobs: [], projects: [], lan: { enabled: false, discovery: false, addresses: [], discovered: [] } } as unknown as DesktopState;
const saves = vi.fn(async (_patch?: Partial<Settings>) => saved);

/** What the page shows before anything loads, and the names of the settings on it. */
async function page(section: SettingsSection | undefined, settings: Partial<Settings> = {}, assistants: string[] = [], homes = assistants, threads: Thread[] = []) {
  const { SettingsView } = await import("./Settings");
  const nothing = () => {};
  controls.clear();
  const html = renderToStaticMarkup(createElement(SettingsView, {
    view: { section }, settings: { ...saved, ...settings }, projects: homes.map(home), threads: [...assistants.map(assistant), ...threads], onPlan: true, usage: {} as never,
    syncSettings: saves, desktops: { state: local, error: "", refresh: nothing }, onSection: nothing, onOpenThread: nothing,
    onOpenPeer: nothing, onOpenProject: nothing, onOpenUsageHistory: nothing,
  }));
  return { html, rows: [...html.matchAll(/data-slot="label"[^>]*>([^<]+)</g)].map((m) => m[1].replaceAll("&#x27;", "'")) };
}

const reviewer = { id: "r", title: "Reviewer", settledAt: null, links: [{ id: "l", threadId: "r", ref: "acme/app#1", kind: "github-pr", role: "reviewing", reviewHead: "abcdef123" }] } as unknown as Thread;

it("lists each page's settings in order", async () => {
  expect((await page("github")).rows).toEqual([
    "Link issues and PRs automatically", "Settle threads when their PRs are done", "PR problems", "Commit and PR writing", "Jira site",
  ]);
  expect((await page("github", {}, [], [], [reviewer])).rows).toContain("Re-review on push");
  expect((await page("appearance")).rows).toEqual(["Background image", "Tool calls", "Intermediate text", "Load web images automatically"]);
  const devices = await page("remote-access", {}, ["a"]);
  expect(devices.html).toMatch(/\[remote access\].*Linked computers.*Allow encrypted LAN connections.*Link a computer.*Hide threads.*\[Siri\].*\[glasses\].*\[Even Hub\].*Copy glasses replies/s);
  const noAssistant = await page("remote-access");
  expect(noAssistant.html).not.toContain("[glasses]");
  expect(noAssistant.html).toMatch(/Ask the assistant.*\[Even Hub\]/s);
  expect((await page("voice", {}, ["a"])).html).not.toContain("[Even Hub]");
  const storage = await page("storage");
  expect(storage.rows).toEqual(["Clean up settled threads", "Clear idle build output"]);
  // One card for all of it, which "Free up space" goes to.
  expect(storage.html.match(/>Disk usage</g)).toHaveLength(1);
  // What frees space comes first in it.
  expect(storage.html).toMatch(/data-setting="Disk usage".*Disk usage.*Build output.*Worktrees.*Calculating/s);
});

it("shows one shared phone-copy switch whenever either glasses token exists", async () => {
  for (const glasses of [null, token]) {
    for (const hub of [null, token]) {
      tokens = { glasses, hub };
      const { rows } = await page("remote-access", {}, ["a"]);
      expect(rows.filter(row => row === "Copy glasses replies to your phone")).toHaveLength(glasses || hub ? 1 : 0);
    }
  }
});

it("shows and saves the settings that moved", async () => {
  const check = async (section: SettingsSection, control: string, settings: Partial<Settings>, shown: unknown, choice: unknown, sent: Partial<Settings>) => {
    await page(section, settings, ["a"]);
    expect(controls.get(control)?.value, control).toBe(shown);
    saves.mockClear();
    controls.get(control)!.change(choice as never);
    await vi.waitFor(() => expect(saves.mock.calls[0]?.[0], control).toEqual(sent));
  };
  await check("usage", "Heavy builds and tests", { buildSlots: 2 }, "2", "3", { buildSlots: 3 });
  await check("usage", "Risky actions in Bypass", { bypassAsks: "reject" }, "reject", "ask", { bypassAsks: "ask" });
  await check("assistant", "assistant-handoff", { assistantHandoff: false }, false, true, { assistantHandoff: true });
  await check("assistant", "Routine updates", { routineUpdates: { a: "silent", b: "alert" } }, "silent", "highlight", { routineUpdates: { a: "highlight", b: "alert" } });
  await check("remote-access", "hide-from-computers", { hideFromComputers: true }, true, false, { hideFromComputers: false });
  const phone = { ntfyTopic: "https://ntfy.sh/a", alertPreview: true };
  await check("remote-access", "glasses-phone-replies", { ...phone, glassesPhoneReplies: true }, true, false, { glassesPhoneReplies: false });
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
  // Handoff is shared, which matters only once there's another.
  expect(single.html).not.toContain("Applies to all assistants.");
  expect((await page("assistant", {}, [], ["a"])).html).not.toContain("Applies to all assistants.");
  const setup = ["Name", "Instructions", "Model", "Permissions", "Home folder", "Automatic handoff"];
  // A home whose assistant was deleted can be set up again, or another added.
  expect((await page("assistant", {}, [], ["a"])).rows).toEqual(["Assistant", ...setup]);
  expect((await page("assistant")).rows).toEqual(setup);
});

const cards = (file: string) => readFileSync(new URL(`./${file}.tsx`, import.meta.url), "utf8");
const listed = (id: SettingsSection) => SETTINGS_SECTIONS.find((s) => s.id === id)!.settings as readonly { row: string; needs?: string }[];
const shownOn = (html: string) => [...html.matchAll(/data-setting="([^"]+)"/g)].map((m) => m[1].replaceAll("&#x27;", "'"));
// These load before they show, so a page rendered to text doesn't have them.
const loaded = ["Run from a branch", "Remote access", "Listen on", "Port", "Voice shortcut", "Even G2 glasses", "Even Hub"];

it("can search for the settings on every page, by the name the page gives them", async () => {
  // Shown only once the glasses have a token, and found with them.
  const found = "Copy glasses replies to your phone";
  for (const { id } of SETTINGS_SECTIONS) {
    const { html } = await page(id, { ntfyTopic: "https://ntfy.sh/a" }, ["a"], ["a"], [reviewer]);
    expect(shownOn(html).filter((row) => row !== found), id).toEqual(listed(id).map((s) => s.row).filter((row) => !loaded.includes(row)));
  }
  const titles = (source: string) => [...source.matchAll(/<SettingRow\s[^>]*?\btitle="([^"]+)"/g)].map((m) => m[1]);
  const remote = [...new Set(titles(cards("RemoteAccess")))];
  expect(remote).toEqual(["Remote access", "Listen on", "Port"]);
  expect(listed("remote-access").slice(0, 3).map((s) => s.row)).toEqual(remote);
  expect(titles(cards("Settings"))).toContain("Run from a branch");
  expect(cards("Assistant")).toContain('setting={kind === "voice" ? "Voice shortcut" : kind === "hub" ? "Even Hub" : "Even G2 glasses"}');
});

it("knows which settings show only once something else is set up", async () => {
  for (const { id } of SETTINGS_SECTIONS) {
    const shown = shownOn((await page(id, { voiceModel: "off", readAloud: false })).html);
    for (const { row, needs } of listed(id)) if (!loaded.includes(row)) expect(shown.includes(row), row).toBe(!needs);
  }
});

it("lists what a search found, or says there's nothing", async () => {
  const { SettingsSearch } = await import("./SettingsSearch");
  const show = (query: string, found: ReturnType<typeof findSettings>) => renderToStaticMarkup(createElement(TooltipProvider, null, createElement(SettingsSearch, { query, found, onQuery() {}, onPick() {}, field: { current: null } })));
  const html = show("siri", findSettings("siri", { settings: saved, threads: [] }));
  expect(html).toContain("1 found");
  expect(html).toMatch(/role="option".*Siri voice shortcut.*Set up an assistant first/s);
  expect(show("zebra", [])).toContain("No settings match");
  expect(show("", [])).not.toMatch(/No settings match|Clear search/);
});

it("has a search field on every page, and on a phone above the list of pages", async () => {
  const fields = (html: string) => html.match(/placeholder="Search settings"/g)?.length;
  expect(fields((await page("voice")).html)).toBe(1);
  vi.stubGlobal("window", { nimis: {}, ...listens, matchMedia: () => ({ matches: true, ...listens }) });
  const phone = await page(undefined);
  expect(fields(phone.html)).toBe(1);
  expect(phone.html).toMatch(/placeholder="Search settings".*Providers, new threads/s);
});