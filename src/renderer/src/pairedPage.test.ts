// The thread page is one component for threads here and on linked computers. These render it both ways and
// compare its named controls. What each control does there is in pairedApi.test.ts and main/pairedCalls.test.ts.
import { createElement, createRef, type ReactElement, useContext } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import type { DesktopDirectory, DesktopState } from "@shared/desktop";
import { PAIRED_CALLS_FEATURE, withOwnerSettings } from "@shared/pairedCalls";
import type { ApprovalRequest, Settings, Thread } from "@shared/types";
import { TooltipProvider } from "@/components/ui/tooltip";
import { MessageResponse } from "@/components/ai-elements/message";
import { drafts, threadDraftKey } from "./drafts";
import { Owner } from "./decisionOwner";
import { LinksContext, RESPONSE_COMPONENTS } from "./Links";
import { NewThread } from "./NewThread";
import { type PairedHost, pairedSession, setPairedPeers, startKey, unsure, withPairedThreads } from "./pairedApi";
import { pairedId } from "./pairedId";
import { paletteGroups } from "./paletteCommands";
import { ThreadView } from "./ThreadView";

// The server renderer wants a second snapshot, which only pages rendered on a server have.
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useSyncExternalStore: (_: unknown, get: () => unknown) => get(),
}));

// How much room there is, which is measured once it's on screen.
let narrow: boolean | null = null;
vi.mock("./narrow", async (importOriginal) => ({ ...await importOriginal<object>(), useNoRoomBeside: () => narrow }));
let sideChat = false;
vi.mock("./panelLayout", async (importOriginal) => ({ ...await importOriginal<object>(), usePanelOpen: (panel: string) => [panel === "sideChat" && sideChat, () => {}] }));
// These fill in with effects, which don't run here. The timeline shows what waits for the user, and what it's given is kept.
let timeline: Record<string, unknown> = {};
vi.mock("./Timeline", async (importOriginal) => {
  const real = await importOriginal<typeof import("./Timeline")>();
  return { ...real, Timeline: (props: { approvals: ApprovalRequest[] }) => {
    timeline = { ...props };
    return props.approvals.map((request) => createElement(real.PendingApproval, { key: request.id, request }));
  } };
});
const turn = (n: number) => [{ kind: "user", text: `Do ${n}` }, { kind: "reply", blocks: [{ type: "text", text: "Done." }], id: `r${n}`, sessionId: "s" }, { kind: "turn-end", ok: true }];
const DONE = [...turn(1), ...turn(2)];
let events: unknown[] = [];
let queue: unknown = null;
// A preview's links go by the thread it's in, which is all that's looked at here.
vi.mock("./Attachments", async (importOriginal) => ({ ...await importOriginal<object>(), AttachmentList: ({ attachments }: { attachments: unknown[] }) => attachments.length ? `files of ${useContext(LinksContext).threadId}` : null }));
const happened = (...all: unknown[]) => (events = all.map((event, i) => ({ threadId: "t1", seq: i + 1, at: i, event })));
vi.mock("./state", async (importOriginal) => ({
  ...await importOriginal<object>(),
  useThreadEvents: () => ({ events, loaded: true, missing: null, gaps: null, retry() {}, loadOutput() {} }),
  useQueueLoad: () => ({ queue, missing: null }),
}));
vi.mock("./turnChanges", async (importOriginal) => ({ ...await importOriginal<object>(), useTurnChanges: () => events.map((e) => ({ seq: (e as { seq: number }).seq, problem: null, files: 0 })) }));

const settings = { providers: ["claude"], collapseToolCalls: true, intermediateText: "show", editor: "vscode", terminal: "terminal", usageStopPercent: null, voice: { dictation: true, readAloud: true } } as unknown as Settings;
const base = {
  id: "t1", projectId: "p", title: "Investigate sync", provider: "claude", model: "claude-haiku-5-5", status: "idle", workspace: "local", worktreePath: null, cwd: "/demo", branch: null,
  settledAt: null, snoozedUntil: null, permissionMode: "auto", effort: "low", links: [], parentId: null, costUsd: 0, sessionId: "s", createdAt: 1, activityAt: 1,
} as unknown as Thread;
const studio: PairedHost = { name: "Studio", blocked: false, offline: false, viewOnly: false };

beforeEach(() => {
  [events, queue, narrow, sideChat] = [[], null, null, false];
  vi.stubGlobal("window", { nimis: {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem() {} });
});

function page(host?: PairedHost, thread: Partial<Thread> = {}, extra: object = {}) {
  const html = renderToStaticMarkup(createElement(TooltipProvider, null, createElement(ThreadView, {
    thread: { ...base, ...thread, ...(host && { id: pairedId("trust", "t1") }) }, host, acknowledgeReply: false, automaticReading: false, repo: null, titling: false, compacting: false,
    approvals: [], tasks: undefined, usage: {}, settings, loadRemoteImages: false, commands: createRef(), family: null, onFork() {}, onOpenThread() {}, onOpenStorage() {}, ...extra,
  } as never)));
  /** Every button by name, with whether it can be used. */
  const buttons = Object.fromEntries([...html.matchAll(/<button[^>]*?>/g)].flatMap(([tag]) => {
    const name = /aria-label="([^"]*)"/.exec(tag)?.[1];
    return name ? [[name, !/ disabled=""/.test(tag)]] : [];
  }));
  return { html, buttons };
}

it("has every header and message box control of a thread here on a linked computer's, and names the computer", () => {
  const [here, there] = [page(), page(studio)];
  expect(Object.keys(here.buttons)).toEqual(expect.arrayContaining(["Show changes", "Show side chat", "Commit &amp; PR", "Settle thread", "More actions"]));
  expect(there.buttons).toEqual(here.buttons);
  expect(there.html).toContain("This thread runs on Studio");
  expect(here.html).not.toContain("This thread runs on");
  const waiting = { status: "running", resumeWait: "busy" } as const;
  expect(page(studio, waiting).html).toContain("Waiting to resume: Studio is low on memory");
  expect(page(studio, waiting).html).not.toContain("this computer is low");
  expect(page(undefined, waiting).html).toContain("Waiting to resume: this computer is low on memory");
});

it("jumps to earlier turns and searches the chat of a linked computer's thread too, except on an older one's simpler page", async () => {
  const { Timeline } = await vi.importActual<typeof import("./Timeline")>("./Timeline");
  happened(...DONE);
  const shown = (extra: object) => renderToStaticMarkup(createElement(TooltipProvider, null, createElement(Timeline, {
    threadId: pairedId("trust", "t1"), title: "", agent: "Claude", loaded: true, events, approvals: [], turns: [], forks: [], forkSeqs: new Set(), intermediateText: "show", onError() {}, ...extra } as never)));
  for (const threadId of ["t1", pairedId("trust", "t1")]) for (const control of ["Turn timeline", "Search chat"]) expect(shown({ threadId })).toContain(`aria-label="${control}"`);
  expect(shown({ paired: { partial: null, tasks: new Set() } })).not.toContain("Search chat");
});

it("leaves focus alone when a panel's text is clicked, so typing and scrolling stay with the panel", () => {
  [narrow, sideChat] = [false, true];
  for (const host of [undefined, studio]) {
    const { html } = page(host);
    // What it's in, from the page down.
    const within: string[] = [];
    for (const [tag, close, name] of html.slice(0, html.indexOf("data-side-chat")).matchAll(/<(\/?)([a-z][a-z0-9]*)[^>]*>/g)) {
      if (close) within.splice(within.findLastIndex((open) => open.startsWith(`<${name}`)));
      else if (!/^(input|img|br|hr)$/.test(name) && !tag.endsWith("/>")) within.push(tag);
    }
    expect(html).toContain("data-side-chat");
    expect(within.length).toBeGreaterThan(1);
    expect(within.filter((tag) => /tabindex/i.test(tag))).toEqual([]);
  }
});

it("offers the servers a thread's commands started on its own computer, while it can be told", () => {
  vi.stubGlobal("location", { hostname: "localhost" });
  const chip = (host?: PairedHost) => page(host, { listeningPorts: [3000] }).html.split("<button").find((part) => part.includes("localhost:"))!.split("</button>")[0];
  expect(chip()).not.toMatch(/Studio| disabled=""/);
  expect(chip(studio)).toMatch(/^(?!.* disabled="").*on Studio/s);
  expect(chip({ ...studio, blocked: true, offline: true })).toContain(' disabled=""');
});

it("keeps the page while the computer is away, says so and holds what acts on it", () => {
  const { html, buttons } = page({ ...studio, blocked: true, offline: true, notice: "Can’t reach Studio." });
  expect(html).toContain("Can’t reach Studio.");
  expect(html).toContain("· Offline");
  expect([html.includes("Double-click to rename"), page(studio).html.includes("Double-click to rename")]).toEqual([false, true]);
  expect(html).toContain("<textarea");
  expect(buttons).toMatchObject({ "Settle thread": false, "Commit &amp; PR": false, "Show changes": true, "Link an issue, PR or ticket": false });
  expect(html).not.toContain("I’ve checked");
  expect(page({ ...studio, unconfirmed: { text: "May not have arrived.", onChecked() {} } }).html).toMatch(/May not have arrived\.[\s\S]*I’ve checked/);
  // Offline, there's nothing to check it against yet.
  expect(page({ ...studio, blocked: true, offline: true, notice: "Can’t reach Studio.", unconfirmed: { text: "May not have arrived.", onChecked() {} } }).html).toMatch(/Can’t reach Studio\.[\s\S]*May not have arrived\.[\s\S]*<button[^>]* disabled=""[^>]*>I’ve checked/);
});

it("holds what acts on earlier messages and the queue while the computer is away or a message is unsure", () => {
  const away = { ...studio, blocked: true, offline: true };
  const unsure = { ...studio, unconfirmed: { text: "May not have arrived.", onChecked() {} } };
  /** What the timeline offers on its messages. */
  const offers = (host?: PairedHost) => {
    page(host);
    return { forks: (timeline.forkSeqs as Set<number>).size, rollbacks: (timeline.rollbackSeqs as Set<number>).size, undo: timeline.undoSeq, resend: !!timeline.onResend, reply: !!timeline.onReply };
  };
  happened(...DONE);
  expect(offers()).toEqual({ forks: 2, rollbacks: 1, undo: null, resend: true, reply: true });
  expect(offers(studio)).toEqual(offers());
  // A reply is only a draft until it's sent.
  expect(offers(away)).toEqual({ forks: 0, rollbacks: 0, undo: null, resend: false, reply: true });
  // Only what could send the message twice waits until the user has checked.
  expect(offers(unsure)).toEqual({ ...offers(), resend: false });
  happened(...DONE, { kind: "rolled-back", to: 3, prompt: "two" });
  expect([offers().undo, offers(studio).undo, offers(away).undo]).toEqual([7, 7, null]);

  queue = { threadId: "t1", paused: null, items: [{ id: "q1", threadId: "t1", text: "later", attachments: [{ kind: "file", name: "a.md", path: "/x/a.md", size: 1 }], position: 0, createdAt: 1, editor: null, sending: false }] };
  const used = (host?: PairedHost) => {
    const { buttons } = page(host);
    return ["Pause queue", "Edit", "Remove"].map((name) => buttons[name]);
  };
  expect([used(), used(studio), used(away), used(unsure)]).toEqual([[true, true, true], [true, true, true], [false, false, false], [true, true, true]]);
  // A link in a file waiting to be sent there leads to that computer too.
  expect(page(studio).html).toContain(`files of ${pairedId("trust", "t1")}`);
  // Stop stays, as an unsure message doesn't stop the turn being stopped.
  const running = (host?: PairedHost) => page(host, { status: "running" }).html;
  for (const host of [undefined, studio, unsure, away]) expect(running(host)).toContain('aria-label="Stop"');
  const stop = (host?: PairedHost) => !/<fieldset[^>]* disabled=""[^>]*>(?:(?!<\/fieldset>)[\s\S])*aria-label="Stop"/.test(running(host));
  expect([stop(studio), stop(unsure), stop(away)]).toEqual([true, true, false]);
});

it("offers to steer a linked computer's turn when that computer says it can, whatever waits in the queue", () => {
  const asks = (host?: PairedHost) => /placeholder="([^"]*)"/.exec(page(host, { status: "running" }).html)![1];
  queue = { threadId: "t1", paused: "You paused the queue.", items: [] } as never;
  expect([asks({ ...studio, canSteer: true }), asks(studio)]).toEqual(["Add to what Claude is doing…", expect.stringContaining("Queue a follow-up")]);
  expect(asks()).toContain("Queue a follow-up");
  // The buttons say so too, and here too it's the queue that decides.
  const sends = (host?: PairedHost) => Object.keys(page(host, { status: "running" }).buttons).filter((name) => /Queue (for|until)|Steer|Send to/.test(name));
  expect([sends({ ...studio, canSteer: true }), sends(studio)]).toEqual([["Queue until you resume", "Steer the current turn"], ["Queue until you resume"]]);
  queue = null;
  expect(asks()).toBe("Add to what Claude is doing…");
});

it("uses the viewing computer's setting for each running role, here and on linked computers", () => {
  for (const host of [undefined, { ...studio, canSteer: true }]) {
    for (const assistant of [false, true]) {
      for (const worker of ["steer", "queue"] as const) {
        const here: Settings = { ...settings, workerAction: worker, assistantAction: worker === "steer" ? "queue" : "steer" };
        const options = { settings: host ? withOwnerSettings(here, {}) : here };
        const { html } = page(host, { assistant, status: "running" }, options);
        const steer = assistant ? worker === "queue" : worker === "steer";
        expect(html).toContain(steer ? "Add to what Claude is doing" : "Queue a follow-up");
        expect(html.match(/<button[^>]*aria-keyshortcuts="Enter"[^>]*>/)?.[0]).toContain(steer ? "Steer the current turn" : "Queue for after this turn");
        expect(page(host, { assistant }, options).buttons).toHaveProperty("Send");
      }
    }
  }
});

it("holds written review comments while they can't be sent", async () => {
  const { ReviewComments, updateBatch } = await import("./ChangesPanel");
  updateBatch("t1", [{ quotes: [], body: "Rename this", source: "Changes" }]);
  const sends = (locked: boolean) => {
    const html = renderToStaticMarkup(createElement(ReviewComments, { id: "t1", locked, selection: [], select() {}, source: "Changes", edit: true, editor() {}, onQuote() {} }));
    const [button] = /<button(?:(?!<button)[\s\S])*Send 1 to thread/.exec(html)!;
    return !button.includes(' disabled=""');
  };
  expect([sends(false), sends(true)]).toEqual([true, false]);
  updateBatch("t1", []);
});

it("offers nothing that acts when the computer only shares to view", () => {
  const { html, buttons } = page({ ...studio, blocked: true, viewOnly: true });
  expect(html).toContain("Studio only shares its threads to view");
  expect(html).not.toContain("<textarea");
  expect(Object.keys(buttons)).not.toContain("Show side chat");
  expect(buttons).toMatchObject({ "Settle thread": false, "Show changes": true });
});

it("leaves an assistant's memory and tracking to its own computer", () => {
  const assistant = { assistant: true, assistantId: "a1" } as Partial<Thread>;
  const text = (host?: PairedHost) => page(host, assistant).html.replace(/<[^>]*>/g, " ");
  for (const label of [/Memory/, /Watching/]) {
    expect(text()).toMatch(label);
    expect(text(studio)).not.toMatch(label);
  }
});

/** The page of a thread on Studio as App renders it, once its conversation has been read. */
async function linked(patch: Partial<DesktopState> = {}, { control = true, error = "", failed }: { control?: boolean; error?: string; failed?: string } = {}) {
  const { PairedThread } = await import("./PairedThread");
  vi.stubGlobal("document", { hasFocus: () => true, addEventListener() {}, removeEventListener() {} });
  const directory = { grant: "g", control, projects: [{ id: "p", name: "demo", path: "/demo" }], threads: [{ ...base }], tasks: {} } as unknown as DesktopDirectory;
  const peer = { trustId: "trust", device: "studio-device", name: "Studio", online: true, features: [PAIRED_CALLS_FEATURE], directory } as unknown as DesktopState;
  const conversation = {
    thread: { ...base, status: "awaiting-approval" }, approvals: [{ id: "a1", threadId: "t1", toolName: "Bash", input: { command: "ls" } }], partial: null, more: false, turns: [],
    queue: { threadId: "t1", paused: null, items: [] },
    page: { platform: "linux", compacting: false, tasks: null, totals: null, sideChat: null, browser: null, settings: { providers: ["codex", "claude"], editor: "cursor", usageStopPercent: 50 }, usage: { claude: { at: Date.now(), windows: [{ id: "seven_day", utilization: 0.8, resetsAt: Date.now() + 3_600_000, status: "allowed" }] } } },
  };
  withPairedThreads({ onEvent: () => () => {}, desktop: async () => { if (failing) throw new Error(failing); return { events: [], conversation }; } } as never);
  // Read afresh, as it's kept between pages.
  setPairedPeers([]);
  setPairedPeers([peer]);
  let failing: string | undefined;
  const session = pairedSession(pairedId("trust", "t1"));
  await session.load();
  failing = failed;
  if (failed) {
    const close = session.open();
    await vi.waitFor(() => expect(session.get().error).toBe(failed));
    close();
  }
  const now = { ...peer, ...patch };
  setPairedPeers([now]);
  return renderToStaticMarkup(createElement(TooltipProvider, null, createElement(PairedThread, {
    id: "t1", peer: now, directory, error, open() {}, onOpenReading() {}, settings, attentionSettings: settings, loadRemoteImages: false, commands: createRef(), onStatus() {}, onFork() {},
  } as never)));
}

it("offers a linked thread's approvals and Stop, and holds them while its computer is away", async () => {
  /** Whether the button can be used, and whether the reason can be written. */
  const state = (html: string) => {
    const inside = (find: RegExp) => { const at = html.search(find); return { off: html.slice(0, at).search(/<fieldset[^>]* disabled=""[^>]*>(?![\s\S]*<\/fieldset>)/) >= 0, tag: html.slice(html.lastIndexOf("<", at), html.indexOf(">", at)) }; };
    const can = (find: RegExp) => { expect(html).toMatch(find); const { off, tag } = inside(find); return !off && !/ disabled=""/.test(tag); };
    return { allow: can(/(?<=<button[^>]*>)Allow/), stop: can(/aria-label="Stop"/), reason: can(/placeholder="Reason for denying/) };
  };
  expect(state(await linked())).toEqual({ allow: true, stop: true, reason: true });
  const away = await linked({ online: false });
  expect(away).toContain("Can’t reach Studio.");
  // What's being written stays where it is: turning its field off would send the rest to the message box.
  expect(state(away)).toEqual({ allow: false, stop: false, reason: true });
  // Also when the computers can't be asked about, or only this thread can't be read.
  expect(state(await linked({}, { error: "Not now." }))).toEqual({ allow: false, stop: false, reason: true });
  const failed = await linked({}, { failed: "Refused." });
  expect(failed).toMatch(/Can’t reach Studio\.[^<]* Refused\./);
  expect(state(failed)).toEqual({ allow: false, stop: false, reason: true });
  // One that only shares to view never offers them.
  const viewOnly = await linked({}, { control: false });
  expect(viewOnly).toContain("Studio only shares its threads to view");
  expect(viewOnly).not.toContain('aria-label="Stop"');
  expect(viewOnly).toMatch(/<button[^>]* disabled=""[^>]*>Settle|aria-label="Settle thread"[^>]* disabled=""|disabled=""[^>]*aria-label="Settle thread"/);
  expect(viewOnly).toMatch(/<fieldset[^>]* disabled=""[^>]*>(?:(?!<\/fieldset>)[\s\S])*>Allow</);
});

it("goes by the usage and settings of the thread's computer, not this one's", async () => {
  // This one doesn't stop work at any share of its usage. Studio does, at half, and has used more.
  expect(settings.usageStopPercent).toBeNull();
  expect(await linked()).toMatch(/Threads using this Claude Code plan are stopped: [^<]* 80%, and Settings on Studio say to stop at 50%/);
});

it("shows no accounts on a linked computer's pages, neither its own nor this one's", () => {
  const accounts = (["claude", "claude:x"] as const).map((key, i) => ({ key, provider: "claude" as const, label: ["Home", "Work"][i]!, automatic: true, off: false, checked: true }));
  const here = { ...settings, accounts, usageStopPercent: 90 };
  const shown = (host?: PairedHost) => page(host, {}, { settings: host ? withOwnerSettings(here, { usageStopPercent: 80 }) : here, usage: { claude: { at: Date.now(), windows: [{ id: "seven_day", utilization: 0.85, resetsAt: null, status: "allowed" }] } } }).html;
  expect(shown()).toContain("Claude Code account:");
  expect(shown()).not.toMatch(/Nimis stopped|are stopped/);
  expect(shown(studio)).not.toContain("Claude Code account:");
  expect(shown(studio)).toMatch(/Threads using this Claude Code plan are stopped: its [\w-]+ limit is at 85%, and Settings on Studio say to stop at 80%/);
});

it("says whose settings a sidebar row's ticket needs", async () => {
  const { RowLinks } = await import("./Links");
  const link = { id: "l", threadId: "t1", kind: "jira", ref: "ABC-1", url: null, title: null, state: null, role: null };
  const row = (machine: string | null, count = 1) => renderToStaticMarkup(createElement(RowLinks, { links: Array.from({ length: count }, (_, i) => ({ ...link, id: `l${i}`, ref: `ABC-${i}` })), repo: null, machine } as never));
  expect(row("Studio")).toMatch(/title="[^"]*Studio/);
  expect(row("Studio", 9)).not.toMatch(/title="[^"]*this computer/);
  expect(row(null)).not.toContain("Studio");
});

it("names the dashboard an unread answer is on", async () => {
  const { ItemList } = await vi.importActual<typeof import("./Timeline")>("./Timeline");
  setPairedPeers([{ trustId: "trust", device: "studio-device", name: "Studio", online: true, features: [PAIRED_CALLS_FEATURE] } as unknown as DesktopState]);
  const text = (threadId: string) => renderToStaticMarkup(createElement(TooltipProvider, null, createElement(ItemList as never, {
    items: [{ kind: "user", key: "1", text: "Big", unread: { uuid: "u" }, dashboardAnswers: [{ id: "q" }] }], liveAfter: null, days: false, ctx: { threadId, undone: [], intermediateText: "show" },
  } as never)));
  expect(text("t1")).toContain("See the dashboard for this answer");
  expect(text(pairedId("trust", "t1"))).toContain("See the dashboard on Studio for this answer");
});

it("opens a server a command started in its own computer's browser, once that can be told", async () => {
  const { ItemList } = await vi.importActual<typeof import("./Timeline")>("./Timeline");
  setPairedPeers([{ trustId: "trust", device: "studio-device", name: "Studio", online: true, features: [PAIRED_CALLS_FEATURE] } as unknown as DesktopState]);
  const button = (threadId: string, held?: boolean) => {
    const list = createElement(TooltipProvider, null, createElement(ItemList as never, {
      items: [{ kind: "tools", key: "1", tools: [{ key: "1", id: "b", name: "Bash", at: 1, input: { command: "pnpm dev" }, denied: false, result: { text: "ready on http://localhost:3000/", isError: false } }] }],
      liveAfter: null, days: false, ctx: { threadId, undone: [], intermediateText: "show", collapseToolCalls: "none", approvalFor: new Map(), revealed: new Map(), toolOverrides: new Map(), timeline: { agents: new Map() }, reveal() {}, onOpenLocal() {} },
    } as never));
    const html = renderToStaticMarkup(held === undefined ? list : createElement(Owner.Provider, { value: { device: "studio-device", trustId: "trust", grant: "g", disabled: false, held } }, list));
    return html.split("<button").find((part) => part.includes("Open <span"))!.split("</button>")[0];
  };
  const there = pairedId("trust", "t1");
  expect(button("t1")).not.toMatch(/on Studio| disabled=""/);
  expect(button(there, false)).toMatch(/^(?!.* disabled="").* on Studio$/s);
  expect(button(there, true)).toMatch(/ disabled="".* on Studio$/s);
});

it("doesn't send a draft again until an unsure message has been checked", () => {
  const sends = (host?: PairedHost) => {
    const id = host ? pairedId("trust", "t1") : "t1";
    drafts.set(threadDraftKey(id), "Again");
    const { buttons } = page(host);
    drafts.set(threadDraftKey(id), "");
    return buttons.Send;
  };
  expect([sends(), sends(studio), sends({ ...studio, unconfirmed: { text: "May not have arrived.", onChecked() {} } })]).toEqual([true, true, false]);
});

it("says on a linked thread's page that its last message is unsure, wherever that was sent from", async () => {
  expect(await linked()).not.toContain("I’ve checked");
  unsure.set(pairedId("trust", "t1"), "It may not have arrived.");
  expect(await linked()).toMatch(/It may not have arrived\.[\s\S]*I’ve checked/);
  unsure.set(pairedId("trust", "t1"), null);
});

it("offers a new thread there only once its settings are here, and where it can start one", async () => {
  const { PairedNewThread } = await import("./PairedThread");
  const directory = { grant: "g", control: true, projects: [{ id: "p", name: "demo", path: "/demo" }], threads: [{ ...base }], tasks: {} } as unknown as DesktopDirectory;
  const peer = { trustId: "trust", device: "studio-device", name: "Studio", online: true, features: [PAIRED_CALLS_FEATURE], directory } as unknown as DesktopState;
  setPairedPeers([peer]);
  const text = (extra: object, there = directory) => renderToStaticMarkup(createElement(TooltipProvider, null, createElement(PairedNewThread, { peer, directory: there, error: "", open() {}, projectId: "p", request: 0, settings, ...extra } as never)));
  // Nothing is offered from this computer's settings while Studio's are on their way.
  expect(text({})).toContain("Loading…");
  expect(text({ peer: { ...peer, online: false } })).toContain("Can’t reach Studio. Its settings for new threads will load");
  expect(text({ projectId: "gone" })).toContain("Project unavailable on Studio");
  expect(text({}, { ...directory, control: false })).toContain("Studio only shares its threads to view");
});

it("names the linked computer wherever a new thread or fork says what it does, and holds Start while it can't be reached", () => {
  const markup = (extra: object) => renderToStaticMarkup(createElement(TooltipProvider, null, createElement(NewThread, {
    draftKey: "new:x", project: { id: pairedId("trust", "p"), name: "demo", path: "/demo" }, request: 0, templates: [], templatesLoaded: true, projects: [], usage: {}, machine: "Studio",
    settings: { ...settings, branchPrefix: "me/", defaultModel: "claude-haiku-5-5", defaultEffort: "low", defaultPermissionMode: "auto", voiceModel: "off" }, ...extra,
  } as never)));
  const html = (extra: object) => markup(extra).replace(/<[^>]*>/g, "");
  drafts.set("new:x", "Do it");
  const start = (extra: object) => !/<button[^>]*disabled=""[^>]*aria-label="Start thread"|<button[^>]*aria-label="Start thread"[^>]*disabled=""/.test(markup(extra));
  expect([start({}), start({ held: true })]).toEqual([true, false]);
  expect(html({ workspace: "worktree" })).toContain("Creates a me/… branch on Studio from the latest default branch.");
  expect(html({ workspace: "local" })).toContain("Runs directly in /demo on Studio.");
  const fork = html({ fork: { thread: { ...base, id: pairedId("trust", "t1") }, seq: 1 } });
  expect(fork).toContain("What should the fork of Investigate sync try on Studio?");
  expect(fork).toContain("Creates a me/… branch on Studio from the commit");
});

it("says what's on the other computer rather than opening it here", async () => {
  const there = pairedId("trust", "t1");
  setPairedPeers([{ trustId: "trust", device: "studio-device", name: "Studio", online: true, features: [PAIRED_CALLS_FEATURE] } as unknown as DesktopState]);
  vi.stubGlobal("location", { hostname: "localhost" });
  const [{ DevServerChips }, { attachmentPreview }, { openInLabel }, { BrowserPanel }, { PAIRED_DOWNLOAD_BYTES }] =
    await Promise.all([import("./DevServers"), import("./Attachments"), import("./threadActions"), import("./BrowserPanel"), import("@shared/pairedCalls")]);
  const link = (markdown: string) => renderToStaticMarkup(createElement(LinksContext.Provider, { value: { repo: null, links: [], jiraSites: [], threadId: there } }, createElement(MessageResponse, { components: RESPONSE_COMPONENTS }, markdown)));
  expect(link("[notes](file:///x/a.md)")).toContain("<button");
  expect(link("[the app](http://localhost:5173/a)")).toMatch(/^(?!.*(?:<button|href=)).*the app.*\(on Studio\)/s);
  for (const host of ["127.0.0.1", "127.1", "localhost.", "app.localhost", "0.0.0.0", "[::1]", "[::]", "[::ffff:127.0.0.1]"]) expect(link(`[the app](http://${host}:5173/a)`), host).not.toContain("href=");
  for (const url of ["https://example.com/localhost", "https://localhost.example.com", "http://192.168.1.20:5173"]) expect(link(`[docs](${url})`), url).toContain("href=");
  expect(link("[app](file:///x/a.zip)")).toMatch(/^(?!.*(?:<button|href=)).*\(on Studio\)/s);
  const group = (id: string) => paletteGroups({
    page: null, search: "", projects: [], threads: [], currentThread: { ...base, id }, view: null, titling: new Set(), compacting: new Set(), attention: [], settings: { ...settings, editor: "vscode" },
    threadSettings: { ...settings, editor: "cursor", providers: ["claude", "codex"] }, templates: [], defaultProjectId: null, sidebar: { hidden: false },
  } as never).flatMap((g) => g.items);
  const labels = group(there).map((item) => item.label);
  // The other computer's own editor, on its screen, and nothing it doesn't take from here.
  expect(labels).toEqual(expect.arrayContaining([expect.stringMatching(/Cursor on Studio$/)]));
  expect([labels.some((l) => /other computers/.test(l)), group("t1").some((i) => /other computers/.test(i.label))]).toEqual([false, true]);
  const text = (element: ReactElement) => renderToStaticMarkup(createElement(TooltipProvider, null, element));
  // Its browser opens a port's page, even from where this computer's own ports can't be shown.
  vi.stubGlobal("location", { hostname: "192.168.1.20" });
  const chip = (locked: boolean) => text(createElement(DevServerChips, { ports: [3000], machine: "Studio", locked, onOpen() {} }));
  expect([chip(false), chip(true)]).toEqual([expect.stringMatching(/<button(?![^>]* disabled="").*\(on Studio\)/s), expect.stringMatching(/<button[^>]* disabled="".*\(on Studio\)/s)]);
  expect(openInLabel(there, "terminal", null)).toMatch(/ on Studio$/);
  const file = (size: number, id: string) => attachmentPreview({ kind: "file", name: "a.md", path: "/x/a.md", size }, id, true);
  expect([file(PAIRED_DOWNLOAD_BYTES, there)?.open, file(PAIRED_DOWNLOAD_BYTES + 1, there)?.open, file(PAIRED_DOWNLOAD_BYTES + 1, "t1")?.open]).toEqual([expect.any(Function), undefined, expect.any(Function)]);
  const browser = text(createElement(BrowserPanel, {
    threadId: there, state: { threadId: there, url: "http://localhost:3000", title: "Demo", display: "frame", viewport: "fit", error: null }, missing: null, tab: false, onHide() {}, onError() {},
  } as never));
  expect(browser).toContain("This page shows on Studio.");
  const none = (id: string) => text(createElement(BrowserPanel, { threadId: id, state: null, missing: null, tab: false, onHide() {}, onError() {} } as never));
  expect(none(there)).toContain("to open it on Studio’s screen");
  expect(none("t1")).toContain("Pages opened by the agent also appear here.");
  expect(browser).not.toContain("<iframe");
});
