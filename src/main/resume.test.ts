import { describe, expect, it } from "vitest";
import type { StoredEvent, ThreadEvent } from "@shared/types";
import { commandOf, coveredInputs, inOwnTurn, lostTaskResumesInARow, lostTasksNote, planResume, relaunchedNote, RESUME_NUDGE, type Unanswered, unansweredMessages } from "./resume";
import { fromSdk } from "../test/sdkEvents";

/** Events stored one millisecond apart, starting at 1. */
function stored(...events: ThreadEvent[]): StoredEvent[] {
  return events.map((event, i) => ({ seq: i + 1, threadId: "t", at: i + 1, event }));
}

const user = (uuid: string | undefined, text = uuid ?? "text"): ThreadEvent => ({ kind: "user", text, ...(uuid ? { uuid } : {}) });
const result = (...uuids: string[]): ThreadEvent => (fromSdk({ type: "result", subtype: "success", user_message_uuids: uuids }));
const uuids = (events: StoredEvent[]) => unansweredMessages(events)?.map((m) => m.uuid);

it("recovers only covered restrictions through nested resume notes", () => {
  const events = stored(user("a", "hold"), result("a"), user("b", "stop shipping a/b#12"),
    { kind: "resumed", uuid: "n1", covers: ["b"] }, user("c", "pause conflict resolution on a/b#13"),
    { kind: "resumed", uuid: "n2", covers: ["n1", "c"] });
  expect(coveredInputs(events, ["n2"])).toEqual([
    { uuid: "b", text: "stop shipping a/b#12", seq: 3 },
    { uuid: "c", text: "pause conflict resolution on a/b#13", seq: 5 },
  ]);
});

describe("unansweredMessages", () => {
  it("leaves out those of turns that were rolled back", () => {
    const events = stored(user("a"), result("a"), user("b"), { kind: "interrupted" }, { kind: "rolled-back", to: 2, prompt: "a" }, user("c"));
    expect(uuids(events)).toEqual(["c"]);
    expect(uuids(events.slice(0, 4))).toEqual(["b"]);
    // Steered into the first turn, but answered by the second, which was undone.
    const steered = stored(user("a"), user("m"), result("a"), result("m"), { kind: "rolled-back", to: 3, prompt: "a" }, user("c"));
    expect(uuids(steered)).toEqual(["c"]);
  });

  it("lists the messages no result answered, oldest first, with when each was sent", () => {
    expect(unansweredMessages(stored(user("a"), result("a"), user("b"), user("c")))).toEqual([
      { uuid: "b", text: "b", userMessages: 1, sentAt: 3 },
      { uuid: "c", text: "c", userMessages: 1, sentAt: 4 },
    ]);
  });

  it("counts a message queued during a turn as unanswered when that turn's result doesn't list it", () => {
    expect(uuids(stored(user("a"), user("b"), result("a")))).toEqual(["b"]);
  });

  it("reads results from older CLIs that only report the last message", () => {
    expect(unansweredMessages(stored(user("a"), fromSdk({ type: "result", user_message_uuid: "a" })))).toEqual([]);
  });

  it("can't tell for a message stored without a uuid that no result followed", () => {
    expect(uuids(stored(user(undefined), result(), user("b")))).toEqual(["b"]);
    expect(unansweredMessages(stored(user(undefined)))).toBeNull();
  });

  it("lets a resume note stand for the messages it covers", () => {
    const events = stored(user("a"), user("b"), { kind: "resumed", uuid: "n1", covers: ["a"] }, user("c"));
    expect(unansweredMessages(events)).toEqual([
      { uuid: "b", text: "b", userMessages: 1, sentAt: 2 },
      { uuid: "n1", text: null, userMessages: 1, sentAt: 3 },
      { uuid: "c", text: "c", userMessages: 1, sentAt: 4 },
    ]);
    // Once the note is answered, so are the messages it covers.
    expect(unansweredMessages([...events, ...stored(result("n1", "b", "c"))])).toEqual([]);
  });

  it("lists a message a resume sent again where it was sent: after that resume's note", () => {
    const events = stored(user("a"), user("b"), { kind: "resumed", uuid: "n1", covers: ["a"], resends: ["b"] });
    expect(unansweredMessages(events)).toEqual([
      { uuid: "n1", text: null, userMessages: 1, sentAt: 3 },
      { uuid: "b", text: "b", userMessages: 1, sentAt: 3 },
    ]);
    // Sent again by a later resume, it moves there.
    expect(uuids([...events, ...stored(user("c"), { kind: "resumed", uuid: "n2", covers: ["n1"], resends: ["b"] })])).toEqual(["c", "n2", "b"]);
  });

  it("follows a chain of notes from restarts during resumed turns", () => {
    const events = stored(user("a"), user("b"), { kind: "resumed", uuid: "n1", covers: ["a", "b"] }, { kind: "resumed", uuid: "n2", covers: ["n1"] });
    expect(unansweredMessages(events)).toEqual([{ uuid: "n2", text: null, userMessages: 2, sentAt: 4 }]);
    expect(unansweredMessages([...events, ...stored(result("n2"))])).toEqual([]);
  });

  it("treats the messages a turn ended by an error gave up on as answered", () => {
    expect(uuids(stored(user("a"), user("b"), { kind: "error", text: "quit", closes: ["a", "b"] }, user("c")))).toEqual(["c"]);
  });

  it("treats the first message of a thread whose setup failed as never to be sent", () => {
    expect(uuids(stored(user("p"), { kind: "error", text: "Setup script exited with code 1.", during: "setup" }, user("m")))).toEqual(["m"]);
  });

  it("ignores a resume that sent no note", () => {
    expect(uuids(stored(user("a"), { kind: "resumed", covers: [] }))).toEqual(["a"]);
  });
});

const transcript = (received: string[], compactedAt: number | null = null) => ({ received: new Set(received), compactedAt });
const message = (uuid: string, sentAt = 10): Unanswered => ({ uuid, text: uuid, userMessages: 1, sentAt });

describe("inOwnTurn", () => {
  const said = (parent: string | null = null): ThreadEvent => (fromSdk({ type: "assistant", parent_tool_use_id: parent, message: { content: [{ type: "text", text: "hi" }] } }));
  const task: ThreadEvent = fromSdk({ type: "system", subtype: "task_notification", task_id: "x", status: "completed" });

  it("sees the session's own output after the last turn ended as a turn it started by itself", () => {
    expect(inOwnTurn(stored(user("a"), said(), result("a"), task, said()))).toBe(true);
  });

  it("doesn't count a turn that ended, by a result or an error", () => {
    expect(inOwnTurn(stored(user("a"), said(), result("a")))).toBe(false);
    expect(inOwnTurn(stored(user("a"), said(), result("a"), said(), { kind: "error", text: "crashed" }))).toBe(false);
  });

  it("doesn't count a background task's report or a sub-agent's output on their own", () => {
    expect(inOwnTurn(stored(user("a"), result("a"), task, said("toolu_1")))).toBe(false);
  });

  it("is false for a thread with no output", () => {
    expect(inOwnTurn(stored(user("a")))).toBe(false);
  });
});

describe("attachments", () => {
  const image = { kind: "image" as const, name: "shot.png", mediaType: "image/png", file: "abc.png" };
  it("carries a message's attachments to its resend, including one a resume already sent again", () => {
    const withImage: ThreadEvent = { kind: "user", text: "look", uuid: "b", attachments: [image] };
    const first = unansweredMessages(stored(user("a"), result("a"), withImage))!;
    expect(first).toEqual([{ uuid: "b", text: "look", attachments: [image], userMessages: 1, sentAt: 3 }]);
    expect(planResume(first, { received: new Set(), compactedAt: null }).resend).toEqual([{ uuid: "b", text: "look", attachments: [image] }]);
    // Cut off again after a resume sent it again.
    const again = unansweredMessages(stored(user("a"), result("a"), withImage, { kind: "resumed", covers: [], resends: ["b"] }))!;
    expect(again).toEqual([{ uuid: "b", text: "look", attachments: [image], userMessages: 1, sentAt: 4 }]);
  });
});

describe("planResume", () => {
  it("covers what the session received with a note and sends the rest again", () => {
    expect(planResume([message("a"), message("b")], transcript(["a"]))).toEqual({ covers: ["a"], coveredUserMessages: 1, resend: [{ uuid: "b", text: "b" }] });
  });

  it("sends everything again when the session received nothing", () => {
    expect(planResume([message("a")], transcript([]))).toEqual({ covers: [], coveredUserMessages: 0, resend: [{ uuid: "a", text: "a" }] });
  });

  it("keeps covering what an earlier note stood for, even if the session never received that note", () => {
    expect(planResume([{ uuid: "n1", text: null, userMessages: 2, sentAt: 10 }], transcript(["a", "b"]))).toEqual({ covers: ["n1"], coveredUserMessages: 2, resend: [] });
  });

  it("covers every message up to the newest one the session took", () => {
    expect(planResume([message("a"), message("b"), message("c")], transcript(["a", "b"]))).toMatchObject({ covers: ["a", "b"], resend: [{ uuid: "c" }] });
  });

  it("resends a missing Codex steer even if another steer arrived first", () => {
    const history = { ...transcript(["a", "c"]), codex: {} };
    expect(planResume([message("a"), message("b"), message("c")], history)).toEqual({
      covers: ["a", "c"], coveredUserMessages: 2, resend: [{ uuid: "b", text: "b" }],
    });
  });

  it("counts everything older than a message the session received as received, since it takes them in order", () => {
    expect(planResume([message("a"), message("b"), message("c")], transcript(["b"]))).toMatchObject({ covers: ["a", "b"], resend: [{ uuid: "c" }] });
  });

  it("counts the turn's message as received when a compaction after it hid it from the transcript", () => {
    expect(planResume([message("a"), message("b")], transcript([], 20))).toMatchObject({ covers: ["a"], resend: [{ uuid: "b" }] });
    expect(planResume([message("a"), message("b")], transcript(["b"], 20))).toMatchObject({ covers: ["a", "b"], resend: [] });
  });

  it("doesn't count a queued message as received because of a compaction in the turn before it", () => {
    // The compaction (20) came after the message was sent (10), but before the last turn ended (25).
    expect(planResume([message("a")], transcript([], 20), 25)).toMatchObject({ covers: [], resend: [{ uuid: "a" }] });
    expect(planResume([message("a")], transcript([], 30), 25)).toMatchObject({ covers: ["a"], resend: [] });
  });

  it("doesn't count a message as received because of a compaction from before it was sent", () => {
    expect(planResume([message("a", 30)], transcript([], 20))).toEqual({ covers: [], coveredUserMessages: 0, resend: [{ uuid: "a", text: "a" }] });
  });

  it("sends again a message re-sent after a note when the session took the note but not the message", () => {
    // Restarted twice: the first resume sent note n1 and then b again; the session took only n1.
    const events = stored(user("a"), user("b"), { kind: "resumed", uuid: "n1", covers: ["a"], resends: ["b"] });
    expect(planResume(unansweredMessages(events)!, transcript(["a", "n1"]))).toEqual({ covers: ["n1"], coveredUserMessages: 1, resend: [{ uuid: "b", text: "b" }] });
  });
});

describe("lostTasksNote", () => {
  const tasks = [
    { id: "b1", type: "command" as const, description: "Watch CI", command: "gh run watch" },
    { id: "a1", type: "agent" as const, description: "Review the diff" },
    { id: "w1", type: "workflow" as const, description: "spec" },
    { id: "m1", description: "Tail the log" },
  ];

  it("names each task with its kind, id and command", () => {
    const note = lostTasksNote(tasks, true);
    expect(note).toContain("- Watch CI (background command, task b1): `gh run watch`");
    expect(note).toContain("- Review the diff (background sub-agent, task a1)\n");
    expect(note).toContain("- spec (workflow, task w1)");
    expect(note).toContain("- Tail the log (background task, task m1)");
    expect(note).not.toContain(RESUME_NUDGE);
  });

  it("follows the resume note when a turn was cut off too", () => {
    expect(lostTasksNote(tasks, false).startsWith(`${RESUME_NUDGE}\n\n`)).toBe(true);
  });
});

describe("commandOf", () => {
  it("finds the command of a stored Bash call", () => {
    const events = stored(fromSdk({ type: "assistant", message: { content: [{ type: "text", text: "hi" }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "npm run dev" } }] } }));
    expect(commandOf(events, "t1")).toBe("npm run dev");
    expect(commandOf(events, "t2")).toBeUndefined();
  });
});

describe("lostTaskResumesInARow", () => {
  const lostResume = (uuid: string): ThreadEvent => ({ kind: "resumed", uuid, covers: [], lostTasks: [{ id: "b1", description: "Run the dev server" }], turnEnded: true });

  it("counts resumes for lost tasks with only their own turn after each", () => {
    expect(lostTaskResumesInARow(stored(user("u"), result("u"), lostResume("n")))).toBe(1);
    expect(lostTaskResumesInARow(stored(user("u"), result("u"), lostResume("n"), result("n"), lostResume("m"), result("m")))).toBe(2);
  });

  it("stops at a message of the user's, another turn, or a resume of a cut-off turn", () => {
    expect(lostTaskResumesInARow(stored(lostResume("n"), result("n"), user("v"), result("v")))).toBe(0);
    expect(lostTaskResumesInARow(stored(lostResume("n"), result("n"), user("v"), result("v"), lostResume("m")))).toBe(1);
    // The watcher it started again fired, and the session reported it in a turn of its own.
    expect(lostTaskResumesInARow(stored(lostResume("n"), result("n"), result(), lostResume("m"), result("m")))).toBe(1);
    expect(lostTaskResumesInARow(stored(lostResume("n"), result("n"), { kind: "resumed", uuid: "c", covers: ["u"] }, result("c")))).toBe(0);
    expect(lostTaskResumesInARow(stored(user("u"), result("u")))).toBe(0);
  });
});

describe("the note after a relaunch a thread asked for", () => {
  it("says what nimis runs now, or that it went back to the code before", () => {
    const record = { id: "r1", threadId: "t", label: "mine at c0ffee1 (Fix)", log: "/run/launch.log" };
    expect(relaunchedNote(record, false)).toBe("The restart was the relaunch you asked for with relaunch_nimis, which the user approved. Nimis is now running mine at c0ffee1 (Fix).");
    expect(relaunchedNote(record, true)).toMatch(/But mine at c0ffee1 \(Fix\) didn't start, so Nimis started the code it ran before again; the launcher's output is in \/run\/launch.log\./);
  });
});
