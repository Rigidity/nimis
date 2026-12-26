// What reaches the user's phone during quiet hours and while its thread sleeps: always what they asked
// to be told, and what's urgent.
import { expect, it, vi } from "vitest";
import { makeBackend, makeProject, waitFor } from "../test/helpers";
import { hours, night } from "../test/quietHours";
import { nimisMcp } from "./mcp";
import { RESUME_NUDGE } from "./resume";

const evening = new Date(2026, 0, 1, 21, 30).getTime();

/** A project and an assistant at night, with quiet hours on and phone notifications set up. */
async function atNight(permissionMode: "bypassPermissions" | "auto" = "bypassPermissions") {
  const clock = { now: night };
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
  const t = await makeProject({ backend: { fetch, now: () => clock.now } });
  const assistant = (await t.backend.createAssistant({ permissionMode })).id;
  await t.backend.updateSettings({ ntfyTopic: "test", phoneQuietHours: hours });
  return {
    ...t, assistant, clock, fetch,
    done: (turns = 1) => waitFor(() => t.results(assistant).length === turns && t.statusOf(assistant) === "idle", "the turn to finish"),
    /** Something nobody typed starts a turn. */
    automatic: () => t.backend["deliverMessage"](assistant, "hello", { note: true, unsnooze: false }),
    messages: () => fetch.mock.calls.map(([, init]) => (JSON.parse(String(init?.body)) as { message: string }).message),
  };
}

it("sends what the user asked to be told, and urgent messages, at once", async () => {
  const t = await atNight();
  t.automatic();
  expect(await t.backend.notifyUser(t.assistant, { message: "As you asked" }, false, true)).toMatch(/^Sent/);
  expect(await t.backend.notifyUser(t.assistant, { message: "Blocked" })).toBe("Sent.");
  expect(await t.backend.notifyUser(t.assistant, { message: "Done" }, true)).toMatch(/^Queued/);
  expect(t.messages()).toEqual(["As you asked", "Blocked"]);
  await t.done();
  await t.backend.shutdown();
});

it.each(["queued", "schedule", "written"])("sends everything the user asked for once the thread wakes, whatever runs in it first (%s)", async (how) => {
  const t = await atNight();
  t.automatic();
  t.backend.snoozeThread(t.assistant, 60);
  await t.backend.notifyUser(t.assistant, { message: "As you asked" }, false, true);
  await t.backend.notifyUser(t.assistant, { message: "Also asked" }, false, true);
  await t.done();
  if (how === "queued") t.backend["deliverMessage"](t.assistant, "hello", { fromUser: true, unsnooze: false, enqueue: true });
  if (how === "schedule") {
    t.backend["deliverMessage"](t.assistant, "hello", { scheduled: { id: "s", name: "Nightly" } as never, unsnooze: false });
    await t.done(2);
  }
  t.clock.now += 61 * 60_000;
  if (how === "written") t.backend.sendUserMessage(t.assistant, "hello");
  else t.backend.wakeSnoozed();
  await t.done(2);
  t.backend["phoneDigest"].refresh();
  expect(t.messages()).toEqual(["As you asked\nAlso asked"]);
  await t.backend.shutdown();
});

it("sends what the user asked for though its thread is settled before it wakes", async () => {
  const t = await atNight();
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" });
  await waitFor(() => t.statusOf(id) === "idle", "the turn to finish");
  t.backend.snoozeThread(id, 60);
  await t.backend.notifyUser(id, { message: "As you asked" }, false, true);
  t.backend.settleThread(id);
  t.backend["phoneDigest"].refresh();
  await waitFor(() => t.fetch.mock.calls.length === 1, "the message");
  expect(t.messages()).toEqual(["As you asked"]);
  await t.backend.shutdown();
});

it("sends what the user asked for though a request beside it was answered first", async () => {
  const t = await atNight("auto");
  t.backend.sendUserMessage(t.assistant, RESUME_NUDGE);
  await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
  t.backend.snoozeThread(t.assistant, 60);
  await t.backend.notifyUser(t.assistant, { message: "As you asked" }, false, true);
  t.backend.resolveApproval(t.backend.pendingApprovals()[0]!.id, true);
  await t.done();
  t.clock.now += 61 * 60_000;
  t.backend.wakeSnoozed();
  await waitFor(() => t.fetch.mock.calls.length === 1, "the message");
  expect(t.messages()).toEqual(["As you asked"]);
  await t.backend.shutdown();
});

it("sends an urgent message when a snooze ends at night", async () => {
  const t = await atNight();
  t.clock.now = evening;
  t.automatic();
  t.backend.snoozeThread(t.assistant, 60);
  expect(await t.backend.notifyUser(t.assistant, { message: "Your deploy failed", priority: "high" })).toMatch(/until unsnoozed/);
  await t.done();
  t.clock.now = night;
  t.backend.wakeSnoozed();
  t.backend["phoneDigest"].refresh();
  await waitFor(() => t.fetch.mock.calls.length > 0, "the message");
  expect(t.messages()).toEqual(["Your deploy failed"]);
  await t.backend.shutdown();
});

it("leaves wake alarms and voice replies alone", async () => {
  const t = await atNight();
  const wake = vi.fn(async () => "started" as const);
  t.backend["options"].wake = wake as never;
  await t.backend.updateSettings({ wakeAlarms: true });
  t.automatic();
  await t.done();
  await nimisMcp(t.backend, t.assistant).call("wake_user", { requestId: "ci", message: "CI is broken" });
  expect(wake).toHaveBeenCalledTimes(1);
  t.fetch.mockClear();
  // Late to a spoken question: the user is waiting for it.
  expect(await t.backend.askAssistant("slow", { waitMs: 5 })).toMatch(/send the answer/);
  await waitFor(() => t.fetch.mock.calls.length === 1, "the late reply");
  await t.backend.shutdown();
});

it("sends only the latest low priority update of a thread that wakes, as low as it was", async () => {
  const t = await atNight();
  await t.backend.updateSettings({ phoneQuietHours: { ...hours, enabled: false } });
  t.backend.snoozeThread(t.assistant, 60);
  for (const message of ["old", "current"]) await t.backend.notifyUser(t.assistant, { message, priority: "low" });
  t.backend.unsnoozeThread(t.assistant);
  await waitFor(() => t.fetch.mock.calls.length === 1, "the message");
  expect(JSON.parse(String(t.fetch.mock.calls[0][1]?.body))).toMatchObject({ priority: 2, message: "current" });
  await t.backend.shutdown();
});

it("holds even a flood of urgent updates of a sleeping thread, without crowding out another's, and drops them once it's written to", async () => {
  const t = await atNight();
  const other = (await t.backend.createThread({ projectId: t.project.id, workspace: "local", prompt: "hello" })).id;
  t.backend.sendUserMessage(t.assistant, "hello");
  await t.done();
  await waitFor(() => t.statusOf(other) === "idle", "the other thread");
  t.backend.snoozeThread(t.assistant, 60);
  for (let i = 0; i < 101; i++) await t.backend.notifyUser(t.assistant, { message: "old " + i, priority: "high" });
  await t.backend.notifyUser(other, { message: "Report" }, true);
  expect(t.messages()).toEqual([]);
  await t.backend.updateSettings({ phoneQuietHours: { ...hours, enabled: false } });
  await waitFor(() => t.messages().length === 1, "the other thread's message");
  expect(t.messages()[0]).toContain("Report");
  expect(t.messages()[0]).not.toContain("old");
  t.backend.sendUserMessage(t.assistant, "go on");
  await t.done(2);
  t.backend["phoneDigest"].refresh();
  expect(t.messages()).toHaveLength(1);
  await t.backend.shutdown();
});

it("splits the recap by who's asleep, and sends the rest after a restart once they wake", async () => {
  const t = await atNight();
  const other = (await t.backend.createThread({ projectId: t.project.id, workspace: "local", prompt: "hello" })).id;
  await waitFor(() => t.statusOf(other) === "idle", "the other thread");
  await t.backend.notifyUser(t.assistant, { message: "pending assistant" }, true);
  t.backend.snoozeThread(t.assistant, 60);
  await t.backend.notifyUser(other, { message: "Report" }, true);
  await t.backend.updateSettings({ phoneQuietHours: { ...hours, enabled: false } });
  await waitFor(() => t.messages().length === 1, "the recap");
  expect(t.messages()[0]).not.toContain("pending assistant");
  await t.backend.shutdown();
  const next = await makeBackend(t.dir, { backend: { fetch: t.fetch, now: () => t.clock.now } });
  expect(t.messages()).toHaveLength(1);
  next.backend.unsnoozeThread(t.assistant);
  await waitFor(() => t.messages().length === 2, "the assistant's");
  expect(t.messages()[1]).toBe("pending assistant");
  await next.backend.shutdown();
});
