import { MIGRATIONS, Store } from "./db";
import { PairedThreads } from "./pairedThreads";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { autoReadAllowed, hiddenPreview } from "@shared/attention";
import { makeBackend, makeProject, waitFor } from "../test/helpers";
import { nimisMcp } from "./mcp";
import { hours, night } from "../test/quietHours";

it.each(["ordinary", "assistant"])("keeps snooze and preview privacy for a requested %s alert", async role => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
  const t = await makeProject({ backend: { fetch, now: () => night } });
  const thread = role === "ordinary"
    ? await t.backend.createThread({ projectId: t.project.id, workspace: "local", prompt: "hello" })
    : await t.backend.createAssistant({});
  if (role === "assistant") t.backend.sendUserMessage(thread.id, "hello");
  await waitFor(() => t.results(thread.id).length > 0 && t.statusOf(thread.id) === "idle", "reply");
  await t.backend.updateSettings({ phoneQuietHours: hours, alertPreview: false, ntfyTopic: "test" });
  const tools = nimisMcp(t.backend, thread.id);
  const notify = tools.server().tools.find(tool => tool.name === "notify_user")!;
  const args = { message: "private details", routine: true, userRequested: true };
  for (const call of [() => notify.run(args), () => tools.call("notify_user", args)]) {
    expect((await call()).isError).toBeFalsy();
    expect(JSON.parse(String(fetch.mock.calls.at(-1)?.[1]?.body))).toMatchObject({ message: hiddenPreview });
  }
  expect(fetch).toHaveBeenCalledTimes(2);
  t.backend.snoozeThread(thread.id, 60);
  await notify.run(args);
  await tools.call("notify_user", args);
  expect(fetch).toHaveBeenCalledTimes(2);
  await t.backend.shutdown();
});

it.each(["highlight", "silent"] as const)("doesn't alert when an assistant's routine updates are %s", async (choice) => {
  const t = await makeProject();
  const home = await t.backend.createAssistant({});
  await t.backend.updateSettings({ routineUpdates: { [home.projectId]: choice } });
  t.backend.sendUserMessage(home.id, "hello");
  await waitFor(() => t.results(home.id).length > 0 && t.statusOf(home.id) === "idle", "reply");
  await new Promise((r) => setTimeout(r, 10));
  expect(t.thread(home.id)!.attentionAt !== null).toBe(choice === "highlight");
  expect(t.events.filter((e) => e.type === "thread-attention")).toEqual([]);
  expect(autoReadAllowed(t.backend.getSettings(), home)).toBe(false);
  await t.backend.shutdown();
});

it("routes each verified home independently and keeps ordinary project ids out of settings", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
  const t = await makeProject({ backend: { fetch } });
  const first = await t.backend.createAssistant({});
  const second = await t.backend.createAssistant({ profile: { name: "Research", instructions: "" } });
  const routineUpdates = { [first.projectId]: "silent" as const, [second.projectId]: "highlight" as const };
  await t.backend.updateSettings({ routineUpdates, ntfyTopic: "test" });
  for (const id of [t.project.id, "unknown", ""]) {
    await expect(t.backend.updateSettings({ routineUpdates: { [id]: "alert" } })).rejects.toThrow();
  }
  await expect(t.backend.updateSettings({ routineUpdates: { [second.projectId]: "invalid" as never } })).rejects.toThrow();
  for (const a of [first, second]) {
    t.backend.sendUserMessage(a.id, "hello");
    await waitFor(() => t.results(a.id).length > 0 && t.statusOf(a.id) === "idle", "reply");
    for (const requested of [false, true]) expect(await t.backend.notifyUser(a.id, { message: "hidden" }, true, requested)).toMatch(/suppressed/);
    expect(autoReadAllowed(t.backend.getSettings(), a)).toBe(false);
  }
  await waitFor(() => !!t.thread(second.id)?.attentionAt, "inbox");
  expect(t.thread(first.id)?.attentionAt).toBeNull();
  // Allowing alerts again brings neither back.
  await t.backend.updateSettings({ routineUpdates: {}, alertPreview: false });
  expect(t.events.filter(e => e.type === "thread-attention")).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
  expect(autoReadAllowed(t.backend.getSettings(), first)).toBe(true);
  expect(autoReadAllowed({ ...t.backend.getSettings(), readAloud: false }, first)).toBe(false);
  for (const privacy of ["private", "incognito"] as const) {
    expect(autoReadAllowed(t.backend.getSettings(), { ...first, privacy } as typeof first)).toBe(false);
  }
  await t.backend.notifyUser(first.id, { message: "content", title: "title" });
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({ topic: "test", message: hiddenPreview, priority: 3 });
  await t.backend.shutdown();
});

it("recovers one phone recap across a restart during quiet hours", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
  const backend = { fetch, now: () => night };
  const t = await makeProject({ backend });
  const a = await t.backend.createAssistant({});
  const b = await t.backend.createAssistant({ profile: { name: "Second", instructions: "" } });
  await t.backend.updateSettings({ ntfyTopic: "test", phoneQuietHours: hours });
  expect(await t.backend.notifyUser(a.id, { message: "now" }, true, true)).toBe("Sent now despite quiet hours. Settings unchanged.");
  // A decision goes out anyway, so there's nothing to report.
  expect(await t.backend.notifyUser(a.id, { message: "now" }, false, true)).toBe("Sent.");
  expect(fetch).toHaveBeenCalledTimes(2);
  fetch.mockClear();
  for (const thread of [a, b]) {
    t.backend.sendUserMessage(thread.id, "hello");
    await waitFor(() => !!t.thread(thread.id)?.attentionAt, "the result");
    await t.backend.notifyUser(thread.id, { message: thread.title }, true);
  }
  expect(fetch).not.toHaveBeenCalled();
  await t.backend.shutdown();
  const next = await makeBackend(t.dir, { backend });
  expect(fetch).not.toHaveBeenCalled();
  for (let i = 0; i < 2; i++) await next.backend.updateSettings({ phoneQuietHours: { ...hours, enabled: false } });
  expect(fetch).toHaveBeenCalledOnce();
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body)).message).toBe(a.title + "\n" + b.title);
  await next.backend.shutdown();
});

it.each([true, false])("drops seen, dismissed and disabled sources and never grants a wake (preview %s)", async alertPreview => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
  const wake = vi.fn<NonNullable<import("./backend").BackendOptions["wake"]>>();
  const t = await makeProject({ backend: { fetch, wake, now: () => night } });
  const a = await t.backend.createAssistant({});
  await t.backend.updateSettings({ ntfyTopic: "test", phoneQuietHours: hours });
  expect((await nimisMcp(t.backend, a.id).call("wake_user", { requestId: "test", message: "alarm" })).isError).toBe(true);
  expect(wake).not.toHaveBeenCalled();
  for (const action of ["seen", "dismissed", "kept", "disabled"]) {
    const thread = action === "disabled" ? a : await t.backend.createThread({ projectId: t.project.id, workspace: "local", prompt: "slow " + action });
    if (thread === a) t.backend.sendUserMessage(a.id, "slow hello");
    expect(t.thread(thread.id)?.attentionAt).toBeNull();
    await t.backend.notifyUser(thread.id, { message: action }, true);
    await waitFor(() => !!t.thread(thread.id)?.attentionAt, "attention");
    await t.backend.renameThread(thread.id, action);
    if (action === "seen") t.backend.markThreadSeen(thread.id);
    if (action === "dismissed") t.backend.desktops.dismiss(thread.id, String(t.thread(thread.id)!.attentionAt));
    if (action === "disabled") await t.backend.manageAssistant(a.id, "disable");
  }
  expect(fetch).not.toHaveBeenCalled();
  await t.backend.updateSettings({ phoneQuietHours: { ...hours, enabled: false }, alertPreview });
  expect(fetch).toHaveBeenCalledOnce();
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body)).message).toBe(alertPreview ? "kept" : hiddenPreview);
  await t.backend.shutdown();
});

it("never redirects a pending phone update", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
  const t = await makeProject({ backend: { fetch, now: () => night } });
  const a = await t.backend.createAssistant({});
  await t.backend.updateSettings({ ntfyTopic: "first", phoneQuietHours: hours });
  await t.backend.notifyUser(a.id, { message: "old destination" }, true);
  await t.backend.updateSettings({ ntfyTopic: "other", phoneQuietHours: { ...hours, enabled: false } });
  expect(fetch).not.toHaveBeenCalled();
  await t.backend.shutdown();
});

it("merges two devices' first edits to different assistants", async () => {
  const t = await makeProject();
  const a = await t.backend.createAssistant({});
  const b = await t.backend.createAssistant({ profile: { name: "Second", instructions: "" } });
  const base = t.backend.getSettings();
  await t.backend.updateSettings({ routineUpdates: { [a.projectId]: "silent" } }, base);
  const next = await t.backend.updateSettings({ routineUpdates: { [b.projectId]: "highlight" } }, base);
  expect(next.routineUpdates).toEqual({ [a.projectId]: "silent", [b.projectId]: "highlight" });
  await t.backend.shutdown();
});

it.each(["silent", "alert"] as const)("applies %s to background work ending at shutdown", async delivery => {
  const t = await makeProject();
  const a = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
  await t.backend.updateSettings({ routineUpdates: { [a.projectId]: delivery } });
  t.backend.sendUserMessage(a.id, "background slow");
  await waitFor(() => t.results(a.id).length > 0 && t.statusOf(a.id) === "idle", "turn complete");
  expect(t.backend.liveTasks()[a.id]).toBeDefined();
  await t.backend.shutdown();
  expect(t.events.filter(e => e.type === "thread-attention")).toEqual([]);
  const next = await makeBackend(t.dir);
  expect(!!next.thread(a.id)?.attentionAt).toBe(delivery === "alert");
  await next.backend.shutdown();
});

it("refreshes the rules after deleting one home so the other remains editable", async () => {
  const t = await makeProject();
  const a = await t.backend.createAssistant({});
  const b = await t.backend.createAssistant({ profile: { name: "Second", instructions: "" } });
  await t.backend.updateSettings({ routineUpdates: { [b.projectId]: "silent" } });
  expect(t.events.findLast(e => e.type === "settings-changed")?.attention?.routineUpdates).toEqual({ [b.projectId]: "silent" });
  const before = t.events.length;
  await t.backend.manageAssistant(b.id, "delete");
  expect(t.events.slice(before)).toContainEqual({ type: "settings-changed" });
  const base = t.backend.getSettings();
  expect(base.routineUpdates).toEqual({});
  await t.backend.updateSettings({ routineUpdates: { ...base.routineUpdates, [a.projectId]: "highlight" } }, base);
  expect(t.backend.getSettings().routineUpdates).toEqual({ [a.projectId]: "highlight" });
  await t.backend.shutdown();
});

it.each(["slow", "background slow"])("keeps a %s snooze reminder distinct from the result when quiet hours end first", async prompt => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
  let now = night;
  let finish!: () => void;
  const background = new Promise<void>(resolve => { finish = resolve; });
  const t = await makeProject({ backend: { fetch, now: () => now, ownTurnWaitMs: 20 }, fake: {
    backgroundRuns: () => background, reportsBackground: () => false,
  } });
  await t.backend.updateSettings({ ntfyTopic: "test", phoneQuietHours: hours });
  const a = await t.backend.createThread({ projectId: t.project.id, workspace: "local", prompt, permissionMode: "bypassPermissions" });
  if (prompt.includes("background")) {
    await waitFor(() => t.statusOf(a.id) === "idle" && !!t.backend.liveTasks()[a.id], "idle with background work");
  } else await waitFor(() => t.statusOf(a.id) === "running", "turn");
  t.backend.snoozeThread(a.id, 60);
  await t.backend.notifyUser(a.id, { message: "result" }, true);
  t.store.updateThread(a.id, { snoozedUntil: now - 1 });
  t.backend.wakeSnoozed();
  expect(t.events.find(e => e.type === "thread-attention")).toMatchObject({ reason: "snooze-ended" });
  const reminder = t.thread(a.id)!.attentionAt;
  t.backend.desktops.dismiss(a.id, String(reminder));
  await t.backend.notifyUser(a.id, { message: "after reminder" }, true);
  if (prompt.includes("background")) now += 1000;
  finish();
  await waitFor(() => !!t.thread(a.id)?.attentionAt && t.thread(a.id)?.attentionAt !== reminder, "distinct result");
  expect(fetch).not.toHaveBeenCalled();
  await t.backend.updateSettings({ phoneQuietHours: { ...hours, enabled: false } });
  expect(t.events.filter(e => e.type === "thread-attention").map(e => e.reason)).toEqual(["snooze-ended", "finished"]);
  expect(fetch).toHaveBeenCalledOnce();
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body)).message).toBe("result\nafter reminder");
  await t.backend.shutdown();
});

it.each([false, true])("keeps a routine phone message separate from a parallel approval (seen %s)", async seen => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
  const t = await makeProject({ backend: { fetch, now: () => night } });
  const a = await t.backend.createAssistant({ permissionMode: "auto" });
  await t.backend.updateSettings({ ntfyTopic: "test", phoneQuietHours: hours });
  t.backend.sendUserMessage(a.id, "use a tool");
  await waitFor(() => !!t.backend.pendingApprovals().length, "approval");
  await t.backend.notifyUser(a.id, { message: "routine" }, true);
  t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, false);
  await waitFor(() => !!t.thread(a.id)?.attentionAt, "result");
  if (seen) t.backend.markThreadSeen(a.id);
  expect(fetch).not.toHaveBeenCalled();
  await t.backend.updateSettings({ phoneQuietHours: { ...hours, enabled: false } });
  expect(fetch).toHaveBeenCalledTimes(seen ? 0 : 1);
  await t.backend.shutdown();
});

it.each([false, true])("acknowledges a deferred decision independently of the silent sidebar (seen %s)", async seen => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
  const t = await makeProject({ backend: { fetch, now: () => night } });
  const a = await t.backend.createAssistant({});
  await t.backend.updateSettings({ ntfyTopic: "test", phoneQuietHours: hours, routineUpdates: { [a.projectId]: "silent" } });
  t.backend.sendUserMessage(a.id, "hello");
  t.backend.snoozeThread(a.id, 60);
  await t.backend.notifyUser(a.id, { message: "decision" });
  await waitFor(() => !!t.results(a.id).length && t.statusOf(a.id) === "idle", "silent reply");
  expect(t.thread(a.id)?.attentionAt).toBeNull();
  if (seen) t.backend.markThreadSeen(a.id);
  t.backend.unsnoozeThread(a.id);
  t.backend["phoneDigest"].refresh();
  expect(fetch).toHaveBeenCalledTimes(seen ? 0 : 1);
  await t.backend.shutdown();
});

it.each([false, true])("binds background completion at shutdown after an earlier reminder (snoozed again %s)", async again => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
  const now = night;
  const backend = { fetch, now: () => now, snoozeTimer: false };
  const t = await makeProject({ backend, fake: { backgroundRuns: () => new Promise<void>(() => {}) } });
  const a = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
  await t.backend.updateSettings({ ntfyTopic: "test", phoneQuietHours: hours });
  t.backend.sendUserMessage(a.id, "background");
  await waitFor(() => t.statusOf(a.id) === "idle" && !!t.backend.liveTasks()[a.id], "background task");
  const wake = (app: typeof t.backend, store: typeof t.store) => {
    store.updateThread(a.id, { snoozedUntil: now - 1 });
    app.wakeSnoozed();
  };
  t.backend.snoozeThread(a.id, 60);
  wake(t.backend, t.store);
  const reminder = t.thread(a.id)!.attentionAt;
  expect(reminder).toBe(now);
  t.backend.desktops.dismiss(a.id, String(reminder));
  if (again) t.backend.snoozeThread(a.id, 60);
  await t.backend.notifyUser(a.id, { message: "background" }, true);
  await t.backend.shutdown();
  const next = await makeBackend(t.dir, { backend });
  if (again) wake(next.backend, next.store);
  const result = next.thread(a.id)!.attentionAt;
  expect(result).not.toBeNull();
  expect(result).not.toBe(reminder);
  next.backend.desktops.dismiss(a.id, String(reminder));
  expect(next.backend.desktops.dismissed(a.id, String(result))).toBe(false);
  next.backend.markThreadSeen(a.id);
  await next.backend.updateSettings({ phoneQuietHours: { ...hours, enabled: false } });
  expect(fetch).not.toHaveBeenCalled();
  await next.backend.shutdown();
});

it.each(["local", "stale", "control", "view"])("checks a %s read of a silent reply before its thread wakes", async via => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
  const t = await makeProject({ backend: { fetch, now: () => night } });
  const { id, projectId } = await t.backend.createAssistant({});
  await t.backend.updateSettings({ routineUpdates: { [projectId]: "silent" }, ntfyTopic: "test", phoneQuietHours: hours });
  const peer = new PairedThreads(t.backend, t.store, via === "control");
  const call = (request: unknown) => peer.handle(request, () => {});
  const read = async () => (await call({ kind: "read", id, after: 0 })).conversation!;
  const prior = await read();
  const previousSeq = t.store.lastEventSequence(id);
  t.backend.sendUserMessage(id, "hello");
  t.backend.snoozeThread(id, 60);
  await t.backend.notifyUser(id, { message: "pending" });
  await waitFor(() => !!t.results(id).length && t.statusOf(id) === "idle", "silent reply");
  expect(fetch).not.toHaveBeenCalled();
  const { thread, replyReceipt, wake } = await read();
  expect(thread.attentionAt).toBeNull();
  if (via === "local") t.backend.markThreadSeen(id, t.store.lastEventSequence(id));
  else if (via === "stale") t.backend.markThreadSeen(id, previousSeq);
  else if (via === "control") {
    expect(replyReceipt).toBeTruthy();
    await expect(call({ kind: "seen", id, at: prior.replyReceipt, wake })).rejects.toThrow(/changed/);
    await expect(call({ kind: "seen", id, at: replyReceipt, wake: "wrong" })).rejects.toThrow(/changed/);
    await call({ kind: "seen", id, at: replyReceipt, wake });
  } else {
    expect(replyReceipt).toBeUndefined();
    await expect(call({ kind: "seen", id, at: "not-authorized", wake })).rejects.toThrow(/changed/);
  }
  t.backend.unsnoozeThread(id);
  t.backend["phoneDigest"].refresh();
  expect(fetch).toHaveBeenCalledTimes(via === "view" || via === "stale" ? 1 : 0);
  await t.backend.shutdown();
});

it.each([false, true])("clears a mid-turn snooze reminder on silent completion (snoozed again %s)", async again => {
  const now = Date.now();
  const t = await makeProject({ backend: { now: () => now, snoozeTimer: false } });
  const a = await t.backend.createAssistant({});
  t.backend.sendUserMessage(a.id, "slow");
  await waitFor(() => t.statusOf(a.id) === "running", "turn");
  const wake = () => {
    t.store.updateThread(a.id, { snoozedUntil: now - 1 });
    t.backend.wakeSnoozed();
  };
  t.backend.snoozeThread(a.id, 60);
  wake();
  expect(t.thread(a.id)?.attentionAt).toBe(now);
  await t.backend.updateSettings({ routineUpdates: { [a.projectId]: "silent" } });
  if (again) t.backend.snoozeThread(a.id, 60);
  await waitFor(() => !!t.results(a.id).length && t.statusOf(a.id) === "idle", "silent reply");
  if (again) wake();
  expect(t.thread(a.id)?.attentionAt).toBeNull();
  expect(t.events.filter(e => e.type === "thread-attention").map(e => e.reason)).toEqual(["snooze-ended"]);
  await t.backend.shutdown();
});

it.each([
  { attentionMode: "focus", sleepingSince: null, sleepAlerts: false },
  { attentionMode: "normal", sleepingSince: 1, sleepAlerts: true },
])("ends the Focus or sleep mode an older version left on, and lets out what it held once: %o", async saved => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
  const t = await makeProject({ backend: { fetch } });
  await t.backend.updateSettings({ ntfyTopic: "test" });
  const topic = t.backend.getSettings().ntfyTopic;
  const start = async (prompt: string) => {
    const { id } = await t.backend.createThread({ projectId: t.project.id, workspace: "local", prompt });
    await waitFor(() => !!t.thread(id)?.attentionAt, "result");
    return id;
  };
  const [held, snoozed, seen, released] = [await start("one"), await start("two"), await start("three"), await start("four")];
  t.backend.snoozeThread(snoozed, 60);
  await t.backend.shutdown();
  // As the version before saved it.
  const mode = saved.sleepingSince ? "sleep" : "focus";
  const results = [held, snoozed, seen, released].map(id => ({ id, eventId: String(t.thread(id)!.attentionAt) }));
  const old = new Store(join(t.dir, "nimis.db"));
  for (const [key, value] of Object.entries({ ...saved, sleepLeftWaiting: [held] })) old.setSetting(key, value);
  old.setSetting("desktopAttention", Object.fromEntries(results.map(({ id, eventId }) =>
    [id, { reason: "finished", assistantId: null, eventId, mode, kind: "routine", disposition: id === released ? "released" : "held" }])));
  old.setSetting("deferredPhoneUpdates", { topic, attempts: 0, retryAt: 0, entries: results.slice(0, 3).map(({ id, eventId }) =>
    ({ line: "news of " + id, origin: { thread: id, held: mode, assistantId: null, stamp: eventId, turn: old.lastInputSequence(id), urgent: false, deferred: false, priority: "default" } })) });
  old.updateThread(seen, { attentionAt: null });
  old["db"].exec(MIGRATIONS.find(m => m.includes("sleepLeftWaiting"))!);
  old["db"].close();

  const timers = vi.spyOn(globalThis, "setTimeout");
  const next = await makeBackend(t.dir, { backend: { fetch } });
  const waiting = timers.mock.calls.flatMap(([run, ms]) => ms === 30_000 ? [run as () => void] : []);
  timers.mockRestore();
  const alerts = () => next.events.flatMap(e => e.type === "thread-attention" ? [e.threadId] : []);
  for (const key of ["attentionMode", "sleepingSince", "sleepAlerts", "sleepLeftWaiting"]) expect(next.store.getValue(key)).toBeNull();
  // Nimis lets them out by itself, looking every half a minute from when it starts, once quiet hours are over.
  const time = (hours: number) => new Date(Date.now() + hours * 3_600_000).toTimeString().slice(0, 5);
  const quiet = (enabled: boolean) => next.backend.updateSettings({ phoneQuietHours: { enabled, start: time(-1), end: time(1) } });
  await quiet(true);
  const again = vi.spyOn(globalThis, "setTimeout");
  for (const run of waiting) run();
  expect(alerts()).toEqual([]);
  await quiet(false);
  const later = again.mock.calls.flatMap(([run, ms]) => ms === 30_000 ? [run as () => void] : []);
  again.mockRestore();
  expect(later.length).toBeGreaterThan(0);
  for (const run of later) run();
  expect(alerts()).toEqual([held]);
  next.backend.attention["releaseHeld"]();
  expect(alerts()).toEqual([held]);
  // Leaving the mode had already shown this one here, but a linked computer may not have heard of it.
  expect(next.backend.attention.paired(next.thread(released)!, results[3]!.eventId, next.backend.getSettings())).toBe(true);
  next.backend.unsnoozeThread(snoozed);
  for (let i = 0; i < 2; i++) next.backend.attention["releaseHeld"]();
  expect(alerts()).toEqual([held, snoozed]);
  await waitFor(() => fetch.mock.calls.length === 2, "the held phone messages");
  expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toMatchObject(
    [held, snoozed].map(id => ({ title: "Nimis · Updates", message: "news of " + id })));
  // New work alerts as usual.
  next.backend.sendUserMessage(held, "again");
  await waitFor(() => alerts().length === 3, "the next result's alert");
  // A window from before the update can still send its old settings.
  await next.backend.updateSettings({ attentionMode: "focus", sleepingSince: 1, sleepAlerts: true, alertSound: false } as never);
  expect(next.backend.getSettings()).toMatchObject({ alertSound: false });
  for (const key of ["attentionMode", "sleepingSince", "sleepAlerts"]) expect(next.store.getValue(key)).toBeNull();
  await next.backend.shutdown();
});

it("keeps an urgent phone message that sleep mode held for the end of quiet hours", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
  const backend = { fetch, now: () => night };
  const t = await makeProject({ backend });
  await t.backend.updateSettings({ ntfyTopic: "test", phoneQuietHours: hours });
  const { id } = await t.backend.createThread({ projectId: t.project.id, workspace: "local", prompt: "hello" });
  await waitFor(() => !!t.thread(id)?.attentionAt, "result");
  t.store.setSetting("deferredPhoneUpdates", { topic: t.backend.getSettings().ntfyTopic, attempts: 0, retryAt: 0, entries: [
    { line: "Blocked", origin: { thread: id, held: "sleep", assistantId: null, urgent: true, deferred: false, priority: "high", asked: true } }] });
  await t.backend.shutdown();
  const next = await makeBackend(t.dir, { backend });
  next.backend["phoneDigest"].refresh();
  expect(fetch).not.toHaveBeenCalled();
  await next.backend.updateSettings({ phoneQuietHours: { ...hours, enabled: false } });
  expect(fetch).toHaveBeenCalledOnce();
  expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toMatchObject({ message: "Blocked", priority: 4 });
  await next.backend.shutdown();
});

it("answers nothing for the user once updated from sleep mode, even with safety checks approved in Bypass", async () => {
  const t = await makeProject();
  await t.backend.updateSettings({ bypassAsks: "approve" });
  await t.backend.shutdown();
  const old = new Store(join(t.dir, "nimis.db"));
  old.setSetting("sleepingSince", 1);
  old["db"].exec(MIGRATIONS.find(m => m.includes("sleepLeftWaiting"))!);
  old["db"].close();
  const next = await makeBackend(t.dir);
  const waiting = ["use a tool", "question", "safety"];
  for (const prompt of waiting) await next.backend.createThread({ projectId: t.project.id, workspace: "local", prompt, permissionMode: "auto" });
  await waitFor(() => new Set(next.backend.pendingApprovals().map(a => a.threadId)).size === waiting.length, "all three to wait");
  expect(next.backend.dashboard.snapshot().items).toEqual([]);
  expect(next.backend.listThreads().flatMap(({ id }) => next.backend.getEvents(id)).filter(({ event }) => event.kind === "auto-answered")).toEqual([]);
  await next.backend.shutdown();
});

it("keeps a conflict beside two requests with the one still waiting", async () => {
  const t = await makeProject();
  const { id } = await t.backend.createThread({ projectId: t.project.id, workspace: "local", prompt: "slow work" });
  const ask = (call: string) => void t.backend["requestApproval"](id, "Bash", { command: call }, call, undefined, new AbortController().signal);
  ask("one");
  ask("two");
  const [first, second] = t.backend.pendingApprovals();
  t.backend.attention.route(id, "pr-conflict");
  t.backend.resolveApproval(first!.id, true);
  expect(t.store.getValue("desktopAttention")).toMatchObject({ [id]: { eventId: "approval:" + second!.id } });
  await t.backend.shutdown();
});

it("reminds the user when a snooze ends though the conflict they put off has cleared", async () => {
  const t = await makeProject();
  const { id } = await t.backend.createThread({ projectId: t.project.id, workspace: "local", prompt: "hello" });
  await waitFor(() => !!t.thread(id)?.attentionAt, "result");
  t.backend.markThreadSeen(id);
  const conflict = (conflicts: boolean) => t.store.saveLink({ id: "pr", threadId: id, kind: "github-pr", ref: "octo/app#1", url: null, source: "user", dismissed: false,
    createdAt: 1, updatedAt: 1, state: "open", title: "A PR", role: "implementing", pr: { head: "a", conflicts } } as never);
  const alerts = () => t.events.flatMap(e => e.type === "thread-attention" ? [e.reason] : []);
  conflict(true);
  t.backend["conflicts"].callOverForConflict(id);
  t.backend.snoozeThread(id, 60);
  conflict(false);
  t.store.updateThread(id, { snoozedUntil: Date.now() - 1 });
  t.backend.wakeSnoozed();
  expect(alerts()).toEqual(["finished", "pr-conflict", "snooze-ended"]);
  await t.backend.shutdown();
});

it("keeps an unread result due beside a conflict", async () => {
  const t = await makeProject();
  const { id, assistantId } = await t.backend.createAssistant({});
  t.backend.sendUserMessage(id, "hello");
  await waitFor(() => !!t.thread(id)?.attentionAt, "result");
  await t.backend.updateSettings({ routineUpdates: { [assistantId!]: "highlight" } });
  const { attention } = t.backend;
  attention.route(id, "pr-conflict");
  expect(attention.hasUnreadResult(t.thread(id)!)).toBe(false);
  attention.clear(id);
  attention.route(id, "pr-conflict", true, true);
  expect(attention.hasUnreadResult(t.thread(id)!)).toBe(true);
  await t.backend.shutdown();
});
