import { expect, it, onTestFinished } from "vitest";
import type { FakeRunner } from "../sandbox/fakeRunner";
import { makeProject, waitFor, type BackendTestOptions } from "../test/helpers";

const SUGGESTION = "Use the first option, and add a test for it";

async function fixture(options: BackendTestOptions = {}) {
  const t = await makeProject(options);
  onTestFinished(() => t.backend.shutdown());
  const start = async (prompt = "whatnext") => {
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local" });
    await waitFor(() => t.statusOf(id) === "idle", "the turn");
    return id;
  };
  const shown = (id: string) => t.backend.getThread(id)?.suggestedReply;
  const suggested = (id: string) => waitFor(() => shown(id) === SUGGESTION, "the suggestion");
  /** What the session says now, as if late. */
  const say = (id: string) => t.backend["onAgentEvent"](id, { type: "prompt-suggestion", text: "Late" });
  return { ...t, start, shown, suggested, say };
}

it("shows a turn's suggestion until the user's next message", async () => {
  const t = await fixture();
  const id = await t.start();
  await t.suggested(id);
  const updates = () => t.events.flatMap((e) => (e.type === "thread-updated" && e.thread.id === id ? [e.thread.suggestedReply] : []));
  expect(updates().at(-1)).toBe(SUGGESTION);
  expect(t.backend.listThreads().find((x) => x.id === id)?.suggestedReply).toBe(SUGGESTION);
  expect(t.store.getThread(id)?.suggestedReply).toBeUndefined();
  // Linked desktops don't offer it.
  expect(t.backend.desktopView.thread(t.backend.getThread(id)!).suggestedReply).toBeUndefined();

  await t.backend.sendMessage(id, "slow");
  expect(t.shown(id)).toBeUndefined();
  expect(updates().at(-1)).toBeUndefined();
  // One that comes once the next turn runs is about the turn before.
  t.say(id);
  expect(t.shown(id)).toBeUndefined();
});

it("keeps it through late news of the turn, and drops it when the session begins a turn of its own", async () => {
  const t = await fixture();
  const id = await t.start();
  await t.suggested(id);
  t.backend["appendEvent"](id, { kind: "reply", agent: "sub", blocks: [{ type: "text", text: "still going" }] });
  t.backend["appendEvent"](id, { kind: "linked", link: {} as never });
  t.backend["appendEvent"](id, { kind: "task", taskId: "x", status: "completed" } as never);
  expect(t.shown(id)).toBe(SUGGESTION);
  t.backend["onAgentEvent"](id, { type: "turn-start" });
  expect(t.shown(id)).toBeUndefined();
});

it("drops it when the thread moves to another session or is deleted", async () => {
  const t = await fixture();
  const id = await t.start();
  await t.suggested(id);
  t.backend["publishEvent"]({ threadId: id, seq: 999, at: 0, event: { kind: "provider-switched", from: { provider: "claude", model: null }, provider: "codex", model: null } } as never);
  expect(t.shown(id)).toBeUndefined();
  t.say(id);
  await t.backend.deleteThread(id, false);
  expect(t.backend["suggestedReplies"].size).toBe(0);
});

it("asks for none and shows none when turned off", async () => {
  const t = await fixture();
  const id = await t.start();
  await t.suggested(id);
  await t.backend.updateSettings({ suggestReplies: false });
  expect(t.shown(id)).toBeUndefined();
  // Its session still sends them until it ends.
  t.say(id);
  expect(t.shown(id)).toBeUndefined();
  const asked = (thread: string) => (t.backend["runners"].get(thread) as FakeRunner)["hooks"].suggestReplies;
  expect(asked(id)).toBe(true);
  expect(asked(await t.start())).toBe(false);
  await expect(t.backend.updateSettings({ suggestReplies: "yes" as never })).rejects.toThrow("Choose on or off.");
});

it("has none for the assistant", async () => {
  const t = await fixture();
  const { id } = await t.backend.createAssistant({});
  await t.backend.sendMessage(id, "whatnext");
  await waitFor(() => t.statusOf(id) === "idle", "the turn");
  expect((t.backend["runners"].get(id) as FakeRunner)["hooks"].suggestReplies).toBe(false);
  t.say(id);
  expect(t.shown(id)).toBeUndefined();
});
