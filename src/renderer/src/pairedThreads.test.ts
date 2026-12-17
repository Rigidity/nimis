import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { Thread, ApprovalRequest, ThreadEvent } from "@shared/types";
import { PairedThreads, PairedActions } from "./Desktops";
import { PendingApproval, Timeline } from "./Timeline";

it("hides disconnected conversations and actions until reconnection", () => {
  const thread = {
    id: "remote",
    title: "Investigate sync",
    settledAt: null,
    projectId: "p",
    status: "awaiting-approval",
    provider: "claude",
  } as Thread;
  const request = {
    threadId: thread.id,
    id: "a",
    toolUseId: "tool",
    toolName: "Bash",
    input: { command: "echo hello" },
  } as ApprovalRequest;
  const pair = {
    state: {
      device: "b",
      id: "a",
      url: "Second desktop",
      online: false,
      features: [],
      jobs: [],
      projects: [],
      lan: { enabled: false, discovery: false, addresses: [], discovered: [] },
    },
    view: { threads: [thread], approvals: [request], projects: [], work: [] },
    error: "Disconnected",
    refresh: () => {},
  };
  const html = renderToStaticMarkup(
    createElement(PairedThreads, { pair, threads: [], openThread: () => {} }),
  );
  expect(html).toContain("Second desktop");
  expect(html).not.toContain("Investigate sync");
  expect(html).not.toContain("Allow");
  expect(html).toContain("Disconnected");
  const off = renderToStaticMarkup(createElement(PairedThreads, {
    pair: { ...pair, error: "", state: { ...pair.state, peerSharing: "off", online: true } }, threads: [], openThread: () => {},
  }));
  expect(off).toContain("Thread sharing is off on the owning Mac.");
  expect(off).not.toMatch(/Investigate sync|Offline|Check the connection|enable thread sharing/);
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
  const render = (online: boolean, error: string) =>
    renderToStaticMarkup(
      createElement(PairedActions, {
        current: thread,
        view: { ...pair.view, approvals },
        online,
        error,
      }),
    );
  for (const content of [render(true, ""), render(false, ""), render(true, "stale")]) {
    for (const text of ["echo hello", "Allow", "Deny", "Which library?", "Day.js", "Submit", "Dismiss"])
      expect(content).toContain(text);
    expect(content).not.toContain("unrelated");
  }
  expect(render(true, "")).not.toMatch(/^<fieldset disabled/);
  expect(render(false, "")).toMatch(/^<fieldset disabled/);
  expect(render(true, "stale")).toMatch(/^<fieldset disabled/);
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
    const html = renderToStaticMarkup(createElement(PairedActions, { current, view, online: true, error: "" }));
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
    "dangerouslyDisableSandbox",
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
  const html = renderToStaticMarkup(createElement(PairedActions, { current, view, online: true, error: "" }));
  for (const request of approvals) {
    const orphan = renderToStaticMarkup(createElement(PendingApproval, { request, who: "Codex" }));
    expect(orphan).toContain("External agent · Reviewer " + request.id);
  }
  expect(html).toContain("External agent · Reviewer review-a");
  expect(html).toContain("External agent · Reviewer review-b");
});

import { sharedProject, RunOn, PeerQueue, PeerNotice } from "./PairedConversation";
import type { DesktopState } from "@shared/desktop";
import type { Project } from "@shared/types";

it("joins only unique GitHub identities and makes remote-only projects, attention and targets visible", () => {
  const local = { id: "local", name: "demo", githubRepo: "org/demo" } as Project;
  const remote = { ...local, name: "clone", id: "remote", githubRepo: "Org/Demo" };
  expect(sharedProject(local, [local], [remote])).toBe(remote);
  expect(sharedProject(local, [local, local], [remote])).toBeUndefined();
  expect(sharedProject(local, [local], [remote, remote])).toBeUndefined();
  expect(sharedProject(local, [local], [{ ...local, githubRepo: null }])).toBeUndefined();
  const state = {
    url: "https://laptop.demo.ts.net", trustId: "peer", device: "other", online: false,
    directory: { control: true, projects: [remote], threads: [
      { id: "local", title: "Needs a decision", projectId: remote.id, status: "awaiting-approval", settledAt: null, snoozedUntil: null },
    ] },
  } as DesktopState;
  const picker = renderToStaticMarkup(createElement(RunOn, { peers: [state], trustId: state.trustId, local: [local], localId: "local", here() {}, there() {} }));
  for (const text of ["This Mac", "laptop", "peer/remote", "disabled"]) expect(picker).toContain(text);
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
    queue, machine: "Studio", resume: control ? () => {} : undefined,
  }));
  expect(render(false)).toMatch(/2 queued.*Studio.*follow up.*Sending.*notes.txt.*Being edited.*User stopped/);
  expect(render(false)).not.toContain("/private");
  expect(render(false)).not.toContain("<button");
  expect(render(true)).toContain("Resume queue");
});

it("explains offline retry without offering an ineffective refresh action", () => {
  const html = renderToStaticMarkup(createElement(PeerNotice, { error: "" }));
  expect(html).toMatch(/Offline.*Actions disabled.*retry automatically/);
  expect(html).not.toContain("<button");
});

function renderPairedTimeline(event: ThreadEvent, collapseToolCalls: boolean | undefined, control = false) {
  const noop = () => {};
  return renderToStaticMarkup(createElement(Timeline, {
    threadId: "paired/trust/t", title: "Demo", agent: "Codex", loaded: true, running: false, settingUp: false, compacting: false,
    readAloud: false, collapseToolCalls, paired: { partial: null, tasks: new Set<string>() },
    events: [{ threadId: "t", seq: 1, at: 1, event }],
    approvals: [], forks: [], forkSeqs: new Set<number>(), onFork: noop, onOpenLocal: noop, onOpenThread: noop, onError: noop,
    openAgent: null, onOpenAgent: noop, agentPanel: null, onDraftReply: control ? noop : undefined,
  }));
}

it.each([true, false, undefined])("renders paired tool calls with collapse set to %s", (collapse) => {
  const html = renderPairedTimeline({
    kind: "reply", blocks: [{ type: "tool", id: "call", name: "Bash", input: { command: "pwd" } }],
  }, collapse);
  expect(html).toContain(`aria-expanded="${collapse === false}"`);
});

it("shows structured optional Codex choices even without prose or interaction access", () => {
  const optionalQuestions = [{ title: "Which color?", options: ["Blue", "Green"] }];
  const render = (control: boolean) => renderPairedTimeline({
    kind: "reply", blocks: [{ type: "text", text: "", optionalQuestions }],
  }, false, control);
  expect(render(false)).toMatch(/Which color.*<li>Blue<\/li><li>Green<\/li>/);
  expect(render(false)).not.toContain("Write a reply");
  expect(render(true)).toMatch(/Which color.*Blue.*Green.*Write a reply.*Adds to your draft/);
});

it("renders the shared sidebar rows with the owning Mac's status and access", async () => {
  const { TooltipProvider } = await import("./components/ui/tooltip");
  const { MacRows } = await import("./App");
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
  thread.status = "running";
  props.live = { id: "t", status: "idle", attentionAt: null };
  expect(rows()).not.toContain('aria-label="Settle"');
  thread.assistant = true;
  thread.snoozedUntil = Date.now() + 3600000;
  expect(rows()).toContain('aria-label="Unsnooze"');
  expect(rows()).toContain("Back ");
});
