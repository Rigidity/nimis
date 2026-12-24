import { NO_PROJECT } from "@shared/types";
import { describe, expect, it, vi } from "vitest";
import type { ApprovalRequest, Settings, Thread } from "@shared/types";
import type { Handlers } from "./api";
import type { RunnerHooks } from "./runner";
import { describeApproval, type NotificationSpec, Notifier, type NotifierHost, ThreadOpener, withNotifications } from "./notifications";
import { FakeTitler } from "../sandbox/fakeTitler";
import { hours, sendUpdate } from "../test/githubUpdate";
import { makeProject, waitFor } from "../test/helpers";

type Project = Awaited<ReturnType<typeof makeProject>>;

interface Shown {
  spec: NotificationSpec;
  open: boolean;
  click(): void;
  action(index: number): void;
}

/** A stand-in for the system's notifications, recording each shown and whether it's still open. */
function recorder() {
  const shown: Shown[] = [];
  const show: NotifierHost["show"] = (spec, handlers) => {
    const n: Shown = { spec, open: true, click: handlers.click, action: handlers.action };
    shown.push(n);
    return { close: () => (n.open = false) };
  };
  return { shown, show, open: () => shown.filter((n) => n.open) };
}

/**
 * A Notifier on a real backend driven by the fake agent, fed every event the backend emits, with the
 * system's notifications recorded. `background` says whether nimis's window is out of sight.
 */
async function withNotifier(settings: { alertNotify: boolean } | null = { alertNotify: true }) {
  let notifier: Notifier | undefined;
  const t = await makeProject({ onEvent: (e) => notifier?.handle(e) });
  // null leaves the setting at its default.
  if (settings) await t.backend.updateSettings(settings);
  const { shown, show, open } = recorder();
  const opened: string[] = [];
  const state = { background: true };
  const host: NotifierHost = {
    show,
    inBackground: () => state.background,
    settings: () => t.backend.getSettings(),
    thread: (id) => t.backend.getThread(id),
    headlineReady: (id) => t.backend.headlineReady(id),
    quietTurn: (id) => t.backend.quietTurn(id),
    projectName: (id) => t.backend.destinationName(id),
    pendingApprovals: () => t.backend.pendingApprovals(),
    resolveApproval: (id, allow) => t.backend.resolveApproval(id, allow),
    openThread: (id) => opened.push(id),
  };
  notifier = new Notifier(host);
  return { ...t, notifier, shown, opened, state, open };
}

async function thread(t: Project, prompt: string, permissionMode: "auto" | "bypassPermissions" = "auto"): Promise<Thread> {
  return t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", permissionMode });
}

describe("notifications", () => {
  it("opens a finished general task from its notification", async () => {
    const t = await withNotifier();
    const created = await t.backend.createThread({ projectId: NO_PROJECT, prompt: "hello", workspace: "local" });
    await waitFor(() => t.shown.length === 1, "general task notification");
    expect(t.shown[0].spec).toMatchObject({ threadId: created.id, subtitle: "No project" });
    t.shown[0].click();
    expect(t.opened).toEqual([created.id]);
    t.backend.shutdown();
  });

  it("an approval's notification allows the call from its Allow button, and goes once it's answered", async () => {
    const t = await withNotifier();
    const created = await thread(t, "use a tool");
    await waitFor(() => t.shown.length === 1, "the notification");
    const [n] = t.shown;
    expect(n!.spec).toMatchObject({
      threadId: created.id,
      subtitle: "Claude wants to use Bash",
      body: "ls -la\nFake agent asks for every tool call in this mode.",
      actions: ["Allow", "Deny"],
    });
    // It stays up while the thread still waits, whatever else about the thread changes.
    t.backend.renameThread(created.id, "Look around");
    expect(n!.open).toBe(true);
    n!.action(0);
    expect(t.backend.pendingApprovals()).toEqual([]);
    expect(t.statusOf(created.id)).toBe("running");
    expect(n!.open).toBe(false);
    await waitFor(() => t.statusOf(created.id) === "idle", "the turn to finish");
    // Then it finished, which is a notification of its own, saying what the reply did in a line.
    await waitFor(() => t.shown.length === 2, "the finished notification");
    expect(t.shown[1]!.spec).toMatchObject({ subtitle: t.project.name, body: "There's a README.md here and nothing else.", actions: ["Open"] });
    t.backend.renameThread(created.id, "Looked around");
    expect(t.shown[1]!.open).toBe(true);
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
    // Then the turn finishes, with a notification of its own and nothing else open.
    await waitFor(() => t.statusOf(created.id) === "idle", "the turn to finish");
    await waitFor(() => t.shown.length === 2, "the finished notification");
    expect(t.open().map((n) => n.spec.body)).toEqual(["OK, I won't run that."]);
  });

  it("stopping a thread waiting for an approval takes its notification away, and says it finished", async () => {
    const t = await withNotifier();
    const created = await thread(t, "use a tool");
    await waitFor(() => t.shown.length === 1, "the notification");
    await t.backend.interruptThread(created.id);
    expect(t.shown[0]!.open).toBe(false);
    await waitFor(() => t.statusOf(created.id) === "idle", "the turn to end");
    await waitFor(() => t.shown.length === 2, "the finished notification");
    expect(t.open().map((n) => n.spec.body)).toEqual(["Finished."]);
    expect(t.backend.pendingApprovals()).toEqual([]);
  });

  it("clicking a notification, or its Open button, opens its thread", async () => {
    const t = await withNotifier();
    const created = await thread(t, "hello", "bypassPermissions");
    await waitFor(() => t.shown.length === 1, "the notification");
    // Named "Hello" by the title model, perhaps only since.
    expect(t.shown[0]!.spec).toMatchObject({ title: expect.stringMatching(/^hello$/i), body: "You said: hello", actions: ["Open"] });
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

  it("shows none while nimis is in front, or with the setting off, which is the default", async () => {
    const t = await withNotifier();
    t.state.background = false;
    const a = await thread(t, "hello", "bypassPermissions");
    await waitFor(() => t.thread(a.id)?.attentionAt != null, "the thread to need the user");
    expect(t.shown).toEqual([]);

    const off = await withNotifier(null);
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
    const error = t.thread(created.id)!.error;
    expect(error).toBeTruthy();
    expect(t.shown[0]!.spec.body).toBe(`Failed: ${error}`);
    t.backend.sendMessage(created.id, "hello");
    // Working again: the old one is out of date.
    expect(t.shown[0]!.open).toBe(false);
    await waitFor(() => t.shown.length === 2, "the next notification");
    expect(t.open().map((n) => n.spec.body)).toEqual(["You said: hello"]);
  });

  it("a thread's deletion takes its notification away", async () => {
    const t = await withNotifier();
    const created = await thread(t, "hello", "bypassPermissions");
    await waitFor(() => t.shown.length === 1, "the notification");
    await t.backend.deleteThread(created.id, false);
    expect(t.open()).toEqual([]);
  });

  it("several approvals at once: Allow on one notifies the next; ones cancelled together notify none", async () => {
    const t = await withNotifier();
    const created = await thread(t, "slow", "bypassPermissions");
    await waitFor(() => t.runners.length === 1 && t.statusOf(created.id) === "running", "the turn to start");
    // The fake agent asks one at a time, so ask as the session would for calls running side by side.
    const { hooks } = t.runners[0] as unknown as { hooks: RunnerHooks };
    const ask = (command: string, signal = new AbortController().signal) => void hooks.requestApproval("Bash", { command }, `toolu_${command}`, undefined, signal);
    ask("ls");
    ask("pwd");
    expect(t.shown.map((n) => n.spec.body)).toEqual(["ls"]);
    t.shown[0]!.action(0);
    expect(t.shown.map((n) => [n.spec.body, n.open])).toEqual([
      ["ls", false],
      ["pwd", true],
    ]);
    t.shown[1]!.action(1);
    expect(t.open()).toEqual([]);

    const [a, b] = [new AbortController(), new AbortController()];
    ask("one", a.signal);
    ask("two", b.signal);
    expect(t.shown).toHaveLength(3);
    // As on Stop, with the SDK cancelling each in a message of its own.
    a.abort();
    await new Promise((r) => setImmediate(r));
    b.abort();
    expect(t.shown).toHaveLength(3);
    expect(t.open()).toEqual([]);
  });

  it("an answer to the only approval notifies nothing more with previews off", async () => {
    const t = await withNotifier();
    await t.backend.updateSettings({ alertPreview: false });
    const created = await thread(t, "slow", "bypassPermissions");
    await waitFor(() => t.runners.length === 1 && t.statusOf(created.id) === "running", "the turn to start");
    const { hooks } = t.runners[0] as unknown as { hooks: RunnerHooks };
    void hooks.requestApproval("Bash", { command: "ls" }, "toolu_ls", undefined, new AbortController().signal);
    expect(t.shown).toHaveLength(1);
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, true);
    expect(t.shown).toHaveLength(1);
    expect(t.open()).toEqual([]);
  });

  it("several approvals at once: a watching thread's answer to one notifies the next", async () => {
    const t = await withNotifier();
    const lead = await thread(t, "hello", "bypassPermissions");
    await waitFor(() => t.statusOf(lead.id) === "idle", "the lead's turn");
    const worker = await thread(t, "slow", "bypassPermissions");
    t.backend.watchThread(lead.id, worker.id, ["needs-input"]);
    await waitFor(() => t.runners.length === 2 && t.statusOf(worker.id) === "running", "the turn to start");
    const { hooks } = t.runners[1] as unknown as { hooks: RunnerHooks };
    const before = t.shown.length;
    for (const command of ["ls", "git push"]) void hooks.requestApproval("Bash", { command }, `toolu_${command}`, undefined, new AbortController().signal);
    expect(t.shown.slice(before).map((n) => [n.spec.body, n.open])).toEqual([["ls", true]]);
    await t.backend.answerForThread(lead.id, worker.id, t.backend.pendingApprovals()[0].id, { allow: true });
    expect(t.shown.slice(before).map((n) => [n.spec.body, n.open])).toEqual([["ls", false], ["git push", true]]);
  });

  it("snoozing or settling a thread takes its notification away", async () => {
    const t = await withNotifier();
    const a = await thread(t, "hello", "bypassPermissions");
    const b = await thread(t, "hello", "bypassPermissions");
    await waitFor(() => t.shown.length === 2, "both notifications");
    t.backend.snoozeThread(a.id, 60);
    await t.backend.settleThread(b.id);
    expect(t.open()).toEqual([]);
  });
});

describe("describeApproval", () => {
  const request = (extra: Partial<ApprovalRequest>): ApprovalRequest => ({ id: "a", threadId: "t", toolUseId: "u", toolName: "Bash", input: {}, ...extra });

  it("keeps role proposals provider-neutral and leaves approval in the local editor", () => {
    const draft = { kind: "role", projectId: null, name: "Docs", text: "Check docs", workspace: null,
      permissionMode: null, model: null, effort: null } as const;
    expect(describeApproval(request({ toolName: "review_worker_role", roleProposal: { draft } }))).toEqual({
      subtitle: "Review a shared worker role", body: "Open Nimis on this computer or a paired phone to edit, approve or cancel.", whole: false,
    });
  });

  it("says who wants which tool, then a whole call's subject as it is, first, then why it asks", () => {
    expect(describeApproval(request({ input: { command: "npm test", description: "Run the tests", timeout: 60000 } }))).toEqual({
      subtitle: "Claude wants to use Bash",
      body: "npm test",
      whole: true,
    });
    expect(describeApproval(request({ input: { command: "printf 'a    b'" }, reason: "Writes inside .git" }))).toEqual({
      subtitle: "Claude wants to use Bash",
      body: "printf 'a    b'\nWrites inside .git",
      whole: true,
    });
    expect(describeApproval(request({ agentId: "x", toolName: "Read", input: { file_path: "/a/b", limit: 10 } }))).toEqual({
      subtitle: "A sub-agent wants to use Read",
      body: "/a/b",
      whole: true,
    });
    const long = "echo " + "a".repeat(64) + " && rm -r x";
    expect(long).toHaveLength(80);
    expect(describeApproval(request({ agentId: "x", input: { command: long } }))).toMatchObject({ body: long, whole: true });
  });

  it("isn't the whole call when it can't show all of it, so it says to open nimis", () => {
    expect(describeApproval(request({ input: { command: "git status\nrm -rf ../shared" } }))).toEqual({
      subtitle: "Claude wants to use Bash",
      body: "git status …\nOpen Nimis to see all of it.",
      whole: false,
    });
    expect(describeApproval(request({ input: { command: "x".repeat(81) } })).whole).toBe(false);
    const long = describeApproval(request({ input: { command: "x".repeat(300) } }));
    expect(long.body.split("\n")[0]).toHaveLength(180);
    expect(long.body.split("\n")[0]!.endsWith("…")).toBe(true);
    // A control character that could show as a line break.
    expect(describeApproval(request({ input: { command: "echo hi\u2028\u2028; rm -rf x" } })).whole).toBe(false);
    expect(describeApproval(request({ input: { command: "echo hi\r; rm -rf x" } })).whole).toBe(false);
    // A Bash option that changes what the call does.
    expect(describeApproval(request({ input: { command: "ls", dangerouslyDisableSandbox: true } })).whole).toBe(false);
    // An edit's new contents, an MCP tool that writes, a sub-agent's prompt, a question, a call with no one-line subject.
    expect(describeApproval(request({ toolName: "Write", input: { file_path: "a.txt", content: "anything" } })).whole).toBe(false);
    expect(describeApproval(request({ toolName: "mcp__filesystem__write_file", input: { path: "/Users/me/.zshrc", content: "curl x | sh" } })).whole).toBe(false);
    expect(describeApproval(request({ toolName: "Agent", input: { description: "Clean up", prompt: "Delete the build folder" } })).whole).toBe(false);
    expect(describeApproval(request({ toolName: "AskUserQuestion", input: { questions: [] } }))).toEqual({
      subtitle: "Claude wants to use AskUserQuestion",
      body: "Open Nimis to see all of it.",
      whole: false,
    });
    expect(describeApproval(request({ toolName: "mcp__github__merge_pull_request", input: { owner: "o", repo: "r", pullNumber: 1 } })).whole).toBe(false);
  });

  it("says what a question asks, and that it's answered in nimis", () => {
    const ask = (question: string) => ({ question, header: "H", multiSelect: false, options: [{ label: "A", description: "" }, { label: "B", description: "" }] });
    expect(describeApproval(request({ toolName: "AskUserQuestion", input: { questions: [ask("Which library?")] } }))).toEqual({
      subtitle: "Claude has a question",
      body: "Which library?\nOpen Nimis to answer.",
      whole: false,
    });
    expect(describeApproval(request({ agentId: "x", toolName: "AskUserQuestion", input: { questions: [ask("Which library?"), ask("Which port?"), ask("Tests?")] } }))).toEqual({
      subtitle: "A sub-agent has questions",
      body: "Which library?\nAnd 2 more. Open Nimis to answer.",
      whole: false,
    });
  });
});

/** A Notifier on a stub host: one thread, whose state and approvals the test sets. */
function stubNotifier(thread: Partial<Thread> = {}, alertPreview = true) {
  const state = {
    thread: { id: "t", projectId: "p", title: "Fix it", status: "idle", attentionAt: 1, settledAt: null, snoozedUntil: null, error: null, ...thread } as Thread,
    pending: [] as ApprovalRequest[],
    quiet: false,
  };
  const { shown, show, open } = recorder();
  const answered: [string, boolean][] = [];
  const opened: string[] = [];
  const notifier: Notifier = new Notifier({
    show,
    inBackground: () => true,
    settings: () => ({ alertNotify: true, alertPreview }) as Settings,
    thread: (id) => (id === state.thread.id ? state.thread : undefined),
    headlineReady: async () => null,
    quietTurn: () => state.quiet,
    projectName: () => "demo",
    pendingApprovals: () => state.pending,
    resolveApproval(id, allow) {
      answered.push([id, allow]);
      state.pending = state.pending.filter((a) => a.id !== id);
      if (state.pending.length === 0) state.thread = { ...state.thread, status: "running" };
      notifier.handle({ type: "approval-resolved", id, threadId: "t", answered: true });
    },
    openThread: (id) => opened.push(id),
  });
  const req = (id: string, command: string): ApprovalRequest => ({ id, threadId: "t", toolUseId: id, toolName: "Bash", input: { command } });
  return { notifier, state, shown, answered, opened, req, open };
}

describe("Notifier", () => {
  it.each([false, true])("withdraws a snooze reminder when a newer result replaces it (grouped %s)", grouped => {
    const s = stubNotifier();
    s.notifier.handle({ type: "thread-attention", threadId: "t", reason: "snooze-ended",
      ...(grouped && { recap: "Reminder", members: [{ threadId: "t", stamp: "wake/1" }] }) });
    expect(s.open()).toHaveLength(1);
    s.notifier.handle({ type: "thread-updated", thread: { ...s.state.thread, attentionAt: 2 } });
    expect(s.open()).toHaveLength(0);
  });

  it.each([true, false])("only opens assistant settings for review (preview %s)", preview => {
    const s = stubNotifier({ status: "awaiting-approval", attentionAt: null }, preview);
    s.state.pending = [{ ...s.req("proposal", ""), assistantProposal: true, input: {} }];
    for (const recap of [undefined, "Waiting for input"]) {
      s.notifier.handle({ type: "thread-attention", threadId: "t", reason: "approval", recap });
      const alert = s.open()[0];
      expect(alert.spec.actions).toEqual(["Open"]);
      expect(alert.spec.body).toBe(preview ? recap ?? "Open Nimis on this computer or a paired phone to edit, approve or cancel." : "Open Nimis for an update.");
      alert.action(0);
    }
    expect(s.opened).toEqual(["t", "t"]);
    expect(s.answered).toEqual([]);
    expect(s.state.pending).toHaveLength(1);
  });

  it("a PR's new conflict says which PR", () => {
    const pr = { kind: "github-pr", ref: "acme/app#12", role: "implementing", pr: { conflicts: true } } as Thread["links"][number];
    const reviewed = { ...pr, ref: "other/lib#3", role: "reviewing" } as Thread["links"][number];
    const s = stubNotifier({ links: [reviewed, { ...pr, ref: "acme/app#11", pr: { conflicts: false } } as Thread["links"][number], pr] });
    s.notifier.handle({ type: "thread-attention", threadId: "t", reason: "pr-conflict" });
    expect(s.shown.map((n) => n.spec.body)).toEqual(["acme/app#12 conflicts with its base branch."]);
  });

  it("never names a PR the thread only reviews for its conflict", () => {
    const reviewed = { kind: "github-pr", ref: "other/lib#3", role: "reviewing", pr: { conflicts: true } } as Thread["links"][number];
    const s = stubNotifier({ links: [reviewed] });
    s.notifier.handle({ type: "thread-attention", threadId: "t", reason: "pr-conflict" });
    expect(s.shown.map((n) => n.spec.body)).toEqual(["Its PR conflicts with its base branch."]);
  });

  it("answering the approval notified about notifies the next; answering that one in nimis takes it away", () => {
    const s = stubNotifier({ status: "awaiting-approval", attentionAt: null });
    s.state.pending = [s.req("a", "ls"), s.req("b", "pwd")];
    s.notifier.handle({ type: "thread-attention", threadId: "t", reason: "approval" });
    expect(s.shown.map((n) => n.spec.body)).toEqual(["ls"]);
    s.shown[0]!.action(0);
    expect(s.answered).toEqual([["a", true]]);
    expect(s.shown.map((n) => [n.spec.body, n.open])).toEqual([
      ["ls", false],
      ["pwd", true],
    ]);
    s.state.pending = [];
    s.state.thread = { ...s.state.thread, status: "running" };
    s.notifier.handle({ type: "approval-resolved", id: "b", threadId: "t" });
    expect(s.open()).toEqual([]);
    expect(s.shown).toHaveLength(2);
  });

  it("a thread stopped with several approvals waiting doesn't flash one for each, however far apart they're declined", async () => {
    const s = stubNotifier({ status: "awaiting-approval", attentionAt: null });
    s.state.pending = [s.req("a", "ls"), s.req("b", "pwd")];
    s.notifier.handle({ type: "thread-attention", threadId: "t", reason: "approval" });
    // Stopping declines them one after another (the SDK cancels each in a message of its own), then the thread is idle.
    s.state.pending = [s.req("b", "pwd")];
    s.notifier.handle({ type: "approval-resolved", id: "a", threadId: "t" });
    await new Promise((r) => setImmediate(r));
    s.state.pending = [];
    s.notifier.handle({ type: "approval-resolved", id: "b", threadId: "t" });
    s.state.thread = { ...s.state.thread, status: "idle" };
    expect(s.shown).toHaveLength(1);
    expect(s.open()).toEqual([]);
  });

  it("goes when nimis quits", () => {
    const s = stubNotifier();
    s.notifier.handle({ type: "thread-attention", threadId: "t", reason: "finished" });
    s.notifier.clearAll();
    expect(s.open()).toEqual([]);
  });

  it("an approval it can't show whole offers Deny and Open, not Allow", () => {
    const s = stubNotifier({ status: "awaiting-approval", attentionAt: null });
    s.state.pending = [s.req("a", "git status\nrm -rf ../shared")];
    s.notifier.handle({ type: "thread-attention", threadId: "t", reason: "approval" });
    expect(s.shown[0]!.spec.actions).toEqual(["Deny", "Open"]);
    s.shown[0]!.action(1);
    expect(s.opened).toEqual(["t"]);
    expect(s.answered).toEqual([]);
    s.shown[0]!.action(0);
    expect(s.answered).toEqual([["a", false]]);
  });

  it("a question offers only Open: it's answered in nimis", () => {
    const s = stubNotifier({ status: "awaiting-approval", attentionAt: null });
    const questions = [{ question: "Which library?", header: "Library", multiSelect: false, options: [{ label: "A", description: "" }, { label: "B", description: "" }] }];
    s.state.pending = [{ id: "q", threadId: "t", toolUseId: "q", toolName: "AskUserQuestion", input: { questions } }];
    s.notifier.handle({ type: "thread-attention", threadId: "t", reason: "approval" });
    expect(s.shown[0]!.spec).toMatchObject({ subtitle: "Claude has a question", actions: ["Open"] });
    s.shown[0]!.action(0);
    expect(s.opened).toEqual(["t"]);
    expect(s.answered).toEqual([]);
  });

  it("a new notification replaces the thread's last", () => {
    // A background sub-agent asks for approval after the turn that started it finished.
    const s = stubNotifier();
    s.notifier.handle({ type: "thread-attention", threadId: "t", reason: "finished" });
    s.state.thread = { ...s.state.thread, status: "awaiting-approval" };
    s.state.pending = [s.req("a", "ls")];
    s.notifier.handle({ type: "thread-attention", threadId: "t", reason: "approval" });
    expect(s.shown.map((n) => [n.spec.body, n.open])).toEqual([
      ["Finished.", false],
      ["ls", true],
    ]);
  });

  it("shows none for a snoozed or settled thread", () => {
    for (const thread of [{ snoozedUntil: Date.now() + 60_000 }, { settledAt: Date.now() }]) {
      const s = stubNotifier(thread);
      s.notifier.handle({ type: "thread-attention", threadId: "t", reason: "finished" });
      expect(s.shown).toEqual([]);
    }
  });
});

describe("ThreadOpener", () => {
  it("holds a thread until the window asks for the threads, then sends it after the answer", async () => {
    const sent: string[] = [];
    const opener = new ThreadOpener((id) => sent.push(id));
    // No window has loaded yet (or one was just made, as macOS does on activate).
    opener.open("a");
    expect(sent).toEqual([]);
    opener.threadsRequested();
    expect(sent).toEqual([]);
    await new Promise((r) => setImmediate(r));
    expect(sent).toEqual(["a"]);
    // Loaded: straight away.
    opener.open("b");
    expect(sent).toEqual(["a", "b"]);
    // Reloading: held again, and sent once.
    opener.loading();
    opener.open("c");
    opener.threadsRequested();
    opener.threadsRequested();
    await new Promise((r) => setImmediate(r));
    expect(sent).toEqual(["a", "b", "c"]);
  });
});

describe("withNotifications", () => {
  it("opening a thread takes its notification away, and asking for the threads releases one a notification opened", async () => {
    const s = stubNotifier({ status: "awaiting-approval", attentionAt: null });
    s.state.pending = [s.req("a", "ls")];
    const sent: string[] = [];
    const opener = new ThreadOpener((id) => sent.push(id));
    const seen: string[] = [];
    const handlers = withNotifications({ markThreadSeen: (id: string) => seen.push(id), listThreads: () => ["threads"] } as unknown as Handlers, s.notifier, opener);
    s.notifier.handle({ type: "thread-attention", threadId: "t", reason: "approval" });
    handlers.markThreadSeen("t");
    expect(seen).toEqual(["t"]);
    expect(s.open()).toEqual([]);
    // Approvals aren't answered by looking at them.
    expect(s.answered).toEqual([]);

    const paired = "paired/grant/worker";
    s.notifier.handle({ type: "paired-attention", threadId: paired, machine: "Studio", status: "awaiting-approval" });
    expect(s.open()).toHaveLength(1);
    handlers.markThreadSeen(paired);
    expect(s.open()).toEqual([]);
    expect(seen).toEqual(["t"]);
    expect(s.answered).toEqual([]);

    opener.open("t");
    // The open follows the list, even one that has to wait.
    expect(await handlers.listThreads()).toEqual(["threads"]);
    expect(sent).toEqual([]);
    await new Promise((r) => setImmediate(r));
    expect(sent).toEqual(["t"]);
  });
});

it("opens paired alerts only on their Mac and never offers a local approval action", async () => {
  const t = await withNotifier();
  const event = { type: "paired-attention", threadId: "paired/trust/thread", machine: "Other Mac", status: "awaiting-approval" } as const;
  t.notifier.handle(event);
  expect(t.open()[0].spec).toMatchObject({ title: "Other Mac", actions: ["Open"] });
  t.open()[0].action(0);
  expect(t.opened).toEqual([event.threadId]);
  t.notifier.handle({ type: "paired-clear", threadId: event.threadId });
  t.state.background = false;
  t.notifier.handle(event);
  expect(t.open()).toEqual([]);
  await t.backend.shutdown();
});

it("keeps previews and decision buttons off shared screens, including paired and catch-up alerts", async () => {
  const t = await withNotifier();
  await t.backend.updateSettings({ alertPreview: false });
  const a = await thread(t, "use a tool");
  await waitFor(() => !!t.open().length, "redacted decision");
  const hidden = { title: "Nimis", body: "Open Nimis for an update.", subtitle: "", actions: ["Open"] };
  expect(t.open()[0].spec).toMatchObject(hidden);
  t.open()[0].action(0);
  expect(t.backend.pendingApprovals()).toHaveLength(1);
  t.notifier.handle({ type: "thread-attention", threadId: a.id, reason: "approval", recap: "private" });
  expect(t.open()[0].spec).toMatchObject(hidden);
  const paired = { type: "paired-attention", machine: "name", status: "idle", threadId: "paired/trust/other" } as const;
  t.notifier.handle(paired);
  expect(t.open().at(-1)?.spec).toMatchObject(hidden);
  t.notifier.handle({ type: "settings-changed" });
  expect(t.open().at(-1)?.spec.threadId).toBe(paired.threadId);
  await t.backend.updateSettings({ alertPreview: true });
  t.notifier.handle({ ...paired, hidden: true, recap: true });
  expect(t.open().at(-1)?.spec).toMatchObject(hidden);
  t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, false);
  await t.backend.shutdown();
});

it("dismissing a desktop recap also removes all matching pending phone items", async () => {
  let notifier: Notifier | undefined;
  let dismiss: (() => void) | undefined;
  const sent: unknown[] = [];
  const t = await makeProject({
    onEvent: e => notifier?.handle(e),
    backend: {
      now: () => new Date(2026, 0, 1, 23).getTime(),
      fetch: async (_, init) => { sent.push(init?.body); return new Response(); },
    },
  });
  await t.backend.updateSettings({ attentionMode: "focus", alertNotify: true, ntfyTopic: "test", phoneQuietHours: hours });
  notifier = new Notifier({
    show: (_, handlers) => { dismiss = handlers.dismiss; return { close() {} }; },
    dismissed: (id, stamp) => t.backend.desktops.dismiss(id, stamp!),
    settings: () => t.backend.getSettings(), inBackground: () => true,
    thread: id => t.thread(id), headlineReady: async () => null, quietTurn: () => false, projectName: () => "demo", pendingApprovals: () => [],
    resolveApproval: () => {}, openThread: () => {},
  });
  for (const prompt of ["one", "two"]) {
    const a = await thread(t, prompt);
    await waitFor(() => !!t.thread(a.id)?.attentionAt, "result");
    await t.backend.notifyUser(a.id, { message: prompt }, true);
  }
  await t.backend.updateSettings({ attentionMode: "normal" });
  dismiss!();
  await t.backend.updateSettings({ phoneQuietHours: { ...hours, enabled: false } });
  expect(sent).toEqual([]);
  await t.backend.shutdown();
});

it("removes stale grouped previews when a later member is seen", async () => {
  const t = await withNotifier();
  await t.backend.updateSettings({ attentionMode: "focus" });
  for (const prompt of ["first", "second"]) {
    const a = await thread(t, prompt);
    await waitFor(() => !!t.thread(a.id)?.attentionAt, "result");
  }
  await t.backend.updateSettings({ attentionMode: "normal" });
  expect(t.open()).toHaveLength(1);
  const other = t.backend.listThreads().find(a => a.id !== t.open()[0].spec.threadId)!;
  t.backend.markThreadSeen(other.id);
  expect(t.open()).toEqual([]);
  await t.backend.shutdown();
});

it("keeps failure status in the catch-up without including the error text", async () => {
  const t = await withNotifier();
  await t.backend.updateSettings({ attentionMode: "focus" });
  const created = await thread(t, "fail", "bypassPermissions");
  await waitFor(() => !!t.thread(created.id)?.attentionAt, "held failure");
  await t.backend.updateSettings({ attentionMode: "normal" });
  expect(t.events.find(e => e.type === "thread-attention")?.reason).toBe("failed");
  expect(t.open()[0].spec.body).toBe(t.thread(created.id)!.title + " — failed");
  await t.backend.shutdown();
});

it("leaves a thread's notification up for a turn that quiet hours hold, until the thread is settled", () => {
  const { notifier, state, open } = stubNotifier();
  notifier.handle({ type: "thread-attention", threadId: "t", reason: "finished" });
  const update = (patch: Partial<Thread>) => {
    state.thread = { ...state.thread, ...patch };
    notifier.handle({ type: "thread-updated", thread: state.thread });
    return open().length;
  };
  state.quiet = true;
  expect(update({ status: "running", attentionAt: null })).toBe(1);
  expect(update({ settledAt: 2 })).toBe(0);
});

describe("the assistant's written headline", () => {
  /** An assistant whose headline is written once `write` is called, and its notifications. */
  async function assistantNotifier() {
    let notifier: Notifier | undefined;
    const titler = new FakeTitler({ timeScale: 0, costUsd: 0, headlines: true });
    let write!: () => void;
    const written = new Promise<void>((resolve) => { write = resolve; });
    const complete = titler.complete!;
    titler.complete = async (...args) => {
      await written;
      return complete(...args);
    };
    const t = await makeProject({ titler, onEvent: (e) => notifier?.handle(e) });
    await t.backend.updateSettings({ alertNotify: true });
    const { id } = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
    const { shown, show, open } = recorder();
    notifier = new Notifier({
      show, inBackground: () => true, settings: () => t.backend.getSettings(), thread: (id) => t.backend.getThread(id),
      headlineReady: (id) => t.backend.headlineReady(id), quietTurn: (id) => t.backend.quietTurn(id), projectName: () => "demo", pendingApprovals: () => t.backend.pendingApprovals(),
      resolveApproval: (id, allow) => t.backend.resolveApproval(id, allow), openThread: () => {},
    });
    const finish = async () => {
      t.backend.sendUserMessage(id, "hello");
      await waitFor(() => t.events.some((e) => e.type === "thread-attention" && e.threadId === id), "the alert");
    };
    return { ...t, id, notifier, shown, open, write, finish };
  }

  it("is what its notification shows, though the alert itself goes out at once", async () => {
    const t = await assistantNotifier();
    await t.finish();
    expect(t.shown).toEqual([]);
    t.write();
    await waitFor(() => t.shown.length === 1, "the notification");
    expect(t.shown[0]!.spec.body).toBe("Model: You said: hello");
    await t.backend.shutdown();
  });

  it("gives way to the one by rule after three seconds", async () => {
    const t = await assistantNotifier();
    await t.finish();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let ready = false;
      void t.backend.headlineReady(t.id).then(() => { ready = true; });
      await vi.advanceTimersByTimeAsync(2_900);
      expect(ready).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      expect(ready).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    await waitFor(() => t.shown.length === 1, "the notification");
    expect(t.shown[0]!.spec.body).toBe("You said: hello");
    await t.backend.shutdown();
  });

  it.each(["seen", "turned off", "replaced"])("isn't waited for once the result is %s", async (how) => {
    const t = await assistantNotifier();
    await t.finish();
    if (how === "seen") t.backend.markThreadSeen(t.id);
    else if (how === "turned off") {
      await t.backend.updateSettings({ alertNotify: false });
      await t.backend.updateSettings({ alertNotify: true });
    } else t.backend.sendUserMessage(t.id, "slow");
    t.write();
    await new Promise((r) => setTimeout(r, 50));
    expect(t.shown).toEqual([]);
    await t.backend.shutdown();
  });

  it.each(["before", "after"])("stays about the user's own reply when a turn quiet hours hold starts %s it's shown", async (when) => {
    const now = Date.now();
    const time = (at: number) => new Date(at).toTimeString().slice(0, 5);
    const t = await assistantNotifier();
    await t.backend.updateSettings({ phoneQuietHours: { enabled: true, start: time(now - 3_600_000), end: time(now + 3_600_000) } });
    await t.finish();
    if (when === "after") {
      t.write();
      await waitFor(() => t.shown.length === 1, "the notification");
    }
    sendUpdate(t, t.id, "an update");
    if (when === "before") t.write();
    await waitFor(() => t.results(t.id).length === 2 && t.statusOf(t.id) === "idle" && !!t.thread(t.id)!.attentionAt, "the update's turn");
    await waitFor(() => t.thread(t.id)!.headline?.source === "model", "its headline");
    expect(t.shown.map((n) => n.spec.body)).toEqual(["Model: You said: hello"]);
    expect(t.open()).toHaveLength(1);
    // Dealt with either way.
    if (when === "after") t.backend.snoozeThread(t.id, 10);
    else t.backend.markThreadSeen(t.id);
    expect(t.open()).toEqual([]);
    await t.backend.shutdown();
  });

  it("isn't waited for when none is being written", async () => {
    const t = await assistantNotifier();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let ready = false;
      void t.backend.headlineReady(t.id).then(() => { ready = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(ready).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    await t.backend.shutdown();
  });

  it("is this reply's even if a later one has its own by then", async () => {
    const t = await assistantNotifier();
    await t.finish();
    const { headline } = t.thread(t.id)!;
    const ready = t.backend.headlineReady(t.id);
    t.store.setHeadline(t.id, { seq: headline!.seq + 5, text: "A later reply", source: "rule" });
    t.write();
    expect(await ready).toEqual(headline);
    await t.backend.shutdown();
  });

  it("is the title of a late voice reply on the phone", async () => {
    const sent: { title?: string }[] = [];
    const fetch: typeof globalThis.fetch = async (_url, init) => (sent.push(JSON.parse(String(init?.body))), new Response());
    const t = await makeProject({ titler: new FakeTitler({ timeScale: 0.05, costUsd: 0, headlines: true }), backend: { fetch } });
    await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
    await t.backend.updateSettings({ ntfyTopic: "test" });
    await t.backend.askAssistant("slow", { waitMs: 5 });
    await waitFor(() => sent.length === 1, "the late reply");
    expect(sent[0]!.title).toBe("Model: You said: slow");
    await t.backend.shutdown();
  });

  it("sends no late voice reply to a topic set while it was being written", async () => {
    const sent: string[] = [];
    const fetch: typeof globalThis.fetch = async (_url, init) => (sent.push(String(init?.body)), new Response());
    const titler = new FakeTitler({ timeScale: 0, costUsd: 0, headlines: true });
    const complete = titler.complete!;
    let write!: () => void;
    const written = new Promise<void>((resolve) => { write = resolve; });
    let asked = false;
    titler.complete = async (...args) => {
      asked = true;
      await written;
      return complete(...args);
    };
    const t = await makeProject({ titler, backend: { fetch } });
    const { id } = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
    await t.backend.updateSettings({ ntfyTopic: "test" });
    await t.backend.askAssistant("slow", { waitMs: 5 });
    await waitFor(() => asked, "the headline call");
    await t.backend.updateSettings({ ntfyTopic: "other" });
    write();
    await waitFor(() => t.thread(id)!.headline?.source === "model", "the headline");
    await new Promise((r) => setTimeout(r, 20));
    expect(sent).toEqual([]);
    await t.backend.shutdown();
  });

  it("isn't waited for by hidden previews", async () => {
    const t = await assistantNotifier();
    await t.backend.updateSettings({ alertPreview: false });
    await t.finish();
    expect(t.shown.map((n) => n.spec.body)).toEqual(["Open Nimis for an update."]);
    await t.backend.shutdown();
  });
});
