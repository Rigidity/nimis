import { createHandlers } from "./api";
import { FakeSpeech } from "../sandbox/fakeSpeech";
import { PairedThreads } from "./pairedThreads";
import { expect, it, vi } from "vitest";
import { autoReadAllowed, hiddenPreview } from "@shared/attention";
import { makeBackend, makeProject, waitFor } from "../test/helpers";
import { nimisMcp } from "./mcp";
import { hours, night, sendUpdate } from "../test/githubUpdate";

it.each(["ordinary", "assistant"])("keeps snooze and preview privacy for a requested %s alert", async role => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
  const t = await makeProject({ backend: { fetch } });
  const thread = role === "ordinary"
    ? await t.backend.createThread({ projectId: t.project.id, workspace: "local", prompt: "hello" })
    : await t.backend.createAssistant({});
  if (role === "assistant") t.backend.sendUserMessage(thread.id, "hello");
  await waitFor(() => t.results(thread.id).length > 0 && t.statusOf(thread.id) === "idle", "reply");
  await t.backend.updateSettings({ attentionMode: "focus", alertPreview: false, ntfyTopic: "test" });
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

it.each(["highlight", "silent"] as const)("doesn't alert in Normal when an assistant's routine updates are %s", async (choice) => {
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
  await t.backend.updateSettings({ attentionMode: "focus", routineUpdates, ntfyTopic: "test" });
  for (const id of [t.project.id, "unknown", ""]) {
    await expect(t.backend.updateSettings({ routineUpdates: { [id]: "alert" } })).rejects.toThrow();
  }
  await expect(t.backend.updateSettings({ attentionMode: "invalid" as never })).rejects.toThrow();
  await expect(t.backend.updateSettings({ routineUpdates: { [second.projectId]: "invalid" as never } })).rejects.toThrow();
  for (const a of [first, second]) {
    t.backend.sendUserMessage(a.id, "hello");
    await waitFor(() => t.results(a.id).length > 0 && t.statusOf(a.id) === "idle", "reply");
    expect(await t.backend.notifyUser(a.id, { message: "hidden" }, true)).toMatch(/suppressed/);
    expect(autoReadAllowed(t.backend.getSettings(), a)).toBe(false);
  }
  await waitFor(() => !!t.thread(second.id)?.attentionAt, "inbox");
  expect(t.thread(first.id)?.attentionAt).toBeNull();
  expect((await nimisMcp(t.backend, first.id).call("notify_user", { message: "now", routine: true, userRequested: true })).content[0].text).toBe("Sent now despite focus mode. Settings unchanged.");
  expect(fetch).toHaveBeenCalledTimes(1);
  fetch.mockClear();
  // Leaving Focus turns neither into a catch-up.
  await t.backend.updateSettings({ attentionMode: "normal", routineUpdates: {}, alertPreview: false });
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

it("recovers one desktop catch-up and one phone recap across restart and overlapping quiet hours", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
  const backend = { fetch, now: () => new Date(2026, 0, 1, 23).getTime() };
  const t = await makeProject({ backend });
  const a = await t.backend.createAssistant({});
  const b = await t.backend.createAssistant({ profile: { name: "Second", instructions: "" } });
  await t.backend.updateSettings({ attentionMode: "focus", ntfyTopic: "test", phoneQuietHours: hours });
  expect(await t.backend.notifyUser(a.id, { message: "now" }, true, true)).toBe("Sent now despite focus mode and quiet hours. Settings unchanged.");
  // A decision goes out in both anyway, so there's nothing to report.
  expect(await t.backend.notifyUser(a.id, { message: "now" }, false, true)).toBe("Sent.");
  await t.backend.updateSettings({ attentionMode: "normal" });
  expect(await t.backend.notifyUser(a.id, { message: "now" }, true, true)).toBe("Sent now despite quiet hours. Settings unchanged.");
  await t.backend.updateSettings({ attentionMode: "focus" });
  expect(fetch).toHaveBeenCalledTimes(3);
  fetch.mockClear();
  for (const thread of [a, b]) {
    t.backend.sendUserMessage(thread.id, "hello");
    await waitFor(() => !!t.thread(thread.id)?.attentionAt, "held result");
    await t.backend.notifyUser(thread.id, { message: thread.title }, true);
  }
  expect(t.events.some(e => e.type === "thread-attention")).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
  await t.backend.shutdown();
  const next = await makeBackend(t.dir, { backend });
  for (let i = 0; i < 2; i++) await next.backend.updateSettings({ attentionMode: "normal" });
  const alerts = next.events.filter(e => e.type === "thread-attention");
  expect(alerts).toHaveLength(1);
  for (const thread of [a, b]) expect(alerts[0].recap).toContain(thread.title);
  expect(fetch).not.toHaveBeenCalled();
  for (let i = 0; i < 2; i++) await next.backend.updateSettings({ phoneQuietHours: { ...hours, enabled: false } });
  expect(fetch).toHaveBeenCalledOnce();
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body)).message).toBe(a.title + "\n" + b.title);
  await next.backend.shutdown();
});

it.each([true, false])("drops seen, dismissed and disabled sources and never grants a wake (preview %s)", async alertPreview => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
  const wake = vi.fn<NonNullable<import("./backend").BackendOptions["wake"]>>();
  const t = await makeProject({ backend: { fetch, wake } });
  const a = await t.backend.createAssistant({});
  await t.backend.updateSettings({ attentionMode: "focus", ntfyTopic: "test" });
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
  await t.backend.updateSettings({ attentionMode: "normal", alertPreview });
  expect(t.events.filter(e => e.type === "thread-attention")).toMatchObject([{ recap: alertPreview ? "kept — ready for review" : hiddenPreview }]);
  expect(fetch).toHaveBeenCalledOnce();
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body)).message).toBe(alertPreview ? "kept" : hiddenPreview);
  await t.backend.shutdown();
});

it("never redirects a pending phone update", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
  const t = await makeProject({ backend: { fetch } });
  const a = await t.backend.createAssistant({});
  await t.backend.updateSettings({ attentionMode: "focus", ntfyTopic: "first" });
  await t.backend.notifyUser(a.id, { message: "old destination" }, true);
  await t.backend.updateSettings({ attentionMode: "normal", ntfyTopic: "other" });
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

it.each(["silent", "alert"] as const)("applies %s in Focus to background work ending at shutdown", async delivery => {
  const t = await makeProject();
  const a = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
  await t.backend.updateSettings({ attentionMode: "focus", routineUpdates: { [a.projectId]: delivery } });
  t.backend.sendUserMessage(a.id, "background slow");
  await waitFor(() => t.results(a.id).length > 0 && t.statusOf(a.id) === "idle", "turn complete");
  expect(t.backend.liveTasks()[a.id]).toBeDefined();
  await t.backend.shutdown();
  expect(t.events.filter(e => e.type === "thread-attention")).toEqual([]);
  const next = await makeBackend(t.dir);
  expect(!!next.thread(a.id)?.attentionAt).toBe(delivery === "alert");
  await next.backend.updateSettings({ attentionMode: "normal" });
  expect(next.events.filter(e => e.type === "thread-attention")).toHaveLength(delivery === "alert" ? 1 : 0);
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
  let now = new Date(2026, 0, 1, 23).getTime();
  let finish!: () => void;
  const background = new Promise<void>(resolve => { finish = resolve; });
  const t = await makeProject({ backend: { fetch, now: () => now, ownTurnWaitMs: 20 }, fake: {
    backgroundRuns: () => background, reportsBackground: () => false,
  } });
  await t.backend.updateSettings({ attentionMode: "focus", ntfyTopic: "test", phoneQuietHours: hours });
  const a = await t.backend.createThread({ projectId: t.project.id, workspace: "local", prompt, permissionMode: "bypassPermissions" });
  if (prompt.includes("background")) {
    await waitFor(() => t.statusOf(a.id) === "idle" && !!t.backend.liveTasks()[a.id], "idle with background work");
  } else await waitFor(() => t.statusOf(a.id) === "running", "turn");
  t.backend.snoozeThread(a.id, 60);
  await t.backend.notifyUser(a.id, { message: "result" }, true);
  t.store.updateThread(a.id, { snoozedUntil: now - 1 });
  t.backend.wakeSnoozed();
  await t.backend.updateSettings({ attentionMode: "normal" });
  expect(t.events.find(e => e.type === "thread-attention")).toMatchObject({ reason: "snooze-ended", recap: expect.stringContaining("back from snooze") });
  const reminder = t.thread(a.id)!.attentionAt;
  t.backend.desktops.dismiss(a.id, String(reminder));
  await t.backend.updateSettings({ attentionMode: "focus" });
  await t.backend.notifyUser(a.id, { message: "after reminder" }, true);
  if (prompt.includes("background")) now += 1000;
  finish();
  await waitFor(() => !!t.thread(a.id)?.attentionAt && t.thread(a.id)?.attentionAt !== reminder, "distinct result");
  await t.backend.updateSettings({ phoneQuietHours: { ...hours, enabled: false } });
  expect(fetch).not.toHaveBeenCalled();
  await t.backend.updateSettings({ attentionMode: "normal" });
  expect(t.events.filter(e => e.type === "thread-attention").map(e => e.reason)).toEqual(["snooze-ended", "finished"]);
  expect(fetch).toHaveBeenCalledOnce();
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body)).message).toBe("result\nafter reminder");
  await t.backend.shutdown();
});

it.each([false, true])("keeps a routine phone message separate from a parallel approval (seen %s)", async seen => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
  const t = await makeProject({ backend: { fetch } });
  const a = await t.backend.createAssistant({ permissionMode: "auto" });
  await t.backend.updateSettings({ attentionMode: "focus", ntfyTopic: "test" });
  t.backend.sendUserMessage(a.id, "use a tool");
  await waitFor(() => !!t.backend.pendingApprovals().length, "approval");
  await t.backend.notifyUser(a.id, { message: "routine" }, true);
  t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, false);
  await waitFor(() => !!t.thread(a.id)?.attentionAt, "result");
  if (seen) t.backend.markThreadSeen(a.id);
  await t.backend.updateSettings({ attentionMode: "normal" });
  expect(fetch).toHaveBeenCalledTimes(seen ? 0 : 1);
  await t.backend.shutdown();
});

it.each([false, true])("acknowledges a deferred decision independently of the silent sidebar (seen %s)", async seen => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
  const t = await makeProject({ backend: { fetch, now: () => night } });
  const a = await t.backend.createAssistant({});
  await t.backend.updateSettings({ ntfyTopic: "test", phoneQuietHours: hours, routineUpdates: { [a.projectId]: "silent" } });
  sendUpdate(t, a.id, "hello");
  await t.backend.notifyUser(a.id, { message: "decision" });
  await waitFor(() => !!t.results(a.id).length && t.statusOf(a.id) === "idle", "silent reply");
  expect(t.thread(a.id)?.attentionAt).toBeNull();
  if (seen) t.backend.markThreadSeen(a.id);
  await t.backend.updateSettings({ phoneQuietHours: { ...hours, enabled: false } });
  expect(fetch).toHaveBeenCalledTimes(seen ? 0 : 1);
  await t.backend.shutdown();
});

it.each([false, true])("binds background completion at shutdown after an earlier reminder (snoozed again %s)", async again => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
  const now = Date.now();
  const backend = { fetch, now: () => now, snoozeTimer: false };
  const t = await makeProject({ backend, fake: { backgroundRuns: () => new Promise<void>(() => {}) } });
  const a = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
  await t.backend.updateSettings({ ntfyTopic: "test" });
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
  await t.backend.updateSettings({ attentionMode: "focus" });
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
  await next.backend.updateSettings({ attentionMode: "normal" });
  expect(fetch).not.toHaveBeenCalled();
  await next.backend.shutdown();
});

it.each(["local", "stale", "control", "view"])("checks a %s read of a silent reply before quiet hours end", async via => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
  const t = await makeProject({ backend: { fetch, now: () => night } });
  const { id, projectId } = await t.backend.createAssistant({});
  await t.backend.updateSettings({ routineUpdates: { [projectId]: "silent" }, ntfyTopic: "test", phoneQuietHours: hours });
  const peer = new PairedThreads(t.backend, t.store, via === "control");
  const call = (request: unknown) => peer.handle(request, () => {});
  const read = async () => (await call({ kind: "read", id, after: 0 })).conversation!;
  const prior = await read();
  const previousSeq = t.store.lastEventSequence(id);
  sendUpdate(t, id, "hello");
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
  await t.backend.updateSettings({ phoneQuietHours: { ...hours, enabled: false } });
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
  await t.backend.updateSettings({ attentionMode: "focus", routineUpdates: { [a.projectId]: "silent" } });
  if (again) t.backend.snoozeThread(a.id, 60);
  await waitFor(() => !!t.results(a.id).length && t.statusOf(a.id) === "idle", "silent reply");
  if (again) wake();
  await t.backend.updateSettings({ attentionMode: "normal" });
  expect(t.thread(a.id)?.attentionAt).toBeNull();
  expect(t.events.filter(e => e.type === "thread-attention").map(e => e.reason)).toEqual(["snooze-ended"]);
  await t.backend.shutdown();
});

it("rejects delayed phone dismissal after the same approval wakes without a desktop group", async () => {
  const t = await makeProject();
  const { dismissAlert } = createHandlers(t.backend, {
    pickDirectory: async () => null, openPath: vi.fn(async () => {}), launch: vi.fn(async () => {}), speech: new FakeSpeech(() => {}),
  });
  const a = await t.backend.createAssistant({ permissionMode: "auto" });
  t.backend.sendUserMessage(a.id, "use a tool");
  await waitFor(() => !!t.backend.pendingApprovals().length, "approval");
  const approval = t.backend.pendingApprovals()[0].id;
  // The stamp an alert about it carries, which says what a phone dismissed.
  const stamp = () => t.backend.desktops.alertStamp(a.id, "approval:" + approval);
  const old = stamp();
  t.backend.snoozeThread(a.id, 60);
  t.backend.unsnoozeThread(a.id);
  const fresh = stamp();
  expect(fresh).not.toBe(old);
  await dismissAlert(a.id, old);
  expect(t.backend.desktops.dismissed(a.id, "approval:" + approval)).toBe(false);
  await dismissAlert(a.id, fresh);
  expect(t.backend.desktops.dismissed(a.id, "approval:" + approval)).toBe(true);
  expect(t.backend.pendingApprovals()[0].id).toBe(approval);
  t.backend.resolveApproval(approval, false);
  await t.backend.shutdown();
});
