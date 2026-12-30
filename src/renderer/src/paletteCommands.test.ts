import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { PromptTemplate } from "@shared/templates";
import { permissionModes, USER_PAUSE, type Project, type Settings, type Thread } from "@shared/types";
import { type PaletteInput, pageTitle, paletteGroups, shortcutCommand, type ThreadCommands } from "./paletteCommands";

const host = vi.hoisted(() => ({ platform: "darwin" }));
vi.mock("./hostPlatform", () => ({ hostPlatform: () => host.platform }));
beforeEach(() => { host.platform = "darwin"; });

function thread(id: string, patch: Partial<Thread> = {}): Thread {
  return {
    id,
    title: `Thread ${id}`,
    projectId: "p1",
    status: "idle",
    settledAt: null,
    snoozedUntil: null,
    updatedAt: 0,
    permissionMode: "auto",
    effort: "medium",
    provider: "claude",
    model: "claude-opus-5-6",
    cwd: "/tmp/x",
    ...patch,
  } as Thread;
}

const projects = [{ id: "p1", name: "web" } as Project, { id: "p2", name: "api" } as Project];

function view(threadId: string, browserAction: ThreadCommands["browserAction"] = "show"): ThreadCommands {
  return { threadId, queue: null, rename: vi.fn(), switchProvider: vi.fn(), browserAction, toggleBrowser: vi.fn() };
}

function input(patch: Partial<PaletteInput> = {}): PaletteInput {
  return {
    page: null,
    search: "",
    projects,
    threads: [],
    currentThread: undefined,
    view: null,
    titling: new Set(),
    compacting: new Set(),
    attention: [],
    settings: null,
    threadSettings: patch.settings ?? null,
    defaultProjectId: "p1",
    openThread: vi.fn(),
    newThread: vi.fn(),
    newThreadFromTemplate: vi.fn(),
    templates: [],
    openDashboard: vi.fn(),
    openSettings: vi.fn(),
    openSetting: vi.fn(),
    openUsageHistory: vi.fn(),
    sidebar: { hidden: false, toggle: vi.fn() },
    ...patch,
  };
}

const headings = (i: PaletteInput) => paletteGroups(i).map((g) => g.heading);
const group = (i: PaletteInput, heading: string) => paletteGroups(i).find((g) => g.heading === heading)?.items ?? [];
const ids = (i: PaletteInput, heading: string) => group(i, heading).map((x) => x.id);
const item = (i: PaletteInput, id: string) => paletteGroups(i).flatMap((g) => g.items).find((x) => x.id === id);

describe("places to go", () => {
  it("include Usage history, which opens it", () => {
    const i = input();
    expect(ids(i, "Go to")).toContain("usage-history");
    item(i, "usage-history")!.run?.();
    expect(i.openUsageHistory).toHaveBeenCalled();
    expect(i.openSettings).not.toHaveBeenCalled();
  });

  it("include the dashboard, first", () => {
    const i = input();
    expect(ids(i, "Go to")[0]).toBe("dashboard");
    item(i, "dashboard")!.run?.();
    expect(i.openDashboard).toHaveBeenCalled();
  });

  it("include hiding or showing the sidebar, but not on a phone", () => {
    const i = input();
    expect(item(i, "sidebar")).toMatchObject({ label: "Hide sidebar", shortcut: "sidebar" });
    item(i, "sidebar")!.run?.();
    expect(i.sidebar!.toggle).toHaveBeenCalledOnce();
    expect(item(input({ sidebar: { hidden: true, toggle: vi.fn() } }), "sidebar")?.label).toBe("Show sidebar");
    expect(item(input({ sidebar: null }), "sidebar")).toBeUndefined();
  });

  it("include the performance monitor, off at first", () => {
    expect(item(input(), "perf-monitor")?.label).toBe("Show performance monitor");
  });

  it("include setting up the assistant, then opening it from anywhere but itself", () => {
    const i = input();
    expect(ids(i, "Go to")).toContain("assistant-setup");
    item(i, "assistant-setup")!.run?.();
    expect(i.openSetting).toHaveBeenCalledWith("assistant");
    const assistant = thread("as", { assistant: true });
    const there = input({ threads: [assistant, thread("a")], currentThread: thread("a") });
    expect(ids(there, "Go to")).not.toContain("assistant-setup");
    item(there, "assistant")!.run?.();
    expect(there.openThread).toHaveBeenCalledWith("as");
    expect(ids(input({ threads: [assistant], currentThread: assistant }), "Go to")).not.toContain("assistant");
  });
});

describe("the thread on screen's commands", () => {
  it("aren't there without a thread on screen", () => {
    expect(headings(input())).toEqual(["Go to", "New thread"]);
  });

  it("offer the idle thread's actions, and Rename and the browser once its view is there", () => {
    const t = thread("a");
    expect(ids(input({ currentThread: t }), "This thread")).toEqual(["regenerate", "snooze", "settle", "auto-settle", "hide-from-computers", "mode", "effort", "model", "open-editor", "open-terminal", "open-finder"]);
    expect(ids(input({ currentThread: t, view: view("a") }), "This thread")).toEqual([
      "rename",
      "regenerate",
      "snooze",
      "settle",
      "auto-settle",
      "hide-from-computers",
      "mode",
      "effort",
      "model",
      "browser",
      "open-editor", "open-terminal", "open-finder",
    ]);
  });

  it("leave out naming and settling for the assistant", () => {
    expect(ids(input({ currentThread: thread("as", { assistant: true }) }), "This thread")).toEqual(["snooze", "new-session", "mode", "effort", "model", "open-editor", "open-terminal", "open-finder"]);
  });

  it.each([true, false])("keeps manual assistant compaction with automatic handoff %s", (assistantHandoff) => {
    const currentThread = thread("a", { sessionId: "s", assistant: true });
    const settings = { assistantHandoff } as Settings;
    expect(ids(input({ currentThread, settings }), "This thread")).toContain("compact");
  });

  it.each([true, false])("stops the running turn explicitly with assistant=%s", (assistant) => {
    const interruptThread = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("window", { nimis: { interruptThread } });
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const i = input({ currentThread: thread("a", { status: "running", assistant }), view: { ...view("a"), turnBoundary: 42 } });
    item(i, "stop")!.run!();
    item(i, "stop-pause")!.run!();
    expect(interruptThread.mock.calls).toEqual([["a", false, 42], ["a", true, 42]]);
  });

  it("follow the thread's state", () => {
    expect(ids(input({ currentThread: thread("a", { status: "running" }) }), "This thread")).toContain("stop");
    expect(ids(input({ currentThread: thread("a") }), "This thread")).not.toContain("stop");

    // Compacting needs a conversation, and one that isn't running (it would be its next message).
    const offers = (patch: Partial<Thread>) => ids(input({ currentThread: thread("a", { sessionId: "s", ...patch }) }), "This thread").includes("compact");
    expect(offers({})).toBe(true);
    expect(offers({ sessionId: null })).toBe(false);
    expect(offers({ status: "running" })).toBe(false);
    expect(offers({ status: "setting-up" })).toBe(false);
    expect(offers({ settledAt: 1 })).toBe(false);
    expect(ids(input({ currentThread: thread("a", { sessionId: "s" }), compacting: new Set(["a"]) }), "This thread")).not.toContain("compact");

    const waiting = input({ currentThread: thread("a", { status: "awaiting-approval" }) });
    expect(ids(waiting, "This thread")).toContain("stop");
    expect(ids(waiting, "This thread")).toContain("stop-pause");
    expect(ids(input({ currentThread: thread("a") }), "This thread")).not.toContain("stop-pause");
    expect(item(waiting, "snooze")?.disabled).toBeFalsy();

    // The queue can be paused ahead of the first message, while there's something for it to wait for.
    const queueLabel = (status: Thread["status"], queue: ThreadCommands["queue"]) => item(input({ currentThread: thread("a", { status }), view: { ...view("a"), queue } }), "queue")?.label;
    const queue = { threadId: "a", items: [], paused: null };
    expect(queueLabel("running", queue)).toBe("Pause queue");
    expect(queueLabel("idle", queue)).toBeUndefined();
    // A search must not put the one that stops the turn first.
    for (const search of ["queue", "pause", "pause queue"]) {
      expect(ids(input({ search, currentThread: thread("a", { status: "running" }), view: { ...view("a"), queue } }), "This thread")[0], search).toBe("queue");
    }
    expect(queueLabel("idle", { ...queue, paused: USER_PAUSE })).toBe("Resume queue");
    expect(queueLabel("running", { ...queue, paused: "A turn failed.", lifts: true })).toBe("Pause queue");

    const snoozed = ids(input({ currentThread: thread("a", { snoozedUntil: 1 }) }), "This thread");
    expect(snoozed).toContain("unsnooze");
    expect(snoozed).not.toContain("snooze");

    const settled = ids(input({ currentThread: thread("a", { settledAt: 1 }) }), "This thread");
    expect(settled).toContain("unsettle");
    expect(settled).not.toContain("settle");
    expect(settled).not.toContain("snooze");

    expect(item(input({ currentThread: thread("a", { status: "setting-up" }) }), "settle")?.disabled).toBe(true);
    expect(settled).not.toContain("auto-settle");
    // Auto-settle says what choosing it does: the thread's own choice, else the setting's.
    expect(item(input({ currentThread: thread("a") }), "auto-settle")?.label).toBe("Don't settle when PRs are done");
    expect(item(input({ currentThread: thread("a", { autoSettle: false }) }), "auto-settle")?.label).toBe("Settle when PRs are done");
    // So does hiding, settled threads included.
    const hiding = (patch: Partial<Thread>, hideFromComputers = false) =>
      item(input({ currentThread: thread("a", patch), settings: { hideFromComputers, providers: ["claude"] } as Settings }), "hide-from-computers")?.label;
    expect(hiding({})).toBe("Hide from other computers");
    expect(hiding({}, true)).toBe("Show on other computers");
    expect(hiding({ settledAt: 1, hideFromComputers: true })).toBe("Show on other computers");
    expect(hiding({ hideFromComputers: false }, true)).toBe("Hide from other computers");
    expect(item(input({ currentThread: thread("a"), titling: new Set(["a"]) }), "regenerate")?.disabled).toBe(true);
  });

  it("show the current settings as hints, and the browser's state", () => {
    const i = input({ currentThread: thread("a", { permissionMode: "auto", effort: "high" }), view: view("a", "hide") });
    expect(item(i, "mode")?.hint).toBe("Auto");
    expect(item(i, "effort")?.hint).toBe("High");
    expect(item(i, "model")?.hint).toBe("Opus 5.6");
    expect(item(i, "browser")?.label).toBe("Hide browser");
    item(i, "browser")!.run!();
    expect(i.view!.toggleBrowser).toHaveBeenCalled();
    expect(item(input({ currentThread: thread("a"), view: view("a", "go to tab") }), "browser")?.label).toBe("Go to the browser tab");
  });
  it("offers the other provider while it's on, for a thread that isn't settled or an assistant", () => {
    const label = (over: Partial<Thread>, providers: string[] | null = ["claude", "codex"], on = view("a", "show")) =>
      item(input({ currentThread: thread("a", over), view: on, settings: providers && { providers } as PaletteInput["settings"] }), "provider")?.label;
    expect(label({})).toBe("Continue in Codex…");
    expect(label({ provider: "codex" })).toBe("Continue in Claude Code…");
    expect([label({}, ["claude"]), label({}, null), label({ settledAt: 1 }), label({ assistant: true })]).toEqual([undefined, undefined, undefined, undefined]);
    const shown = view("a", "show");
    item(input({ currentThread: thread("a"), view: shown, settings: { providers: ["claude", "codex"] } as PaletteInput["settings"] }), "provider")!.run!();
    expect(shown.switchProvider).toHaveBeenCalledWith("codex");
  });
  it("open the thread's folder in the editor and terminal chosen in Settings, or Finder", () => {
    const settings = { editor: "cursor", terminal: "ghostty", providers: ["claude"] } as unknown as PaletteInput["settings"];
    const i = input({ currentThread: thread("a"), settings });
    expect(["open-editor", "open-terminal", "open-finder"].map((id) => item(i, id)?.label)).toEqual(["Open in Cursor", "Open in Ghostty", "Show in Finder"]);
    host.platform = "linux";
    expect(item(input({ currentThread: thread("a"), settings }), "open-finder")?.label).toBe("Show in your file manager");
  });
});

describe("pages", () => {
  it("explains both providers' modes when none is chosen, under the same one-word names", () => {
    const modes = permissionModes();
    expect(modes.map(m => m.label)).toEqual(["Auto", "Plan", "Bypass"]);
    for (const m of modes.slice(0, 2)) expect(m.description).toMatch(/^Claude .* Codex: /);
    expect(modes[2].description).toMatch(/^Skips normal permission prompts.*Codex gets full system and network access/);
    expect(permissionModes("codex")[2].description).toContain("Full system and network access");
    expect(permissionModes("claude")[2].description).not.toContain("Codex");
  });

  it("list the choices with the current one checked, filtered by what's typed", () => {
    const t = thread("a", { permissionMode: "plan" });
    const modes = group(input({ currentThread: t, page: "mode" }), "Permission mode");
    expect(modes.map((m) => m.label)).toEqual(["Auto", "Plan", "Bypass"]);
    const codex = group(input({ currentThread: { ...t, provider: "codex" }, page: "mode" }), "Permission mode");
    expect(codex.map(m => m.label)).toEqual(modes.map(m => m.label));
    expect(modes.find(m => m.checked)?.description).toContain("Claude can explore");
    expect(codex.find(m => m.checked)?.description).toContain("Read-only sandbox with network access");
    expect(modes.filter((m) => m.checked).map((m) => m.id)).toEqual(["mode:plan"]);
    expect(ids(input({ currentThread: t, page: "mode", search: "bypass" }), "Permission mode")).toEqual(["mode:bypassPermissions"]);
  });

  it("shows discovered Codex models and keeps the saved model checked", () => {
    const currentThread = thread("a", { provider: "codex", model: "gpt-6.3-astra" });
    const codexModels = [{ value: "gpt-7-nova", label: "Nova" }];
    expect(group(input({ currentThread, page: "model", codexModels }), "Model")).toMatchObject([
      { id: "model:gpt-7-nova", label: "Nova", checked: false },
      { id: "model:gpt-6.3-astra", checked: true },
    ]);
  });

  it("keep a model that isn't in the list choosable, and use Settings' snooze lengths", () => {
    const models = group(input({ currentThread: thread("a", { model: "claude-old-1" }), page: "model" }), "Model");
    expect(models.at(-1)).toMatchObject({ id: "model:claude-old-1", checked: true });
    const settings = { snoozeMinutes: [30, 120] } as PaletteInput["settings"];
    expect(ids(input({ currentThread: thread("a"), page: "snooze", settings }), "Snooze for…")).toEqual(["snooze:30", "snooze:120"]);
  });

  it("fall back to the main list without a thread on screen", () => {
    expect(headings(input({ page: "mode" }))).toEqual(["Go to", "New thread"]);
  });
});

describe("going to a thread", () => {
  it("offers the thread that has waited longest, other than the one on screen", () => {
    const a = thread("a");
    const b = thread("b", { title: "Waiting one" });
    expect(item(input({ attention: [a, b], currentThread: a }), "need-you")?.hint).toBe("Waiting one");
    expect(item(input({ attention: [a], currentThread: a }), "need-you")).toBeUndefined();
    const i = input({ attention: [b] });
    item(i, "need-you")!.run!();
    expect(i.openThread).toHaveBeenCalledWith("b");
  });

  it("lists open threads, then snoozed, then settled, with each thread's project", () => {
    const threads = [thread("a", { settledAt: 1, updatedAt: 3 }), thread("b", { snoozedUntil: 1 }), thread("c", { projectId: "p2" })];
    const i = input({ threads });
    expect(headings(i)).toEqual(["Go to", "New thread", "Threads", "Snoozed", "Settled"]);
    expect(item(i, "thread:c")?.hint).toBe("api");
    item(i, "thread:a")!.run!();
    expect(i.openThread).toHaveBeenCalledWith("a");
  });

  it("matches commands on their label and keywords, not their hint", () => {
    const i = input({ attention: [thread("b", { title: "Quarterly report" })], search: "quarterly" });
    expect(item(i, "need-you")).toBeUndefined();
    expect(ids(input({ search: "preferences" }), "Go to")).toEqual(["settings"]);
  });
});

describe("new threads", () => {
  it("offer each project with and without a worktree, with ⌘N on the default project's worktree one", () => {
    const i = input();
    expect(ids(i, "New thread")).toEqual(["new:p1", "new-local:p1", "new:p2", "new-local:p2"]);
    expect(group(i, "New thread").filter((x) => x.shortcut).map((x) => x.id)).toEqual(["new:p1"]);
    item(i, "new-local:p2")!.run!();
    expect(i.newThread).toHaveBeenCalledWith("p2", "local");
  });
});

describe("shortcutCommand", () => {
  it("finds the command a shortcut runs, whatever is typed or whichever page is open", () => {
    const i = input({ currentThread: thread("a"), page: "mode", search: "zzz" });
    expect(shortcutCommand(i, "settings")?.id).toBe("settings");
    expect(shortcutCommand(i, "new-thread")?.id).toBe("new:p1");
    expect(shortcutCommand(i, "sidebar")?.id).toBe("sidebar");
    expect(shortcutCommand(input({ defaultProjectId: null }), "new-thread")).toBeUndefined();
  });
});

function template(id: string, patch: Partial<PromptTemplate> = {}): PromptTemplate {
  return { id, kind: "template", projectId: null, name: `Template ${id}`, text: "Do it", workspace: null, permissionMode: null, model: null, effort: null, createdAt: 0, updatedAt: 0, ...patch };
}

describe("templates", () => {
  it("start a project's own template in its project, leaving its workspace to the template", () => {
    const i = input({ templates: [template("t", { projectId: "p2", workspace: "local" })] });
    const t = item(i, "template:t")!;
    expect(t).toMatchObject({ label: "Template t", hint: "api" });
    t.run!();
    expect(i.newThreadFromTemplate).toHaveBeenCalledWith("p2", "t");
    expect(i.newThread).not.toHaveBeenCalled();
  });

  it("ask which project a global template starts in, the default project first", () => {
    const i = input({ defaultProjectId: "p2", templates: [template("g")] });
    expect(item(i, "template:g")).toMatchObject({ page: "template:g", hint: "Choose a project" });
    const page = { ...i, page: "template:g" as const };
    expect(ids(page, "Projects")).toEqual(["template-in:p2", "template-in:p1"]);
    item(page, "template-in:p1")!.run!();
    expect(i.newThreadFromTemplate).toHaveBeenCalledWith("p1", "g");
  });

  it("start a global template straight away when there's only one project", () => {
    const i = input({ projects: [projects[0]], templates: [template("g")] });
    item(i, "template:g")!.run!();
    expect(i.newThreadFromTemplate).toHaveBeenCalledWith("p1", "g");
  });

  it("leave out worker roles, and are found by name", () => {
    const i = input({ templates: [template("b", { name: "Fix flaky test" }), template("a", { name: "Review a PR" }), template("s", { kind: "role", name: "Review notes" })] });
    expect(ids(i, "Templates")).toEqual(["template:b", "template:a"]);
    expect(ids({ ...i, search: "review" }, "Templates")).toEqual(["template:a"]);
  });

  it("leave out a template whose project is gone, and global ones while there are no projects", () => {
    expect(item(input({ templates: [template("t", { projectId: "gone" })] }), "template:t")).toBeUndefined();
    expect(headings(input({ projects: [], templates: [template("g")] }))).not.toContain("Templates");
  });

  it("show nothing on the page of a template that was deleted, and name the template on its page", () => {
    expect(paletteGroups(input({ page: "template:missing" }))).toEqual([]);
    expect(pageTitle("template:g", [template("g", { name: "Review" })])).toBe("Start “Review” in…");
    expect(pageTitle("snooze", [])).toBe("Snooze for…");
  });
});

describe("settings", () => {
  const settings = { providers: ["claude"], voiceModel: "turbo", readAloud: true, ntfyTopic: "", ntfyToken: "" } as unknown as Settings;

  it("are found by everyday words, and open at the setting", () => {
    const i = input({ settings, search: "microphone" });
    const group = paletteGroups(i).find((g) => g.heading === "Settings")!;
    expect(group.items[0]).toMatchObject({ label: "Dictation", hint: "Voice", focuses: true });
    group.items[0].run!();
    expect(i.openSetting).toHaveBeenCalledWith("voice", { row: "Dictation" });
    const page = paletteGroups(input({ settings, search: "devices" })).find((g) => g.heading === "Settings")!.items[0];
    expect(page.label).toBe("Devices");
  });

  it("aren't listed before two letters are typed, or before they've loaded", () => {
    expect(headings(input({ settings }))).not.toContain("Settings");
    expect(headings(input({ settings, search: "m" }))).not.toContain("Settings");
    expect(headings(input({ search: "microphone" }))).not.toContain("Settings");
  });

  it("come after commands and open threads that say what's typed, and before what only has its letters", () => {
    const threads = (title: string) => [thread("a", { title, links: [] }), thread("b", { title: "Dark mode", settledAt: 1, links: [] })];
    const order = (title: string, search = "dark mode") => headings(input({ settings, search, threads: threads(title) })).filter((h) => ["Settings", "Threads", "Settled"].includes(h));
    expect(order("Fix dark mode")).toEqual(["Threads", "Settings", "Settled"]);
    expect(order("Drop the stark model")).toEqual(["Settings", "Threads", "Settled"]);
    const first = (search: string) => headings(input({ settings, search, currentThread: thread("a", { links: [] }) }))[0];
    expect(first("model")).toBe("This thread");
    // A thread found by its project's name.
    expect(order("Fix the login", "web")).toEqual(["Threads", "Settings", "Settled"]);
    // "Hide from other computers" has the letters of "disk".
    expect(first("disk")).toBe("Settings");
  });

  it("are only the ones that fit best", () => {
    const group = paletteGroups(input({ settings, search: "pr" })).find((g) => g.heading === "Settings")!;
    expect(group.items).toHaveLength(6);
    expect(group.items.map((i) => i.label)).toContain("PR problems");
  });

  it("don't repeat Usage history, which has a command", () => {
    const labels = paletteGroups(input({ settings, search: "usage history" })).flatMap((g) => g.items.map((x) => x.label));
    expect(labels.filter((l) => l === "Usage history")).toHaveLength(1);
  });
});
