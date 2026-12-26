import { afterEach, describe, expect, it, vi } from "vitest";
import { isSettingUp, SESSION_CHECK_PAUSE, USER_PAUSE, type BackendEvent } from "@shared/types";
import { type BackendTestOptions, crash, makeBackend, makeProject, waitFor } from "../test/helpers";
import { setup, write } from "../test/rollbackSetup";
import type { Backend } from "./backend";

type Side = Pick<Awaited<ReturnType<typeof makeBackend>>, "backend" | "statusOf" | "queued" | "results">;
const texts = ({ backend }: Pick<Side, "backend">, id: string) => backend.getEvents(id).flatMap(({ event }) => (event.kind === "user" ? [event.text] : []));
const paused = ({ backend }: Pick<Side, "backend">, id: string) => backend.getQueue(id).paused;
/** Long enough at the tests' pace for a queue that's free to have sent something. */
const settle = () => new Promise((r) => setTimeout(r, 100));

/** A local thread whose first turn is running. */
async function busyThread(prompt = "slow one", options?: BackendTestOptions) {
  const t = await makeProject(options);
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local" });
  await waitFor(() => t.statusOf(id) === "running", "the turn to start");
  return { ...t, id, idle: () => waitFor(() => t.statusOf(id) === "idle", "the thread to be idle") };
}

describe("the user's own queue pause", () => {
  afterEach(() => vi.restoreAllMocks());

  it("lets the turn finish, then holds the queue until it's resumed", async () => {
    const t = await busyThread();
    t.backend.sendUserMessage(t.id, "one");
    t.backend.sendUserMessage(t.id, "two");
    expect(t.backend.pauseForUser(t.id)).toMatchObject({ paused: USER_PAUSE, items: [{ text: "one" }, { text: "two" }] });
    expect(t.statusOf(t.id)).toBe("running");
    await t.idle();
    expect(t.results(t.id)).toMatchObject([{ ok: true }]);
    await settle();
    expect(t.queued(t.id)).toEqual(["one", "two"]);
    // A message of the user's own still goes straight away, and its success doesn't lift the pause.
    t.backend.sendUserMessage(t.id, "hello");
    await waitFor(() => t.results(t.id).length === 2 && t.statusOf(t.id) === "idle", "the direct message");
    await settle();
    expect(t.queued(t.id)).toEqual(["one", "two"]);
    t.backend.resumeQueue(t.id);
    await waitFor(() => t.results(t.id).length === 4, "the queue");
    expect(texts(t, t.id)).toEqual(["slow one", "hello", "one", "two"]);
    expect(paused(t, t.id)).toBeNull();
  });

  it("can be on before anything is queued, and stays on as the queue empties", async () => {
    const t = await busyThread();
    t.backend.pauseForUser(t.id);
    t.backend.sendUserMessage(t.id, "later");
    await t.idle();
    await settle();
    const [{ id }] = t.backend.getQueue(t.id).items;
    t.backend.removeQueuedMessage(id);
    expect(t.backend.getQueue(t.id)).toMatchObject({ paused: USER_PAUSE, items: [] });
    t.backend.sendUserMessage(t.id, "slow two");
    t.backend.sendUserMessage(t.id, "last");
    await t.idle();
    await settle();
    expect(t.queued(t.id)).toEqual(["last"]);
    await t.backend.sendQueuedMessage(t.backend.getQueue(t.id).items[0].id, "steer");
    await waitFor(() => t.results(t.id).length === 3, "the message sent by itself");
    expect(paused(t, t.id)).toBe(USER_PAUSE);
  });

  it.each(["before", "after"])("switched on just %s a turn's end moves the queue on, holds or shows the next message, and sends it once", async (when) => {
    let backend: Backend | undefined;
    let id: string | undefined;
    let pause: ((e: BackendEvent) => boolean) | undefined;
    let left: string[] | undefined;
    const t = await busyThread("slow one", { onEvent: (e) => {
      if (!pause?.(e)) return;
      pause = undefined;
      left = backend!.pauseForUser(id!).items.map((m) => m.text);
    } });
    ({ backend, id } = t);
    t.backend.sendUserMessage(t.id, "slow next");
    t.backend.sendUserMessage(t.id, "last");
    pause = (e) => e.type === "thread-event" && e.event.event.kind === (when === "before" ? "turn-end" : "user");
    const turns = when === "before" ? 1 : 2;
    await waitFor(() => t.results(t.id).length === turns && t.statusOf(t.id) === "idle", "the turns");
    await settle();
    const held = when === "before" ? ["slow next", "last"] : ["last"];
    // What the pause answers with is what the user is told is still waiting.
    expect(left).toEqual(held);
    expect(t.queued(t.id)).toEqual(held);
    t.backend.resumeQueue(t.id);
    await waitFor(() => t.results(t.id).length === 3, "the rest");
    expect(texts(t, t.id)).toEqual(["slow one", "slow next", "last"]);
  });

  it("switched off during a turn waits for it", async () => {
    const t = await busyThread();
    t.backend.sendUserMessage(t.id, "next");
    t.backend.pauseForUser(t.id);
    t.backend.resumeQueue(t.id);
    expect(t.queued(t.id)).toEqual(["next"]);
    expect(t.results(t.id)).toEqual([]);
    await waitFor(() => t.results(t.id).length === 2, "both turns");
    expect(t.results(t.id)[0].ok).toBe(true);
  });

  it.each([false, true])("outlasts a Stop, whichever kind (pausing %s)", async (pauseQueue) => {
    const t = await busyThread();
    t.backend.pauseForUser(t.id);
    await t.backend.interruptThread(t.id, { pauseQueue });
    await t.idle();
    expect(t.backend.getQueue(t.id)).toMatchObject({ paused: USER_PAUSE, items: [] });
  });

  it.each(["apierror", "crash"])("outlasts a failed turn and the success after it (%s)", async (how) => {
    const t = await busyThread(`slow ${how}`);
    t.backend.sendUserMessage(t.id, "held");
    t.backend.pauseForUser(t.id);
    await waitFor(() => t.statusOf(t.id) === "error", "the failure");
    t.backend.sendUserMessage(t.id, "hello");
    await t.idle();
    await settle();
    expect(t.queued(t.id)).toEqual(["held"]);
    expect(paused(t, t.id)).toBe(USER_PAUSE);
  });

  it("takes the place of a failure's pause, which would lift", async () => {
    const t = await busyThread("slow apierror");
    t.backend.sendUserMessage(t.id, "held");
    await waitFor(() => t.statusOf(t.id) === "error", "the failure");
    t.backend.pauseForUser(t.id);
    t.backend.sendUserMessage(t.id, "hello");
    await t.idle();
    await settle();
    expect(t.queued(t.id)).toEqual(["held"]);
  });

  it.each([["idle", false], ["idle", true], ["working", false], ["working", true]] as const)("survives a restart (%s, crashed %s)", async (state, crashed) => {
    const first = await busyThread(state === "idle" ? "slow one" : "use a tool");
    first.backend.pauseForUser(first.id);
    if (state === "idle") await first.idle();
    else await waitFor(() => first.backend.pendingApprovals().length === 1, "the approval");
    if (crashed) await crash(first);
    else first.backend.shutdown();
    const second = await makeBackend(first.dir);
    await second.backend.resumeInterrupted();
    expect(second.backend.getQueue(first.id)).toMatchObject({ paused: USER_PAUSE, items: [] });
    if (state === "working") await waitFor(() => second.backend.pendingApprovals().length === 1, "the resumed turn");
    else second.backend.sendUserMessage(first.id, "slow two");
    second.backend.sendUserMessage(first.id, "held");
    for (const { id } of second.backend.pendingApprovals()) second.backend.resolveApproval(id, true);
    await waitFor(() => second.statusOf(first.id) === "idle", "the turn");
    await settle();
    expect(second.queued(first.id)).toEqual(["held"]);
    second.backend.shutdown();
    const third = await makeBackend(first.dir);
    await third.backend.resumeInterrupted();
    await settle();
    expect(third.queued(first.id)).toEqual(["held"]);
    third.backend.resumeQueue(first.id);
    await waitFor(() => third.statusOf(first.id) === "idle" && !third.queued(first.id).length, "the queue");
    expect(texts(third, first.id).filter((text) => text === "held")).toHaveLength(1);
  });

  it("outlasts a snooze, and switching it off wakes the thread only for something that waits", async () => {
    const t = await busyThread();
    t.backend.pauseForUser(t.id);
    await t.idle();
    t.backend.snoozeThread(t.id, 60);
    t.backend.resumeQueue(t.id);
    expect(paused(t, t.id)).toBeNull();
    expect(t.thread(t.id)?.snoozedUntil).not.toBeNull();
    t.backend.pauseForUser(t.id);
    t.backend.unsnoozeThread(t.id);
    expect(paused(t, t.id)).toBe(USER_PAUSE);
    t.backend.sendMessage(t.id, "from another thread", t.id);
    t.backend.snoozeThread(t.id, 60);
    t.backend.resumeQueue(t.id);
    expect(t.thread(t.id)?.snoozedUntil).toBeNull();
    await waitFor(() => t.results(t.id).length === 2, "the queue");
  });

  it("leaves a settled thread settled when nothing waits", async () => {
    const t = await busyThread();
    t.backend.pauseForUser(t.id);
    await t.idle();
    await t.backend.settleThread(t.id);
    t.backend.resumeQueue(t.id);
    expect(paused(t, t.id)).toBeNull();
    expect(t.thread(t.id)?.settledAt).not.toBeNull();
  });

  it("holds what others send to the idle thread, in order", async () => {
    const t = await busyThread();
    t.backend.pauseForUser(t.id);
    await t.idle();
    t.backend.sendMessage(t.id, "from another thread", t.id);
    t.backend["sendNimisNote"](t.id, "From Nimis: a note.");
    const schedule = t.backend.createSchedule({ name: "Check", prompt: "scheduled", projectId: t.project.id, threadId: t.id, when: { kind: "cron", cron: "0 9 * * *" }, workspace: "local", model: "claude-haiku-5-5", permissionMode: "auto", effort: "high" });
    await t.backend.runScheduleNow(schedule.id);
    await settle();
    expect(t.queued(t.id)).toEqual(["from another thread", "From Nimis: a note.", "scheduled"]);
    expect(t.results(t.id)).toHaveLength(1);
    t.backend.resumeQueue(t.id);
    await waitFor(() => t.results(t.id).length === 4, "the queue");
    expect(texts(t, t.id).slice(1)).toEqual(["from another thread", "From Nimis: a note.", "scheduled"]);
  });

  it("holds news of a watched thread with nothing else queued", async () => {
    const t = await busyThread();
    const worker = await t.backend.createThread({ projectId: t.project.id, prompt: "slow work", workspace: "local" });
    t.backend.watchThread(t.id, worker.id, ["finished"]);
    t.backend.pauseForUser(t.id);
    await waitFor(() => t.queued(t.id).length === 1, "the news");
    await t.idle();
    await settle();
    expect(t.results(t.id)).toHaveLength(1);
    t.backend.resumeQueue(t.id);
    await waitFor(() => t.results(t.id).length === 2, "the news to go");
  });

  it("leaves steering and Send now as they are", async () => {
    const t = await busyThread();
    t.backend.pauseForUser(t.id);
    await t.steer(t.id, "steered");
    t.backend.sendUserMessage(t.id, "now");
    t.backend.sendUserMessage(t.id, "held");
    await t.backend.sendQueuedMessage(t.backend.getQueue(t.id).items[0].id, "now");
    await t.idle();
    await settle();
    expect(texts(t, t.id)).toEqual(["slow one", "steered", "now"]);
    expect(t.backend.getQueue(t.id)).toMatchObject({ paused: USER_PAUSE, items: [{ text: "held" }] });
  });

  it("can be switched on and off while a worktree is set up", async () => {
    const t = await makeProject();
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "slow one", workspace: "worktree" });
    expect(isSettingUp(t.statusOf(id)!)).toBe(true);
    t.backend.pauseForUser(id);
    t.backend.sendUserMessage(id, "one", undefined, true);
    t.backend.resumeQueue(id);
    expect(paused(t, id)).toBeNull();
    t.backend.pauseForUser(id);
    await waitFor(() => t.results(id).length === 1 && t.statusOf(id) === "idle", "the first turn");
    // Sent as setup ended, which a pause of the user's own doesn't make a reason to refuse it.
    t.backend.sendUserMessage(id, "two", undefined, true);
    await waitFor(() => t.results(id).length === 2 && t.statusOf(id) === "idle", "the follow-up");
    expect(t.queued(id)).toEqual(["one"]);
  });

  it("offers to outlast a pause that lifts by itself, and leaves the earlier-session hold on", async () => {
    const t = await busyThread("slow apierror");
    t.backend.sendUserMessage(t.id, "held");
    await waitFor(() => t.statusOf(t.id) === "error", "the failure");
    expect(t.backend.getQueue(t.id).lifts).toBe(true);
    expect(t.backend.pauseForUser(t.id)).not.toHaveProperty("lifts");
    t.backend["pauseQueue"](t.id, SESSION_CHECK_PAUSE);
    expect(t.backend.pauseForUser(t.id).paused).toBe(SESSION_CHECK_PAUSE);
    expect(() => t.backend.sendUserMessage(t.id, "hello")).toThrow(SESSION_CHECK_PAUSE);
  });

  it("doesn't hide that a rollback stopped partway while messages wait, and is back once that's undone", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    t.backend.pauseForUser(id);
    vi.spyOn(t.store, "rollBack").mockImplementationOnce(() => {
      write("a.txt", "half")(t.cwd(id));
      throw new Error("The disk is full.");
    });
    await expect(t.rollBack(id, t.points(id)[0].seq)).rejects.toThrow(/stopped partway/);
    expect(t.backend.getQueue(id)).toMatchObject({ paused: USER_PAUSE, items: [] });
    t.backend.sendUserMessage(id, "waits");
    expect(t.backend.getQueue(id)).toMatchObject({ paused: expect.stringMatching(/stopped partway. Undo it first/), items: [{ text: "waits" }] });
    t.backend.pauseForUser(id);
    expect(t.backend.getQueue(id).paused).toMatch(/Undo it first/);
    await t.undo(id);
    expect(t.events.findLast((e) => e.type === "queue-updated")).toMatchObject({ queue: { paused: USER_PAUSE, items: [{ text: "waits" }] } });
  });

  it("holds what waits as a snooze runs out", async () => {
    const t = await busyThread();
    t.backend.pauseForUser(t.id);
    await t.idle();
    t.backend.sendMessage(t.id, "from another thread", t.id);
    t.backend.snoozeThread(t.id, 60);
    t.backend["store"].updateThread(t.id, { snoozedUntil: Date.now() - 1 });
    t.backend["snoozing"].wakeDue();
    expect(t.thread(t.id)?.snoozedUntil).toBeNull();
    await settle();
    expect(t.backend.getQueue(t.id)).toMatchObject({ paused: USER_PAUSE, items: [{ text: "from another thread" }] });
  });

  it("doesn't count as a halt for a thread leading work on a linked desktop", async () => {
    const t = await busyThread();
    t.backend.pauseForUser(t.id);
    expect(t.backend.desktopCaller(t.id).id).toBe(t.id);
    await t.idle();
    expect(t.backend.desktopReport(t.id, "The worker finished.")).toBe(true);
    await settle();
    expect(t.queued(t.id)).toEqual([expect.stringContaining("The worker finished.")]);
    expect(t.results(t.id)).toHaveLength(1);
  });

  it("stays through a rollback and a switch to another provider", async () => {
    const t = await setup();
    const id = await t.start();
    await t.turn(id, () => {}, "second");
    t.backend.pauseForUser(id);
    await t.rollBack(id, t.points(id)[0].seq);
    expect(t.backend.getQueue(id)).toMatchObject({ paused: USER_PAUSE, items: [] });
    await t.backend.switchProvider(id, { provider: "codex" });
    expect(t.backend.getQueue(id)).toMatchObject({ paused: USER_PAUSE, items: [] });
  });
});
