import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { DashboardItem } from "@shared/dashboard";
import type { Thread } from "@shared/types";
import type { Outcome, Suggestion } from "./notes";
import type { ReadyNote as Note } from "@shared/dashboard";
import { OutcomeRow } from "./Outcomes";
import { NoteLines, ReadyNote } from "./ReadyNote";
import { SuggestionRow, Suggestions } from "./Suggestions";

const item = (body: object) => ({ id: "i", revision: 1, body, state: "open", threadId: "t", threadTitle: "Old name", projectName: "Harbor", updatedAt: 0 }) as unknown as DashboardItem;
const idea = item({ kind: "suggestion", title: "Speed up the first run", why: "it reads every file twice", prompt: "Read each file once." }) as Suggestion;
const suggestions = (items: Suggestion[]) => renderToStaticMarkup(createElement(Suggestions, { items, threads: [], nameOf: () => "acme/harbor", onOpen: vi.fn() }));
const note = (body: object) => renderToStaticMarkup(createElement(ReadyNote, { note: item({ kind: "ready", changed: null, tested: null, lookClosely: null, notReady: null, ...body }) as Note, pr: "#12" }));

it("names each suggestion on its buttons, and shows nothing without any", () => {
  const page = suggestions([idea]);
  expect(page).toMatch(/Harbor · from .*it reads every file twice/);
  // Only what it is until it's opened.
  expect(page).not.toMatch(/Start|Put away/);
  const row = (thread?: Thread) => renderToStaticMarkup(createElement(SuggestionRow, { item: idea, thread, project: "Harbor", expanded: idea, onToggle: vi.fn(), onOpen: vi.fn() }));
  const open = row();
  // A reply goes to the thread that suggested it, if it's still there.
  expect(open).not.toContain("<textarea");
  expect(row({ id: "t", title: "Old name", status: "idle", links: [] } as unknown as Thread)).toContain("Ask, or say what to change…");
  expect(open).toContain('aria-label="Start thread: Speed up the first run"');
  expect(open).toContain('aria-label="Put away Speed up the first run"');
  // Two projects can share a name, so it's the page's label for as long as there's a project.
  expect(suggestions([{ ...idea, projectId: "p" }])).toContain("acme/harbor · from ");
  expect(suggestions([])).toBe("");
});

it("shows a result's text only once it's opened, and whose it is", () => {
  const result = item({ kind: "outcome", title: "Formats compared", text: "Use **CSV**." }) as Outcome;
  const page = (reading: string | null, threads: Thread[]) => renderToStaticMarkup(createElement(OutcomeRow, { item: result, thread: threads[0], project: "Harbor", open: reading !== null, onToggle: vi.fn(),
    context: { jiraSite: "", loadRemoteImages: false, repoOf: () => null, onOpen: vi.fn() } }));
  expect(page(null, [])).toContain("Harbor · from Old name");
  expect(page(null, [])).not.toContain("CSV");
  const open = page("outcome:i", [{ id: "t", title: "Assistant", assistant: true, links: [] } as unknown as Thread]);
  expect(open).toContain("CSV");
  expect(open).toContain("Put away");
  expect(open).not.toContain("Harbor");
});

it("shows only what a note says", () => {
  const lines = (body: object) => renderToStaticMarkup(createElement(NoteLines, { note: item({ kind: "ready", changed: null, tested: null, lookClosely: null, notReady: null, ...body }) as Note }));
  expect(lines({ changed: "The tax line." })).toMatch(/Changed.*The tax line\./s);
  expect(lines({ changed: "The tax line." })).not.toMatch(/Tested|Look closely/);
  expect(lines({ lookClosely: "Rounding." })).toMatch(/Look closely.*Rounding\./s);
});

it("shows why a PR isn't ready, with no button to put that away", () => {
  const page = note({ notReady: "a test is missing" });
  expect(page).toContain("a test is missing");
  expect(page).not.toContain("<button");
  expect(page).toContain("on #12");
  expect(page).not.toContain("Changed");
});

it("offers the agent's choices or a written reply on older results, and says when it can't take one", () => {
  const page = (choices?: string[], removed = false, workspace = "local") => renderToStaticMarkup(createElement(OutcomeRow, {
    item: item({ kind: "outcome", title: "Formats", text: "CSV.", choices }) as Outcome,
    thread: removed ? undefined : { id: "t", workspace, links: [] } as unknown as Thread,
    project: "Web", open: true, onToggle: vi.fn(),
    context: { jiraSite: "", loadRemoteImages: false, repoOf: () => null, onOpen: vi.fn() },
  }));
  expect(page(["Add CSV", "Compare Excel"])).toMatch(/>Add CSV<.*>Compare Excel</s);
  expect(page()).toContain("Ask, or say what’s next…");
  expect(page(undefined, true)).toContain("The original thread is gone.");
  expect(page(["Try again"], false, "worktree")).toContain("No worktree");
});
