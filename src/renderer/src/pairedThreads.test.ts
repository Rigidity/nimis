import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { Thread, ApprovalRequest } from "@shared/types";
import { PairedThreads } from "./Desktops";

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
});

import { ThreadFeedback } from "./ThreadFeedback";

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
});
