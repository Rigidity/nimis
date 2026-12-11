import { describe, expect, it } from "vitest";
import type { ApprovalRequest, BackendEvent, Settings, Thread } from "@shared/types";
import { approvalBody, type NotificationSpec, Notifier, type NotifierHost } from "./notifications";
import { makeProject, waitFor } from "../test/helpers";

type Project = Awaited<ReturnType<typeof makeProject>>;

interface Shown {
  spec: NotificationSpec;
  open: boolean;
  click(): void;
  action(index: number): void;
}

/**
 * A Notifier on a real backend driven by the fake agent, fed every event the backend emits, with the
 * system's notifications recorded. `background` says whether nimis's window is out of sight.
 */
async function withNotifier(settings: { alertNotify: boolean } = { alertNotify: true }) {
  const t = await makeProject();
  await t.backend.updateSettings(settings);
  const shown: Shown[] = [];
  const opened: string[] = [];
  const state = { background: true };
  const host: NotifierHost = {
    show(spec, handlers) {
      const n: Shown = { spec, open: true, click: handlers.click, action: handlers.action };
      shown.push(n);
      return { close: () => (n.open = false) };
    },
    inBackground: () => state.background,
    settings: () => t.backend.getSettings(),
    thread: (id) => t.backend.getThread(id),
    projectName: (id) => t.store.getProject(id)?.name,
    pendingApprovals: () => t.backend.pendingApprovals(),
    resolveApproval: (id, allow) => t.backend.resolveApproval(id, allow),
    openThread: (id) => opened.push(id),
  };
  const notifier = new Notifier(host);
  const push = t.events.push.bind(t.events);
  t.events.push = (...events: BackendEvent[]) => {
    const n = push(...events);
    for (const e of events) notifier.handle(e);
    return n;
  };
  return { ...t, notifier, shown, opened, state, open: () => shown.filter((n) => n.open) };
}

async function thread(t: Project, prompt: string, permissionMode: "default" | "bypassPermissions" = "default"): Promise<Thread> {
  return t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", permissionMode });
}

describe("notifications", () => {
  it("an approval's notification allows the call from its Allow button, and goes once it's answered", async () => {
    const t = await withNotifier();
    const created = await thread(t, "use a tool");
    await waitFor(() => t.shown.length === 1, "the notification");
    const [n] = t.shown;
    expect(n!.spec).toMatchObject({ threadId: created.id, subtitle: t.project.name, actions: ["Allow", "Deny"] });
    expect(n!.spec.body).toMatch(/^Claude wants to use \w+/);
    n!.action(0);
    expect(t.backend.pendingApprovals()).toEqual([]);
    expect(t.statusOf(created.id)).toBe("running");
    expect(n!.open).toBe(false);
    await waitFor(() => t.statusOf(created.id) === "idle", "the turn to finish");
    // Then it finished, which is a notification of its own.
    await waitFor(() => t.shown.length === 2, "the finished notification");
    expect(t.shown[1]!.spec).toMatchObject({ body: "Finished.", actions: ["Open"] });
    expect(t.eventKinds(created.id)).not.toContain("denied");
  });

  it("Deny denies the call", async () => {
    const t = await withNotifier();
    const created = await thread(t, "use a tool");
    await waitFor(() => t.shown.length === 1, "the notification");
    t.shown[0]!.action(1);
    expect(t.backend.pendingApprovals()).toEqual([]);
    expect(t.eventKinds(created.id)).toContain("denied");
    expect(t.opened).toEqual([]);
  });

  it("clicking a notification, or its Open button, opens its thread", async () => {
    const t = await withNotifier();
    const created = await thread(t, "hello", "bypassPermissions");
    await waitFor(() => t.shown.length === 1, "the notification");
    expect(t.shown[0]!.spec).toMatchObject({ title: t.thread(created.id)!.title, body: "Finished.", actions: ["Open"] });
    t.shown[0]!.action(0);
    t.shown[0]!.click();
    expect(t.opened).toEqual([created.id, created.id]);
    const approval = await thread(t, "use a tool");
    await waitFor(() => t.shown.length === 2, "the approval's notification");
    t.shown[1]!.click();
    expect(t.opened.at(-1)).toBe(approval.id);
    // Clicking it isn't an answer.
    expect(t.backend.pendingApprovals()).toHaveLength(1);
  });

  it("goes once the thread is seen, and opening an approval's thread takes it away too", async () => {
    const t = await withNotifier();
    const done = await thread(t, "hello", "bypassPermissions");
    await waitFor(() => t.shown.length === 1, "the notification");
    t.backend.markThreadSeen(done.id);
    expect(t.open()).toEqual([]);

    const asking = await thread(t, "use a tool");
    await waitFor(() => t.shown.length === 2, "the approval's notification");
    // markThreadSeen leaves an approval waiting; the desktop app tells the notifier the thread was opened.
    t.notifier.seen(asking.id);
    expect(t.open()).toEqual([]);
    expect(t.backend.pendingApprovals()).toHaveLength(1);
  });

  it("shows none while nimis is in front, or with the setting off (the default)", async () => {
    const t = await withNotifier();
    t.state.background = false;
    const a = await thread(t, "hello", "bypassPermissions");
    await waitFor(() => t.thread(a.id)?.attentionAt != null, "the thread to need the user");
    expect(t.shown).toEqual([]);

    const off = await withNotifier({ alertNotify: false });
    expect(off.backend.getSettings().alertNotify).toBe(false);
    const b = await thread(off, "hello", "bypassPermissions");
    await waitFor(() => off.thread(b.id)?.attentionAt != null, "the thread to need the user");
    expect(off.shown).toEqual([]);
  });

  it("a snoozed thread that finishes shows none, and one when its snooze ends", async () => {
    const t = await withNotifier();
    const created = await thread(t, "slow", "bypassPermissions");
    t.backend.snoozeThread(created.id, 60);
    await waitFor(() => t.statusOf(created.id) === "idle", "the turn to finish");
    await new Promise((r) => setTimeout(r, 20));
    expect(t.shown).toEqual([]);
    // Its time is up: the backend wakes it (as on its timer) and it calls the user over.
    t.store.updateThread(created.id, { snoozedUntil: Date.now() - 1 });
    t.backend.wakeSnoozed();
    await waitFor(() => t.shown.length === 1, "the snooze-ended notification");
    expect(t.shown[0]!.spec.body).toBe("Back from snooze.");
  });

  it("a failed turn's says why, and a new one replaces the thread's last", async () => {
    const t = await withNotifier();
    const created = await thread(t, "fail", "bypassPermissions");
    await waitFor(() => t.shown.length === 1, "the notification");
    expect(t.shown[0]!.spec.body).toMatch(/^Failed/);
    t.backend.sendMessage(created.id, "hello");
    // Working again: the old one is out of date.
    expect(t.shown[0]!.open).toBe(false);
    await waitFor(() => t.shown.length === 2, "the next notification");
    expect(t.open().map((n) => n.spec.body)).toEqual(["Finished."]);
  });

  it("a thread's deletion takes its notification away", async () => {
    const t = await withNotifier();
    const created = await thread(t, "hello", "bypassPermissions");
    await waitFor(() => t.shown.length === 1, "the notification");
    await t.backend.deleteThread(created.id, false);
    expect(t.open()).toEqual([]);
  });
});

describe("approvalBody", () => {
  const request = (extra: Partial<ApprovalRequest>): ApprovalRequest => ({ id: "a", threadId: "t", toolUseId: "u", toolName: "Bash", input: {}, ...extra });

  it("says who wants which tool, on what, on one short line", () => {
    expect(approvalBody(request({ input: { command: "npm test\nnpm run build" } }))).toBe("Claude wants to use Bash: npm test");
    expect(approvalBody(request({ agentId: "x", toolName: "mcp__github__get_issue", input: {} }))).toBe("A sub-agent wants to use github · get_issue");
    const long = approvalBody(request({ input: { command: "x".repeat(500) } }));
    expect(long).toHaveLength(180);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("several approvals at once", () => {
  it("answering the one notified about notifies the next; answering that one in nimis takes it away", () => {
    const thread = { id: "t", projectId: "p", title: "Fix it", status: "awaiting-approval", attentionAt: null, settledAt: null, snoozedUntil: null, error: null } as Thread;
    const req = (id: string, command: string): ApprovalRequest => ({ id, threadId: "t", toolUseId: id, toolName: "Bash", input: { command } });
    let pending = [req("a", "ls"), req("b", "pwd")];
    const shown: { body: string; open: boolean; action(i: number): void }[] = [];
    const answered: [string, boolean][] = [];
    const notifier: Notifier = new Notifier({
      show(spec, handlers) {
        const n = { body: spec.body, open: true, action: handlers.action };
        shown.push(n);
        return { close: () => (n.open = false) };
      },
      inBackground: () => true,
      settings: () => ({ alertNotify: true }) as Settings,
      thread: () => thread,
      projectName: () => "demo",
      pendingApprovals: () => pending,
      resolveApproval(id, allow) {
        answered.push([id, allow]);
        pending = pending.filter((a) => a.id !== id);
        notifier.handle({ type: "approval-resolved", id, threadId: "t" });
      },
      openThread: () => {},
    });
    notifier.handle({ type: "thread-attention", threadId: "t", reason: "approval" });
    expect(shown.map((n) => n.body)).toEqual(["Claude wants to use Bash: ls"]);
    shown[0]!.action(0);
    expect(answered).toEqual([["a", true]]);
    expect(shown.map((n) => [n.body, n.open])).toEqual([
      ["Claude wants to use Bash: ls", false],
      ["Claude wants to use Bash: pwd", true],
    ]);
    pending = [];
    notifier.handle({ type: "approval-resolved", id: "b", threadId: "t" });
    expect(shown.every((n) => !n.open)).toBe(true);
    expect(shown).toHaveLength(2);
  });
});
