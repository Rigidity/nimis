import { expect, it } from "vitest";
import type { SuggestedReplies } from "@shared/types";
import { makeBackend, makeProject, waitFor } from "../test/helpers";
import { setup as rollbackSetup } from "../test/rollbackSetup";

const SUGGESTION = "Use the first option, and add a test for it";
const late = { type: "prompt-suggestion", text: "Late" } as const;

async function fixture(suggestReplies?: SuggestedReplies, backgroundRuns?: () => Promise<void>, reportsBackground?: () => boolean, ownTurnWaitMs?: number) {
  const t = await makeProject({ fake: { backgroundRuns, reportsBackground }, backend: { ownTurnWaitMs, scheduleTimer: false, findAgent: () => "/fake/agent" } });
  if (suggestReplies) await t.backend.updateSettings({ suggestReplies });
  const idle = async (id: string, turns = 1) => {
    await waitFor(() => t.statusOf(id) === "idle" && t.results(id).length === turns, "the turn");
    return id;
  };
  const start = async (prompt = "whatnext", parent?: string) => {
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", fromUser: parent ? undefined : true }, parent);
    return idle(id);
  };
  const schedule = (threadId: string | null, prompt = "whatnext") => t.backend.createSchedule({
    projectId: t.project.id, threadId, name: "Check", prompt, when: { kind: "cron", cron: "@hourly" },
    workspace: "local", model: "claude-haiku-5-5", permissionMode: "auto", effort: "low",
  }).id;
  const shown = (id: string) => t.backend.getThread(id)?.suggestedReply;
  const suggested = (id: string) => waitFor(() => shown(id) === SUGGESTION, "the suggestion");
  const hooks = (id: string) => t.runners[t.runnerThreads.findLastIndex(r => r.id === id)]["hooks"];
  const say = (id: string) => hooks(id).onEvent(late);
  return { ...t, start, idle, schedule, hooks, shown, suggested, say };
}

it("defaults to Off, rejects invalid choices and never treats an old checkbox as consent", async () => {
  const t = await fixture();
  expect(t.backend.getSettings().suggestReplies).toBe("off");
  const id = await t.start();
  expect(t.hooks(id).suggestReplies).toBe(false);
  for (const invalid of [true, false, "yes", null]) {
    await expect(t.backend.updateSettings({ suggestReplies: invalid as never })).rejects.toThrow("Choose which threads");
    t.store.setSetting("suggestReplies", invalid);
    expect(t.backend.getSettings().suggestReplies).toBe("off");
  }
  await t.backend.updateSettings({ suggestReplies: "interactive" });
  t.say(id);
  expect(t.shown(id)).toBeUndefined();
  expect(t.hooks(id).suggestReplies).toBe(false);
  expect(t.hooks(await t.start()).suggestReplies).toBe(true);
});

it("shows a turn's suggestion until the user's next message", async () => {
  const t = await fixture("interactive");
  const id = await t.start();
  await t.suggested(id);
  const updates = () => t.events.flatMap((e) => (e.type === "thread-updated" && e.thread.id === id ? [e.thread.suggestedReply] : []));
  expect(updates().at(-1)).toBe(SUGGESTION);
  expect(t.backend.listThreads().find((x) => x.id === id)?.suggestedReply).toBe(SUGGESTION);
  expect(t.store.getThread(id)?.suggestedReply).toBeUndefined();
  // Linked desktops offer it too, unless it names a thread hidden from them.
  const linked = (suggestedReply: string) => t.backend.desktopView.thread({ ...t.backend.getThread(id)!, suggestedReply }).suggestedReply;
  expect(linked(SUGGESTION)).toBe(SUGGESTION);
  const secret = await t.start();
  t.backend.setHideFromComputers(secret, true);
  expect(linked(SUGGESTION)).toBe(SUGGESTION);
  expect(linked(`Ask thread ${secret} about it`)).toBeUndefined();

  await t.backend.sendMessage(id, "slow");
  expect(t.shown(id)).toBeUndefined();
  expect(updates().at(-1)).toBeUndefined();
  // One that comes once the next turn runs is about the turn before.
  t.say(id);
  expect(t.shown(id)).toBeUndefined();
});

it("keeps it through late news of the turn, and drops it when the session begins a turn of its own", async () => {
  const t = await fixture("interactive");
  const id = await t.start();
  await t.suggested(id);
  t.backend["appendEvent"](id, { kind: "reply", agent: "sub", blocks: [{ type: "text", text: "still going" }] });
  t.backend["appendEvent"](id, { kind: "linked", link: {} as never });
  t.backend["appendEvent"](id, { kind: "task", taskId: "x", status: "completed" } as never);
  expect(t.shown(id)).toBe(SUGGESTION);
  t.backend["onAgentEvent"](id, { type: "turn-start" });
  expect(t.shown(id)).toBeUndefined();
});

it("rejects callbacks after deletion or replacement, even without a provider change", async () => {
  const t = await fixture("interactive");
  const id = await t.start();
  await t.suggested(id);
  const old = t.hooks(id);
  await t.backend["stopRunner"](id);
  expect(t.shown(id)).toBeUndefined();
  t.backend.sendUserMessage(id, "whatnext");
  await t.suggested(id);
  old.onEvent(late);
  expect(t.shown(id)).toBe(SUGGESTION);
  await t.backend.deleteThread(id, false);
  t.say(id);
  expect(t.backend["suggestedReplies"].size).toBe(0);
});

it("drops suggestions and ignores stale callbacks across rollback and provider switch", async () => {
  const t = await rollbackSetup();
  await t.backend.updateSettings({ suggestReplies: "all" });
  const id = await t.start();
  await t.turn(id, undefined, "whatnext");
  const shown = () => t.backend.getThread(id)?.suggestedReply;
  await waitFor(() => shown() === SUGGESTION, "before rollback");
  const old = t.runners.at(-1)!["hooks"];
  await t.rollBack(id, t.points(id)[0].seq);
  old.onEvent(late);
  expect(shown()).toBeUndefined();
  await t.turn(id, undefined, "whatnext");
  await waitFor(() => shown() === SUGGESTION, "before switching");
  const claude = t.runners.at(-1)!["hooks"];
  await t.backend.switchProvider(id, { provider: "codex" });
  expect(shown()).toBeUndefined();
  await t.turn(id);
  const codex = t.runners.at(-1)!["hooks"];
  expect(codex.suggestReplies).toBe(false);
  claude.onEvent(late);
  codex.onEvent(late);
  expect(shown()).toBeUndefined();
});

it("hides existing and late suggestions while snoozed or settled", async () => {
  const t = await fixture("interactive");
  const id = await t.start();
  await t.suggested(id);
  t.backend.snoozeThread(id, 60);
  t.say(id);
  expect(t.shown(id)).toBeUndefined();
  t.backend.unsnoozeThread(id);
  expect(t.shown(id)).toBe(SUGGESTION);
  await t.backend.settleThread(id);
  t.say(id);
  expect(t.shown(id)).toBeUndefined();
});

it.each(["interactive", "all"] as const)("applies %s to workers, schedules and paired assignments", async mode => {
  const t = await fixture(mode);
  const own = await t.start();
  await t.suggested(own);
  const worker = await t.start("whatnext", own);
  const scheduled = await t.idle((await t.backend.runScheduleNow(t.schedule(null))).id);
  const paired = await t.idle((await t.backend.createThread({ projectId: t.project.id, workspace: "local", prompt: "whatnext" },
    undefined, [], undefined, undefined, { pairedLead: "lead", pairedDevice: "other" })).id);
  for (const id of [worker, scheduled, paired]) {
    expect(t.hooks(id).suggestReplies).toBe(mode === "all");
    if (mode === "all") await t.suggested(id);
  }
  await t.backend.updateSettings({ suggestReplies: "interactive" });
  for (const id of [worker, scheduled, paired]) {
    t.say(id);
    expect(t.shown(id)).toBeUndefined();
  }
  expect(t.shown(own)).toBe(SUGGESTION);
  await t.backend.deleteThread(own, false);
  await t.backend["stopRunner"](worker);
  t.backend.sendUserMessage(worker, "continue");
  await t.idle(worker, 2);
  expect(t.hooks(worker).suggestReplies).toBe(false);
});

it("counts a dashboard start without treating the suggested prompt as the user's own text", async () => {
  const t = await fixture("interactive");
  const { id } = await t.backend.createThread({ projectId: t.project.id, workspace: "local", prompt: "whatnext" },
    undefined, [], undefined, undefined, { suggestion: true });
  await t.suggested(id);
  expect(t.backend.getEvents(id)[0].event).not.toHaveProperty("fromUser");
});

it.each([false, true])("excludes older schedules and orphaned workers (missing input markers: %s)", async missing => {
  const t = await fixture("interactive");
  const lead = await t.start("lead");
  const worker = await t.start("work", lead);
  const scheduled = await t.idle((await t.backend.runScheduleNow(t.schedule(null))).id);
  await t.backend.deleteThread(lead, false);
  for (const id of [worker, scheduled]) {
    await t.backend["stopRunner"](id);
    // Simulate rows that predate the dashboard's origin flag and have no surviving parent.
    t.store["db"].prepare("UPDATE threads SET started_by_agent = 0 WHERE id = ?").run(id);
    if (missing) t.store["db"].prepare("UPDATE events SET json = json_remove(json, '$.scheduled', '$.delegatedBy') WHERE thread_id = ?").run(id);
    expect(t.thread(id)).toMatchObject({ parentId: null, startedByAgent: false });
    t.backend.sendUserMessage(id, "whatnext");
    await t.idle(id, 2);
    expect(t.hooks(id).suggestReplies).toBe(false);
  }
});

it("respects scheduled input in a user thread, including queued delivery and a fresh session", async () => {
  const t = await fixture("interactive");
  const id = await t.start();
  await t.suggested(id);
  const hooks = t.hooks(id);
  const schedule = t.schedule(id);
  t.backend.pauseForUser(id);
  await t.backend.runScheduleNow(schedule);
  expect(t.queued(id)).toEqual(["whatnext"]);
  t.backend.resumeQueue(id);
  await t.idle(id, 2);
  t.say(id);
  expect(t.hooks(id)).toBe(hooks);
  expect(t.shown(id)).toBeUndefined();
  t.backend.sendUserMessage(id, "whatnext");
  await t.suggested(id);
  await t.backend["stopRunner"](id);
  await t.backend.runScheduleNow(schedule);
  await t.idle(id, 4);
  expect(t.hooks(id).suggestReplies).toBe(false);
  await t.backend.updateSettings({ suggestReplies: "all" });
  await t.backend["stopRunner"](id);
  await t.backend.runScheduleNow(schedule);
  await t.suggested(id);
  await t.backend.updateSettings({ suggestReplies: "interactive" });
  expect(t.shown(id)).toBeUndefined();
});

it("rejects a late scheduled suggestion after the next turn is stopped on the same runner", async () => {
  const t = await fixture("interactive");
  const id = await t.start("hello");
  const hooks = t.hooks(id);
  await t.backend.runScheduleNow(t.schedule(id));
  await t.idle(id, 2);
  t.backend.sendUserMessage(id, "slow");
  await t.backend.interruptThread(id);
  await t.idle(id, 3);
  expect(t.hooks(id)).toBe(hooks);
  hooks.onEvent(late);
  expect(t.shown(id)).toBeUndefined();
});

it.each([true, false])("keeps a background report’s original scope after another turn (scheduled %s)", async scheduled => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const t = await fixture("interactive", () => gate);
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", fromUser: true, permissionMode: "bypassPermissions" });
  await t.idle(id);
  if (scheduled) await t.backend.runScheduleNow(t.schedule(id, "background"));
  else t.backend.sendUserMessage(id, "background");
  await t.idle(id, 2);
  if (scheduled) t.backend.sendUserMessage(id, "another turn");
  else await t.backend.runScheduleNow(t.schedule(id, "another turn"));
  await t.idle(id, 3);
  release();
  await t.idle(id, 4);
  t.say(id);
  expect(t.shown(id)).toBe(scheduled ? undefined : late.text);
});

it.each([false, true])("allows a later report only if the timed-out one was also interactive (scheduled: %s)", async scheduled => {
  let reports = 0;
  const t = await fixture("interactive", undefined, () => ++reports > 1, 100);
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", fromUser: true, permissionMode: "bypassPermissions" });
  await t.idle(id);
  if (scheduled) await t.backend.runScheduleNow(t.schedule(id, "background"));
  else t.backend.sendUserMessage(id, "background");
  await waitFor(() => !!t.backend["pendingReports"].get(id)?.expired, "first report expired");
  t.backend.sendUserMessage(id, "background");
  await t.idle(id, 4);
  t.say(id);
  expect(t.shown(id)).toBe(scheduled ? undefined : late.text);
});

it("keeps a scheduled steer excluded when a background report is about to start", async () => {
  const t = await fixture("interactive", undefined, () => false);
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "background", workspace: "local", fromUser: true, permissionMode: "bypassPermissions" });
  await waitFor(() => t.backend["onlyAwaitingOwnTurn"](id), "report wait");
  await t.backend.runScheduleNow(t.schedule(id));
  await t.backend.sendQueuedMessage(t.backend.getQueue(id).items[0].id, "steer");
  await t.idle(id, 2);
  t.say(id);
  expect(t.shown(id)).toBeUndefined();
});

it.each(["interrupted", "background", "mixed"])("does not enable suggestions on recovery of scheduled work (%s)", async kind => {
  const background = kind !== "interrupted";
  const prompt = background ? "slow background" : "slow";
  const t = await fixture("interactive");
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", fromUser: true, permissionMode: "bypassPermissions" });
  await t.idle(id);
  await t.backend.runScheduleNow(t.schedule(id, prompt));
  if (background) {
    await t.idle(id, 2);
    expect(t.backend.liveTasks()[id]).toMatchObject({ otherTasks: 1 });
  }
  if (kind === "mixed") t.backend.sendUserMessage(id, "slow follow-up");
  await t.backend.shutdown();
  const next = await makeBackend(t.dir, { backend: { scheduleTimer: false } });
  await next.backend.resumeInterrupted();
  const resumed = next.backend.getEvents(id).find(e => e.event.kind === "resumed")?.event;
  expect(resumed).toMatchObject({ covers: kind === "background" ? [] : [expect.any(String)] });
  if (background) expect(resumed).toMatchObject({ lostTasks: [expect.objectContaining({ type: "command" })] });
  expect(next.runners[0]["hooks"].suggestReplies).toBe(false);
});

it("hides suggestions immediately without interrupting enabled sessions", async () => {
  const t = await fixture("all");
  const id = await t.start();
  await t.suggested(id);
  const hooks = t.hooks(id);
  await t.backend.updateSettings({ suggestReplies: "off" });
  expect(t.shown(id)).toBeUndefined();
  t.say(id);
  expect(t.shown(id)).toBeUndefined();
  t.backend.sendUserMessage(id, "more");
  await t.idle(id, 2);
  expect(t.hooks(id)).toBe(hooks);
  expect(hooks.suggestReplies).toBe(true);
  expect(t.hooks(await t.start()).suggestReplies).toBe(false);
});

it("has none for the assistant even in All threads", async () => {
  const t = await fixture("all");
  const { id } = await t.backend.createAssistant({});
  await t.backend.sendMessage(id, "whatnext");
  await t.idle(id);
  expect(t.hooks(id).suggestReplies).toBe(false);
  t.say(id);
  expect(t.shown(id)).toBeUndefined();
});
