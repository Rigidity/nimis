import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { Thread, ApprovalRequest } from "@shared/types";
import { PairedThreads, PairedActions } from "./Desktops";
import { ThreadFeedback } from "./ThreadFeedback";
import { workDecision } from "@shared/workDecision";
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
  const html = renderToStaticMarkup(
    createElement(PairedThreads, { drafts: { items: new Map(), set() {} }, pair, threads: [], openThread: () => {} }),
  );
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
        drafts: { items: new Map(), set() {} },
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
        drafts: { items: new Map(), set() {} },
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
        pr: { head: "old" },
      },
    ],
  } as Thread;
  const item = { id: "id", ownerId: "lead", assistant: false, threadIds: ["worker"], pr: "org/app#42", updatedAt: 2 };
  const editing = workDecision(item, [owner, worker]).feedback!;
  expect(editing).toBeTruthy();
  const drafts = { items: new Map([["id", { assignment: item, editing, text: "My draft" }]]), set() {} };
  const render = () =>
    renderToStaticMarkup(
      createElement(ThreadFeedback, { thread: owner, threads: [owner, worker], items: [item], drafts, error: "" }),
    );
  expect(render()).toMatch(/<button(?![^>]* disabled=)[^>]*>Send privately/);
  worker.links[0].pr!.head = "new";
  const html = render();
  const withdrawn = renderToStaticMarkup(
    createElement(ThreadFeedback, { thread: owner, threads: [owner, worker], items: [], drafts, error: "" }),
  );
  expect(withdrawn).toContain("My draft");
  expect(withdrawn).toMatch(/<button[^>]* disabled=[^>]*>Send privately/);
  expect(withdrawn).toMatch(/<textarea[^>]*autoFocus/i);
  const surviving = renderToStaticMarkup(
    createElement(ThreadFeedback, { thread: worker, threads: [worker], items: [], drafts, error: "" }),
  );
  expect(surviving).toContain("My draft");
  expect(surviving).toMatch(/<button[^>]* disabled=[^>]*>Send privately/);
  expect(html).toContain("My draft");
  expect(html).toContain("assignment changed");
  expect(html).toMatch(/<button[^>]* disabled=[^>]*>Send privately/);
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
