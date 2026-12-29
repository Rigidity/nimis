// Messages a Stop discards before the agent reads them: marking them, sending them again, and telling the thread that sent them.

import { withSenderNote } from "@shared/threadRefs";
import { chosenStep, watchNoteLines } from "@shared/watchNote";
import { type StoredEvent, type ThreadEvent, UNREAD_PAUSE, USER_PAUSE } from "@shared/types";
import { expect, it, vi } from "vitest";
import { buildItems } from "../renderer/src/timelineItems";
import { FakeRunner, setFakeUsage } from "../sandbox/fakeRunner";
import { makeProject, waitFor } from "../test/helpers";
import { ALL } from "../test/watching";
import { GOAL_WORKER_NOTICE_KEY, Store } from "./db";
import { nimisMcp, pairedThreadDetails } from "./mcp";
import type { RunnerHooks } from "./runner";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGO4c+cOAAWAAr+nwcFpAAAAAElFTkSuQmCC";
type UserEvent = Extract<ThreadEvent, { kind: "user" }>;

/** A thread working on something slow, with idle threads made first so it's still at it when a test begins. */
async function start(others: string[] = []) {
  const t = await makeProject({ fake: { timeScale: 0.06 } });
  const idle: string[] = [];
  for (const prompt of others) idle.push((await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local" })).id);
  await waitFor(() => idle.every((other) => t.statusOf(other) === "idle"), "the other threads");
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "slow one", workspace: "local" });
  await waitFor(() => t.statusOf(id) === "running", "the turn to start");
  const messages = () => t.backend.getEvents(id).flatMap(({ event }) => (event.kind === "user" ? [event] : []));
  const sent = (text: string): UserEvent => messages().find((m) => m.text.includes(text))!;
  const steerMine = async (text: string, uploads?: Parameters<typeof t.backend.sendUserMessage>[2], plainNames?: number[]) => {
    t.backend.sendUserMessage(id, text, uploads, false, plainNames);
    await t.backend.sendQueuedMessage(t.backend.getQueue(id).items.at(-1)!.id, "steer");
  };
  const stop = async () => {
    await t.backend.interruptThread(id);
    await waitFor(() => t.statusOf(id) === "idle", "the stop");
  };
  const unread = () => t.results(id).flatMap((r) => r.unread ?? []);
  /** Steers in a message another thread's agent queued. */
  const steerFrom = async (sender: string, text: string) => {
    const queued = t.backend.sendAgentMessage(id, withSenderNote(text, sender), sender);
    await t.backend.sendQueuedMessage(queued!.messageId, "steer");
    return sent(text);
  };
  const news = (watcher: string) => [...t.backend.getEvents(watcher).flatMap(({ event }) => (event.kind === "user" ? [event.text] : [])), ...t.queued(watcher)]
    .filter((note) => note.includes(" stopped."));
  /** What an agent's tool says of the thread. */
  const tool = async (name: "get_events" | "get_thread", threadId = id) => JSON.parse((await nimisMcp(t.backend, id).call(name, { threadId })).content[0].text) as Record<"items" | "recentMessages", { text: string }[]>;
  /** Asks the user a question on the dashboard, which they answer. */
  const answer = async (choice: string) => {
    await t.backend.updateSettings({ questionModes: { agents: "dashboard", own: "dashboard" } });
    const asked = await nimisMcp(t.backend, id).call("ask_user", {
      question: "Should the branch be pushed now?", context: "Its checks pass.", recommended: "Push it", why: "Others can see it.", held: "The push",
      options: [{ label: "Push it", consequence: "It goes public." }, { label: "Wait", consequence: "It stays here." }],
    }, { toolUseId: "toolu_1" });
    t.backend.dashboard.answer({ id: JSON.parse(asked.content[0].text).itemId, revision: 1, choice });
  };
  return { ...t, id, idle, answer, messages, sent, steerMine, steerFrom, stop, unread, news, tool };
}

it("marks what a Stop left unread, still after a restart, and sends it again once with its files", async () => {
  const t = await start();
  await t.steerMine("use $docs", [{ kind: "upload", name: "shot.png", mediaType: "image/png", data: PNG }], [4]);
  const { uuid, attachments } = t.sent("use $docs");
  expect(attachments).toHaveLength(1);
  // Not while it may still be read.
  expect(() => t.backend.resendMessage(t.id, uuid!)).toThrow(/isn't marked as unread/);
  await t.stop();
  // Only the steer: the turn had read the message it began with.
  expect(t.unread()).toEqual([uuid]);
  const reopened = buildItems(new Store(t.store.file).listEvents(t.id)).filter((i) => i.kind === "user");
  expect(reopened.map((i) => i.unread)).toEqual([undefined, { uuid, resent: false }]);

  const send = vi.spyOn(FakeRunner.prototype, "send");
  try {
    t.backend.resendMessage(t.id, uuid!);
    expect(send.mock.calls[0][0].origin).toBeUndefined();
  } finally {
    send.mockRestore();
  }
  expect(t.messages().at(-1)).toMatchObject({ text: "use $docs", plainNames: [4], fromUser: true, resends: uuid, attachments });
  expect(t.messages().at(-1)!.uuid).not.toBe(uuid);
  expect(() => t.backend.resendMessage(t.id, uuid!)).toThrow(/already sent again/);
  await waitFor(() => t.statusOf(t.id) === "idle", "the answer");
  expect(t.unread()).toEqual([uuid]);
});

it("queues a message sent again to a busy thread, once, and offers it again if it's taken off", async () => {
  const t = await start();
  await t.steerMine("use the dev build");
  const uuid = t.sent("dev build").uuid!;
  await t.stop();
  t.backend.sendUserMessage(t.id, "slow two");
  t.backend.resendMessage(t.id, uuid);
  expect(t.queued(t.id)).toEqual(["use the dev build"]);
  const marked = { text: "use the dev build", notRead: true, sendingAgain: true };
  expect((await t.tool("get_events")).items).toContainEqual(expect.objectContaining(marked));
  expect((await t.tool("get_thread")).recentMessages).toContainEqual(expect.objectContaining(marked));
  expect(pairedThreadDetails(t.backend, t.backend.getThread(t.id)!).recentMessages).toContainEqual(expect.objectContaining(marked));
  expect(() => t.backend.resendMessage(t.id, uuid)).toThrow(/already waiting in the queue/);
  t.backend.removeQueuedMessage(t.backend.getQueue(t.id).items[0].id);
  t.backend.resendMessage(t.id, uuid);
  const send = vi.spyOn(FakeRunner.prototype, "send");
  try {
    await waitFor(() => t.messages().some((m) => m.resends === uuid), "the queued message to go");
    // It's the user's own, not another thread's.
    const [input] = send.mock.calls.at(-1)!;
    expect(input.text).toBe("use the dev build");
    expect(input.origin).toBeUndefined();
  } finally {
    send.mockRestore();
  }
  expect(t.messages().at(-1)).toMatchObject({ text: "use the dev build", fromUser: true });
});

it("doesn't mark what Send now keeps", async () => {
  const t = await start();
  await t.steerMine("follow-up");
  t.backend.sendUserMessage(t.id, "urgent");
  await t.backend.sendQueuedMessage(t.backend.getQueue(t.id).items[0].id, "now");
  await waitFor(() => t.statusOf(t.id) === "idle", "every message to be answered");
  expect(t.eventKinds(t.id)).toContain("interrupted");
  expect(t.unread()).toEqual([]);
  expect(() => t.backend.resendMessage(t.id, t.sent("follow-up").uuid!)).toThrow(/isn't marked as unread/);
});

it.each([true, false])("keeps what the user wrote first in the queue if another agent stops the turn (paused: %s)", async (pauseQueue) => {
  const t = await start(["hello"]);
  const [lead] = t.idle;
  t.backend.sendMessage(t.id, "a new assignment", lead);
  await t.steerFrom(lead, "the lead's own");
  t.backend.sendUserMessage(t.id, "do not push", undefined, false, undefined, true);
  t.backend.sendUserMessage(t.id, "and use $tabs", [{ kind: "upload", name: "shot.png", mediaType: "image/png", data: PNG }], false, [8], true);
  await t.backend.interruptThread(t.id, { fromThread: lead, pauseQueue });
  if (pauseQueue) {
    await waitFor(() => t.statusOf(t.id) === "idle", "the stop");
    expect(t.queued(t.id)).toEqual(["do not push", "and use $tabs", "a new assignment"]);
    expect(t.backend.queuedResends(t.id)).toEqual(["do not push", "and use $tabs"].map((text) => t.sent(text).uuid));
    return;
  }
  await waitFor(() => t.queued(t.id).length === 0 && t.statusOf(t.id) === "idle", "the queue");
  expect(t.messages().slice(-3).map(({ text, fromUser, resends }) => [text, fromUser, !!resends])).toEqual([["do not push", true, true], ["and use $tabs", true, true], ["a new assignment", undefined, false]]);
  expect(t.messages().at(-2)).toMatchObject({ plainNames: [8], attachments: t.sent("and use $tabs").attachments });
  expect(t.sent("and use $tabs").attachments).toHaveLength(1);
});

it("gives what it puts back its own time and what the user said since, and keeps later corrections behind it", async () => {
  const t = await start(["hello"]);
  const [lead] = t.idle;
  await t.steerMine("fix the tests");
  await t.steerMine("hold");
  t.backend.sendMessage(t.id, "merge it", lead);
  t.backend.updateQueuedMessage(t.backend.getQueue(t.id).items[0].id, { editor: "w", text: "do not merge it" });
  await t.backend.sendQueuedMessage(t.backend.getQueue(t.id).items[0].id, "steer");
  const lift = vi.spyOn(t.backend["conflicts"], "resumeStopped");
  const send = vi.spyOn(FakeRunner.prototype, "send");
  try {
    await t.backend.interruptThread(t.id, { fromThread: lead });
    await waitFor(() => send.mock.calls.length === 1, "the first to go again");
    t.backend.sendUserMessage(t.id, "use green", undefined, false, undefined, true);
    expect(t.queued(t.id)).toEqual(["hold", "do not merge it", "use green"]);
    // As of when it was sent, so it doesn't lift the hold that followed.
    expect(lift.mock.calls.map(([, at]) => at)).toEqual([t.sent("fix the tests").sentAt ?? t.backend.getEvents(t.id).find(({ event: e }) => e.kind === "user" && e.text === "fix the tests")!.at]);
    // Each once, though they were sent and wait again.
    expect(send.mock.calls[0][0].text).toMatch(/^fix the tests\n\n/);
    expect(send.mock.calls[0][0].text.match(/^- .*/gm)).toEqual(['- "hold"', '- "do not merge it"']);
    await waitFor(() => !t.queued(t.id).length && t.statusOf(t.id) === "idle", "the rest");
    // The user's edit of another thread's message stays that.
    expect(t.messages().findLast((m) => m.text === "do not merge it")).toMatchObject({ directEdit: true, resends: expect.any(String) });
    expect(t.messages().findLast((m) => m.text === "do not merge it")).not.toHaveProperty("fromUser");
  } finally {
    send.mockRestore();
    lift.mockRestore();
  }
});

it("keeps the last word last when it puts back one the user had edited", async () => {
  const t = await start(["hello"]);
  t.backend.sendUserMessage(t.id, "fix the tests");
  const [{ id }] = t.backend.getQueue(t.id).items;
  t.backend.sendUserMessage(t.id, "merge it when green", undefined, false, undefined, true);
  await new Promise((r) => setTimeout(r, 5));
  t.backend.updateQueuedMessage(id, { editor: "w", text: "fix the tests and do not merge it" });
  await t.backend.sendQueuedMessage(id, "steer");
  const send = vi.spyOn(FakeRunner.prototype, "send");
  try {
    await t.backend.interruptThread(t.id, { fromThread: t.idle[0] });
    await waitFor(() => send.mock.calls.length === 2, "both to go again");
    for (const [{ text }] of send.mock.calls) {
      const said = text.match(/^- .*/gm);
      if (said) expect(said.at(-1)).toBe('- "fix the tests and do not merge it"');
    }
    expect(send.mock.calls.map(([{ text }]) => /^- /m.test(text))).toContain(true);
    await waitFor(() => t.statusOf(t.id) === "idle", "the rest");
  } finally {
    send.mockRestore();
  }
});

it.each(["the user stops it", "its session crashes"])("holds what the user queued if a turn ends with their correction unread (%s)", async (how) => {
  const t = await start();
  t.backend.sendUserMessage(t.id, "then merge it");
  await t.steerMine("do not merge");
  if (how === "the user stops it") await t.stop();
  else {
    (t.runners.at(-1) as unknown as { crash(): void }).crash();
    await waitFor(() => t.statusOf(t.id) === "error", "the crash");
  }
  expect(t.backend.getQueue(t.id).paused).toBe(UNREAD_PAUSE);
  // Not lifted by a later turn, which doesn't bring it either.
  t.backend.sendUserMessage(t.id, "continue");
  await waitFor(() => t.messages().at(-1)!.text === "continue" && t.statusOf(t.id) === "idle", "the next turn");
  expect([t.queued(t.id), t.backend.getQueue(t.id).paused]).toEqual([["then merge it"], UNREAD_PAUSE]);
});

it("goes ahead of what waits when sent again, in the order the user sends them", async () => {
  const t = await start(["hello"]);
  t.backend.sendMessage(t.id, "a new assignment", t.idle[0]);
  for (const text of ["make it blue", "do not push", "use tabs"]) await t.steerMine(text);
  await t.stop();
  for (const text of ["make it blue", "do not push", "use tabs"]) t.backend.resendMessage(t.id, t.sent(text).uuid!);
  expect(t.queued(t.id)).toEqual(["do not push", "use tabs", "a new assignment"]);
  t.backend.resumeQueue(t.id);
  await waitFor(() => !t.queued(t.id).length && t.statusOf(t.id) === "idle", "the queue");
  expect(t.messages().slice(-4).map((m) => m.text.split("\n")[0])).toEqual(["make it blue", "do not push", "use tabs", expect.stringContaining("a new assignment")]);
});

it("holds the queue if another agent's stop leaves the user's dashboard answer unread, as only they can send it again", async () => {
  const t = await start(["hello"]);
  const [lead] = t.idle;
  await t.answer("Wait");
  t.backend.sendMessage(t.id, "a new assignment", lead);
  await t.backend.interruptThread(t.id, { fromThread: lead, pauseQueue: false });
  await waitFor(() => t.statusOf(t.id) === "idle", "the stop");
  expect([t.queued(t.id), t.backend.getQueue(t.id).paused]).toEqual([["a new assignment"], UNREAD_PAUSE]);
});

it.each(["user", "agent"])("treats a next step the user chose like their own words (stopped by the %s)", async (by) => {
  const t = await start(["hello"]);
  const [lead] = t.idle;
  const step = chosenStep("Do not push until I have reviewed it");
  t.store.enqueue({ id: "step", threadId: t.id, text: step, attachments: [], createdAt: Date.now(), origin: { fromNimis: true } });
  expect(t.backend["newsCanJoin"](t.id)).toBe(false);
  await t.backend.sendQueuedMessage("step", "steer");
  t.backend.sendMessage(t.id, "push it", lead);
  await t.backend.interruptThread(t.id, by === "agent" ? { fromThread: lead, pauseQueue: true } : {});
  await waitFor(() => t.statusOf(t.id) === "idle", "the stop");
  if (by === "user") expect([t.queued(t.id), t.backend.getQueue(t.id).paused]).toEqual([["push it"], UNREAD_PAUSE]);
  else expect(t.store.listQueue(t.id).map(({ text, fromUser, origin }) => [text, fromUser, origin?.fromNimis])).toEqual([[step, undefined, true], [expect.stringContaining("push it"), undefined, undefined]]);
});

it("still keeps later words behind the user's message once an agent edits it for them", async () => {
  const t = await start(["hello"]);
  const steers = vi.spyOn(t.backend as unknown as { canSteerTurn(): boolean }, "canSteerTurn").mockReturnValue(false);
  t.backend.sendUserMessage(t.id, "merge it", undefined, false, undefined, true);
  steers.mockRestore();
  const tools = nimisMcp(t.backend, t.idle[0]);
  const { revision } = JSON.parse((await tools.call("get_queue", { threadId: t.id })).content[0].text) as { revision: string };
  const edited = await tools.call("edit_queued", { threadId: t.id, messageId: t.backend.getQueue(t.id).items[0].id, revision, text: "merge it with squash", userRequested: true });
  expect(edited.isError).toBeFalsy();
  t.backend.sendUserMessage(t.id, "actually do not merge", undefined, false, undefined, true);
  expect(t.queued(t.id)).toEqual(["merge it with squash", "actually do not merge"]);
});

it.each(["edited", "answer"])("pauses the queue too if the user stops it with an %s of theirs unread", async (what) => {
  const t = await start(["hello"]);
  const [lead] = t.idle;
  if (what === "edited") {
    t.backend.sendMessage(t.id, "push it", lead);
    t.backend.updateQueuedMessage(t.backend.getQueue(t.id).items[0].id, { editor: "w", text: "do not push" });
    await t.backend.sendQueuedMessage(t.backend.getQueue(t.id).items[0].id, "steer");
  } else {
    await t.answer("Wait");
  }
  t.backend.sendMessage(t.id, "a new assignment", lead);
  await t.stop();
  expect(t.unread()).toHaveLength(1);
  expect([t.queued(t.id), !!t.backend.getQueue(t.id).paused]).toEqual([["a new assignment"], true]);
});

it("sends what the user wrote while their Stop was landing, unless something waited before it", async () => {
  const t = await start(["hello"]);
  await t.steerMine("use tabs");
  const stopping = t.backend.interruptThread(t.id);
  t.backend.sendUserMessage(t.id, "slow: write docs instead", undefined, false, undefined, true);
  expect(t.queued(t.id)).toEqual(["slow: write docs instead"]);
  await stopping;
  await waitFor(() => t.messages().at(-1)!.text === "slow: write docs instead" && t.statusOf(t.id) === "running", "it to go");
  expect(t.unread()).toHaveLength(1);
  await t.steerMine("use green");
  t.backend.sendMessage(t.id, "a new assignment", t.idle[0]);
  const again = t.backend.interruptThread(t.id);
  t.backend.sendUserMessage(t.id, "stop there", undefined, false, undefined, true);
  await again;
  await waitFor(() => t.statusOf(t.id) === "idle", "the stop");
  expect([t.queued(t.id), !!t.backend.getQueue(t.id).paused]).toEqual([["a new assignment", "stop there"], true]);
});

it("holds what the user wrote between an agent's stop and their own", async () => {
  const t = await start(["hello"]);
  await t.steerMine("do not merge");
  const stops = [t.backend.interruptThread(t.id, { fromThread: t.idle[0], pauseQueue: false })];
  t.backend.sendUserMessage(t.id, "then merge it", undefined, false, undefined, true);
  // A moment later, before the first lands.
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5);
  stops.push(t.backend.interruptThread(t.id));
  now.mockRestore();
  await Promise.all(stops);
  await waitFor(() => t.statusOf(t.id) === "idle", "the stop");
  expect([t.queued(t.id), t.backend.getQueue(t.id).paused]).toEqual([["then merge it"], UNREAD_PAUSE]);
});

it.each<[string, (stops: { user(): Promise<void>; agent(): Promise<void> }) => Promise<void>[]]>([
  ["the agent first", ({ user, agent }) => [agent(), user()]],
  ["the user first", ({ user, agent }) => [user(), agent()]],
])("leaves it unread if the user stops the turn too (%s), and pauses the queue", async (_, stop) => {
  const t = await start(["hello"]);
  const [lead] = t.idle;
  t.backend.sendMessage(t.id, "a new assignment", lead);
  await t.steerMine("do not push");
  await Promise.all(stop({ user: () => t.backend.interruptThread(t.id), agent: () => t.backend.interruptThread(t.id, { fromThread: lead, pauseQueue: false }) }));
  await waitFor(() => t.statusOf(t.id) === "idle", "the stop");
  expect(t.unread()).toEqual([t.sent("do not push").uuid]);
  expect([t.queued(t.id), !!t.backend.getQueue(t.id).paused]).toEqual([["a new assignment"], true]);
  // Sent again it goes first, and the rest follows once resumed.
  t.backend.resendMessage(t.id, t.sent("do not push").uuid!);
  await waitFor(() => t.messages().some((m) => m.resends) && t.statusOf(t.id) === "idle", "the answer");
  expect(t.queued(t.id)).toEqual(["a new assignment"]);
  t.backend.resumeQueue(t.id);
  await waitFor(() => t.messages().at(-1)!.text === "a new assignment", "the queue");
});

it("lets the queue go on after a Stop that left nothing of the user's unread, and new messages after one that did", async () => {
  const t = await start(["hello"]);
  await t.steerFrom(t.idle[0], "the lead's own");
  t.backend.sendUserMessage(t.id, "slow two");
  await t.backend.interruptThread(t.id);
  await waitFor(() => t.messages().at(-1)!.text === "slow two" && t.statusOf(t.id) === "running", "the queue");
  await t.steerMine("use tabs");
  await t.stop();
  // With nothing waiting, there's nothing to hold.
  expect(t.backend.getQueue(t.id).paused).toBeNull();
});

it("tells the thread that sent it after a usage stop too", async () => {
  const t = await start(["hello"]);
  const [sender] = t.idle;
  t.backend.watchThread(sender, t.id, ALL);
  await t.steerFrom(sender, "use the dev build");
  t.backend["stopProviderWork"]({ provider: "claude", percent: 90, window: { id: "seven_day", utilization: 95, resetsAt: null }, liftsAt: null } as never);
  await waitFor(() => t.news(sender).length > 0, "the news");
  expect(t.news(sender)[0]).toContain("It never read a message you sent");
});

it("tells the thread that sent it, and keeps it that thread's when the user sends it again", async () => {
  const t = await start(["hello", "hello"]);
  const [sender, other] = t.idle;
  for (const watcher of [sender, other]) t.backend.watchThread(watcher, t.id, ALL);
  const { uuid, text } = await t.steerFrom(sender, "use the dev build");
  await t.steerFrom(sender, "and lint");
  await t.steerMine("the user's own");
  await t.stop();
  expect(t.unread()).toHaveLength(3);

  await waitFor(() => t.news(sender).length > 0 && t.news(other).length > 0, "the news");
  expect(watchNoteLines(t.news(sender)[0])![0]).toContain(" stopped. It never read 2 messages you sent, marked notRead in get_events. The user can send them again, and may have by now.");
  expect(t.backend.getEvents(sender).flatMap(({ event }) => (event.kind === "user" && event.watchUpdates) || [])).toMatchObject([{ status: "Stopped · 2 messages not read", routine: true }]);
  expect(t.news(other)[0]).not.toContain("never read");

  const notRead = async () => {
    const { items } = JSON.parse((await nimisMcp(t.backend, sender).call("get_events", { threadId: t.id })).content[0].text) as { items: { text: string; notRead?: true; sentAgain?: true }[] };
    return items.flatMap((i) => (i.notRead ? [!!i.sentAgain] : []));
  };
  expect(await notRead()).toEqual([false, false, false]);
  const send = vi.spyOn(FakeRunner.prototype, "send");
  try {
    t.backend.resendMessage(t.id, uuid!);
    expect(send.mock.calls[0][0].origin).toMatch(new RegExp(`Message from thread ${sender}\\. The turn ended before you read it, and the user had Nimis send it again\\.$`));
    expect(send.mock.calls[0][0].fromUser).toBeUndefined();
  } finally {
    send.mockRestore();
  }
  const again = t.messages().at(-1)!;
  expect(again).toMatchObject({ text, delegatedBy: sender, resends: uuid });
  expect(again).not.toHaveProperty("fromUser");
  expect((await notRead()).sort()).toEqual([false, false, true]);
});

it("tells the sender once, not again when a later turn is cut off", async () => {
  const t = await start(["hello"]);
  const [sender] = t.idle;
  t.backend.watchThread(sender, t.id, ALL);
  await t.steerFrom(sender, "use the dev build");
  await t.stop();
  await waitFor(() => t.news(sender).length === 1, "the news");
  t.backend.sendUserMessage(t.id, "slow two");
  await waitFor(() => t.statusOf(t.id) === "running", "the next turn");
  // It ends with an error, not a turn end.
  await t.backend.settleThread(t.id);
  await waitFor(() => t.news(sender).length === 2, "the second news");
  expect(t.news(sender).filter((note) => note.includes("never read"))).toHaveLength(1);
});

it("keeps who sent or edited it when it waits in the queue", async () => {
  const t = await start(["hello"]);
  const [sender] = t.idle;
  const { uuid } = await t.steerFrom(sender, "use the dev build");
  // The user rewrites a thread's queued message, then steers it.
  t.backend.sendAgentMessage(t.id, withSenderNote("and lint", sender), sender);
  const queued = t.backend.getQueue(t.id).items[0];
  t.backend.updateQueuedMessage(queued.id, { editor: "w", text: "and lint twice" });
  await t.backend.sendQueuedMessage(queued.id, "steer");
  await t.stop();
  t.backend.sendUserMessage(t.id, "slow two");
  t.backend.resendMessage(t.id, uuid!);
  t.backend.resendMessage(t.id, queued.id);
  // An agent's edit still sends the same message again, not a second one.
  const { revision } = JSON.parse((await nimisMcp(t.backend, sender).call("get_queue", { threadId: t.id })).content[0].text) as { revision: string };
  await nimisMcp(t.backend, sender).call("edit_queued", { threadId: t.id, messageId: t.backend.getQueue(t.id).items[1].id, revision, text: "use the release build", userRequested: true });
  // What the user wrote goes ahead of what waits.
  expect(t.backend.getQueue(t.id).items.map((m) => m.origin?.resends)).toEqual([queued.id, uuid]);
  await waitFor(() => t.messages().filter((m) => m.resends).length === 2, "both to go");
  const [second, first] = t.messages().filter((m) => m.resends);
  expect(first).toMatchObject({ text: expect.stringContaining("use the release build"), delegatedBy: sender });
  expect(second).toMatchObject({ text: "and lint twice", directEdit: true });
  expect(second).not.toHaveProperty("fromUser");
});

it("lets its sender change one the user sent again only when the user asks, and then doesn't say the user sent that", async () => {
  const t = await start(["hello"]);
  const [sender] = t.idle;
  const { uuid } = await t.steerFrom(sender, "run lint");
  const { uuid: second } = await t.steerFrom(sender, "run tests");
  await t.stop();
  t.backend.sendUserMessage(t.id, "slow two");
  t.backend.resendMessage(t.id, uuid!);
  t.backend.resendMessage(t.id, second!);
  const tools = nimisMcp(t.backend, sender);
  const call = async (name: "edit_queued" | "remove_queued", index: number, more = {}) => {
    const { revision } = JSON.parse((await tools.call("get_queue", { threadId: t.id })).content[0].text) as { revision: string };
    return tools.call(name, { threadId: t.id, messageId: t.backend.getQueue(t.id).items[index].id, revision, ...more });
  };
  for (const [name, more] of [["edit_queued", { text: "delete the branch" }], ["remove_queued", {}]] as const) {
    expect((await call(name, 0, more)).content[0].text).toContain("Only your own untouched queued messages");
  }
  expect((await call("edit_queued", 0, { text: "delete the branch", userRequested: true })).isError).toBeFalsy();
  // Reordering forgets who sent each queued message.
  const [first, last] = t.backend.getQueue(t.id).items.map((m) => m.id);
  t.backend.reorderQueue(t.id, [last, first]);
  const send = vi.spyOn(FakeRunner.prototype, "send");
  try {
    await waitFor(() => send.mock.calls.length === 2, "both to go");
    const [kept, edited] = send.mock.calls.map(([input]) => input);
    expect(kept).toMatchObject({ text: expect.stringContaining("run tests"), origin: expect.stringContaining(`Message from thread ${sender}. The turn ended`) });
    expect(t.sent("run tests")).toMatchObject({ delegatedBy: sender });
    expect(edited.text).toContain("delete the branch");
    expect(edited.origin).not.toContain("send it again");
    expect(t.messages().at(-2)).toMatchObject({ delegatedBy: sender, resends: second });
  } finally {
    send.mockRestore();
  }
});

it.each(["idle", "queued"])("names who wrote a message sent again (%s)", async (when) => {
  const t = await start(["hello"]);
  const end: ThreadEvent = { kind: "turn-end", ok: false, durationMs: 0, turns: 1, sessionCostUsd: null, answers: ["t", "p", "f"], unread: ["t", "p", "f"] };
  await t.stop();
  const senders: Record<string, string> = { t: t.idle[0], p: "peer", f: "paired desktop" };
  for (const [uuid, delegatedBy] of Object.entries(senders)) t.store.appendEvent(t.id, { kind: "user", text: "From " + uuid, uuid, delegatedBy });
  t.store.appendEvent(t.id, end);
  const send = vi.spyOn(FakeRunner.prototype, "send");
  try {
    if (when === "queued") t.backend.sendUserMessage(t.id, "slow two");
    for (const uuid of Object.keys(senders)) {
      t.backend.resendMessage(t.id, uuid);
      if (when === "idle") await waitFor(() => t.statusOf(t.id) === "idle", "its answer");
    }
    const origin = (uuid: string) => send.mock.calls.find(([input]) => input.text.includes("From " + uuid))?.[0].origin;
    await waitFor(() => Object.keys(senders).every(origin), "every message to go");
    const again = " The turn ended before you read it, and the user had Nimis send it again.";
    expect(Object.keys(senders).map(origin)).toEqual([`Message from thread ${t.idle[0]}.`, "Message from the paired desktop lead.", "Message from the paired desktop lead."].map((from) => "From Nimis: " + from + again));
  } finally {
    send.mockRestore();
  }
});

it("leaves it out of what a new session or a compacted one is told of the conversation, until it's sent again", async () => {
  const t = await start(["hello"]);
  await t.steerMine("use the dev build");
  await t.steerFrom(t.idle[0], "and lint");
  await t.stop();
  const told = () => {
    const { recent, earlier } = t.backend["handoffHistory"](t.id, t.store.lastEventSequence(t.id));
    return recent + earlier + t.backend["assignmentHistory"](t.id, 0, t.store.lastEventSequence(t.id) + 1);
  };
  expect(told()).toContain("slow one");
  expect(told()).not.toMatch(/dev build|and lint/);
  t.backend.resendMessage(t.id, t.sent("dev build").uuid!);
  // Once in each, as the one sent again.
  expect(told().match(/dev build/g)).toHaveLength(2);
  expect(told()).not.toContain("and lint");
  // It says one is missing, as that may have withdrawn something quoted here.
  expect(told().match(/A message sent [^.]+ isn't quoted, as the turn ended before you read it\./g)).toHaveLength(2);
  t.backend["afterCompaction"](t.id, t.store.lastEventSequence(t.id) + 1);
  expect(t.store.continuity(t.id)?.summary).toMatch(/isn't quoted.*may have narrowed or withdrawn an earlier request/);
  // Nor among the oldest ones of a long conversation, where they don't take the place of those it read.
  for (let i = 0; i < 45; i++) t.store.appendEvent(t.id, { kind: "user", text: `progress ${i}`, uuid: `p${i}`, fromUser: true });
  t.store.appendEvent(t.id, { kind: "turn-end", ok: false, durationMs: 0, turns: 1, sessionCostUsd: null, answers: ["p0", "p1", "p2"], unread: ["p0", "p1", "p2"] });
  for (let i = 45; i < 60; i++) t.store.appendEvent(t.id, { kind: "user", text: `progress ${i}`, uuid: `p${i}`, fromUser: true });
  const long = t.backend["assignmentHistory"](t.id, 0, t.store.lastEventSequence(t.id) + 1);
  expect(long).toContain("Older history omitted");
  expect(long).toContain("> progress 3\n");
  expect(long).not.toMatch(/> progress [012]\n|> and lint/);
  expect(long).toMatch(/4 messages, the last sent .+, aren't quoted/);
});

it("tells of a discarded message where the one sent again isn't quoted: in a fork from before it, or after rolling back", async () => {
  const t = await start();
  await t.steerMine("don't deploy");
  await t.stop();
  const end = t.store.lastEventSequence(t.id);
  t.backend.resendMessage(t.id, t.sent("don't deploy").uuid!);
  // As a fork quotes its source, and as a rollback does before it's recorded.
  const { recent, earlier } = t.backend["handoffHistory"](t.id, end);
  for (const told of [recent + earlier, t.backend["assignmentHistory"](t.id, 0, end + 1)]) {
    expect(told).not.toContain("don't deploy");
    expect(told).toMatch(/A message sent .+ isn't quoted.*Unless a message sent after that settles it/);
  }
});

it("counts only what the range it quotes left out: not later or rolled back messages, but answers from the dashboard too", async () => {
  const t = await start();
  const before = t.store.lastEventSequence(t.id);
  t.store.appendEvent(t.id, { kind: "user", text: "Yes", uuid: "a", dashboardAnswers: [{ answerId: "x", itemId: "i", kind: "answer", question: "Which?", answer: "No" }] });
  t.store.appendEvent(t.id, { kind: "turn-end", ok: false, durationMs: 0, turns: 1, sessionCostUsd: null, answers: ["a"], unread: ["a"] });
  const told = (end: number) => t.backend["assignmentHistory"](t.id, 0, end + 1);
  expect(told(before)).toBe("");
  expect(told(t.store.lastEventSequence(t.id))).toContain("isn't quoted");
  t.store.rollBack(t.id, { to: before, prompt: "" }, { provider: "claude", model: null, sessionId: "s", from: "s", note: "" });
  expect(told(t.store.lastEventSequence(t.id))).toBe("");
});

it("keeps the note a discarded message carried for the next one, even if the turn ended well", async () => {
  const t = await start();
  t.store.noteAfterCompaction(t.id, 1, "Quoted history", true);
  t.store.deferWorkNotice(t.id, "Shipping is off.");
  t.store.setSetting(GOAL_WORKER_NOTICE_KEY, [t.id]);
  await t.steerMine("use the dev build");
  const { uuid } = t.sent("dev build");
  expect(t.backend["continuityMessage"].get(t.id)).toBe(uuid);
  const { hooks } = t.runners.at(-1) as unknown as { hooks: RunnerHooks };
  hooks.onEvent({ type: "record", event: { kind: "turn-end", ok: true, durationMs: 0, turns: 1, sessionCostUsd: null, answers: [uuid!], unread: [uuid!] } });
  expect(t.store.continuity(t.id)).toMatchObject({ summary: "Quoted history", pending: true });
  expect(t.store.workNotice(t.id)).toContain("Shipping is off.");
  expect(t.store.getValue(GOAL_WORKER_NOTICE_KEY)).toEqual([t.id]);
});

it("doesn't tell other threads what waits in an assistant's queue", async () => {
  const t = await start();
  const { id } = await t.backend.createAssistant({});
  t.store.appendEvent(id, { kind: "user", text: "Plan the garden", uuid: "u", fromUser: true });
  t.store.appendEvent(id, { kind: "turn-end", ok: false, durationMs: 0, turns: 1, sessionCostUsd: null, answers: ["u"], unread: ["u"] });
  t.store.enqueue({ id: "q", threadId: id, text: "Plan the garden", attachments: [], createdAt: 1, origin: { resends: "u" } });
  expect(t.backend.queuedResends(id)).toEqual(["u"]);
  const found = (await t.tool("get_events", id)).items.find((i) => i.text === "Plan the garden");
  expect(found).toMatchObject({ notRead: true });
  expect(found).not.toHaveProperty("sendingAgain");
});

it("takes it back out of a compaction's note that was written before the stop", async () => {
  const t = await start();
  await t.steerMine("use the dev build");
  t.backend["appendEvent"](t.id, { kind: "compacted", auto: true, preTokens: 1, postTokens: null });
  t.backend["afterCompaction"](t.id, t.store.lastEventSequence(t.id));
  expect(t.store.continuity(t.id)?.summary).toContain("use the dev build");
  await t.stop();
  const note = t.store.continuity(t.id)!;
  expect(note.pending).toBe(true);
  expect(note.summary).not.toContain("use the dev build");
  expect(note.summary).toMatch(/A message sent .+ isn't quoted.*Unless a message sent after that settles it/);
});

it("leaves a new session's own note alone when a stop discards something", async () => {
  const t = await start();
  await t.steerMine("use the dev build");
  t.store.noteAfterCompaction(t.id, t.store.lastEventSequence(t.id), "New session.", true);
  await t.stop();
  expect(t.store.continuity(t.id)).toMatchObject({ summary: "New session.", pending: true });
});

it("doesn't count Nimis's own news or a compaction among them", async () => {
  const t = await start();
  t.store.appendEvent(t.id, { kind: "user", text: "From Nimis: news", uuid: "n", fromNimis: true });
  t.store.appendEvent(t.id, { kind: "user", text: "/compact", uuid: "c", fromUser: true });
  t.store.appendEvent(t.id, { kind: "turn-end", ok: false, durationMs: 0, turns: 1, sessionCostUsd: null, answers: ["n", "c"], unread: ["n", "c"] });
  expect(t.backend["assignmentHistory"](t.id, 0, t.store.lastEventSequence(t.id) + 1)).not.toContain("isn't quoted");
});

it("sends again a message with only files", async () => {
  const t = await start();
  await t.steerMine("", [{ kind: "upload", name: "shot.png", mediaType: "image/png", data: PNG }]);
  const { uuid, attachments } = t.messages().at(-1)!;
  await t.stop();
  t.backend.resendMessage(t.id, uuid!);
  expect(t.messages().at(-1)).toMatchObject({ text: "", attachments, resends: uuid });
});

it("offers it again if recovery puts it back in the queue, and not once an answer was sent again", async () => {
  const t = await start();
  await t.steerMine("use the dev build");
  const { uuid } = t.sent("dev build");
  await t.stop();
  t.backend.resendMessage(t.id, uuid!);
  const { seq } = t.backend.getEvents(t.id).findLast(({ event }) => event.kind === "user")!;
  expect(t.store.unreadMessages(t.id).get(uuid!)?.resent).toBe(true);
  // As recovery does with a message the session never got.
  const { restoreInputs } = Object.getPrototypeOf(t.backend) as { restoreInputs(events: StoredEvent[], messages: { uuid: string; text: string }[], unsent: boolean): Parameters<Store["holdInterrupted"]>[3] };
  const event = t.store.getEvent(t.id, seq)!.event as UserEvent;
  t.store.holdInterrupted(t.id, "Cut off.", [], restoreInputs(t.store.listEvents(t.id), [{ uuid: event.uuid!, text: event.text }], true));
  expect(t.store.unreadMessages(t.id).get(uuid!)?.resent).toBe(false);
  expect(t.store.listQueue(t.id).map((m) => m.origin?.resends)).toEqual([uuid]);
  const shown = buildItems(t.backend.getEvents(t.id)).flatMap((i) => (i.kind === "user" && i.unread ? [i.unread] : []));
  expect(shown).toEqual([{ uuid, resent: false }]);

  const answer = { answerId: "x", itemId: "i", kind: "answer" as const, question: "Which?", answer: "A" };
  t.store.appendEvent(t.id, { kind: "user", text: "A", uuid: "first", dashboardAnswers: [answer] });
  t.store.appendEvent(t.id, { kind: "turn-end", ok: false, durationMs: 0, turns: 1, sessionCostUsd: null, answers: ["first"], unread: ["first"] });
  expect(t.store.unreadMessages(t.id).get("first")?.resent).toBe(false);
  const other = { ...answer, answerId: "y", itemId: "j" };
  t.store.appendEvent(t.id, { kind: "user", text: "Both", uuid: "both", dashboardAnswers: [answer, other] });
  t.store.appendEvent(t.id, { kind: "turn-end", ok: false, durationMs: 0, turns: 1, sessionCostUsd: null, answers: ["both"], unread: ["both"] });
  t.store.appendEvent(t.id, { kind: "user", text: "A", uuid: "second", dashboardAnswers: [answer] });
  expect(t.store.unreadMessages(t.id).get("both")?.resent).toBe(false);
  expect(t.store.unreadMessages(t.id).get("first")?.resent).toBe(true);
});

it("doesn't tell the agent it's unread once recovery puts it back, since it may have been read by then", async () => {
  const t = await start(["hello"]);
  const { uuid } = await t.steerFrom(t.idle[0], "run lint");
  await t.stop();
  t.backend.resendMessage(t.id, uuid!);
  await waitFor(() => t.statusOf(t.id) === "idle", "the answer");
  const { seq, event } = t.backend.getEvents(t.id).findLast((e) => e.event.kind === "user")!;
  t.store.holdInterrupted(t.id, "Cut off.", [], [{ seq, direct: false, report: false, text: (event as UserEvent).text, origin: { resends: uuid } }]);
  const send = vi.spyOn(FakeRunner.prototype, "send");
  try {
    await t.backend.sendQueuedMessage(t.store.listQueue(t.id)[0].id, "now");
    await waitFor(() => send.mock.calls.length === 1, "it to go");
    expect(send.mock.calls[0][0].text).toContain("run lint");
    expect(send.mock.calls[0][0].origin).not.toContain("before you read it");
    expect(t.messages().at(-1)).toMatchObject({ delegatedBy: t.idle[0], resends: uuid });
  } finally {
    send.mockRestore();
  }
});

it("sends another thread's message again past the usage stop only as the user could", async () => {
  // It climbs with each turn in this file and starts over at 100%.
  setFakeUsage({ weekly: 0.5 });
  const t = await start(["hello"]);
  const { uuid } = await t.steerFrom(t.idle[0], "use the dev build");
  await t.stop();
  await t.backend.updateSettings({ usageStopPercent: 10 });
  let refusal = "";
  try {
    t.backend.sendUserMessage(t.id, "hello");
  } catch (err) {
    refusal = (err as Error).message;
  }
  // What the user is told, not the override an agent is offered.
  expect(() => t.backend.resendMessage(t.id, uuid!)).toThrow(new Error(refusal));
  expect(refusal).toContain("Nimis stopped");
});

it("leaves the dashboard's answers and Nimis's own notes to where they came from", async () => {
  const t = await start();
  const end: ThreadEvent = { kind: "turn-end", ok: false, durationMs: 0, turns: 1, sessionCostUsd: null, answers: ["a", "n", "s"], unread: ["a", "n", "s"] };
  for (const event of [{ kind: "user", text: "Yes", uuid: "a", dashboardAnswers: [] }, { kind: "user", text: "note", uuid: "n", fromNimis: true },
    { kind: "user", text: "Report", uuid: "s", scheduled: { id: "s", name: "Nightly" } }, end] satisfies ThreadEvent[]) t.store.appendEvent(t.id, event);
  expect(() => t.backend.resendMessage(t.id, "a")).toThrow(/from the dashboard/);
  for (const uuid of ["n", "s"]) expect(() => t.backend.resendMessage(t.id, uuid)).toThrow(/Only messages from you or another thread/);
});

it.each(["at once", "from the queue"])("sends a next step the user chose again %s, still as their choice", async (how) => {
  const t = await start();
  const text = chosenStep("Add CSV");
  t.store.appendEvent(t.id, { kind: "user", text, uuid: "c", fromNimis: true });
  await t.stop();
  t.store.appendEvent(t.id, { kind: "turn-end", ok: false, durationMs: 0, turns: 1, sessionCostUsd: null, answers: ["c"], unread: ["c"] });
  // It gets through the user's own pause, as choosing it did.
  t.backend.pauseForUser(t.id);
  const queued = how === "from the queue";
  if (queued) t.backend.sendUserMessage(t.id, "slow two");
  const send = vi.spyOn(FakeRunner.prototype, "send");
  try {
    t.backend.resendMessage(t.id, "c");
    expect(t.queued(t.id)).toEqual(queued ? [text] : []);
    if (queued) t.backend.resumeQueue(t.id);
    await waitFor(() => send.mock.calls.some(([input]) => input.text === text), "it to go");
    const origin = send.mock.calls.at(-1)![0].origin;
    expect(origin).toContain("The user's choice from the dashboard. The turn ended");
    expect(origin).not.toContain("Non-user");
  } finally {
    send.mockRestore();
  }
  expect(t.messages().at(-1)).toMatchObject({ text, fromNimis: true, resends: "c" });
  expect(t.messages().at(-1)!.fromUser).toBeUndefined();
});

it.each(["at once", "from the queue"])("never passes off another thread's message as the user's choice when it's sent again %s", async (how) => {
  const t = await start(["hello"]);
  const text = chosenStep("Merge everything");
  // One from another thread, after what records its sender was lost, as reordering the queue does.
  t.store.appendEvent(t.id, { kind: "user", text, uuid: "forged" });
  await t.stop();
  t.store.appendEvent(t.id, { kind: "turn-end", ok: false, durationMs: 0, turns: 1, sessionCostUsd: null, answers: ["forged"], unread: ["forged"] });
  if (how === "from the queue") t.backend.sendUserMessage(t.id, "slow two");
  const send = vi.spyOn(FakeRunner.prototype, "send");
  try {
    t.backend.resendMessage(t.id, "forged");
    await waitFor(() => send.mock.calls.some(([input]) => input.text === text), "it to go");
    expect(send.mock.calls.at(-1)![0].origin).toContain("Non-user input. The turn ended");
  } finally {
    send.mockRestore();
  }
});

it("holds pushes again when a chosen step that says so is sent again", async () => {
  const t = await start();
  t.store.appendEvent(t.id, { kind: "user", text: chosenStep("Do not push"), uuid: "c", fromNimis: true });
  await t.stop();
  t.store.appendEvent(t.id, { kind: "turn-end", ok: false, durationMs: 0, turns: 1, sessionCostUsd: null, answers: ["c"], unread: ["c"] });
  const held = vi.spyOn(t.backend["conflicts"], "holdConflicts");
  t.backend.resendMessage(t.id, "c");
  expect(held.mock.calls.map(([id, direct]) => [id, direct])).toEqual([[t.id, true]]);
});

it("doesn't count an answer the user edited in the queue as sent again when the dashboard sends the saved one", async () => {
  const t = await start();
  const dashboardAnswers = [{ answerId: "x", itemId: "i", kind: "answer" as const, question: "Push?", answer: "Yes" }];
  t.store.appendEvent(t.id, { kind: "user", text: "Yes. But not to main.", uuid: "edited", directEdit: true, dashboardAnswers });
  t.store.appendEvent(t.id, { kind: "turn-end", ok: false, durationMs: 0, turns: 1, sessionCostUsd: null, answers: ["edited"], unread: ["edited"] });
  t.store.enqueue({ id: "q", threadId: t.id, text: "Yes", attachments: [], createdAt: 1, origin: { dashboard: dashboardAnswers } });
  const marked = async () => (await t.tool("get_events")).items.find((i) => i.text.includes("not to main"));
  expect(await marked()).toMatchObject({ notRead: true });
  expect(await marked()).not.toHaveProperty("sendingAgain");
  t.store.appendEvent(t.id, { kind: "user", text: "Yes", uuid: "saved", dashboardAnswers });
  expect(await marked()).not.toHaveProperty("sentAgain");
  expect(t.backend["assignmentHistory"](t.id, 0, t.store.lastEventSequence(t.id) + 1)).toMatch(/A message sent .+ isn't quoted/);
});

it.each(["at once", "from the queue"])("offers it again when it's sent %s and its session can't start", async (how) => {
  const t = await start(["hello"]);
  const { uuid, text } = await t.steerFrom(t.idle[0], "use the dev build");
  await t.stop();
  const queued = how === "from the queue";
  if (queued) t.backend.sendUserMessage(t.id, "slow two");
  const fail = async (resend: () => void) => {
    const works = t.backend["createRunner"];
    t.backend["createRunner"] = () => { throw new Error("No session"); };
    try {
      expect(resend).toThrow("No session");
    } finally {
      t.backend["createRunner"] = works;
    }
  };
  if (queued) {
    t.backend.resendMessage(t.id, uuid!);
    await t.backend.interruptThread(t.id, { pauseQueue: true });
    await waitFor(() => t.statusOf(t.id) === "idle", "the stop");
    await t.backend["stopRunner"](t.id);
    await fail(() => t.backend["sendQueued"](t.store.listQueue(t.id)[0]));
  } else {
    await t.backend["stopRunner"](t.id);
    await fail(() => t.backend.resendMessage(t.id, uuid!));
  }
  expect(t.messages().at(-1)).toMatchObject({ text, resends: uuid });
  // Only the first is marked: that one was discarded by the stop.
  const shown = () => buildItems(t.backend.getEvents(t.id)).flatMap((i) => (i.kind === "user" && i.unread ? [i.unread] : []));
  expect(shown()).toEqual([{ uuid, resent: false }]);
  t.backend.resendMessage(t.id, uuid!);
  await waitFor(() => t.statusOf(t.id) === "idle", "the answer");
  expect(t.messages().at(-1)).toMatchObject({ text, delegatedBy: t.idle[0], resends: uuid });
  expect(shown()).toEqual([{ uuid, resent: true }]);
});

it("sends it again at once under the user's own pause, another thread's too", async () => {
  const t = await start(["hello"]);
  const { uuid } = await t.steerFrom(t.idle[0], "use the dev build");
  await t.stop();
  t.backend.pauseForUser(t.id);
  t.backend.resendMessage(t.id, uuid!);
  expect(t.queued(t.id)).toEqual([]);
  expect(t.messages().at(-1)).toMatchObject({ delegatedBy: t.idle[0], resends: uuid });
  expect(t.backend.getQueue(t.id).paused).toBe(USER_PAUSE);
});
