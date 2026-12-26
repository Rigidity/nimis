import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { DashboardItem } from "@shared/dashboard";
import type { Thread } from "@shared/types";
import { type Outcome, type ReadyNote as Note, type Suggestion } from "./notes";
import { Outcomes } from "./Outcomes";
import { ReadyNote } from "./ReadyNote";
import { Suggestions } from "./Suggestions";

const item = (body: object) => ({ id: "i", body, state: "open", threadId: "t", threadTitle: "Old name", projectName: "Harbor", updatedAt: 0 }) as unknown as DashboardItem;
const idea = item({ kind: "suggestion", title: "Speed up the first run", why: "it reads every file twice", prompt: "Read each file once." }) as Suggestion;
const suggestions = (items: Suggestion[]) => renderToStaticMarkup(createElement(Suggestions, { items, nameOf: () => "acme/harbor", onOpen: vi.fn() }));
const note = (body: object) => renderToStaticMarkup(createElement(ReadyNote, { note: item({ kind: "ready", changed: null, tested: null, lookClosely: null, notReady: null, ...body }) as Note, pr: "#12" }));

it("names each suggestion on its buttons, and shows nothing without any", () => {
  const page = suggestions([idea]);
  expect(page).toContain("Harbor · it reads every file twice");
  expect(page).toContain('aria-label="Start Speed up the first run"');
  expect(page).toContain('aria-label="Put away Speed up the first run"');
  // Two projects can share a name, so it's the page's label for as long as there's a project.
  expect(suggestions([{ ...idea, projectId: "p" }])).toContain("acme/harbor · it reads every file twice");
  expect(suggestions([])).toBe("");
});

it("shows a result's text only once it's opened, and whose it is", () => {
  const result = item({ kind: "outcome", title: "Formats compared", text: "Use **CSV**." }) as Outcome;
  const page = (reading: string | null, threads: Thread[]) => renderToStaticMarkup(createElement(Outcomes, { items: [result], threads, nameOf: () => "Other", reading, setReading: vi.fn(),
    context: { jiraSite: "", loadRemoteImages: false, repoOf: () => null, onOpen: vi.fn() } }));
  expect(page(null, [])).toContain("Harbor · from Old name");
  expect(page(null, [])).not.toContain("CSV");
  const open = page("outcome:i", [{ id: "t", title: "Assistant", assistant: true, links: [] } as unknown as Thread]);
  expect(open).toContain("CSV");
  expect(open).toContain("Put away");
  expect(open).not.toContain("Harbor");
});

it("shows only what a note says", () => {
  const ready = note({ changed: "The tax line.", tested: "Unit tests." });
  expect(ready).toContain("The tax line.");
  expect(ready).not.toContain("Look closely");
  expect(ready).toContain("Take off this list");
});

it("shows why a PR isn't ready, with a way to put that away", () => {
  const page = note({ notReady: "a test is missing" });
  expect(page).toContain("a test is missing");
  expect(page).toContain("Put note away");
  expect(page).toContain("on #12");
  expect(page).not.toContain("Changed");
});

it("offers the exact next steps or a written reply on older results, and copy if the thread is gone", () => {
  const page = (choices?: string[], removed = false, workspace = "local") => renderToStaticMarkup(createElement(Outcomes, {
    items: [item({ kind: "outcome", title: "Formats", text: "CSV.", choices }) as Outcome],
    threads: removed ? [] : [{ id: "t", workspace, links: [] } as unknown as Thread],
    nameOf: () => "Web", reading: "outcome:i", setReading: vi.fn(),
    context: { jiraSite: "", loadRemoteImages: false, repoOf: () => null, onOpen: vi.fn() },
  }));
  expect(page(["Add CSV", "Compare Excel"])).toMatch(/>Add CSV<.*>Compare Excel</s);
  expect(page()).toContain("Reply to thread");
  expect(page(undefined, true)).toContain("Copy result");
  expect(page(["Try again"], false, "worktree")).toMatch(/No worktree.*Copy result/s);
});
