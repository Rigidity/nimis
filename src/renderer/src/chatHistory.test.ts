import { expect, it, vi } from "vitest";
import { withSenderNote } from "@shared/threadRefs";
import type { StoredEvent, ThreadEvent } from "@shared/types";
import { buildItems } from "./timelineItems";
import { chatText, findInChat, prepareChat, turnEntries, turnStarts } from "./chatHistory";

const stored = (...events: ThreadEvent[]): StoredEvent[] =>
  events.map((event, i) => ({ seq: i + 1, threadId: "t", at: i, event }));
const user = (uuid: string): Extract<ThreadEvent, {kind: "user"}> => ({ kind: "user", uuid, text: uuid, fromUser: true });
const end = (answers?: string[]): Extract<ThreadEvent, {kind: "turn-end"}> => ({ kind: "turn-end", ok: true, answers, durationMs: 1, turns: 1, sessionCostUsd: null });
const turns = (events: StoredEvent[], includeThreads = false) =>
  turnEntries(buildItems(events), turnStarts(events), includeThreads).map(e => e.preview);

it("uses recorded origin, even when a user quotes a thread or a worker has no sender note", () => {
  const quoted = withSenderNote("Quoted", "sender");
  const events = stored(user(quoted), end(),
    { kind: "user", text: quoted }, end(),
    { kind: "user", text: "No suffix", delegatedBy: "peer" }, end(),
    { kind: "user", text: withSenderNote("Assignment", "sender"), delegatedBy: "sender" }, end(),
    { kind: "user", text: "News", fromNimis: true }, user("steer"), end(),
    { kind: "user", text: "Scheduled", scheduled: { id: "s", name: "Check" } }, end(),
    { kind: "user", text: "Edited", directEdit: true });
  expect(turns(events)).toEqual(["Edited", quoted]);
  expect(turns(events, true)).toEqual(["Edited", "Assignment", "No suffix", quoted]);
});

it("distinguishes a steer from a later turn, even across sub-agent results and handoffs", () => {
  const events = stored(user("first"), { ...end(), agent: "child" },
    user("steer"), user("next"), end(["first", "steer"]), end(["next"]),
    { kind: "handoff", percent: 80 }, { kind: "user", text: "Welcome", welcome: true }, end(),
    user("current"), user("follow-up"));
  expect(turns(events)).toEqual(["current", "next", "first"]);
});

it("keeps the triggering input pending when its session was lost", () => {
  expect(turns(stored(user("start"), { kind: "handoff", percent: 0, lost: true },
    user("steer"), end(["start", "steer"])))).toEqual(["start"]);
});

it("searches earlier, steered, imported and delegated chat text, excluding private sub-agent and tool traffic", () => {
  const items = buildItems(stored(
    { kind: "imported", message: { kind: "user", text: "Imported" } },
    user("first"), user("steer"), end(),
    { kind: "user", text: withSenderNote("From a thread", "sender"), delegatedBy: "sender" },
    { kind: "reply", agent: "child", blocks: [{ type: "text", text: "Private" }] },
    { kind: "reply", blocks: [{ type: "reasoning", text: "Thinking" }, { type: "text", text: "Reply" }] },
    ...Array.from({ length: 100 }, () => end())));
  expect(items.map(chatText).filter(Boolean)).toEqual(["Imported", "first", "steer", "From a thread", "Reply"]);
});

it("leaves unread, unstarted and restored attempts out and uses the delivered attachment name", () => {
  const events = stored(
    user("never read"), { ...end(["never read"]), unread: ["never read"] },
    user("never started"), { ...end(["never started"]), unstarted: true },
    user("recovered"), { kind: "error", text: "Restart", restoredSeqs: [5], closes: ["recovered"] },
    { ...user("attachment"), text: "", attachments: [{ kind: "file", name: "notes.md", path: "/demo/notes.md", size: 1 }] });
  expect(turns(events, true)).toEqual(["notes.md"]);
});

it("finds each literal occurrence and the exact reply block outside the mounted page", () => {
  const items = buildItems(stored(user("[A]+"), end(), { kind: "reply", blocks: [
    { type: "text", text: "aa" },
    { type: "text", text: "🦊 [a]+ [A]+" },
  ] }, { kind: "handoff", percent: 80 },
  ...Array.from({ length: 100 }, (_, i) => [user(String(i)), end()]).flat()));
  const results = findInChat(items, "[a]+");
  expect(results.count).toBe(3);
  expect(results.at(0)).toMatchObject({ key: "1", occurrence: 0, offset: 0 });
  expect(results.at(1)).toMatchObject({ key: "3.1", occurrence: 0, offset: 3 });
  expect(results.at(2)).toMatchObject({ key: "3.1", occurrence: 1, offset: 8 });
  expect(results.at(3)).toBeUndefined();
  expect(findInChat(items, "").count).toBe(0);
  expect(findInChat(items, "missing").count).toBe(0);
  expect(turnEntries(items, new Set(["1"]), false)).toMatchObject([{ key: "1", preview: "[A]+" }]);
});

it("keeps a resend that starts a turn but excludes steers into resumed and self-started turns", () => {
  expect(turns(stored(user("a"), user("b"),
    { kind: "resumed", uuid: "resume", covers: ["a"], resends: ["b"] },
    user("steer"), end(["resume", "steer"]), end(["b"]),
    { kind: "reply", blocks: [{ type: "text", text: "Background report" }] },
    user("also a steer"), end(["also a steer"])))).toEqual(["b", "a"]);
});

it("shows user edits to dashboard messages but leaves unedited answer wrappers out", () => {
  const dashboardAnswers = [{ answerId: "a", itemId: "i", kind: "answer" as const, question: "Which?", answer: "B" }];
  expect(turns(stored({ kind: "user", text: "wrapper", dashboardAnswers }, end(),
    { kind: "user", text: "My edit", directEdit: true, dashboardAnswers }))).toEqual(["My edit"]);
});

it("keeps the next turn after a background report crashes without closing any inputs", () => {
  const error = { kind: "error" as const, text: "Session exited" };
  expect(turns(stored({ kind: "reply", blocks: [{ type: "text", text: "Background report" }] },
    error, user("next"), end(["next"])))).toEqual(["next"]);
  expect(turns(stored(user("pending"), error, user("steer"), end()))).toEqual(["pending"]);
});

it("counts visible link labels, formatted phrases and code without indexing a hidden link destination", () => {
  const items = buildItems(stored({ kind: "reply", blocks: [{ type: "text",
    text: "[API](https://api.example) then API. Deploy **now**. Use `a.*b`." }] }));
  expect(findInChat(items, "api").at(1)).toMatchObject({ occurrences: 2, occurrence: 1, offset: 9 });
  expect(findInChat(items, "deploy now").count).toBe(1);
  expect(findInChat(items, "a.*b").count).toBe(1);
});

it("searches visible HTML blocks and soft line breaks without joining paragraphs or changing code", () => {
  const items = buildItems(stored({ kind: "reply", blocks: [{ type: "text",
    text: "<div>Cedar <b>grove</b><span hidden>shown</span></div>\n\nRead this\ncarefully.\n\nNext\n\n~~~\na\nb\n~~~" }] }));
  expect(findInChat(items, "cedar grove").count).toBe(1);
  expect(findInChat(items, "shown").count).toBe(1);
  expect(findInChat(items, "this carefully").count).toBe(1);
  expect(findInChat(items, "carefully. next").count).toBe(0);
  expect(findInChat(items, "a b").count).toBe(0);
});

it("preserves paragraph and line boundaries inside HTML", () => {
  const items = buildItems(stored({ kind: "reply", blocks: [{ type: "text",
    text: "<div><p>Blue</p><p>Green<br>Red</p></div>" }] }));
  expect(findInChat(items, "green").count).toBe(1);
  expect(findInChat(items, "bluegreen").count).toBe(0);
  expect(findInChat(items, "greenred").count).toBe(0);
});

it("ignores inline scripts removed by the chat sanitizer", () => {
  const items = buildItems(stored({ kind: "reply", blocks: [{ type: "text",
    text: "Before <script>hiddenWords</script> after" }] }));
  expect(findInChat(items, "hiddenWords").count).toBe(0);
  expect(findInChat(items, "after").count).toBe(1);
});

it("yields while preparing visible Markdown, cancels and reuses it across searches and live events", async () => {
  const items = buildItems(stored(...Array.from({ length: 200 }, (_, i): ThreadEvent =>
    ({ kind: "reply", blocks: [{ type: "text", text: "item **" + i + "** [link](https://hidden.example)" }] }))));
  const cache = new Map<string, string>();
  const controller = new AbortController();
  const now = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(10);
  try {
    const preparing = prepareChat(items, cache, controller.signal);
    expect(cache.size).toBe(1);
    controller.abort();
    await preparing;
    expect(cache.size).toBe(1);
  } finally {
    now.mockRestore();
  }
  await prepareChat(items, cache, new AbortController().signal);
  expect(cache.size).toBe(200);
  expect(findInChat(items, "hidden.example", cache).count).toBe(0);
  const live = findInChat([...items, { kind: "assistant-text", text: "item **0** again", key: "201.0" }], "item 0", cache);
  expect(live.at(0)?.key).toBe("1.0");
  expect(live.at(1)?.key).toBe("201.0");
});
