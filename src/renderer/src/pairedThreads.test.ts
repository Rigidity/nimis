import { PEER_PREFIX, withSenderNote } from "@shared/threadRefs";
import { chosenStep } from "@shared/watchNote";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { QueuedMessage, Settings, Thread, ApprovalRequest, ThreadEvent, TurnChanges } from "@shared/types";
import { pruneLimited, DesktopSettings, DesktopWork, FETCH_GIVE_UP_MS, FOLDED_REFRESH_MS, type LimitedView, LimitedRows, LimitedThread, MacStatus, PairedActions, currentLimited, limitedRows, limitedTargets, mergeLimited, peerRoute } from "./Desktops";
import { needsLimitedView, remoteClient } from "./sidebarLayout";
import { PendingApproval, Timeline } from "./Timeline";
import { queuedResends } from "./timelineItems";

const base: DesktopState = {
  device: "b", trustId: "t", id: "a", name: "Studio", url: "Second desktop", online: true, features: ["decisions/1"],
  jobs: [], projects: [], lan: { enabled: false, discovery: false, addresses: [], discovered: [] }, peerSharing: "legacy",
};
const thread = {
  id: "remote", title: "Investigate sync", settledAt: null, projectId: "p", status: "awaiting-approval", provider: "claude",
} as Thread;
const layout = { flags: { "peer/thread-pin/i": true, "peer/thread-pin/old": true }, orders: {}, flag() {}, order() {} };
const request = { threadId: thread.id, id: "a", toolUseId: "tool", toolName: "Bash", input: { command: "echo hello" } } as ApprovalRequest;
const view = { threads: [thread], approvals: [request], projects: [{ id: "p", name: "app" } as Project] };

it("fetches basic thread lists only for Macs without full sharing, or for every Mac on a Remote access client", () => {
  const directory = { projects: [], threads: [], approvals: [] } as never;
  expect(needsLimitedView(base, false)).toBe(true);
  expect(needsLimitedView({ ...base, peerSharing: "off" }, false)).toBe(false);
  expect(needsLimitedView({ ...base, online: false }, false)).toBe(false);
  expect(needsLimitedView({ ...base, features: [] }, false)).toBe(false);
  expect(needsLimitedView({ ...base, directory }, false)).toBe(false);
  // Full sharing that's still connecting waits for its directory instead of flashing a basic list.
  const full = { ...base, peerSharing: "control" as const, features: ["decisions/1", "threads/1"] };
  expect(needsLimitedView(full, false)).toBe(false);
  expect(needsLimitedView({ ...full, peerSharing: "view" }, false)).toBe(false);
  expect(needsLimitedView({ ...full, features: ["decisions/1"] }, false)).toBe(true);
  // A phone never receives directories, so it lists every reachable Mac's basic threads.
  expect(needsLimitedView(full, true)).toBe(true);
  expect(remoteClient({ ...base, localName: "Desk" })).toBe(false);
  expect(remoteClient(base)).toBe(true);
});

it("keeps a failed refresh's last list as stale, and drops it when sharing or the Mac changes", () => {
  const other = { ...base, trustId: "u", device: "c" };
  const first = mergeLimited(mergeLimited({}, base, view, 1), other, undefined, 2);
  expect(first.t).toMatchObject({ view, stale: false, at: 1 });
  expect(first.u).toMatchObject({ view: undefined, stale: true, at: 2 });
  // Each Mac's result lands on its own, and a Mac that wasn't fetched (a folded section) keeps its last list.
  const failed = mergeLimited(first, base, undefined, 3);
  expect(failed.t).toMatchObject({ view, stale: true, at: 3 });
  expect(failed.u).toBe(first.u);
  expect(mergeLimited(failed, base, view, 4).t).toMatchObject({ view, stale: false });
  // A fetch given up on that answers after a newer one never moves the list back.
  const newer = mergeLimited(first, base, { ...view, threads: [] }, 5);
  expect(mergeLimited(newer, base, view, 4)).toBe(newer);
  expect(mergeLimited(newer, base, undefined, 4)).toBe(newer);
  // A Mac that goes offline or stops sharing keeps its list only as stale, so reconnecting never shows it as current.
  const desk = { ...base, localName: "Desk" };
  expect(pruneLimited(first, { ...desk, peers: [base, other] })).toBe(first);
  const pruned = pruneLimited(first, { ...desk, peers: [{ ...base, online: false }] });
  expect(pruned.t).toMatchObject({ view, stale: true, at: 1 });
  expect(currentLimited({ ...desk, peers: [base] }, pruned, false).t).toMatchObject({ view, stale: true });
  expect(mergeLimited(first, { ...base, peerSharing: "view" }, undefined, 4).t).toMatchObject({ view: undefined, stale: true });

  const state = { ...base, localName: "Desk", peers: [base] };
  expect(currentLimited(state, first, false)).toEqual({ t: { view, stale: false, at: 1 } });
  expect(currentLimited(state, first, true)).toEqual({ t: { view, stale: true, at: 1 } });
  for (const changed of [{ ...base, peerSharing: "view" as const }, { ...base, online: false }, { ...base, peerSharing: "off" as const }])
    expect(currentLimited({ ...state, peers: [changed] }, first, false)).toEqual({});
  expect(currentLimited({ ...state, peers: [] }, first, false)).toEqual({});
});

it("lists a basic-sharing Mac's open threads and those awaiting an answer, and answers from the thread page", () => {
  const settled = { ...thread, id: "old", title: "Finished", settledAt: 1 } as Thread;
  const asking = { ...thread, id: "asking", title: "Settled but asking", settledAt: 1 } as Thread;
  const rowsView = { ...view, threads: [thread, settled, asking], approvals: [request, { ...request, id: "b", threadId: "asking" }] };
  const rows = renderToStaticMarkup(createElement(LimitedRows, { layout, mac: "peer", view: rowsView, selected: "remote", open: () => {} }));
  expect(rows).toContain("Investigate sync");
  expect(rows).toContain("Settled but asking");
  expect(rows).toContain("1 pending");
  expect(rows).toContain('aria-current="page"');
  expect(rows).not.toContain("Finished");
  const running = renderToStaticMarkup(createElement(LimitedRows, { layout, mac: "peer", view: { ...view, approvals: [], threads: [{ ...thread, status: "running" }, { ...thread, id: "i", title: "Quiet", status: "idle" }] }, selected: null, open: () => {} }));
  expect(running).toContain(">running<");
  expect(running).toMatch(/Quiet.*Unpin thread.*Investigate sync.*Pin thread/);
  expect(running).not.toContain(">idle<");

  const page = (stale: boolean, state = base, remote = false) =>
    renderToStaticMarkup(createElement(LimitedThread, { state, view, stale, remote, thread }));
  expect(page(false)).toContain("Investigate sync");
  expect(page(false)).toContain("Studio · b · app · awaiting-approval");
  expect(page(false)).toContain("Latest 20 messages");
  expect(page(false)).toContain("Update both computers for full history.");
  expect(page(false, base, true)).toContain("Open the desktop app for full history.");
  expect(page(false)).toContain("echo hello");
  expect(page(false)).not.toMatch(/<fieldset disabled/);
  expect(page(true)).toMatch(/<fieldset disabled/);
  expect(page(true)).toContain("Reconnecting…");
  expect(page(false, { ...base, peerSharing: "view" })).toMatch(/<fieldset disabled/);
  expect(page(false, { ...base, peerSharing: "view" })).toContain("View only. Answer requests on the owning computer.");
  expect(page(false)).not.toContain("View only.");
  // An assistant home's name never labels the page.
  const home = renderToStaticMarkup(createElement(LimitedThread, {
    state: base, view: { ...view, projects: [{ id: "p", name: "Private home", assistant: true } as Project] }, stale: false, remote: false, thread,
  }));
  expect(home).not.toContain("Private home");
});

it("keeps desktop work assignments, their lead, worker and cancel controls", () => {
  const job = {
    id: "job1", owner: "lead", project: "p", device: "b", title: "Fix tests", status: "running", reason: "Faster Mac",
    thread: "w", result: "Done", closed: false,
  };
  const jobs = [
    job,
    { ...job, id: "job2", title: "Closed one", closed: true },
    { ...job, id: "job3", title: "Stopped one", status: "stopped" },
    { ...job, id: "job4", title: "Stopping", pending: "stop" },
    { ...job, id: "job5", title: "Blocked stop", pending: "stop", status: "blocked" },
    { ...job, id: "job6", title: "Removed Mac", device: "gone" },
    { ...job, id: "job7", title: "Second Mac", device: "c", project: "q", owner: "deleted" },
  ];
  const second = { ...base, trustId: "u", device: "c", name: "Laptop", projects: [{ id: "q", name: "web", githubRepo: null, work: [] }] };
  const render = (peer: DesktopState) => renderToStaticMarkup(createElement(DesktopWork, {
    state: { ...base, localName: "Desk", peers: [peer, second], jobs }, threads: [{ id: "lead", title: "Lead thread" } as Thread], refresh() {}, openThread() {}, openPeer() {},
  }));
  const cards = (html: string) => Object.fromEntries(html.split('data-slot="card"').slice(1).map(c => [c.match(/<strong>([^<·]+)/)![1].trim(), c]));
  const html = render(base);
  for (const text of ["Desktop work", "Fix tests", "Studio", "Lead · Lead thread", "Result"]) expect(html).toContain(text);
  // Newest first, with closed work last.
  expect(html.indexOf("Second Mac")).toBeLessThan(html.indexOf("Fix tests"));
  expect(html.indexOf("Fix tests")).toBeLessThan(html.indexOf("Closed one"));
  const card = cards(html);
  expect(Object.keys(card)).toHaveLength(7);
  // Each job names its project as the worker's Mac knows it.
  expect(card["Second Mac"]).toContain("web · Laptop");
  // The lead's thread only opens while it exists here.
  expect(card["Fix tests"]).not.toMatch(/<button[^>]*disabled=""[^>]*>Lead/);
  expect(card["Second Mac"]).toMatch(/<button[^>]*disabled=""[^>]*>Lead · deleted/);
  for (const title of ["Fix tests", "Blocked stop"]) expect(card[title]).toContain("Cancel work");
  for (const title of ["Closed one", "Stopped one", "Stopping", "Removed Mac"]) expect(card[title]).not.toContain("Cancel work");
  expect(card["Fix tests"]).toContain("View worker");
  expect(card["Removed Mac"]).not.toContain("View worker");
  expect(card["Removed Mac"]).toContain("gone");
  // Only where the worker's thread can be opened: not offline, not sharing, or too old to list threads.
  for (const peer of [{ ...base, online: false }, { ...base, peerSharing: "off" as const }, { ...base, features: [] }])
    expect(cards(render(peer))["Fix tests"]).not.toContain("View worker");
  // A Mac sharing full history opens the worker's full conversation, and a phone its basic page.
  const fullPeer = { ...base, peerSharing: "control" as const, features: ["decisions/1", "threads/1"],
    directory: { projects: [], threads: [], approvals: [] } as never };
  expect(cards(render(fullPeer))["Fix tests"]).toContain("View worker");
  const phone = renderToStaticMarkup(createElement(DesktopWork, {
    state: { ...base, peers: [{ ...fullPeer, directory: undefined }], jobs: [job] }, threads: [], refresh() {}, openThread() {}, openPeer() {},
  }));
  expect(phone).toContain("View worker");
  expect(renderToStaticMarkup(createElement(DesktopWork, { state: { ...base, jobs: [] }, threads: [], refresh() {}, openThread() {}, openPeer() {} }))).toBe("");
});

it("shows each of the thread's approvals and disables them together", () => {
  const pair = { view: { threads: [thread], approvals: [request], projects: [], work: [] } };
  const approvals = [
    request,
    { ...request, id: "b", threadId: "other", input: { command: "unrelated" } },
    {
      ...request,
      id: "q",
      toolName: "AskUserQuestion",
      input: { questions: [{ question: "Which library?", options: [{ label: "Day.js" }] }] },
    },
  ];
  const render = (disabled: boolean) =>
    renderToStaticMarkup(createElement(PairedActions, { current: thread, view: { ...pair.view, approvals }, disabled }));
  for (const content of [render(false), render(true)]) {
    for (const text of ["echo hello", "Allow", "Deny", "Which library?", "Day.js", "Pick an answer, or say anything…"])
      expect(content).toContain(text);
    expect(content).not.toContain("unrelated");
  }
  expect(render(false)).not.toMatch(/^<fieldset disabled/);
  expect(render(true)).toMatch(/^<fieldset disabled/);
});

it("omits private PR controls for both paired participants in an active assignment", () => {
  const owner = { id: "lead", title: "Lead" } as Thread;
  const worker = {
    id: "worker",
    title: "Worker",
    status: "idle",
    links: [
      {
        threadId: "worker",
        kind: "github-pr",
        role: "implementing",
        ref: "org/app#42",
        state: "open",
        pr: { head: "abc" },
      },
    ],
  } as Thread;
  const view = {
    threads: [owner, worker],
    approvals: [],
    projects: [],
    work: [{ id: "id", ownerId: owner.id, assistant: false, threadIds: [worker.id], pr: "org/app#42", updatedAt: 2 }],
  };
  for (const current of view.threads) {
    const html = renderToStaticMarkup(createElement(PairedActions, { current, view, disabled: false }));
    expect(html).not.toMatch(/Private feedback|Request changes|Send privately/i);
  }
});

it("shows the backend's full approval input beside Allow, including subagent and prepared details", () => {
  const request = {
    threadId: "t",
    id: "a",
    toolUseId: "use",
    toolName: "Bash",
    agentId: "child",
    input: {
      command: "echo hello",
      description: "Check the workspace",
      dangerouslyDisableSandbox: true,
      additionalContext: { warning: "Database upgrade" },
    },
  } as ApprovalRequest;
  const html = renderToStaticMarkup(createElement(PendingApproval, { request, who: "Claude" }));
  for (const text of [
    "echo hello",
    "Check the workspace",
    "Database upgrade",
    "Dangerously disable sandbox</dt><dd class=\"min-w-0 whitespace-pre-wrap wrap-anywhere\">Yes",
    "Sub-agent",
    "Allow",
    "Deny",
  ])
    expect(html).toContain(text);
});

it("labels questions from outside the current Codex turn", () => {
  const request = {
    agentId: "external",
    id: "q",
    threadId: "t",
    toolName: "AskUserQuestion",
    toolUseId: "u",
    input: { questions: [{ question: "Proceed?", options: [{ label: "Yes" }] }] },
  };
  const html = renderToStaticMarkup(createElement(PendingApproval, { request, who: "Codex" }));
  expect(html).toContain("External agent");
  expect(html).not.toContain("Codex");
});

it("identifies a Codex reviewer without offering parent-only denial steering", () => {
  const request = { agentId: "codex-agent:child", id: "a", threadId: "t", toolName: "Bash", toolUseId: "u", input: { command: "pwd" } };
  const html = renderToStaticMarkup(createElement(PendingApproval, { request, who: "Review changes" }));
  expect(html).toContain("External agent · Review changes");
  expect(html).not.toContain("Reason for denying");
});

it("distinguishes simultaneous resumed Codex reviewer decisions on a paired desktop", () => {
  const current = { id: "t", provider: "codex" } as Thread;
  const approvals = ["review-a", "review-b"].map(id => ({
    id, agentId: "external", threadId: "t", toolName: "Bash", toolUseId: JSON.stringify([id, "same"]), input: { command: "pwd" },
  }));
  const view = { approvals, threads: [current], projects: [], work: [] };
  const html = renderToStaticMarkup(createElement(PairedActions, { current, view, disabled: false }));
  for (const request of approvals) {
    const orphan = renderToStaticMarkup(createElement(PendingApproval, { request, who: "Codex" }));
    expect(orphan).toContain("External agent · Reviewer " + request.id);
  }
  expect(html).toContain("External agent · Reviewer review-a");
  expect(html).toContain("External agent · Reviewer review-b");
});

import { sharedProject, RunOn, PeerQueue, PeerNotice } from "./PairedConversation";
import type { DesktopState } from "@shared/desktop";
import { type Project, USER_PAUSE } from "@shared/types";

it("joins only unique GitHub identities and makes remote-only projects, attention and targets visible", () => {
  const local = { id: "local", name: "demo", githubRepo: "org/demo" } as Project;
  const remote = { ...local, name: "clone", id: "remote", githubRepo: "Org/Demo" };
  expect(sharedProject(local, [local], [remote])).toBe(remote);
  expect(sharedProject(local, [local, local], [remote])).toBeUndefined();
  expect(sharedProject(local, [local], [remote, remote])).toBeUndefined();
  expect(sharedProject(local, [local], [{ ...local, githubRepo: null }])).toBeUndefined();
  const state = {
    url: "https://laptop.demo.ts.net", trustId: "peer", device: "other", online: false,
    name: "laptop", directory: { control: true, projects: [remote], threads: [
      { id: "local", title: "Needs a decision", projectId: remote.id, status: "awaiting-approval", settledAt: null, snoozedUntil: null },
    ] },
  } as DesktopState;
  const picker = renderToStaticMarkup(createElement(RunOn, { peers: [state], trustId: state.trustId, local: [local], localId: "local", here() {}, there() {} }));
  for (const text of ["This computer", "laptop", "peer/remote", "disabled"]) expect(picker).toContain(text);
  state.online = true;
  state.directory!.control = false;
  const removed = renderToStaticMarkup(createElement(RunOn, { peers: [state], trustId: state.trustId, local: [local], remoteId: "removed", here() {}, there() {} }));
  expect(removed).toMatch(/<option[^>]*disabled[^>]*value="peer\/removed"[^>]*selected[^>]*>Project unavailable on laptop/);

});

it("shows pending and paused work even when the host grants view only", () => {
  const queue = {
    threadId: "t", paused: "User stopped",
    items: [
      { text: "follow up", id: "m", threadId: "t", attachments: [], createdAt: 1, position: 1, editor: null, sending: true },
      { text: "", id: "f", threadId: "t", attachments: [{ kind: "file" as const, name: "notes.txt", size: 8, path: "/private/notes.txt" }],
        createdAt: 2, position: 2, editor: "host", sending: false },
    ],
  };
  const render = (control: boolean) => renderToStaticMarkup(createElement(PeerQueue, {
    queue, machine: "Studio", running: false, resume: control ? () => {} : undefined,
  }));
  expect(render(false)).toMatch(/2 queued.*Studio.*follow up.*Sending.*notes.txt.*Being edited.*User stopped/);
  expect(render(false)).not.toContain("/private");
  expect(render(false)).not.toContain("<button");
  expect(render(true)).toContain("Resume queue");
  // The user's own pause isn't a warning.
  const own = renderToStaticMarkup(createElement(PeerQueue, { queue: { ...queue, items: [], paused: USER_PAUSE }, machine: "Studio", running: true, resume: () => {} }));
  expect(own).toMatch(/You paused the queue. This turn finishes, then the queue waits..*Resume queue/);
  expect(own).not.toContain("text-warning");
});

it("explains offline retry without offering an ineffective refresh action", () => {
  const html = renderToStaticMarkup(createElement(PeerNotice, { error: "" }));
  expect(html).toMatch(/Offline.*Actions disabled.*retry automatically/);
  expect(html).not.toContain("<button");
});

it("uses two compact timeline selects with help for the current choices", async () => {
  const { TimelineSettings } = await import("./Settings");
  const render = (collapseToolCalls: Settings["collapseToolCalls"], intermediateText: Settings["intermediateText"]) =>
    renderToStaticMarkup(createElement(TimelineSettings, { draft: { collapseToolCalls, intermediateText }, set: () => {} }));
  const defaults = render("routine", "show");
  expect(defaults.match(/role="combobox"/g)).toHaveLength(2);
  expect(defaults).toContain('aria-label="Tool calls"');
  expect(defaults).toContain('aria-label="Intermediate text"');
  expect(defaults).not.toContain('role="radio');
  expect(defaults).toMatch(/Keep failures.*Show progress messages.*read reasoning/);
  expect(render("none", "after")).toMatch(/Show each call.*Fold updates/);
  expect(render("all", "hide")).toMatch(/Fold every call into steps.*one live status line/);
});

function renderPairedTimeline(event: ThreadEvent | ThreadEvent[], collapseToolCalls: Settings["collapseToolCalls"] | undefined,
  { control = false, running = false, intermediateText, approvals = [], partial = null, focus, turns, agent = "Codex", ...rollback }: {
    control?: boolean; running?: boolean; intermediateText?: Settings["intermediateText"]; approvals?: ApprovalRequest[];
    partial?: string | null; focus?: { seq: number }; turns?: TurnChanges[]; agent?: string;
    queuedResends?: string; gaps?: { after: number[]; reason: string }; onRetry?: () => void;
    rollbackSeqs?: ReadonlySet<number>; undoSeq?: number | null; onRollBack?: (seq: number) => void;
  } = {}) {
  const noop = () => {};
  return renderToStaticMarkup(createElement(Timeline, {
    loadOutput: undefined, threadId: "paired/trust/t", title: "Demo", agent, loaded: true, running, settingUp: false, compacting: false,
    readAloud: false, collapseToolCalls, intermediateText, focus, turns, onOpenTurn: noop, paired: { partial, tasks: new Set<string>() },
    events: [event].flat().map((event, i) => ({ threadId: "t", seq: i + 1, at: 1, event })),
    approvals, forks: [], forkSeqs: new Set<number>(), onFork: noop, onOpenLocal: noop, onOpenThread: noop, onError: noop,
    openAgent: null, onOpenAgent: noop, agentPanel: null, onDraftReply: control ? noop : undefined, onResend: control ? async () => true : undefined, ...rollback,
  }));
}

it("ends a busy chat with what's running, for how long and which messages wait for it", () => {
  const tool = (id: string, description: string) => ({ type: "tool" as const, id, name: "Bash", input: { command: "make", description } });
  const steer: ThreadEvent = { kind: "user", text: "Use the dev build" };
  const say: ThreadEvent = { kind: "reply", blocks: [{ type: "text", text: "Starting it." }] };
  const one: ThreadEvent = { kind: "reply", blocks: [tool("a", "Build the game")] };
  const two: ThreadEvent = { kind: "reply", blocks: [tool("a", "Build the game"), tool("b", "Lint")] };
  const text = (events: ThreadEvent[], options: Parameters<typeof renderPairedTimeline>[2] = {}) =>
    renderPairedTimeline(events, "routine", { running: true, agent: "Claude Code", ...options }).replace(/<span aria-hidden.*?<\/span><\/span><\/span>/g, "").replace(/<[^>]+>/g, "");

  // The events are from 1970, so it has run for long.
  expect(text([one])).toMatch(/Running: Build the game· \d+m \d+s$/);
  expect(text([one, steer])).toMatch(/\d+sThe agent will read the message above once this finishes or moves to the background\.$/);
  expect(text([two, steer, steer])).toMatch(/Build the game and 1 more· .*the 2 messages above once these finish or move to the background\.$/);
  // Claude's name is shorter on its own computer.
  expect(text([one, steer], { agent: "Claude" })).toContain("The agent will read the message above");
  // Codex may read them sooner.
  expect(text([one, steer], { agent: "Codex" })).toMatch(/Running: Build the game· \d+m \d+s$/);
  // With progress messages hidden, the latest one stays, until newer messages follow it.
  expect(text([say, one], { intermediateText: "hide" })).toMatch(/Starting it\.$/);
  expect(text([say, one, steer], { intermediateText: "hide" })).toMatch(/Running: Build the game· .*once this finishes or moves to the background\.$/);
  // Nothing is running while it waits for the user.
  const approval = { id: "x", threadId: "t", toolUseId: "a", toolName: "Bash", input: {} } as ApprovalRequest;
  expect(text([one, steer], { approvals: [approval] })).not.toMatch(/Running: |The agent will read/);
  expect(text([one, steer], { running: false })).not.toMatch(/Running: |The agent will read/);
});

it("says which messages a stop left unread, and offers to send again the ones it can", () => {
  const steer: ThreadEvent = { kind: "user", uuid: "s", text: "Use the dev build", fromUser: true };
  const end: ThreadEvent = { kind: "turn-end", ok: false, durationMs: 1, turns: 1, sessionCostUsd: null, answers: ["s"], unread: ["s"] };
  const shown = (events: ThreadEvent[], control = true, queuedResends?: string) => renderPairedTimeline(events, "routine", { control, queuedResends });
  expect(shown([steer, end])).toMatch(/Use the dev build[\s\S]*Not read<\/span> · The turn stopped first[\s\S]*Send again<\/button>/);
  expect(shown([steer, { ...end, unread: undefined } as ThreadEvent])).not.toMatch(/Not read|Send again/);
  // View only, or already sent again.
  expect(shown([steer, end], false)).toMatch(/Not read/);
  expect(shown([steer, end], false)).not.toContain("Send again</button>");
  const resent = shown([steer, end, { ...steer, uuid: "again", resends: "s" }]);
  expect(resent).toContain("Not read</span> · Sent again");
  expect(resent).not.toContain("Send again</button>");
  const waiting = shown([steer, end], true, queuedResends({ threadId: "t", paused: null, items: [{ origin: { resends: "s" } }, {}] as QueuedMessage[] }));
  expect(waiting).toContain("Not read</span> · Waiting in the queue to be sent again");
  expect(waiting).not.toContain("Send again</button>");
  expect(shown([steer, end], true, "other")).toContain("Send again</button>");
  // Watch news too, though it can't be sent again.
  const news = shown([{ ...steer, text: "From Nimis: update", fromUser: undefined, fromNimis: true, watchUpdates: [{ id: "w", title: "Build", status: "Stopped", body: " stopped." }] } as ThreadEvent, end]);
  expect(news).toMatch(/Build[\s\S]*Not read/);
  expect(news).not.toContain("Send again</button>");
  const note = shown([{ ...steer, text: "From Nimis: Free up some disk space.", fromUser: undefined, fromNimis: true } as ThreadEvent, end]);
  expect(note).toContain("Not read</span> · The turn stopped first");
  expect(note).not.toContain("Send again</button>");
  // A next step the user chose is theirs to send again.
  const chosen = { ...steer, text: chosenStep("Add CSV"), fromUser: undefined, fromNimis: true } as ThreadEvent;
  expect(shown([chosen, end])).toMatch(/aria-label="Send again: &quot;Add CSV&quot;"[^>]*>Send again<\/button>/);
  // The dashboard sends its answers again.
  const answer: ThreadEvent = { ...steer, dashboardAnswers: [] };
  expect(shown([answer, end])).toContain("Not read</span> · See the dashboard on that computer for this answer");
  expect(shown([answer, end])).not.toContain("Send again</button>");
  expect(shown([{ ...answer, directEdit: true }, end])).toContain("for this answer, without your edit<");
  const saved = [{ answerId: "a", itemId: "i", kind: "answer" as const, question: "Which?", answer: "Dev" }];
  expect(shown([{ ...steer, dashboardAnswers: saved }, end, { ...steer, uuid: "later", dashboardAnswers: saved }])).toContain("Not read</span> · Answered again");
  // A phone's view of a computer linked to the one it's paired with has only lines of text.
  expect(limitedRows([steer, end].map((event, i) => ({ threadId: "t", seq: i + 1, at: 1, event })))).toEqual(["You · Not read · Use the dev build"]);
  expect(limitedRows([steer, end, { ...steer, uuid: "again", resends: "s" }].map((event, i) => ({ threadId: "t", seq: i + 1, at: 1, event })))).toEqual(["You · Not read, sent again · Use the dev build", "You · Use the dev build"]);
  // On its own computer it knows which, so it can tell once all of them wait in the queue.
  const [a, b] = ["a", "b"].map((id) => ({ answerId: id, itemId: id, kind: "answer" as const, question: "Which?", answer: "This" }));
  const queued = (...dashboard: typeof a[]) => shown([{ ...steer, dashboardAnswers: [a, b] }, end], true, queuedResends({ threadId: "t", paused: null, items: [{ origin: { dashboard } }] as QueuedMessage[] }));
  expect(queued(a)).toContain("See the dashboard");
  expect(queued(a, b)).toContain("Waiting in the queue to be sent again");
});

it("links to what a turn changed under the event that ended it", () => {
  const turn = (seq: number, files: number): TurnChanges => ({ seq, at: 1, files, added: 4, removed: 1, prompt: null, problem: null, since: null, reopened: false, skipped: 0 });
  const done: ThreadEvent = { kind: "turn-end", ok: true, durationMs: 1000, turns: 1, sessionCostUsd: null };
  const html = renderPairedTimeline([done, done, { kind: "error", text: "It crashed." }], "routine", { turns: [turn(3, 3), turn(2, 0), turn(1, 2)] });
  expect(html.match(/\d files?(?= )/g)).toEqual(["2 files", "3 files"]);
  expect(html.indexOf("It crashed.")).toBeLessThan(html.indexOf("3 files"));
  expect(renderPairedTimeline(done, "routine")).not.toContain("Show what changed");
});

it("offers going back only at the replies it's given, and Undo at the rollback", () => {
  const reply = (id: string): ThreadEvent[] => [{ kind: "user", text: id }, { kind: "reply", id, blocks: [{ type: "text", text: `Did ${id}.` }] }, { kind: "turn-end", ok: true, durationMs: 1, turns: 1, sessionCostUsd: null }];
  const events = [...reply("a"), ...reply("b"), { kind: "rolled-back", to: 3, prompt: "a" } as ThreadEvent];
  const html = renderPairedTimeline(events, "routine", { rollbackSeqs: new Set([5]), undoSeq: 7, onRollBack: () => {} });
  expect(html.match(/Roll back to here/g)).toHaveLength(1);
  expect(html.indexOf("Did b.")).toBeLessThan(html.indexOf("Roll back to here"));
  expect(html).toMatch(/Rolled back to after[\s\S]*Undo<\/button>/);
  expect(renderPairedTimeline(events, "routine", { rollbackSeqs: new Set([5]), undoSeq: null, onRollBack: () => {} })).not.toContain("Undo</button>");
  expect(renderPairedTimeline(events, "routine", { rollbackSeqs: new Set([5]), undoSeq: 7 })).not.toMatch(/Roll back to here|Undo<\/button>/);
});

it("says in place where messages may be missing, with a way to try again unless it already is", () => {
  const events: ThreadEvent[] = [{ kind: "user", text: "before" }, { kind: "user", text: "after" }];
  const gaps = { after: [1], reason: "Couldn't reach Nimis." };
  const html = renderPairedTimeline(events, "routine", { gaps, onRetry: () => {} });
  expect(html).toMatch(/before[\s\S]*role="alert"[\s\S]*Some messages may be missing here\. Couldn&#x27;t reach Nimis\.[\s\S]*Try again<\/button>[\s\S]*after/);
  expect(html).not.toMatch(/disabled=""[^>]*>Try again/);
  expect(renderPairedTimeline(events, "routine", { gaps })).toMatch(/disabled=""[^>]*>Try again/);
  expect(renderPairedTimeline(events, "routine")).not.toContain("may be missing");
});

it("marks the turns that were rolled back", () => {
  const user = (text: string): ThreadEvent => ({ kind: "user", text });
  const html = renderPairedTimeline([user("kept"), user("undone"), { kind: "rolled-back", to: 1, prompt: "kept" }, user("after")], "routine");
  expect(html.match(/data-undone/g)).toHaveLength(1);
  expect(html).toMatch(/kept[\s\S]*data-undone[^>]*>[\s\S]*undone[\s\S]*Rolled back to after[\s\S]*after/);
});

/** The text of each group summary row: what a collapsed or expanded group says about itself. */
function groupRows(html: string): string[] {
  return [...html.matchAll(/<button type="button" aria-expanded="(?:true|false)" class="flex min-h-8[^"]*">(.*?)<\/button>/g)]
    .map(([, row]) => row.replace(/<time[^>]*>.*?<\/time>/, "").replace(/<svg[^>]*animate-spin[^>]*>.*?<\/svg>/, "[spinner]").replace(/<[^>]+>/g, ""));
}

it.each(["routine", "none", "all", undefined] as const)("renders paired tool calls with collapse set to %s", (collapse) => {
  const html = renderPairedTimeline({
    kind: "reply", blocks: [{ type: "tool", id: "call", name: "Bash", input: { command: "pwd" } }],
  }, collapse, { running: true });
  expect(html).toContain(`aria-expanded="${collapse === "none"}"`);
  if (collapse === "none") {
    expect(html).toContain("pwd");
    expect(html).not.toContain("1 step");
  } else {
    expect(html).toMatch(/>1 step<\/span><svg[^>]*animate-spin[^>]*>.*?<span class="sr-only">, running<\/span>/);
    expect(html).not.toContain("1 running");
    // Folded away, though the end of the chat names it.
    expect(html).not.toMatch(/>Bash</);
  }
});

it("shows one step count and a spinner for a running paired burst", () => {
  const html = renderPairedTimeline({
    kind: "reply", blocks: ["a", "b"].map((id) => ({ type: "tool", id, name: "Read", input: {} })),
  }, "routine", { running: true });
  expect(html).toMatch(/>2 steps<\/span><svg[^>]*animate-spin[^>]*>.*?<span class="sr-only">, running<\/span>/);
  expect(html).not.toMatch(/tool calls?|2 running/);
});

it("keeps an interrupted paired call visible on its own", () => {
  const html = renderPairedTimeline({
    kind: "reply", blocks: [{ type: "tool", id: "call", name: "Bash", input: { command: "pwd" } }],
  }, "routine");
  expect(html).toContain("Bash");
  expect(html).not.toContain("1 step");
});

it.each(["show", "after", "hide"] as const)("distinguishes Codex partial and final replies with %s", (intermediateText) => {
  const events: ThreadEvent[] = [
    { kind: "reply", phase: "partial_answer", blocks: [{ type: "text", text: "Checking example.com?q=test" }] },
    { kind: "reply", phase: "commentary", blocks: [{ type: "text", text: "نكمل؟" }] },
    { kind: "reply", phase: "commentary", blocks: [{ type: "text", text: "**On continue ?** Répondez oui." }] },
    { kind: "reply", phase: "commentary", blocks: [{ type: "text", text: "On continue ? Répondez : oui ou non." }] },
    { kind: "reply", phase: "commentary", blocks: [{ type: "text", text: "_Continue?_" }] },
    { kind: "reply", phase: "commentary", blocks: [{ type: "text", text: "Checking a ? b : c" }] },
    { kind: "reply", phase: "final_answer", blocks: [{ type: "text", text: "Final answer" }] },
  ];
  for (const running of [true, false]) {
    const html = renderPairedTimeline(events, "all", { intermediateText, running });
    expect(html.includes("Checking example")).toBe(intermediateText === "show" || (running && intermediateText === "after"));
    expect(html).toContain("نكمل؟");
    expect(html).toContain("On continue ?");
    expect(html).toContain("On continue ? Répondez : oui ou non.");
    expect(html).toContain("Continue?");
    expect(html.includes("Checking a ? b : c")).toBe(intermediateText === "show" || (running && intermediateText === "after"));
    expect(html).toContain("Final answer");
  }
});

it("attributes older pending calls to the paired agent outside the mounted history", () => {
  const updates = Array.from({ length: 50 }, (): ThreadEvent => ({ kind: "reply", blocks: [{ type: "reasoning", text: "Update" }] }));
  const html = renderPairedTimeline([
    { kind: "reply", blocks: [{ type: "tool", id: "tool", name: "Bash", input: {} }] }, ...updates,
  ], "all", { approvals: [request], intermediateText: "hide", running: true });
  expect(html).toContain("Codex wants to use Bash");
});

it("shows only the newest status while streaming, and reveals folded search matches", () => {
  const event: ThreadEvent = { kind: "reply", blocks: [
    { type: "text", text: "Previous progress" },
    { type: "tool", id: "a", name: "Read", input: {} },
  ] };
  const live = renderPairedTimeline(event, "all", { intermediateText: "hide", running: true, partial: "New status" });
  expect(live).toContain("New status");
  expect(live).not.toContain("Previous progress");
  expect(live).toContain(">2 steps<");
  const found = renderPairedTimeline(event, "all", { intermediateText: "after", focus: { seq: 1 } });
  expect(found).toMatch(/data-seq="1".*Previous progress.*Read/);
});

it("shows structured optional Codex choices even without prose or interaction access", () => {
  const optionalQuestions = [{ title: "Which color?", options: ["Blue", "Green"] }];
  const render = (control: boolean, text = "") => renderPairedTimeline({
    kind: "reply", blocks: [{ type: "text", text, optionalQuestions }],
  }, "all", { control, intermediateText: "hide", running: true });
  for (const control of [false, true]) {
    expect(render(control, "Which color?\n- Blue\n- Green").match(/Which color/g)).toHaveLength(1);
    expect(render(control, "Some context.")).toContain("Some context.");
  }
  expect(render(false)).toMatch(/Which color.*<li>Blue<\/li><li>Green<\/li>/);
  expect(render(false)).not.toContain("Write a reply");
  expect(render(true)).toMatch(/Which color.*Blue.*Green.*Write a reply.*Adds to your draft/);
});

it("keeps failures off the collapsed row and pending decisions outside groups until resolved", () => {
  const calls: ThreadEvent = { kind: "reply", blocks: ["bad", "tool"].map(id => ({ type: "tool", id, name: "Bash", input: {} })) };
  const events: ThreadEvent[] = [calls, { kind: "tool-results", results: [{ toolId: "bad", text: "error", isError: true }] }];
  const pending = renderPairedTimeline(events, "all", { approvals: [request], running: true });
  expect(pending).toMatch(/1 step<.*Bash/);
  expect(groupRows(pending)).toEqual(["1 step"]);
  // In "routine" mode the failed call is its own row and keeps its error state.
  const routine = renderPairedTimeline(events, "routine");
  expect(routine).toMatch(/Bash.*Error/);
  expect(groupRows(routine)).toEqual([]);
  const done = renderPairedTimeline(events, "all");
  expect(done).toMatch(/aria-expanded="false".*>2 steps</);
  expect(groupRows(done)).toEqual(["2 steps"]);
});

it.each(["show", "after", "hide"] as const)("renders paired live and completed progress with %s", (intermediateText) => {
  const event: ThreadEvent = { kind: "reply", blocks: [
    { type: "tool", id: "a", name: "Read", input: {} },
    { type: "reasoning", text: "Consider options" },
    { type: "text", text: "First line\nLatest status" },
    { type: "tool", id: "b", name: "Read", input: {} },
  ] };
  const live = renderPairedTimeline(event, "all", { running: true, intermediateText });
  expect(live).toContain("Latest status");
  expect(live.includes("First line")).toBe(intermediateText !== "hide");
  expect(live).not.toContain("Consider options");
  expect(groupRows(live)).toEqual(intermediateText === "hide" ? ["4 steps[spinner], running"] : ["2 steps[spinner], running", "1 step[spinner], running"]);
  const finished = renderPairedTimeline([event, { kind: "reply", blocks: [{ type: "text", text: "Final answer" }] }], "all", { intermediateText });
  expect(finished).toContain("Final answer");
  expect(finished.includes("Latest status")).toBe(intermediateText === "show");
  expect(finished).not.toContain("Consider options");
  expect(groupRows(finished)).toEqual(intermediateText === "show" ? ["2 steps", "1 step"] : ["4 steps"]);
  if (intermediateText !== "show") {
    expect(finished).not.toMatch(/tool calls|1 message|animate-spin/);
    const separate = renderPairedTimeline(event, "none", { intermediateText });
    expect(separate).toContain("Show 1 message");
    expect(separate).toContain("Read");
  }
});

it("folds reasoning on both sides of a routine call without hiding the final answer", () => {
  const html = renderPairedTimeline([
    { kind: "reply", blocks: [{ type: "reasoning", text: "Before call" }, { type: "tool", id: "a", name: "Read", input: {} }] },
    { kind: "tool-results", results: [{ toolId: "a", text: "ok", isError: false }] },
    { kind: "reply", blocks: [{ type: "reasoning", text: "After call" }, { type: "text", text: "Final answer" }] },
  ], "routine");
  expect(html).toMatch(/aria-expanded="false".*3 steps<.*<\/button>.*Final answer/s);
  expect(html).not.toMatch(/Before call|After call/);
});

it("previews standalone reasoning only when intermediate text is visible", () => {
  const event: ThreadEvent = { kind: "reply", blocks: [
    { type: "reasoning", text: "Check the files\nMore details" },
    { type: "tool", id: "a", name: "Read", input: {} },
  ] };
  for (const intermediateText of ["show", "after", "hide"] as const) {
    for (const running of [false, true]) {
      const html = renderPairedTimeline(event, "none", { intermediateText, running });
      expect(html).toMatch(/aria-expanded="false"[^>]*>.*Reasoning.*<\/button>.*Read/s);
      expect(html.includes("Check the files")).toBe(intermediateText === "show" || (running && intermediateText === "after"));
      expect(html.includes("More details")).toBe(running && intermediateText === "hide");
    }
  }
});

it("offers project tasks for this computer's projects only", async () => {
  const { TooltipProvider } = await import("./components/ui/tooltip");
  const { MacRows } = await import("./Sidebar");
  const rows = (githubRepo: string | null, host?: DesktopState) => {
    const project = { id: "repo", name: "clone", path: "/work/clone", githubRepo } as Project;
    // Pinned, so its row isn't folded away for having no threads.
    const props = { mac: "mac", host, source: [project], rows: [], tasks: {}, layout: { flags: { "mac/pin/repo": true }, orders: {}, flag() {}, order() {} },
      focused: false, recentFirst: false, setRenamingId() {}, setView() {}, open() {}, newThread() {},
      openThreadId: null, settings: null, openApps: null, titling: new Set<string>(), renamingId: null } as unknown as Parameters<typeof MacRows>[0];
    return renderToStaticMarkup(createElement(TooltipProvider, { children: createElement(MacRows, props) }));
  };
  expect(rows("octo/demo")).toContain("Project tasks");
  expect(rows(null)).toContain("Project settings");
  expect(rows(null)).not.toContain("Project tasks");
  const linked = rows("octo/demo", { online: true, directory: { control: true } } as DesktopState);
  expect(linked).toContain("clone");
  expect(linked).not.toContain("Project tasks");
});

it("renders the shared sidebar rows with the owning Mac's status and access", async () => {
  const { TooltipProvider } = await import("./components/ui/tooltip");
  const { MacRows } = await import("./Sidebar");
  const project = { id: "repo", name: "clone", path: "/work/clone" } as Project;
  const thread = { id: "t", title: "Needs a decision", projectId: project.id, provider: "claude",
    status: "awaiting-approval", settledAt: null, snoozedUntil: null, updatedAt: 1, links: [], attentionAt: null } as unknown as Thread;
  const host = { online: true, directory: { control: false } } as DesktopState;
  const props = { mac: "peer", host, source: [project], rows: [thread], tasks: {}, layout: { flags: {}, orders: {}, flag() {}, order() {} },
    focused: false, recentFirst: false, setRenamingId() {}, setView() {}, open() {}, newThread() {},
    openThreadId: "t", settings: null, openApps: null, titling: new Set<string>(), renamingId: null } as Parameters<typeof MacRows>[0];
  const rows = () => renderToStaticMarkup(createElement(TooltipProvider, { children: createElement(MacRows, props) }));
  for (const text of ["clone", "Needs approval", "Needs a decision", "View only"]) expect(rows()).toContain(text);
  expect(rows()).not.toContain("New thread");
  expect(rows()).toContain('aria-label="Pin thread"');
  props.layout.flags["peer/thread-pin/t"] = true;
  expect(rows()).toContain('aria-label="Unpin thread"');
  thread.status = "idle";
  props.tasks = { t: { subagents: 1, otherTasks: 0 } };
  expect(rows()).toContain("Waiting on");
  props.live = { id: "t", status: "running", attentionAt: null };
  expect(rows()).toContain("Working");
  props.live = undefined;
  const background = props.tasks;
  props.tasks = {};
  expect(rows()).not.toContain('aria-label="Settle"'); // View only.
  host.directory!.control = true;
  expect(rows()).not.toContain('aria-label="Settle"'); // Older host.
  host.directory!.sidebar = { revisions: { t: "active" }, totals: {}, titling: [],
    settings: { autoSettleMerged: false, cleanUpSettled: false, cleanUpSettledAfterHours: 1 } };
  props.tasks = background;
  expect(rows()).not.toContain('aria-label="Settle"'); // Background work still running.
  props.tasks = {};
  expect(rows()).toContain('aria-label="Settle"');
  // It's see-through until the row is hovered, which a finger can't do, so a tap there mustn't settle.
  expect(rows()).toMatch(/<div class="pointer-events-none [^"]*opacity-0 [^"]*group-hover\/row:pointer-events-auto[^"]*"><button[^>]*aria-label="Settle"/);
  thread.status = "running";
  props.live = { id: "t", status: "idle", attentionAt: null };
  expect(rows()).not.toContain('aria-label="Settle"');
  thread.assistant = true;
  thread.snoozedUntil = Date.now() + 3600000;
  expect(rows()).toContain('aria-label="Unsnooze"');
  expect(rows()).toContain("Back ");
  // Only this Mac's assistants can be dragged, whether snoozed or not, except while being renamed.
  const draggable = () => rows().includes('<div class="relative pt-1" draggable="true">');
  for (const snoozedUntil of [thread.snoozedUntil, null]) {
    thread.snoozedUntil = snoozedUntil;
    for (const [machine, renamingId, expected] of [[host, null, false], [undefined, null, true], [undefined, "t", false]] as const) {
      Object.assign(props, { host: machine, renamingId });
      expect(draggable()).toBe(expected);
    }
  }
  Object.assign(props, { host, renamingId: null });
  thread.snoozedUntil = Date.now() + 3600000;

  props.source.push({ ...project, id: "other", name: "other", path: "/work/other" });
  thread.assistant = false;
  props.rows.push({ ...thread, id: "active", snoozedUntil: null }, { ...thread, id: "done", snoozedUntil: null, settledAt: 1 });
  // A settled row says when the other Mac deletes it, if it does.
  props.layout = { ...props.layout, flags: { [`peer/${project.id}/settled`]: true } };
  expect(rows()).not.toContain("Cleans up");
  host.directory!.sidebar.settings.cleanUpSettled = true;
  expect(rows()).toContain("Cleans up any moment now");
  for (const machine of [host, undefined]) {
    props.host = machine;
    props.mac = machine ? "peer" : "local";
    const buttons = rows().match(/<button\b.*?<\/button>/g) ?? [];
    const toggle = (label: string) => buttons.find(button => button.includes(`>${label}</span>`));
    expect(toggle("More projects")).toMatch(/pl-1\.5.*size-3\.5/);
    for (const label of ["Snoozed", "Settled"]) expect(toggle(label)).toMatch(/pl-6\.5.*size-3[" ]/);
  }
});

it("shows a linked Mac's status, basic rows or loading in its sidebar section, and routes its threads", () => {
  const section = (props: Partial<Parameters<typeof MacStatus>[0]>) => renderToStaticMarkup(createElement(MacStatus, {
    layout, state: base, remote: false, folded: false, selected: null, open() {}, ...props,
  }));
  expect(section({})).toContain("Loading threads…");
  expect(section({ folded: true })).not.toContain("Loading threads…");
  const listed = section({ limited: { view, stale: false, at: 1 } });
  expect(listed).toContain("Investigate sync");
  expect(listed).toContain("Latest messages and approvals only.");
  expect(section({ limited: { view, stale: false, at: 1 }, folded: true })).not.toContain("Investigate sync");
  expect(section({ limited: { view: { ...view, threads: [] }, stale: false, at: 1 } })).toContain("No open threads");
  expect(section({ limited: { stale: true, at: 1 } })).toContain("Threads unavailable");
  expect(section({ limited: { stale: true, at: 1 } })).not.toContain("Loading threads…");
  expect(section({ state: { ...base, online: false } })).toBe('<p class="px-2 pb-1 text-xs text-muted-foreground wrap-anywhere">Offline · Threads return once both computers can connect over LAN or Remote access.</p>');
  const directory = { projects: [], threads: [], approvals: [] } as never;
  expect(section({ state: { ...base, directory } })).toBe("");
  // An assistant home's name never labels a row.
  const assistantView = { ...view, projects: [{ id: "p", name: "Private home", assistant: true } as Project] };
  expect(section({ limited: { view: assistantView, stale: false, at: 1 } })).not.toContain("Private home");

  // The route as App asks for it: the poll's state on this Mac or a phone, and the open thread.
  const route = (peer: DesktopState | undefined, limited: LimitedView | undefined, id: string, create: boolean, remote: boolean, openedAt: number) =>
    peerRoute({ state: { ...base, localName: remote ? undefined : "Desk", peers: peer ? [peer] : [] }, error: "", limited: limited ? { t: limited } : {} },
      { trustId: "t", id, create }, openedAt);
  const kind = (...args: Parameters<typeof route>) => route(...args).kind;
  const full = { ...base, peerSharing: "control" as const, features: ["decisions/1", "threads/1"] };
  const opened = 10;
  expect(kind(undefined, undefined, "remote", false, false, opened)).toBe("unavailable");
  expect(route({ ...base, directory }, undefined, "remote", true, false, opened)).toMatchObject({ kind: "full", directory });
  expect(kind(base, undefined, "remote", false, false, opened)).toBe("loading");
  expect(route(base, { view, stale: true, at: 5 }, "remote", false, false, opened)).toMatchObject({ kind: "limited", thread, stale: true });
  // A thread missing from a list fetched before it was opened, such as a just-assigned worker, waits for
  // the next list; one missing from a newer list is unavailable, without flickering on later fetches.
  expect(kind(base, { view, stale: false, at: 5 }, "missing", false, false, opened)).toBe("loading");
  expect(kind(base, { view, stale: false, at: 10 }, "missing", false, false, opened)).toBe("unavailable");
  expect(kind(base, { stale: true, at: 20 }, "remote", false, false, opened)).toBe("unavailable");
  expect(kind(base, undefined, "project", true, false, opened)).toBe("unavailable");
  expect(kind({ ...base, online: false }, undefined, "remote", false, false, opened)).toBe("unavailable");
  // Full sharing that's connecting waits for its directory, unless it's offline or reported a problem.
  expect(kind(full, undefined, "remote", false, false, opened)).toBe("loading");
  expect(kind(full, undefined, "project", true, false, opened)).toBe("loading");
  expect(kind({ ...full, online: false }, undefined, "remote", false, false, opened)).toBe("unavailable");
  // The open thread stays while its Mac can't be reached or reconnects, but not once it isn't shared.
  const last = { trustId: "t", directory };
  const kept = (peer: DesktopState | undefined, of = last) =>
    peerRoute({ state: { ...base, localName: "Desk", peers: peer ? [peer] : [] }, error: "", limited: {} }, { trustId: "t", id: "remote" }, opened, of);
  expect(kept({ ...full, online: false })).toMatchObject({ kind: "full", directory, peer: { online: false } });
  expect(kept(full)).toMatchObject({ kind: "full", directory });
  expect(kept({ ...full, online: false, peerSharing: "off" }).kind).toBe("unavailable");
  expect(kept({ ...full, peerSharing: "off" }).kind).not.toBe("full");
  expect(kept(undefined).kind).toBe("unavailable");
  expect(kept({ ...full, online: false }, { ...last, trustId: "other" }).kind).toBe("unavailable");
  const failing = { ...full, error: "Incompatible work protocol" };
  // Then it falls back to the basic list.
  expect(needsLimitedView(failing, false)).toBe(true);
  expect(kind(failing, undefined, "remote", false, false, opened)).toBe("loading");
  expect(kind(failing, { view, stale: false, at: 20 }, "remote", false, false, opened)).toBe("limited");
  expect(kind(failing, undefined, "project", true, false, opened)).toBe("unavailable");
  // Before the first state poll it waits, unless that poll failed.
  expect(peerRoute({ error: "", limited: {} }, { trustId: "t", id: "remote" }, opened).kind).toBe("loading");
  expect(peerRoute({ error: "Disconnected", limited: {} }, { trustId: "t", id: "remote" }, opened).kind).toBe("unavailable");
  // A phone loads every Mac's basic list.
  expect(kind(full, undefined, "remote", false, true, opened)).toBe("loading");
  expect(kind(full, { view, stale: false, at: 20 }, "remote", false, true, opened)).toBe("limited");
});

it("fetches unfolded and open Macs, refreshes folded ones slowly, and never fetches one twice at once", () => {
  const other = { ...base, trustId: "u", device: "c" };
  const fullMac = { ...base, trustId: "f", device: "d", peerSharing: "control" as const, features: ["decisions/1", "threads/1"],
    directory: { projects: [], threads: [], approvals: [] } as never };
  const state = { ...base, localName: "Desk", peers: [base, other, fullMac] };
  const ids = (folded: string[], open?: string, busy: string[] = [], fetched: [string, number][] = [], now = 100_000) =>
    limitedTargets(state, folded, open, new Map(busy.map(id => [id, 99_000])), new Map(fetched), now).map(p => p.trustId);
  expect(ids([])).toEqual(["t", "u"]);
  expect(ids(["t"], undefined, [], [["t", 90_000]])).toEqual(["u"]);
  expect(ids(["t"], "t", [], [["t", 90_000]])).toEqual(["t", "u"]);
  expect(ids(["t"], undefined, [], [["t", 100_000 - FOLDED_REFRESH_MS]])).toEqual(["t", "u"]);
  expect(ids([], undefined, ["u"])).toEqual(["t"]);
  // A fetch that never answers is given up on, so the Mac's list can't freeze.
  expect(limitedTargets(state, [], undefined, new Map([["u", 100_000 - FETCH_GIVE_UP_MS]]), new Map(), 100_000).map(p => p.trustId)).toEqual(["t", "u"]);
  // A phone fetches the basic list of a Mac that shares full history too.
  expect(limitedTargets({ ...state, localName: undefined, peers: [{ ...fullMac, directory: undefined }] }, [], undefined, new Map(), new Map(), 0)
    .map(p => p.trustId)).toEqual(["f"]);
});

it("shows desktop work in Settings on a Remote access client too", () => {
  const job = { id: "job1", owner: "lead", project: "p", device: "b", title: "Fix tests", status: "running", reason: "", closed: false };
  const settings = (state: DesktopState) => renderToStaticMarkup(createElement(DesktopSettings, {
    pair: { state, error: "", refresh() {} }, threads: [], openThread() {}, openPeer() {},
  }));
  const phone = settings({ ...base, peers: [base], jobs: [job] });
  expect(phone).toContain("Manage linked computers in the desktop app.");
  expect(phone).toContain("Desktop work");
  expect(phone).toContain("Cancel work");
  const desk = settings({ ...base, localName: "Desk", peers: [base], jobs: [job] });
  expect(desk).toContain("Allow encrypted LAN connections");
  expect(desk).toContain("Desktop work");
});

it("renders attributed messages and delayed delivery times alongside paired automation cards", () => {
  const html = renderPairedTimeline([
    { kind: "user", text: withSenderNote("Review this", "lead"), sentAt: -120000 },
    { kind: "user", text: withSenderNote("Check in", "lead"), scheduled: { id: "s", name: "Daily" } },
    { kind: "user", text: "Report", watchUpdates: [{ id: "w", title: "Build", status: "Finished", body: "" }] },
  ], "routine");
  expect(html).toMatch(/is-user.*Review this.*From.*Thread lead.*Sent .*Delivered/s);
  expect(html).not.toContain("Message from another thread");
  expect(html).not.toContain("Sent by another Nimis thread");
  expect(html).toMatch(/Schedule · Daily.*Set up by.*Check in.*1 thread update.*Finished/s);
});

it("keeps the paired lead attribution when steering quotes a sender note", () => {
  const quote = withSenderNote("Check layout", "quoted");
  const html = renderPairedTimeline({ kind: "user", text: PEER_PREFIX + quote, delegatedBy: "peer" }, "routine");
  expect(html).toContain(quote);
  expect(html).toContain("paired desktop lead");
  expect(html).not.toContain(PEER_PREFIX);
});

it("doesn't repeat under a dashboard line who asks, unless it's another agent", () => {
  const request = { id: "r", threadId: "t", toolUseId: "u", toolName: "Bash", input: { command: "ls" } } as ApprovalRequest;
  const question = { ...request, toolName: "AskUserQuestion", input: { questions: [{ question: "Which?", options: [{ label: "A" }] }] } };
  const show = (one: ApprovalRequest) => renderToStaticMarkup(createElement(PendingApproval, { request: one, who: "Claude", listed: true }));
  for (const [one, label] of [[request, "wants to use"], [question, "has a question"]] as const) {
    expect(show(one)).not.toContain(label);
    expect(show({ ...one, agentId: "sub" })).toContain(`Sub-agent ${label}`);
  }
  expect(show(request)).toContain("Allow");
});
