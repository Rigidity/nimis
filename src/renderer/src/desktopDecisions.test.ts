import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { Thread, ApprovalRequest } from "@shared/types";
import { DecisionsView } from "./Decisions";
import { Owner } from "./decisionOwner";
import { DesktopDecisions } from "./Desktops";
import { pendingDecisions } from "./decisionView";

it("keeps device labels and disables stale paired decisions without hiding drafts", () => {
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
  const decisions = pendingDecisions([request], [thread], []);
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
    hidden: {},
    waiting: 1,
    hide: () => {},
    refresh: () => {},
    decisions,
  };
  const html = renderToStaticMarkup(
    createElement(DesktopDecisions, { pair, threads: [], openThread: () => {}, children: "Local decisions" }),
  );
  expect(html).toContain("This desktop");
  expect(html).toContain("Local decisions");
  expect(html.match(/Second desktop/g)?.length).toBeGreaterThan(1);
  expect(html).toContain("Investigate sync");
  expect(html).toMatch(/<fieldset disabled[^>]*>/);
  expect(html).toContain("Allow");
  expect(html).toContain("Disconnected");
});

it("keeps explicit follow-ups and dismissals separate across the two device views", () => {
  const owner = {
    id: "same",
    assistant: true,
    provider: "claude",
    status: "idle",
    settledAt: null,
    headline: { seq: 5, text: "Ready", choice: "CSV or JSON?" },
  } as Thread;
  const rows = pendingDecisions([], [owner], []);
  const props = { decisions: rows, projects: [], openThread() {}, hidden: {}, setHidden() {}, assignmentsError: "" };
  const local = renderToStaticMarkup(createElement(DecisionsView, props));
  const remote = renderToStaticMarkup(
    createElement(
      Owner.Provider,
      { value: { device: "b", trustId: "pair" } },
      createElement(DecisionsView, { ...props, deviceLabel: "Other Mac", hidden: { [rows[0].key]: -1 } }),
    ),
  );
  expect(local).toContain("Send reply");
  expect(remote).not.toContain("Send reply");
  expect(remote).toContain("Restore");
  expect(pendingDecisions([], [{ ...owner, headline: { seq: 6, text: "Do you want this?", source: "rule" } }], [])).toEqual([]);
});
