import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { Thread, ApprovalRequest } from "@shared/types";
import { PairedThreads, PairedActions } from "./Desktops";
import { ThreadFeedback } from "./ThreadFeedback";
import { PendingApproval } from "./Timeline";

it("keeps disconnected thread names accessible without exposing actions before selection", () => {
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
  const html = renderToStaticMarkup(createElement(PairedThreads, { pair, threads: [], openThread: () => {} }));
  expect(html).toContain("Second desktop");
  expect(html).toContain("Investigate sync");
  expect(html).not.toContain("Allow");
  expect(html).toContain("Disconnected");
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
        drafts: new Map(),
      }),
    );
  for (const content of [render(true, ""), render(false, ""), render(true, "stale")]) {
    for (const text of ["echo hello", "Allow", "Deny", "Which library?", "Day.js"]) expect(content).toContain(text);
    expect(content).not.toContain("unrelated");
  }
  expect(render(true, "")).not.toMatch(/^<fieldset disabled/);
  expect(render(false, "")).toMatch(/^<fieldset disabled/);
  expect(render(true, "stale")).toMatch(/^<fieldset disabled/);
});

it("offers private review in the coordinator and implementer only, and refuses ambiguous targets", () => {
  const owner = { id: "lead", title: "Lead" } as Thread;
  const worker = (id: string) =>
    ({
      id,
      title: "Worker",
      status: "idle",
      links: [
        {
          threadId: id,
          kind: "github-pr",
          role: "implementing",
          ref: "org/app#42",
          state: "open",
          pr: { head: "abc" },
        },
      ],
    }) as Thread;
  const target = worker("target");
  const unrelated = { id: "other" } as Thread;
  const item = {
    id: "work",
    ownerId: owner.id,
    threadIds: [target.id],
    pr: "org/app#42",
    updatedAt: 1,
    assistant: false,
  };
  const render = (thread: Thread, extra: Thread[] = []) =>
    renderToStaticMarkup(
      createElement(ThreadFeedback, {
        thread,
        threads: [owner, target, unrelated, ...extra],
        items: [item],
        error: "",
      }),
    );
  for (const thread of [owner, target]) {
    expect(render(thread)).toContain("Request changes");
    expect(render(thread)).toContain("https://github.com/org/app/pull/42");
    expect(render(thread, [worker("duplicate")])).not.toContain("Request changes");
  }
  expect(render(unrelated)).toBe("");
  for (const state of ["closed", "merged"]) {
    target.links[0].state = state;
    expect(render(owner)).not.toContain("Review");
  }
  target.links[0].state = "open";
  target.settledAt = 1;
  item.threadIds.push("replacement");
  expect(render(target, [worker("replacement")])).not.toContain("Request changes");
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
  const html = renderToStaticMarkup(createElement(PendingApproval, { request, who: "Sub-agent" }));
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

it("restores a paired draft with its original target and blocks submission after the head changes", () => {
  const owner = { id: "lead", title: "Lead" } as Thread;
  const worker = {
    id: "worker",
    title: "Worker",
    status: "idle",
    updatedAt: 3,
    links: [
      {
        threadId: "worker",
        kind: "github-pr",
        role: "implementing",
        ref: "org/app#42",
        state: "open",
        pr: { head: "new" },
      },
    ],
  } as Thread;
  const item = { id: "id", ownerId: "lead", assistant: false, threadIds: ["worker"], pr: "org/app#42", updatedAt: 2 };
  const drafts = new Map([
    [
      "id",
      {
        editing: { id: "id", pr: item.pr, worker: "worker", workerAt: 3, updatedAt: 2, head: "old" },
        text: "My draft",
      },
    ],
  ]);
  const html = renderToStaticMarkup(
    createElement(ThreadFeedback, { thread: owner, threads: [owner, worker], items: [item], drafts, error: "" }),
  );
  expect(html).toContain("My draft");
  expect(html).toContain("assignment changed");
  expect(html).toMatch(/<button[^>]*disabled[^>]*>Send privately/);
});
