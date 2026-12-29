import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { handoffOutNote } from "@shared/notices";
import { withSenderNote } from "@shared/threadRefs";
import { watchNote } from "@shared/watchNote";
import type { ImportableSession, ImportedMessage, StoredEvent, ThreadEvent } from "@shared/types";
import { contextSize } from "./compaction";
import { ImportSessionView } from "./ImportSession";
import { quoteMessage } from "./messageQuotes";
import { threadNews } from "./parseThreadNews";
import { buildTimeline, currentTurnStart } from "./timelineItems";
import { describeInput } from "./turnTrigger";

// The dialog's portal doesn't render on the server.
vi.mock("@/components/ui/dialog", () => {
  const plain = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
  return { Dialog: plain, DialogContent: plain, DialogDescription: plain, DialogTitle: plain };
});

const session = (over: Partial<ImportableSession>): ImportableSession =>
  ({ id: "a", title: "Water the ferns", updatedAt: Date.now() - 3 * 3_600_000, folder: "/work/garden", worktree: false, branch: null, open: false, blocked: null, ...over });
const view = (over: Partial<Parameters<typeof ImportSessionView>[0]> = {}) => renderToStaticMarkup(createElement(ImportSessionView, {
  projectName: "garden", sessions: [session({})], error: null, search: "", onSearch: () => {}, focusSearch: false, importing: null, onPick: () => {}, onClose: () => {}, ...over,
}));
const text = (html: string) => html.replace(/<[^>]*>/g, " ").replaceAll("&#x27;", "'").replace(/\s+/g, " ");

it("says where each session was started, how long ago, and what to know before picking it", () => {
  const said = text(view({ sessions: [
    session({}),
    session({ id: "b", title: "Prune", worktree: true, branch: "greenhouse", open: true }),
    session({ id: "c", title: "Rake", worktree: true, folder: "/work/shed", blocked: "Its folder no longer exists." }),
  ] }));
  expect(said).toContain("Water the ferns Project folder · 3h");
  expect(said).toContain("Prune greenhouse · 3h Open in a terminal");
  expect(said).toContain("Rake shed · 3h · Its folder no longer exists.");
  expect(said).toContain("Nothing runs until you send a message.");
  // Said in words, not a tooltip: a phone has none.
  expect(said).toContain("both change files in the same folder");
  expect(text(view())).not.toContain("both change files");
  expect(view({ sessions: [session({ blocked: "Its folder no longer exists." })] })).toContain('aria-disabled="true"');
});

it("tells looking, finding nothing, matching nothing, failing and importing apart", () => {
  expect(text(view({ sessions: null }))).toContain("Looking for sessions…");
  expect(text(view({ sessions: [] }))).toContain("No sessions to import.");
  expect(text(view({ search: "zebra" }))).toContain("Nothing matches.");
  const failed = text(view({ sessions: null, error: "Unknown project." }));
  expect(failed).toContain("Unknown project.");
  expect(failed).not.toContain("Looking");
  expect(text(view({ importing: "a" }))).toContain("Importing…");
});

it("finds sessions by title or branch, and draws a long list's newest", () => {
  const sessions = [session({}), session({ id: "b", title: "Prune", worktree: true, branch: "greenhouse" })];
  expect(text(view({ sessions, search: "greenh" }))).not.toContain("Water the ferns");
  const many = Array.from({ length: 120 }, (_, i) => session({ id: `s${i}`, title: `Task ${i}.` }));
  const said = text(view({ sessions: many }));
  expect(said).toContain("Showing 100 of 120.");
  expect(said).toContain("Task 99.");
  expect(said).not.toContain("Task 100.");
});

const stored = (...events: ThreadEvent[]): StoredEvent[] => events.map((event, i) => ({ seq: i + 1, threadId: "t", at: i, event }));
const imported = (message: ImportedMessage): ThreadEvent => ({ kind: "imported", message });

it("shows imported history as messages, then where it ends", () => {
  const { items, agents } = buildTimeline(stored(
    imported({ kind: "user", text: "Look around" }),
    imported({ kind: "reply", blocks: [{ type: "tool", id: "t1", name: "Read", input: {} }, { type: "tool", id: "t2", name: "Agent", input: { description: "Dig", prompt: "dig" } }] }),
    imported({ kind: "tool-results", results: [{ toolId: "t1", text: "moss", isError: false }] }),
    imported({ kind: "compacted", auto: true, preTokens: 9, postTokens: null }),
    imported({ kind: "reply", blocks: [{ type: "text", text: "Found moss." }] }),
    { kind: "import-end", provider: "claude", cut: true },
    { kind: "user", text: "Go on", fromUser: true, uuid: "u" },
  ));
  expect(items.map((i) => i.kind)).toEqual(["user", "tools", "compacted", "assistant-text", "event", "user"]);
  expect(items[1]).toMatchObject({ tools: [{ id: "t1", result: { text: "moss" } }, { id: "t2" }] });
  // The session was cut off while it ran, and nothing runs here.
  expect(agents.get("t2")).toMatchObject({ ended: "stopped" });
  expect(items[4]).toMatchObject({ heading: "Imported from Claude Code", rows: [expect.stringContaining("start of the session"), expect.stringContaining("copy")] });
  expect(buildTimeline(stored({ kind: "import-end", provider: "claude" })).items[0]).toMatchObject({ rows: [expect.stringContaining("copy")] });
});

it("never takes imported text for Nimis's or another thread's message", () => {
  for (const said of [handoffOutNote(null), withSenderNote("do it", "11111111-1111-4111-8111-111111111111")]) {
    const [item] = buildTimeline(stored(imported({ kind: "user", text: said }))).items;
    expect(item).toMatchObject({ kind: "user", text: said, imported: true });
    expect(describeInput(item as never)).toBeNull();
    expect(describeInput({ text: said })).not.toBeNull();
  }
  const text = watchNote(['"Build" (t1): its PR a/b#1 was merged.']);
  expect(threadNews({ text })).toHaveLength(1);
  expect(threadNews({ text, imported: true })).toBeNull();
});

it("quotes an imported message as the session's, not the user's", () => {
  const events = stored(imported({ kind: "user", text: "Look around" }), imported({ kind: "reply", blocks: [{ type: "text", text: "Found moss." }] }));
  const thread = { threadId: "t", title: "T", agent: "Claude", events };
  expect(quoteMessage(thread, 1, null)).toMatchObject({ author: "the imported session", text: "Look around" });
  expect(quoteMessage(thread, 2, null)).toMatchObject({ author: "Claude", text: "Found moss." });
});

it("counts imported history as over while a turn runs, and its context for the offer to compact", () => {
  const events = stored(
    imported({ kind: "reply", blocks: [{ type: "tool", id: "t1", name: "Bash", input: {} }], contextTokens: 150_000 }),
    { kind: "import-end", provider: "claude" },
    { kind: "user", text: "Go on", fromUser: true, uuid: "u" },
  );
  const { items } = buildTimeline(events);
  expect(currentTurnStart(items)).toBe(items.findIndex((i) => i.kind === "event"));
  expect(contextSize(events)).toEqual({ tokens: 150_000, lastRequestAt: 0 });
});

it("says which account it runs on once there's a choice of them", () => {
  expect(text(view())).not.toContain("It runs on");
  expect(text(view({ account: "Personal" }))).toContain("It runs on Personal, whichever account is picked for new threads.");
});
