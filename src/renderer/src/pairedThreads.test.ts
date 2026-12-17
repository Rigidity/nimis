import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { Thread, ApprovalRequest } from "@shared/types";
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

import { sharedProject, PeerRows, RunOn, PeerQueue, PeerNotice } from "./PairedConversation";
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
  const rows = () => renderToStaticMarkup(createElement(PeerRows, { project: remote, standalone: true, state, open() {} }));
  for (const text of ["clone", "laptop", "Offline", "Needs approval", "Needs a decision", "disabled"]) expect(rows()).toContain(text);
  const picker = renderToStaticMarkup(createElement(RunOn, { peers: [state], trustId: state.trustId, local: [local], localId: "local", here() {}, there() {} }));
  for (const text of ["This Mac", "laptop", "peer/remote", "disabled"]) expect(picker).toContain(text);
  state.online = true;
  state.directory!.control = false;
  const removed = renderToStaticMarkup(createElement(RunOn, { peers: [state], trustId: state.trustId, local: [local], remoteId: "removed", here() {}, there() {} }));
  expect(removed).toMatch(/<option[^>]*disabled[^>]*value="peer\/removed"[^>]*selected[^>]*>Project unavailable on laptop/);
  expect(rows()).toContain("View only");
  expect(rows()).not.toContain("New thread");
  state.directory!.threads[0].status = "idle";
  state.directory!.tasks = { local: { subagents: 1, otherTasks: 0 } };
  expect(rows()).toContain("Waiting on");
  const current = renderToStaticMarkup(createElement(PeerRows, {
    project: remote, state, selected: "local", live: { id: "local", status: "running", attentionAt: null }, open() {},
  }));
  expect(current).toContain("Working");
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

it("shows structured optional Codex choices even without prose or interaction access", () => {
  const optionalQuestions = [{ title: "Which color?", options: ["Blue", "Green"] }];
  const noop = () => {};
  const render = (control: boolean) => renderToStaticMarkup(createElement(Timeline, {
    threadId: "paired/trust/t", title: "Demo", agent: "Codex", loaded: true, running: false, settingUp: false, compacting: false,
    readAloud: false, collapseToolCalls: false, paired: { partial: null, tasks: new Set<string>() },
    events: [{ threadId: "t", seq: 1, at: 1, event: { kind: "reply", blocks: [{ type: "text", text: "", optionalQuestions }] } }],
    approvals: [], forks: [], forkSeqs: new Set<number>(), onFork: noop, onOpenLocal: noop, onOpenThread: noop, onError: noop,
    openAgent: null, onOpenAgent: noop, agentPanel: null, onDraftReply: control ? noop : undefined,
  }));
  expect(render(false)).toMatch(/Which color.*<li>Blue<\/li><li>Green<\/li>/);
  expect(render(false)).not.toContain("Write a reply");
  expect(render(true)).toMatch(/Which color.*Blue.*Green.*Write a reply.*Adds to your draft/);
});
