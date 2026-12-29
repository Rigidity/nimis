// What runs on which account, end to end on the fake agent (see accounts.ts for the accounts themselves).
import { existsSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { type AccountKey, accountName, automaticBlocked, threadAccount } from "@shared/accounts";
import { forkPoints } from "@shared/forks";
import { PROVIDERS, type ProviderId } from "@shared/providers";
import { DEFAULT_WORKER_MODELS } from "@shared/workerModels";
import { type CreateThreadInput, describeUsageStop, type ScheduleInput } from "@shared/types";
import { type FakeRunner, readFakeTranscript, resetFakeUsage, setFakeUsage } from "../sandbox/fakeRunner";
import { fakeSignIn } from "../sandbox/fakeSignIn";
import { FakeTitler } from "../sandbox/fakeTitler";
import { type BackendTestOptions, holdNextTurn, makeBackend, makeProject, makeRepo, waitFor } from "../test/helpers";
import { identityOf } from "./accounts";
import type { Backend, BackendOptions } from "./backend";
import { MIGRATIONS } from "./db";
import { withoutAccountNames } from "./desktopView";
import { nimisMcp, receiveSchedule } from "./mcp";
import type { Titler } from "./titler";

const MODELS: Record<ProviderId, string> = { claude: "claude-sonnet-5-6", codex: "gpt-6-luna" };
const PROVIDER_LIST = ["claude", "codex"] as const;

async function setup(options: BackendTestOptions = {}) {
  const t = await makeProject({ ...options, backend: { findAgent: () => "/fake/agent", ...options.backend } });
  onTestFinished(() => t.backend.shutdown());
  await t.backend.updateSettings({ providers: ["claude", "codex"], autoTitle: false });
  return { ...t, ...actions(t) };
}

/** The same for a backend that opened another's database. */
function actions(t: Awaited<ReturnType<typeof makeBackend>>) {
  const { backend } = t;
  const [project] = backend.listProjects();
  const input = (provider: ProviderId, over: Partial<CreateThreadInput> = {}): CreateThreadInput =>
    ({ projectId: project.id, prompt: "quiet hello", workspace: "local", provider, model: MODELS[provider], permissionMode: "auto", ...over });
  const idle = (id: string) => waitFor(() => t.results(id).length > 0 && t.statusOf(id) === "idle", "the turn to end");
  return {
    input, idle,
    /** Adds a checked account, ticked for Automatic unless told not to. */
    async add(provider: ProviderId, label: string, automatic = true): Promise<AccountKey> {
      const key = backend.addAccount(provider, label);
      await backend.checkAccount(key);
      if (automatic) backend.updateAccount(key, { automatic: true });
      return key;
    },
    start: (provider: ProviderId, over?: Partial<CreateThreadInput>, from?: string) => backend.createThread(input(provider, over), from),
    /** A thread that keeps working until it's interrupted, at an approval. */
    async busy(provider: ProviderId, over: Partial<CreateThreadInput> = {}) {
      const { id } = await backend.createThread(input(provider, { prompt: "quiet: use a tool", ...over }));
      await waitFor(() => backend.pendingApprovals().some((a) => a.threadId === id), "the approval");
      return id;
    },
    async finished(provider: ProviderId, over: Partial<CreateThreadInput> = {}) {
      const { id } = await backend.createThread(input(provider, over));
      await idle(id);
      // The fake reports its own name as the model.
      t.store.updateThread(id, { model: MODELS[provider] });
      return id;
    },
    accountOf: (id: string) => threadAccount(t.thread(id)!),
    /** The account each session was started on, oldest first. */
    sessions: () => t.runners.map((r: FakeRunner) => r["hooks"].account?.key ?? null),
  };
}

const lastReply = (backend: Backend, id: string) => forkPoints(backend.getEvents(id), backend.getThread(id)!.provider).at(-1)!.seq;

describe("with only the existing sign-ins", () => {
  it.each(PROVIDER_LIST)("%s threads run as they always did", async (provider) => {
    const t = await setup();
    const id = await t.finished(provider);
    expect(t.thread(id)).not.toHaveProperty("account");
    expect(t.thread(id)).not.toHaveProperty("accountPinned");
    expect(t.sessions()).toEqual([null]);
    expect(t.backend.getSettings().accounts?.map((a) => a.key)).toEqual(["claude", "codex"]);
    expect(existsSync(join(t.dir, "accounts"))).toBe(process.platform === "linux");
  });
});

describe.each(PROVIDER_LIST)("two %s accounts", (provider) => {
  beforeEach(resetFakeUsage);

  it("work at the same time, each new thread going to the one with less to do", async () => {
    const t = await setup();
    const work = await t.add(provider, "Work");
    const ids = [await t.busy(provider), await t.busy(provider), await t.busy(provider), await t.busy(provider)];
    // Even, it's the first listed.
    expect(ids.map(t.accountOf)).toEqual([provider, work, provider, work]);
    expect(t.sessions()).toEqual([null, work, null, work]);
    expect(t.runners[1]["hooks"].account).toMatchObject({ provider, label: "Work", home: expect.stringContaining(work.split(":")[1]) });
    expect(ids.every((id) => t.backend.pendingApprovals().some((a) => a.threadId === id))).toBe(true);
    // Both of the existing sign-in's are done, so it's the one with less.
    for (const id of [ids[0], ids[2]]) await t.backend.interruptThread(id);
    await waitFor(() => t.statusOf(ids[2]) === "idle", "the stop");
    expect(t.accountOf(await t.finished(provider))).toBe(provider);
    // Work left in the background counts too.
    t.backend["tasks"].set(ids[0], new Map([["build", { active: true, backgrounded: true, parent: null, type: "command" } as never]]));
    t.backend["tasks"].set(ids[2], new Map([["build", { active: true, backgrounded: true, parent: null, type: "command" } as never]]));
    await t.backend.interruptThread(ids[1]);
    await waitFor(() => t.statusOf(ids[1]) === "idle", "the stop");
    expect(t.accountOf(await t.finished(provider))).toBe(work);
    // Another provider's accounts aren't involved.
    const other = provider === "claude" ? "codex" : "claude";
    expect(t.accountOf(await t.finished(other))).toBe(other);
  });

  it("leave one that isn't ticked to the user, and its threads' workers on it", async () => {
    const t = await setup();
    const personal = await t.add(provider, "Personal", false);
    await t.busy(provider);
    expect(t.accountOf(await t.finished(provider))).toBe(provider);
    const lead = await t.finished(provider, { account: personal });
    expect(t.thread(lead)).toMatchObject({ account: personal, accountPinned: true });
    const worker = await t.start(provider, {}, lead);
    expect(t.thread(worker.id)).toMatchObject({ account: personal, accountPinned: true });
    // Later unpinned work isn't mixed in: the user has to pick the account again.
    expect(t.accountOf((await t.start(provider)).id)).toBe(provider);
  });

  it("give a worker of an automatic thread to either, and one of a picked thread to its own", async () => {
    const t = await setup();
    const work = await t.add(provider, "Work");
    const lead = await t.finished(provider);
    expect(t.accountOf(lead)).toBe(provider);
    await t.busy(provider);
    expect(t.thread((await t.start(provider, {}, lead)).id)).toMatchObject({ account: work });
    const picked = await t.finished(provider, { account: provider });
    expect(t.thread(picked)).toMatchObject({ accountPinned: true });
    const worker = await t.start(provider, {}, picked);
    expect(t.accountOf(worker.id)).toBe(provider);
    expect(t.thread(worker.id)?.accountPinned).toBe(true);
  });

  it("refuse a pick of another provider's account, one that's gone, or one not checked yet", async () => {
    const t = await setup();
    const other = await t.add(provider === "claude" ? "codex" : "claude", "Other");
    await expect(t.start(provider, { account: other })).rejects.toThrow(`Pick a ${PROVIDERS[provider].label} account, or Automatic.`);
    await expect(t.start(provider, { account: `${provider}:nope` as AccountKey })).rejects.toThrow("The account this was set to use was removed. Pick another, or Automatic.");
    const unchecked = t.backend.addAccount(provider, "New");
    t.backend.updateAccount(unchecked, { automatic: true });
    await expect(t.start(provider, { account: unchecked })).rejects.toThrow(/\(New\) needs its sign-in checked/);
    await t.busy(provider);
    expect(t.accountOf(await t.finished(provider))).toBe(provider);
    expect(t.backend.listThreads()).toHaveLength(2);
  });
});

describe("a usage stop with two accounts", () => {
  beforeEach(resetFakeUsage);

  /** The user's own limit is 40%, which the Work account has gone past and the existing sign-in hasn't. */
  async function stopped(backend: BackendOptions = {}, provider: ProviderId = "claude") {
    const t = await setup({ backend });
    const work = await t.add(provider, "Work");
    await t.backend.updateSettings({ usageStopPercent: 40 });
    const burner = await t.finished(provider, { account: work });
    const own = await t.busy(provider);
    const held = await t.busy(provider);
    expect([own, held].map(t.accountOf)).toEqual([provider, work]);
    t.backend.sendMessage(held, "queued");
    setFakeUsage({ weekly: 0.5 }, work);
    t.backend.sendMessage(burner, "hello");
    await waitFor(() => t.statusOf(held) === "idle" && t.statusOf(burner) === "idle", "the account's threads to stop");
    return { ...t, work, own, held, burner };
  }

  it.each(PROVIDER_LIST)("stops only that %s account's threads, and says which", async (provider) => {
    const t = await stopped({}, provider);
    const name = `${PROVIDERS[provider].label} (Work)`;
    expect(t.backend.getEvents(t.held).at(-1)!.event).toMatchObject({ kind: "error", text: expect.stringContaining(`Nimis stopped ${name}'s threads: its weekly limit is at 50%`) });
    expect(t.backend.getQueue(t.held).paused).toContain(`${name}'s threads at the weekly usage limit`);
    expect(() => t.backend.sendMessage(t.held, "go on")).toThrow(`${name}'s threads: its weekly limit`);
    // The other carries on, with what it was doing and with more.
    expect(t.backend.pendingApprovals().map((a) => a.threadId)).toEqual([t.own]);
    const { id } = t.backend.pendingApprovals()[0];
    t.backend.resolveApproval(id, true);
    await t.idle(t.own);
    t.backend.sendMessage(t.own, "quiet again");
    await waitFor(() => t.results(t.own).length === 2, "another turn");
    expect(t.accountOf(await t.finished(provider))).toBe(provider);
  });

  it("stops naming that account's threads, and not the other's", async () => {
    const asked: { key: AccountKey | undefined; signal: AbortSignal }[] = [];
    const titler: Titler = { generate: (_context, signal, model) => new Promise((_, fail) => {
      asked.push({ key: model.login?.key, signal });
      signal.addEventListener("abort", () => fail(new Error("Stopped.")));
    }) };
    const t = await setup({ titler });
    const work = await t.add("claude", "Work");
    const ids = [await t.finished("claude", { account: "claude" }), await t.finished("claude", { account: work })];
    const naming = ids.map((id) => t.backend["retitle"](id, true).catch(() => null));
    await waitFor(() => asked.length === 2, "both to be named");
    t.backend.updateAccount(work, { off: true });
    expect(asked.map((a) => [a.key, a.signal.aborted])).toEqual([[undefined, false], [work, true]]);
    t.backend.updateAccount("claude", { off: true });
    await Promise.all(naming);
  });

  it("keeps new automatic work off it, but never moves work that belongs on it", async () => {
    const t = await stopped();
    // It has less to do than the existing sign-in, which has one at an approval.
    for (let i = 0; i < 2; i++) expect(t.accountOf(await t.finished("claude"))).toBe("claude");
    await expect(t.start("claude", { account: t.work })).rejects.toThrow(/Claude Code \(Work\)'s threads: its weekly limit/);
    const count = t.backend.listThreads().length;
    const refused = await nimisMcp(t.backend, t.burner).call("create_thread", { watch: [], prompt: "more", workspace: "local", provider: "claude" });
    expect(refused).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/\(Work\)'s threads: its weekly limit.*Report the blocked work/) }] });
    await expect(t.start("claude", { fork: { threadId: t.burner, seq: lastReply(t.backend, t.burner) } })).rejects.toThrow(/\(Work\)'s threads: its weekly limit/);
    expect(t.backend.listThreads()).toHaveLength(count);
    expect(t.accountOf(t.held)).toBe(t.work);
  });

  it("sends a worker to the rules' next choice, not to the provider's other account", async () => {
    const t = await stopped();
    const choice = (model: string) => ({ model, effort: "low" as const });
    await t.backend.updateSettings({ workerModels: { ...DEFAULT_WORKER_MODELS, enabled: true, simple: [choice(MODELS.claude), choice(MODELS.codex)], complex: [choice(MODELS.claude)], allowedModels: [MODELS.claude, MODELS.codex] } });
    const worker = async (lead: string) => {
      const made = await nimisMcp(t.backend, lead).call("create_thread", { watch: [], prompt: "quiet", workspace: "local", complexity: "simple", reason: "One line." });
      expect(made.isError, JSON.stringify(made.content)).toBeFalsy();
      const { id } = JSON.parse(made.content[0].text!);
      return t.accountOf(id);
    };
    expect(await worker(t.own)).toBe("claude");
    // On Codex now, but its Claude Code work still belongs on the stopped account.
    await t.backend.switchProvider(t.burner, { provider: "codex", model: MODELS.codex });
    t.backend.sendMessage(t.burner, "quiet hello");
    await waitFor(() => t.results(t.burner).length === 2 && t.statusOf(t.burner) === "idle", "the Codex turn");
    expect(await worker(t.burner)).toBe("codex");
  });

  it("starts nothing once every account Automatic can use is stopped, and says so", async () => {
    const t = await stopped();
    const personal = await t.add("claude", "Personal", false);
    setFakeUsage({ weekly: 0.6 });
    await t.start("claude", { prompt: "hello" });
    await waitFor(() => t.statusOf(t.own) === "idle", "the existing sign-in's threads to stop");
    const count = t.sessions().length;
    await expect(t.start("claude")).rejects.toThrow(/^Every Claude Code account that Automatic can use is stopped, as Settings say to at 40% of the weekly limit\. Claude Code \(Existing sign-in\) is at 60%\. Claude Code \(Work\) is at 50%\. New work can start/);
    expect(t.sessions()).toHaveLength(count);
    expect(t.sessions()).not.toContain(personal);
    // An account that's left out can still be picked, and the other provider still works.
    expect(t.accountOf(await t.finished("claude", { account: personal }))).toBe(personal);
    expect(t.accountOf(await t.finished("codex"))).toBe("codex");
    // The limit is one setting for them all: raised, both may start again.
    await t.backend.updateSettings({ usageStopPercent: 90 });
    expect(t.accountOf(await t.finished("claude"))).toBe("claude");
    t.backend.sendMessage(t.held, "quiet: carry on");
    await waitFor(() => t.results(t.held).length === 1, "the stopped thread's next turn");
    expect(t.accountOf(t.held)).toBe(t.work);
  });

  it("lifts for each account when its own week starts over", async () => {
    let clock = Date.now();
    const t = await stopped({ now: () => clock });
    const { resetsAt } = t.backend.getUsage()[t.work]!.windows.find((w) => w.id === "seven_day")!;
    clock = resetsAt! - 1;
    await expect(t.start("claude", { account: t.work })).rejects.toThrow(/weekly limit/);
    clock = resetsAt!;
    expect(t.accountOf(await t.finished("claude", { account: t.work }))).toBe(t.work);
  });

  it("lifts for one of two stopped accounts while the other's week goes on", async () => {
    let clock = Date.now();
    const t = await setup({ backend: { now: () => clock } });
    const work = await t.add("claude", "Work");
    await t.backend.updateSettings({ usageStopPercent: 40 });
    const week = (resetsAt: number) => ({ complete: false, windows: [{ id: "seven_day", utilization: 0.5, resetsAt, status: "allowed" as const }] });
    t.backend["recordPlanUsage"]("claude", week(clock + 2000));
    t.backend["recordPlanUsage"](work, week(clock + 1000));
    await expect(t.start("claude")).rejects.toThrow(/^Every Claude Code account/);
    clock += 1000;
    // It has no less to do than the first, which is still stopped.
    for (let i = 0; i < 2; i++) expect(t.accountOf(await t.finished("claude"))).toBe(work);
    await expect(t.start("claude", { account: "claude" })).rejects.toThrow(/weekly limit/);
    clock += 1000;
    expect(t.accountOf(await t.finished("claude"))).toBe("claude");
  });

  it("still stops an account whose name changes, by its new name", async () => {
    const t = await stopped();
    t.backend.updateAccount(t.work, { label: "Office" });
    expect(() => t.backend.sendMessage(t.held, "go on")).toThrow(/Claude Code \(Office\)'s threads: its weekly limit/);
  });
});

describe("a provider that refuses more work", () => {
  beforeEach(resetFakeUsage);

  it.each(PROVIDER_LIST)("isn't worked around on another %s account", async (provider) => {
    const t = await setup();
    const work = await t.add(provider, "Work");
    // Nimis's own stop is off. The existing sign-in is at its provider's limits, and Work has all of its left.
    setFakeUsage({ weekly: 1, fiveHour: 1 });
    const failed = await t.start(provider, { prompt: "apierror" });
    await waitFor(() => t.results(failed.id).length === 1, "the refusal");
    expect(t.results(failed.id)[0].ok).toBe(false);
    const usage = t.backend.getUsage()[provider]!;
    t.backend["recordPlanUsage"](provider, { windows: usage.windows.map((w) => ({ ...w, utilization: 1, status: "rejected" })), complete: false });
    // Quiet, so the fake reports no other usage.
    t.backend.sendMessage(failed.id, "quiet apierror again");
    await waitFor(() => t.results(failed.id).length === 2, "the second refusal");
    // Its thread stays where it is, and nothing is tried again elsewhere.
    expect(t.accountOf(failed.id)).toBe(provider);
    expect(new Set(t.sessions())).toEqual(new Set([null]));
    // New work goes by what's running, not by what's left.
    expect(t.backend.getUsage()[provider]!.windows.map((w) => [w.utilization, w.status])).toEqual(usage.windows.map(() => [1, "rejected"]));
    const next = await t.finished(provider);
    expect(t.accountOf(next)).toBe(provider);
    expect(t.sessions()).not.toContain(work);
  });
});

describe("an account's own state", () => {
  beforeEach(resetFakeUsage);

  it.each(["reaches the user's limit", "is turned off"] as const)("leaves what joined its threads' turns unread when it %s, and not what joined another's", async (how) => {
    const t = await setup();
    const work = await t.add("claude", "Work");
    const name = "Claude Code (Work)";
    await t.backend.updateSettings({ usageStopPercent: 40 });
    const news = (id: string, source: string) => t.backend["watchDelivery"].deliverWatchNews(id, [{ checks: true, event: "finished", source, key: source, line: `Checks passed on ${source}.`, urgent: false }] as never);
    const say = (id: string, text: string) => t.backend.sendUserMessage(id, text, undefined, false, undefined, true);
    const unread = (id: string) => [...t.backend.unreadMessages(id, 0).values()].map(({ event }) => event.text);
    const working = async (account: AccountKey) => {
      const id = await t.finished("claude", { account });
      const release = holdNextTurn(t.runners.at(-1)!);
      t.backend.sendUserMessage(id, "quiet: the task");
      say(id, "use tabs");
      news(id, "main");
      expect(t.backend.getQueue(id)).toMatchObject({ paused: null, items: [] });
      return { id, release };
    };
    const own = await working("claude");
    const held = await working(work);

    if (how === "is turned off") t.backend.updateAccount(work, { off: true });
    else t.backend["recordPlanUsage"](work, { complete: false, windows: [{ id: "seven_day", utilization: 0.5, resetsAt: Date.now() + 60_000, status: "allowed" }] });
    const pause = how === "is turned off" ? `${name} couldn't be used. Resume to send these once it can.` : `Nimis stopped ${name}'s threads at the weekly usage limit set in Settings.`;
    await waitFor(() => t.statusOf(held.id) === "idle", "its thread to stop");
    expect(unread(held.id)).toEqual(["use tabs", expect.stringContaining("Checks passed on main.")]);
    expect(t.backend.getQueue(held.id)).toMatchObject({ paused: pause, items: [{ text: expect.stringContaining("Checks passed on main.") }] });
    // What comes now waits for the account, or is refused by its name.
    news(held.id, "dev");
    expect(t.backend.getQueue(held.id)).toMatchObject({ paused: pause, items: [{ text: expect.stringMatching(/on main\.[^]*on dev\./) }] });
    expect(() => say(held.id, "and lint")).toThrow(name);
    const [uuid] = t.backend.unreadMessages(held.id, 0).keys();
    expect(() => t.backend.resendMessage(held.id, uuid)).toThrow(name);

    // The other account's turn goes on, and still takes more in.
    expect(t.statusOf(own.id)).toBe("running");
    say(own.id, "and lint");
    expect(t.backend.getQueue(own.id)).toMatchObject({ paused: null, items: [] });
    own.release();
    await waitFor(() => t.statusOf(own.id) === "idle", "the other account's turn");
    expect(unread(own.id)).toEqual([]);

    // Sent again once it can be, it's on the account it was meant for.
    if (how === "is turned off") t.backend.updateAccount(work, { off: false });
    else await t.backend.updateSettings({ usageStopPercent: 90 });
    const { length } = t.sessions();
    t.backend.resendMessage(held.id, uuid);
    await waitFor(() => t.sessions().length > length && t.statusOf(held.id) === "idle", "it to be sent again");
    expect(t.sessions().slice(length)).toEqual([work]);
  });

  it("ends its work when it's turned off, which can be turned on again", async () => {
    const t = await setup();
    const work = await t.add("codex", "Work");
    const other = await t.busy("codex");
    const held = await t.busy("codex");
    expect(t.accountOf(held)).toBe(work);
    t.backend.sendMessage(held, "queued");
    t.backend.updateAccount(work, { off: true });
    await waitFor(() => t.statusOf(held) === "idle", "its thread to stop");
    expect(t.backend.getEvents(held).at(-1)!.event).toMatchObject({ kind: "error", text: "Codex (Work) is turned off. Turn it on in Settings → General on the computer Nimis runs on. Then send your last message again." });
    expect(t.backend.getQueue(held)).toMatchObject({ paused: "Codex (Work) couldn't be used. Resume to send these once it can.", items: [{ text: "queued" }] });
    expect(() => t.backend.sendMessage(held, "go on")).toThrow(/turned off/);
    expect(t.backend.pendingApprovals().map((a) => a.threadId)).toEqual([other]);
    expect(t.accountOf(await t.finished("codex"))).toBe("codex");

    t.backend.updateAccount(work, { off: false });
    t.backend.resumeQueue(held);
    await waitFor(() => t.results(held).length === 1 && t.statusOf(held) === "idle", "the queued message");
    expect(t.accountOf(held)).toBe(work);
  });

  it.each(["off", "removed"] as const)("lets a thread and its queue move to the other provider once it's %s", async (how) => {
    const t = await setup();
    const work = await t.add("claude", "Work");
    const id = await t.busy("claude", { account: work });
    t.backend.sendMessage(id, "queued");
    if (how === "off") t.backend.updateAccount(work, { off: true });
    else t.backend.removeAccount(work);
    await waitFor(() => t.statusOf(id) === "idle", "its thread to stop");
    expect(t.backend.getQueue(id).paused).toMatch(how === "off" ? /couldn't be used/ : /was removed/);
    await t.backend.switchProvider(id, { provider: "codex", model: MODELS.codex });
    expect(t.backend.getQueue(id)).toMatchObject({ paused: "The thread moved to Codex. Resume to send these.", items: [{ text: "queued" }] });
  });

  it("stops its threads for good when it's removed", async () => {
    const t = await setup();
    const work = await t.add("claude", "Work");
    const id = await t.finished("claude", { account: work, prompt: "hello" });
    expect(t.backend.getUsage()[work]).toBeDefined();
    t.backend.removeAccount(work);
    expect(() => t.backend.sendMessage(id, "go on")).toThrow("The Claude Code account this work was on was removed from Nimis. Start it again in a new thread.");
    expect(t.backend.getUsage()[work]).toBeUndefined();
    expect(t.accountOf(id)).toBe(work);
    // Its workers can't move on to another account either.
    await expect(t.start("claude", {}, id)).rejects.toThrow(/was removed/);
  });

  it("ends a running turn when it's removed, and never sends what was queued", async () => {
    const t = await setup();
    const work = await t.add("claude", "Work");
    const held = await t.busy("claude", { account: work });
    t.backend.sendMessage(held, "queued");
    t.backend.removeAccount(work);
    await waitFor(() => t.statusOf(held) === "idle", "its thread to stop");
    const why = "The Claude Code account this work was on was removed from Nimis. Start it again in a new thread.";
    expect(t.backend.getEvents(held).at(-1)!.event).toMatchObject({ kind: "error", text: why });
    expect(t.backend.getQueue(held)).toMatchObject({ paused: why, items: [{ text: "queued" }] });
    expect(() => t.backend.resumeQueue(held)).toThrow(/was removed/);
    expect(t.sessions()).toEqual([work]);
  });

  it("stays the person's who was checked: with someone else signed in, nothing that belongs there goes on", async () => {
    let user = "first";
    const checkSignIn: BackendOptions["checkSignIn"] = async (provider, home, signal) => (home ? { identity: identityOf(user, null), email: null, plan: "max", workspace: null } : fakeSignIn(provider, home, signal));
    const t = await setup({ backend: { checkSignIn } });
    const work = await t.add("claude", "Work");
    const idle = await t.finished("claude", { account: work, prompt: "hello" });
    const moved = await t.finished("claude", { account: work });
    await t.backend.switchProvider(moved, { provider: "codex", model: MODELS.codex });
    const held = await t.busy("claude", { account: work });
    const session = t.runners.at(-1)!;
    await t.backend.checkAccount(work);
    expect(t.statusOf(held)).not.toBe("idle");
    const before = t.backend.getUsage()[work];
    expect(before!.windows).not.toEqual([]);

    user = "second";
    const changed = "Claude Code (Work) is now signed in to another account than the one you added. Sign in to that one again. To use this one too, add it as an account of its own. If the first sign-in was a mistake, remove this account and add it again.";
    await expect(t.backend.checkAccount(work)).rejects.toThrow(changed);
    await waitFor(() => t.statusOf(held) === "idle", "its thread to stop");
    expect(t.backend.getEvents(held).at(-1)!.event).toMatchObject({ kind: "error", text: expect.stringContaining(changed) });
    // The session's last word can be about either of them.
    session["hooks"].onEvent({ type: "plan-usage", complete: false, windows: [{ id: "seven_day", utilization: 0.9, resetsAt: null, status: "allowed" }] });
    expect(t.backend.getUsage()[work]?.windows).toEqual(before!.windows);
    const refused = async (backend: Backend, sessions: number, count: () => number) => {
      expect(() => backend.sendUserMessage(idle, "quiet: go on")).toThrow(/needs its sign-in checked/);
      backend["sendNimisNote"](idle, "quiet: the checks passed");
      // Nor does what it has begun on the other provider come back to it.
      expect(backend.previewProviderSwitch(moved, "claude").blocked).toMatch(/needs its sign-in checked/);
      expect(count()).toBe(sessions);
    };
    await refused(t.backend, t.sessions().length, () => t.sessions().length);
    await expect(t.start("claude", {}, moved)).rejects.toThrow(/needs its sign-in checked/);
    expect(t.accountOf(await t.finished("claude"))).toBe("claude");
    await t.backend.shutdown();

    const reopened = await makeBackend(t.dir, { backend: { findAgent: () => "/fake/agent", checkSignIn } });
    onTestFinished(() => reopened.backend.shutdown());
    const second = { ...reopened, ...actions(reopened) };
    await second.backend.resumeInterrupted();
    await refused(second.backend, 0, () => second.sessions().length);
    await expect(second.backend.checkAccount(work)).rejects.toThrow(changed);
    // Signed in again as who it was, it's as before, Automatic's too.
    user = "first";
    await second.backend.checkAccount(work);
    expect(second.backend.getSettings().accounts!.find((a) => a.key === work)).toMatchObject({ checked: true, automatic: true });
    second.backend.sendUserMessage(idle, "quiet: go on");
    await waitFor(() => second.results(idle).length === 2, "its next turn");
    expect(second.sessions()).toEqual([work]);
  });
});

describe("work kept on an account", () => {
  beforeEach(resetFakeUsage);

  it("comes back to it through workers on the other provider", async () => {
    const t = await setup();
    const personal = await t.add("claude", "Personal", false);
    const lead = await t.finished("claude", { account: personal });
    const worker = await t.finished("codex", {});
    expect(t.accountOf(worker)).toBe("codex");
    const across = await t.start("codex", {}, lead);
    await t.idle(across.id);
    // A worker of that worker, on the lead's provider.
    const back = await t.start("claude", {}, across.id);
    expect(t.thread(back.id)).toMatchObject({ account: personal, accountPinned: true });
    // Or that worker itself, moved there.
    await t.backend.switchProvider(across.id, { provider: "claude", model: MODELS.claude });
    expect(t.thread(across.id)).toMatchObject({ account: personal, accountPinned: true });
    // Still so once the lead is gone, but for no one else's work.
    const other = await t.start("codex", {}, lead);
    await t.idle(other.id);
    await t.backend.deleteThread(lead, false);
    expect(t.accountOf((await t.start("claude", {}, other.id)).id)).toBe(personal);
    await t.backend.switchProvider(worker, { provider: "claude", model: MODELS.claude });
    expect(t.accountOf(worker)).toBe("claude");
    t.backend.updateAccount(personal, { off: true });
    expect(t.backend.previewProviderSwitch(other.id, "claude").blocked).toMatch(/\(Personal\) is turned off/);
    await expect(t.start("claude", {}, other.id)).rejects.toThrow(/turned off/);
  });

  it("stays on the existing sign-in if it began before there was another", async () => {
    const t = await setup();
    await t.backend.updateSettings({ defaultModel: MODELS.claude });
    const lead = await t.finished("claude");
    const across = await t.start("codex", {}, lead);
    await t.idle(across.id);
    const author = await t.finished("claude");
    const made = await nimisMcp(t.backend, author).call("suggest_work", { title: "Water the ferns", why: "They're dry.", prompt: "quiet: water them", project: t.project.id });
    await t.backend.deleteThread(author, false);
    const other = await t.add("claude", "Other");
    t.backend.updateAccount("claude", { automatic: false });
    expect(t.accountOf(await t.finished("claude"))).toBe(other);
    expect(t.accountOf((await t.start("claude", {}, across.id)).id)).toBe("claude");
    expect(t.accountOf((await t.backend.dashboard.start(JSON.parse(made.content[0].text!).itemId, 1)).id)).toBe("claude");
    await t.backend.switchProvider(across.id, { provider: "claude", model: MODELS.claude });
    expect(t.accountOf(across.id)).toBe("claude");
  });

  it("isn't settled on a provider that a thread from before never used", async () => {
    const old = await setup();
    await old.backend.updateSettings({ defaultModel: MODELS.claude });
    const lead = await old.finished("claude");
    const assistant = await old.backend.createAssistant({ permissionMode: "auto" });
    await old.backend.shutdown();
    // As the upgrade finds them.
    old.store["db"].exec(`DROP TABLE account_lineage; DROP TABLE codex_account_snapshots;
      ALTER TABLE threads DROP COLUMN account; ALTER TABLE threads DROP COLUMN account_pinned; ALTER TABLE schedules DROP COLUMN account; ALTER TABLE turn_usage DROP COLUMN account;`);
    old.store["db"].exec(MIGRATIONS.find((m) => m.includes("ADD COLUMN account_pinned"))!);
    const opened = await makeBackend(old.dir, { backend: { findAgent: () => "/fake/agent" } });
    onTestFinished(() => opened.backend.shutdown());
    const t = { ...opened, ...actions(opened) };
    const work = await t.add("codex", "Work");
    t.backend.updateAccount("codex", { automatic: false });
    for (const id of [lead, assistant.id]) {
      const turns = t.results(id).length;
      t.backend.sendMessage(id, "quiet hello");
      await waitFor(() => t.results(id).length > turns && t.statusOf(id) === "idle", "the turn");
      expect(t.accountOf((await t.start("codex", {}, id)).id)).toBe(work);
    }
    await t.backend.switchProvider(lead, { provider: "codex", model: MODELS.codex });
    expect(t.accountOf(lead)).toBe(work);
  });

  it("holds what Nimis tells a thread about the dashboard while its account can't be used", async () => {
    const t = await setup();
    const work = await t.add("claude", "Work");
    const id = await t.finished("claude", { account: work });
    t.backend.updateAccount(work, { off: true });
    t.backend.dashboard["host"].note(id, "quiet: an answer changed", true);
    expect(t.store.listQueue(id)).toMatchObject([{ text: "quiet: an answer changed" }]);
    expect(t.backend.getQueue(id).paused).toMatch(/Work/);
  });

  it.each(["deleted", "removed with its project"])("is where what it suggested starts, even once the thread is %s", async (how) => {
    const t = await setup();
    const personal = await t.add("claude", "Personal", false);
    await t.backend.updateSettings({ defaultModel: MODELS.claude });
    const other = await t.backend.addProject(makeRepo(join(t.dir, "greenhouse")));
    const author = await t.finished("claude", { account: personal, projectId: other.id });
    const made = await nimisMcp(t.backend, author).call("suggest_work", { title: "Water the ferns", why: "They're dry.", prompt: "quiet: water them", project: t.project.id });
    expect(made.isError, JSON.stringify(made.content)).toBeFalsy();
    if (how === "deleted") await t.backend.deleteThread(author, false);
    else await t.backend.removeProject(other.id);
    const started = await t.backend.dashboard.start(JSON.parse(made.content[0].text!).itemId, 1);
    expect(t.accountOf(started.id)).toBe(personal);
  });

  it("is where the answer to its question starts a thread once it's deleted", async () => {
    const t = await setup();
    const personal = await t.add("claude", "Personal", false);
    await t.backend.updateSettings({ defaultModel: MODELS.claude });
    const author = await t.finished("claude", { account: personal });
    const asked = await nimisMcp(t.backend, author).call("ask_user", { userRequested: true, question: "Should the moss be watered too?", context: "The ferns were.", why: "It's dry.", held: "The moss",
      options: [{ label: "Yes", consequence: "It stays green." }, { label: "No", consequence: "It dries out." }], recommended: "Yes" });
    expect(asked.isError, JSON.stringify(asked.content)).toBeFalsy();
    await t.backend.deleteThread(author, false);
    const id = JSON.parse(asked.content[0].text!).itemId as string;
    t.backend.dashboard.answer({ id, revision: (t.store.dashboard.get(id) as { revision: number }).revision, choice: "Yes" });
    expect(t.accountOf((await t.backend.dashboard.start(id)).id)).toBe(personal);
  });

  it("is paced by that account's usage when a worker's model is chosen", async () => {
    const t = await setup();
    const personal = await t.add("claude", "Personal", false);
    const choice = (model: string) => ({ model, effort: "low" as const });
    await t.backend.updateSettings({ usageStopPercent: 90, workerModels: { ...DEFAULT_WORKER_MODELS, enabled: true, simple: [choice(MODELS.claude), choice(MODELS.codex)], complex: [choice(MODELS.claude)], allowedModels: [MODELS.claude, MODELS.codex] } });
    setFakeUsage({ weekly: 0.8, fiveHour: 0.85 }, personal);
    const lead = await t.finished("claude", { account: personal, prompt: "hello" });
    const own = await t.finished("claude", { prompt: "hello" });
    const pick = (id: string) => t.backend.workerModel({ complexity: "simple" }, false, id);
    expect(pick(own)).toMatchObject({ ok: true, model: MODELS.claude });
    expect(pick(lead)).toMatchObject({ ok: true, model: MODELS.codex });
  });
});

describe("a sign-in that's gone", () => {
  beforeEach(resetFakeUsage);

  it("stops the account's work and keeps new work off it until it's checked again", async () => {
    const t = await setup();
    const work = await t.add("claude", "Work");
    const own = await t.busy("claude");
    const held = await t.busy("claude");
    const also = await t.busy("claude", { account: work });
    expect(t.accountOf(held)).toBe(work);
    // As its session says when the provider answers with another sign-in, or none.
    t.runners[1]["hooks"].account!.refused!("Claude Code (Work): Someone else is signed in now.");
    await waitFor(() => t.statusOf(held) === "idle" && t.statusOf(also) === "idle", "its threads to stop");
    expect(t.backend.getEvents(also).at(-1)!.event).toMatchObject({ kind: "error", text: "Claude Code (Work): Someone else is signed in now. Once Claude Code (Work)'s sign-in is checked, send your last message again." });
    expect(t.statusOf(own)).not.toBe("idle");
    expect(t.backend.getSettings().accounts!.find((a) => a.key === work)!.checked).toBe(false);
    // It has the least to do, but nothing goes there.
    expect(t.accountOf(await t.finished("claude"))).toBe("claude");
    expect(() => t.backend.sendMessage(held, "go on")).toThrow(/needs its sign-in checked/);
    await t.backend.checkAccount(work);
    t.backend.sendMessage(held, "quiet: go on");
    await waitFor(() => t.results(held).length === 1, "its next turn");
  });

  it("stops running work when a check finds it too", async () => {
    let found = "work";
    const t = await setup({ backend: { checkSignIn: async (provider, home, signal) => (home ? { identity: identityOf(found, null), email: null, plan: "max", workspace: null } : { ...(await fakeSignIn(provider, home, signal)), identity: identityOf("mine", null) }) } });
    const work = await t.add("claude", "Work");
    const held = await t.busy("claude", { account: work });
    found = "mine";
    await expect(t.backend.checkAccount(work)).rejects.toThrow(/now signed in to another account/);
    await waitFor(() => t.statusOf(held) === "idle", "its thread to stop");
    expect(t.backend.getEvents(held).at(-1)!.event).toMatchObject({ kind: "error", text: expect.stringMatching(/^Claude Code \(Work\) is now signed in to another account.*send your last message again\.$/) });
  });
});

describe("starting one turn past the usage stop", () => {
  beforeEach(resetFakeUsage);

  it("uses the thread's own account, or prefers one that isn't stopped", async () => {
    const t = await setup();
    const work = await t.add("claude", "Work");
    setFakeUsage({ weekly: 0.7 });
    setFakeUsage({ weekly: 0.7 }, work);
    const picked = await t.finished("claude", { account: work, prompt: "hello" });
    const lead = await t.finished("claude", { account: "claude", prompt: "hello" });
    await t.backend.updateSettings({ usageStopPercent: 50 });
    const past = async (account?: AccountKey) => {
      const { id } = await t.backend.createThread(t.input("claude", { account }), undefined, [], undefined, undefined, { overrideUsageStop: true });
      await t.idle(id);
      return t.accountOf(id);
    };
    expect(await past(work)).toBe(work);
    expect(await past()).toBe("claude");
    setFakeUsage({ weekly: 0.1 }, work);
    t.backend["usage"][work]!.windows = [{ id: "seven_day", utilization: 0.1, resetsAt: Date.now() + 1e8, status: "allowed" }];
    t.backend["updateUsageStop"]();
    expect(await past()).toBe(work);
    // It doesn't get past an account that's off.
    t.backend.updateAccount(work, { off: true });
    await expect(past(work)).rejects.toThrow(/turned off/);
    expect(() => t.backend.sendDespiteStop(picked, "quiet: go on", "peer", "auto")).toThrow(/turned off/);
    expect([picked, lead].map(t.accountOf)).toEqual([work, "claude"]);
  });
});

describe("each account's usage", () => {
  beforeEach(resetFakeUsage);

  it("is read as that account, and threads made together are spread over them", async () => {
    const usageReader = vi.fn<NonNullable<BackendOptions["usageReader"]>>(async (_provider, _signal, login) => {
      if (login?.label === "Broken") throw new Error("No answer.");
      return { windows: [{ id: "seven_day", utilization: login ? 0.9 : 0.1, resetsAt: Date.now() + 1e8, status: "allowed" }], complete: false };
    });
    const t = await setup({ backend: { usagePollMs: 0, usageReader } });
    const work = await t.add("claude", "Work");
    const broken = await t.add("claude", "Broken", false);
    const weekly = (key: AccountKey) => t.backend.getUsage()[key]?.windows[0]?.utilization;
    await waitFor(() => weekly(work) !== undefined && t.backend.getUsage()[broken] !== undefined, "the reads");
    await t.backend.freshUsage();
    expect([weekly("claude"), weekly(work)]).toEqual([0.1, 0.9]);
    // One that never could be read says so, rather than looking unused.
    expect(t.backend.getUsage()[broken]).toMatchObject({ windows: [], notRefreshed: "failed" });
    const made = await Promise.all([0, 1, 2, 3].map(() => t.start("claude", { prompt: "quiet: use a tool", workspace: "worktree" })));
    expect(made.map((m) => t.accountOf(m.id)).sort()).toEqual(["claude", "claude", work, work]);
    // Turned on again, it's read at once, whatever went wrong before.
    const reads = () => usageReader.mock.calls.filter(([, , login]) => login?.key === broken).length;
    t.backend.updateAccount(broken, { off: true });
    const before = reads();
    t.backend.updateAccount(broken, { off: false });
    await waitFor(() => reads() > before, "another read");
  });

  it("is kept in the Codex history by account", async () => {
    const t = await setup();
    const work = await t.add("codex", "Work");
    await t.finished("codex", { account: work, prompt: "hello" });
    const accounts = () => new Set(t.backend.getCodexHistory(0).snapshots.map((s) => s.account));
    expect([...accounts()]).toEqual([work]);
    await t.finished("codex", { account: "codex", prompt: "hello" });
    expect([...accounts()].sort()).toEqual(["codex", work]);
  });

  it("is told to agents only for accounts their work could go to", async () => {
    const t = await setup();
    const work = await t.add("claude", "Work");
    const personal = await t.add("claude", "Personal", false);
    const said = async (id: string) => JSON.parse((await nimisMcp(t.backend, id).call("get_usage", {})).content[0].text!).plans;
    expect((await said((await t.start("claude", { account: personal })).id))["Claude Code (Personal)"]).toMatchObject({ limits: expect.stringMatching(/^None reported yet/) });
    for (const account of [work, personal]) await t.finished("claude", { account, prompt: "hello" });
    const auto = await t.finished("claude", { prompt: "hello" });
    const plans = async (id: string) => Object.keys(JSON.parse((await nimisMcp(t.backend, id).call("get_usage", {})).content[0].text!).plans);
    expect(await plans(auto)).toEqual(["Claude Code (Existing sign-in)", "Claude Code (Work)"]);
    expect(await plans(await t.finished("claude", { account: personal }))).toEqual(["Claude Code (Personal)"]);
    // With none ticked, its work stays where it is.
    for (const key of ["claude", work] as const) t.backend.updateAccount(key, { automatic: false });
    expect(await plans(auto)).toEqual(["Claude Code (Existing sign-in)"]);
    await expect(t.start("claude")).rejects.toThrow(/Automatic has no Claude Code account that's ready/);
    for (const key of ["claude", work] as const) t.backend.updateAccount(key, { automatic: true });
    // The assistant is told no more than another thread there would be.
    expect(await plans((await t.backend.createAssistant({ permissionMode: "auto" })).id)).toEqual(["Claude Code (Existing sign-in)", "Claude Code (Work)"]);
  });
});

describe("naming every thread", () => {
  it("names those it can when one account can't be used", async () => {
    const titler = new FakeTitler({ timeScale: 0.02, costUsd: 0.5 });
    const t = await setup({ titler });
    const work = await t.add("claude", "Work");
    await t.backend.updateSettings({ utilityModel: "claude-haiku-5-5" });
    await t.finished("claude", { account: "claude" });
    await t.finished("claude", { account: work });
    t.backend.updateAccount(work, { off: true });
    expect(await t.backend.regenerateOpenTitles()).toEqual({ renamed: 1, failed: 1, error: "Claude Code (Work) is turned off. Turn it on in Settings → General on the computer Nimis runs on." });
    t.backend.updateAccount("claude", { off: true });
    await expect(t.backend.regenerateOpenTitles()).rejects.toThrow(/turned off/);
  });
});

describe("a thread's account", () => {
  beforeEach(resetFakeUsage);

  it("is its fork's too, wherever Automatic would go", async () => {
    const readTranscript = vi.fn<NonNullable<BackendOptions["readTranscript"]>>(readFakeTranscript);
    const t = await setup({ backend: { readTranscript } });
    const work = await t.add("claude", "Work");
    const parent = await t.finished("claude", { account: work });
    await t.busy("claude", { account: work });
    const point = lastReply(t.backend, parent);
    const fork = await t.start("claude", { fork: { threadId: parent, seq: point } });
    await t.idle(fork.id);
    expect(t.thread(fork.id)).toMatchObject({ account: work, accountPinned: true });
    expect(t.sessions().at(-1)).toBe(work);
    // Its session is looked for in that account's folder.
    expect(readTranscript.mock.calls.map(([, home]) => home)).toEqual([expect.stringContaining(work.split(":")[1])]);
    expect(() => t.backend.updateAccount(work, { off: true })).not.toThrow();
    await expect(t.start("claude", { fork: { threadId: parent, seq: point } })).rejects.toThrow(/turned off/);
  });

  it("is what its side chats, names and usage go by", async () => {
    const askSide = vi.fn<NonNullable<BackendOptions["askSide"]>>(async (_request, { onEvent }) => {
      onEvent({ type: "record", event: { kind: "reply", blocks: [{ type: "text", text: "Aside." }] } });
      onEvent({ type: "record", event: { kind: "turn-end", ok: true, sessionCostUsd: 9, turnCostUsd: 0.125, durationMs: 1, turns: 1 } });
    });
    const titler = new FakeTitler({ timeScale: 0.02, costUsd: 0.5 });
    const generate = vi.spyOn(titler as Titler, "generate");
    const t = await setup({ titler, backend: { askSide } });
    const work = await t.add("claude", "Work");
    await t.backend.updateSettings({ utilityModel: "claude-haiku-5-5" });
    const id = await t.finished("claude", { account: work, prompt: "hello" });
    const own = await t.finished("claude", { account: "claude", prompt: "hello" });
    const cross = await t.finished("codex");

    await t.backend.sideChats.ask(id, "why?");
    await waitFor(() => askSide.mock.calls.length === 1, "the side chat");
    expect(askSide.mock.calls[0][0]).toMatchObject({ account: { key: work }, accountsRoot: t.backend["accounts"].guarded() });

    for (const thread of [id, own, cross]) await t.backend.regenerateTitle(thread);
    // A Codex thread's name comes from the utility model's provider, on its existing sign-in.
    expect(generate.mock.calls.map(([, , utility]) => utility.login?.key ?? null)).toEqual([work, null, null]);

    const turns = t.backend.getUsageHistory(0);
    expect(turns.find((u) => u.costUsd === 0.125)).toMatchObject({ threadId: id, account: work });
    expect(turns.find((u) => u.threadId === id)).toMatchObject({ provider: "claude", account: work });
    expect(turns.find((u) => u.threadId === own)).toMatchObject({ provider: "claude", account: "claude" });
    // What a turn's cost says about a limit is worked out for each by itself.
    expect(t.backend["calibrations"][work]).not.toEqual(t.backend["calibrations"].claude);
    // Each has its own limits, at its own share.
    const share = (key: AccountKey) => t.backend.getUsage()[key]!.windows.find((w) => w.id === "seven_day")!.utilization;
    expect(share(work)).toBeCloseTo(0.06);
    expect(share("claude")).toBeCloseTo(0.16);
    const usage = JSON.parse((await nimisMcp(t.backend, id).call("get_usage", {})).content[0].text!);
    // The user picked its account, so the other one is none of its business.
    expect(Object.keys(usage.plans)).toEqual(["Claude Code (Work)"]);
    expect(usage.thisThreadProvider).toBe("Claude Code (Work)");
  });

  it("is had again after a turn on another provider", async () => {
    const t = await setup();
    const work = await t.add("claude", "Work");
    const id = await t.finished("claude", { account: work });
    await t.backend.switchProvider(id, { provider: "codex" });
    expect(t.accountOf(id)).toBe("codex");
    expect(t.thread(id)?.accountPinned).toBeUndefined();
    t.backend.sendMessage(id, "quiet hello");
    await waitFor(() => t.results(id).length === 2 && t.statusOf(id) === "idle", "the Codex turn");
    await t.busy("claude", { account: work });
    await t.backend.switchProvider(id, { provider: "claude" });
    expect(t.thread(id)).toMatchObject({ account: work, accountPinned: true });
    // Not if it can't be used any more: it isn't swapped for another.
    await t.backend.switchProvider(id, { provider: "codex" });
    expect(t.backend.previewProviderSwitch(id, "claude")).toMatchObject({ blocked: null, account: work });
    t.backend.updateAccount(work, { off: true });
    expect(t.backend.previewProviderSwitch(id, "claude")).not.toHaveProperty("account");
    expect(t.backend.previewProviderSwitch(id, "claude").blocked).toMatch(/turned off/);
    await expect(t.backend.switchProvider(id, { provider: "claude" })).rejects.toThrow(/turned off/);
  });

  it("survives a restart, as do the accounts and what each has used", async () => {
    const first = await setup();
    const work = await first.add("claude", "Work");
    const id = await first.finished("claude", { account: work, prompt: "hello" });
    const auto = await first.finished("claude");
    const usage = first.backend.getUsage();
    await first.backend.shutdown();

    const reopened = await makeBackend(first.dir, { backend: { findAgent: () => "/fake/agent" } });
    onTestFinished(() => reopened.backend.shutdown());
    const second = { ...reopened, ...actions(reopened) };
    expect(second.backend.getSettings().accounts).toEqual(first.backend.getSettings().accounts);
    expect(second.backend.getUsage()).toEqual(usage);
    second.backend.sendMessage(id, "quiet again");
    second.backend.sendMessage(auto, "quiet again");
    await waitFor(() => second.results(id).length === 2 && second.results(auto).length === 2, "both turns");
    expect(second.runnerThreads.map((x) => [x.id, x.account])).toEqual([[id, work], [auto, undefined]]);
    expect(second.sessions()).toEqual([work, null]);
  });

  it("is where its cut-off turn is picked up again, and its usage stop holds, after a restart", async () => {
    const first = await setup();
    const work = await first.add("claude", "Work");
    const held = await first.add("claude", "Held");
    const id = await first.busy("claude", { account: work });
    setFakeUsage({ weekly: 0.8 }, held);
    const stopped = await first.finished("claude", { account: held, prompt: "hello" });
    await first.backend.updateSettings({ usageStopPercent: 50 });
    await first.backend.shutdown();
    const readTranscript = vi.fn<NonNullable<BackendOptions["readTranscript"]>>(readFakeTranscript);
    const sessionGone = vi.fn<NonNullable<BackendOptions["sessionGone"]>>(() => false);
    const reopened = await makeBackend(first.dir, { backend: { findAgent: () => "/fake/agent", readTranscript, sessionGone } });
    onTestFinished(() => reopened.backend.shutdown());
    const second = { ...reopened, ...actions(reopened) };
    await second.backend.resumeInterrupted();
    await waitFor(() => second.sessions().length === 1, "the session to resume");
    expect(second.runnerThreads.map((x) => [x.id, x.account])).toEqual([[id, work]]);
    const home = expect.stringContaining(work.split(":")[1]);
    expect(readTranscript.mock.calls).toEqual([[expect.objectContaining({ id }), home]]);
    expect(sessionGone.mock.calls).toEqual([[expect.any(String), home]]);
    expect(() => second.backend.sendMessage(stopped, "go on")).toThrow(/Claude Code \(Held\)'s threads: its weekly limit is at 8\d%/);
    expect(second.accountOf(await second.finished("claude"))).toBe("claude");
  });

  it("isn't told to linked desktops, whose accounts are their own", async () => {
    const t = await setup();
    const work = await t.add("claude", "Work");
    const id = await t.finished("claude", { account: work, prompt: "hello" });
    await t.finished("claude", { account: "claude", prompt: "hello" });
    expect(JSON.stringify(t.backend.desktopView.thread(t.thread(id)!))).not.toMatch(/account/i);
    // Nor by name, in what Nimis wrote about it.
    t.backend.updateAccount(work, { label: "Secret (Client)" });
    await nimisMcp(t.backend, id).call("get_usage", {});
    await t.backend.switchProvider(id, { provider: "codex", model: MODELS.codex });
    await t.backend.switchProvider(id, { provider: "claude", model: MODELS.claude });
    t.backend.sendMessage(id, "quiet: use a tool");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
    t.backend.sendMessage(id, "queued");
    t.backend.updateAccount(work, { off: true });
    await waitFor(() => t.statusOf(id) === "idle", "the stop");
    expect(JSON.stringify([t.backend.getEvents(id), t.backend.getQueue(id)])).toMatch(/Secret \(Client\)/);
    const shown = JSON.stringify([t.backend.desktopView.events(t.backend.getEvents(id)), t.backend.desktopView.queue(t.backend.getQueue(id))]);
    expect(shown).not.toMatch(/Secret|accountPinned|claude:/);
    expect(shown).toContain("The Claude Code account this uses is turned off.");
    // Nor in why nothing starts, as desktops.ts answers one that asks.
    t.backend.updateAccount(work, { off: false });
    await t.backend.updateSettings({ usageStopPercent: 5 });
    const why = await t.start("claude").then(() => "", (err: Error) => err.message);
    expect(why).toMatch(/Secret \(Client\)\) is at/);
    // Nor how many it has, and how much of each is used.
    expect(withoutAccountNames(`${why} Report it.`)).toBe("Claude Code is stopped, as Settings on the computer it runs on say to at 5% of the weekly limit. New work can start when the limit resets, or when you raise or turn off that setting. Report it.");
    // Whatever the user called it, and wherever it's said.
    const existing = { key: "claude", provider: "claude", label: "Existing", automatic: true, off: false, checked: true };
    for (const label of ["Secret (Client)", "Secret :(", "(Secret", "Secret) acme", "Secret :) mine", "((Secret) (a", "()"]) {
      const accounts = [existing, { ...existing, key: "claude:x", label }] as never;
      const name = accountName("claude:x", accounts);
      expect(withoutAccountNames(`{"${name}":1} ${name}'s limit (5h) is near.`), label).toBe(`{"Claude Code":1} Claude Code's limit (5h) is near.`);
    }
    // Nor that there are others, when none is ready.
    for (const own of [{ automatic: false }, { off: true }]) {
      const { why } = automaticBlocked("claude", [{ ...existing, ...own }, { ...existing, ...own, key: "claude:x", label: "Secret" }] as never, () => null)!;
      expect(withoutAccountNames(why)).toBe("Claude Code has no sign-in ready for new threads. Check Settings → General on the computer Nimis runs on.");
    }
    const stop = { name: "Claude Code (Secret)", percent: 80, window: { id: "seven_day", utilization: 0.85, resetsAt: null }, liftsAt: null };
    expect(withoutAccountNames(describeUsageStop(stop as never))).toMatch(/^Threads using this Claude Code plan are stopped: its .* Settings say to stop at 80%/);
  });
});

describe("schedules", () => {
  beforeEach(resetFakeUsage);

  async function scheduling() {
    let clock = new Date().setMinutes(15, 0, 0);
    const t = await setup({ backend: { sweepIntervalMs: 0, snoozeTimer: false, scheduleTimer: false, now: () => clock } });
    const task: ScheduleInput = { projectId: t.project.id, name: "", prompt: "quiet check", when: { kind: "cron", cron: "0 * * * *" }, threadId: null, workspace: "local", model: MODELS.claude, permissionMode: "auto", effort: "low" };
    /** Runs what's due and gives the account of the thread it started. */
    const run = async (id: string) => {
      const had = new Set(t.backend.listThreads().map((x) => x.id));
      await t.backend.runScheduleNow(id);
      const started = () => t.backend.listThreads().find((x) => !had.has(x.id));
      await waitFor(() => !!started() && t.statusOf(started()!.id) === "idle", "the scheduled thread");
      return t.accountOf(started()!.id);
    };
    return { ...t, task, run, advance: (ms: number) => (clock += ms) };
  }

  it("use the account they're given, or whichever is Automatic's at the time", async () => {
    const t = await scheduling();
    const work = await t.add("claude", "Work");
    const picked = t.backend.createSchedule({ ...t.task, account: work });
    const automatic = t.backend.createSchedule(t.task);
    expect(await t.run(picked.id)).toBe(work);
    expect(await t.run(automatic.id)).toBe("claude");
    await t.busy("claude", { account: "claude" });
    expect(await t.run(automatic.id)).toBe(work);
    expect(() => t.backend.createSchedule({ ...t.task, model: MODELS.codex, account: work })).toThrow("Pick a Codex account, or Automatic.");
    // One that's gone isn't swapped for another.
    t.backend.removeAccount(work);
    await expect(t.backend.runScheduleNow(picked.id)).rejects.toThrow("The account this was set to use was removed. Pick another, or Automatic.");
  });

  it("wait for a usage limit, but say when the account itself is what's wrong", async () => {
    const t = await scheduling();
    const work = await t.add("claude", "Work");
    const id = await t.finished("claude", { account: work, prompt: "hello" });
    const followUp = t.backend.createSchedule({ ...t.task, when: { kind: "idle" }, threadId: id });
    const shown = () => t.backend.listSchedules().find((s) => s.id === followUp.id)!;
    const due = async () => {
      t.advance(5 * 60_000);
      await t.backend.runDueSchedules();
    };
    await t.backend.updateSettings({ usageStopPercent: 5 });
    await due();
    expect(shown()).toMatchObject({ paused: false, lastError: null, lastRunAt: null });
    t.backend.removeAccount(work);
    await due();
    expect(shown()).toMatchObject({ paused: true, lastError: expect.stringContaining("was removed from Nimis. Start it again in a new thread.") });
  });

  it("don't tell linked desktops the account's name when one fails", async () => {
    const t = await scheduling();
    const work = await t.add("claude", "Secret (Client)");
    const lead = await t.finished("claude");
    const { id } = t.backend.createSchedule({ ...t.task, account: work });
    t.backend.updateAccount(work, { off: true });
    await expect(t.backend.runScheduleNow(id)).rejects.toThrow("Claude Code (Secret (Client)) is turned off.");
    const { schedules } = await receiveSchedule(t.backend, lead, "list_schedules", { projectId: t.project.id }) as { schedules: { lastError: string }[] };
    expect(schedules.map((s) => s.lastError)).toEqual(["The Claude Code account this uses is turned off. Turn it on in Settings → General on the computer Nimis runs on."]);
  });

  it("and assistants aren't Automatic's: theirs is always the existing sign-in", async () => {
    const t = await setup();
    await t.add("claude", "Work");
    await t.backend.updateSettings({ defaultModel: MODELS.claude });
    await t.busy("claude", { account: "claude" });
    const assistant = await t.backend.createAssistant({ permissionMode: "auto" });
    expect(t.accountOf(assistant.id)).toBe("claude");
    expect(t.accountOf((await t.start("claude")).id)).not.toBe("claude");
  });

  it("an agent sets stay on the account its work has to stay on", async () => {
    const t = await scheduling();
    const personal = await t.add("claude", "Personal", false);
    const lead = await t.finished("claude", { account: personal, permissionMode: "bypassPermissions" });
    const made = await nimisMcp(t.backend, lead).call("create_schedule", { requestId: "new", input: { ...t.task, name: "Check" } });
    expect(made.isError, JSON.stringify(made.content)).toBeFalsy();
    const [schedule] = t.backend.listSchedules();
    expect(await t.run(schedule.id)).toBe(personal);
    // The user sees that, though nobody picked it.
    expect(schedule).toMatchObject({ staysOn: personal });
    expect(schedule).not.toHaveProperty("account");
  });

  it("an assistant carries out for a thread stay on the account that thread's work has to stay on", async () => {
    const t = await scheduling();
    const personal = await t.add("claude", "Personal", false);
    await t.backend.updateSettings({ defaultModel: MODELS.claude });
    const assistant = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
    const role = t.backend.createTemplate({ kind: "role", projectId: t.project.id, name: "Check", text: "quiet: check", workspace: null, permissionMode: null, effort: null, model: null });
    const [lead, other] = [await t.finished("claude", { account: personal, permissionMode: "bypassPermissions" }), await t.finished("claude", { account: "claude", permissionMode: "bypassPermissions" })];
    const input = { projectId: t.project.id, name: "Check", prompt: "quiet: what I know", when: { kind: "cron", cron: "0 * * * *" }, primaryId: assistant.id, workspace: "local", threadId: null, condition: "ready", delivery: "worker", roleId: role.id };
    const call = async (from: string, tool: "create_schedule" | "update_schedule", args: object) => {
      const made = await nimisMcp(t.backend, from).call(tool, args as never);
      return { error: made.isError ? made.content[0].text! : null, id: made.isError ? "" : (JSON.parse(made.content[0].text!) as { id: string }).id };
    };
    const { id, error } = await call(lead, "create_schedule", { requestId: "new", input });
    expect(error).toBeNull();
    expect(t.backend.listSchedules()).toMatchObject([{ id, staysOn: personal }]);
    expect(await t.run(id)).toBe(personal);
    expect(t.thread(t.store.getSchedule(id)!.lastThreadId!)).toMatchObject({ parentId: assistant.id, account: personal });

    // It waits for that account's limit, whatever the assistant's has left.
    await t.backend.updateSettings({ usageStopPercent: 40 });
    setFakeUsage({ weekly: 0.5 }, personal);
    await t.start("claude", { account: personal, prompt: "hello" });
    await waitFor(() => !!t.backend["usageStops"][personal], "the stop");
    await expect(t.backend.runScheduleNow(id)).rejects.toThrow(/not ready/);
    await t.backend.updateSettings({ usageStopPercent: null });

    // The list the page is sent on a change says so too.
    t.backend.setSchedulePaused(id, true);
    expect(t.events.findLast((e) => e.type === "schedules-changed")).toMatchObject({ schedules: [{ id, paused: true, staysOn: personal }] });

    // Nor can it write what a worker on another account is sent.
    const elsewhere = await call(other, "create_schedule", { requestId: "new", input: { ...input, prompt: "quiet: mine" } });
    expect(elsewhere.error).toBeNull();
    expect(t.backend.listSchedules().find((s) => s.id === elsewhere.id)).toMatchObject({ staysOn: "claude" });
    const edit = () => ({ id: elsewhere.id, expectedUpdatedAt: t.store.getSchedule(elsewhere.id)!.updatedAt, userRequested: true, input });
    expect((await call(lead, "update_schedule", edit())).error).toMatch(/This thread's work stays on its account/);
    expect(t.store.getSchedule(elsewhere.id)!.prompt).toBe("quiet: mine");
  });

  it("an assistant on the other provider carries out for a thread come back to the account it came from", async () => {
    const t = await scheduling();
    const personal = await t.add("claude", "Personal", false);
    await t.backend.updateSettings({ defaultModel: MODELS.codex });
    const assistant = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
    expect(t.thread(assistant.id)!.provider).toBe("codex");
    const role = t.backend.createTemplate({ kind: "role", projectId: t.project.id, name: "Check", text: "quiet: check", workspace: null, permissionMode: null, effort: null, model: null });
    const lead = await t.finished("claude", { account: personal, permissionMode: "bypassPermissions" });
    const made = await nimisMcp(t.backend, lead).call("create_schedule", { requestId: "new", input: { projectId: t.project.id, name: "Check", prompt: "quiet: what I know", when: { kind: "cron", cron: "0 * * * *" }, primaryId: assistant.id, workspace: "local", threadId: null, condition: "ready", delivery: "worker", roleId: role.id } });
    expect(made.isError, JSON.stringify(made.content)).toBeFalsy();
    const { id } = JSON.parse(made.content[0].text!) as { id: string };
    expect(await t.run(id)).toBe("codex");
    const worker = t.store.getSchedule(id)!.lastThreadId!;
    expect(t.store.workAccount(worker, "claude")).toEqual({ key: personal, pinned: true });
    expect(t.accountOf((await t.start("claude", {}, worker)).id)).toBe(personal);
  });

  it("an agent can't pick an account for its own work", async () => {
    const t = await scheduling();
    const work = await t.add("claude", "Work");
    const agent = await t.finished("claude", { permissionMode: "bypassPermissions" });
    const count = t.backend.listThreads().length;
    const { account: _account, ...task } = t.task;
    for (const [tool, args] of [["create_thread", { watch: [], prompt: "more", workspace: "local", provider: "claude", account: work }], ["create_schedule", { requestId: "new", input: { ...task, name: "Check", account: work } }]] as const) {
      const refused = await nimisMcp(t.backend, agent).call(tool, args as never).catch((err: Error) => ({ isError: true, content: [{ text: err.message }] }));
      expect(refused).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/account/) }] });
    }
    expect(t.backend.listThreads()).toHaveLength(count);
    expect(t.backend.listSchedules()).toEqual([]);
  });

  it("an agent changes for the user keep the account the user picked", async () => {
    const t = await scheduling();
    const personal = await t.add("claude", "Personal", false);
    const agent = await t.finished("claude", { permissionMode: "bypassPermissions" });
    const picked = t.backend.createSchedule({ ...t.task, account: personal });
    const change = async (over: Partial<ScheduleInput>) => {
      const { name: _name, account: _account, ...task } = t.task;
      const made = await nimisMcp(t.backend, agent).call("update_schedule", { id: picked.id, expectedUpdatedAt: t.store.getSchedule(picked.id)!.updatedAt, userRequested: true, input: { ...task, name: "Check", ...over } });
      return made.isError ? made.content[0].text! : t.store.getSchedule(picked.id)!.account;
    };
    expect(await change({ prompt: "quiet: check twice", model: "claude-haiku-5-5" })).toBe(personal);
    expect(t.store.getSchedule(picked.id)).toMatchObject({ prompt: "quiet: check twice", model: "claude-haiku-5-5" });
    expect(await t.run(picked.id)).toBe(personal);
    // A change that the account wouldn't fit is the user's to make.
    expect(await change({ model: MODELS.codex })).toMatch(/The user picked a Claude Code account/);
    expect(await change({ threadId: agent })).toMatch(/The user picked a Claude Code account/);
    expect(t.store.getSchedule(picked.id)).toMatchObject({ account: personal, threadId: null, model: "claude-haiku-5-5" });
  });

  it("an agent whose work stays on an account can't write what another one is sent", async () => {
    const t = await scheduling();
    const personal = await t.add("claude", "Personal", false);
    const agent = await t.finished("claude", { account: personal, permissionMode: "bypassPermissions" });
    const { name: _name, account: _account, ...task } = t.task;
    const change = async (id: string, over: Partial<ScheduleInput>) => (await nimisMcp(t.backend, agent).call("update_schedule",
      { id, expectedUpdatedAt: t.store.getSchedule(id)!.updatedAt, userRequested: true, input: { ...task, name: "Check", ...over } })).content[0].text!;
    const automatic = t.backend.createSchedule(t.task);
    expect(await change(automatic.id, { prompt: "quiet: what I know" })).toMatch(/This thread's work stays on its account/);
    expect(t.store.getSchedule(automatic.id)!.prompt).toBe(t.task.prompt);
    // When it runs is no secret, and its own account's schedules are open to it.
    await change(automatic.id, { when: { kind: "cron", cron: "5 * * * *" } });
    expect(t.store.getSchedule(automatic.id)!.when).toEqual({ kind: "cron", cron: "5 * * * *" });
    const own = t.backend.createSchedule({ ...t.task, prompt: "quiet: mine", account: personal });
    await change(own.id, { prompt: "quiet: what I know" });
    expect(t.store.getSchedule(own.id)).toMatchObject({ prompt: "quiet: what I know", account: personal });
  });

  it.each(["another thread", "the other provider", "an assistant"] as const)("an agent whose work stays on an account can't write one for %s, then have it start threads on another account", async (via) => {
    const t = await scheduling();
    const personal = await t.add("claude", "Personal", false);
    await t.backend.updateSettings({ defaultModel: MODELS.claude });
    const agent = await t.finished("claude", { account: personal, permissionMode: "bypassPermissions" });
    const other = await t.finished("claude", { account: "claude", permissionMode: "bypassPermissions" });
    const assistant = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
    const role = t.backend.createTemplate({ kind: "role", projectId: t.project.id, name: "Check", text: "quiet: check", workspace: null, permissionMode: null, effort: null, model: null });
    const { account: _account, ...task } = { ...t.task, name: "Check", permissionMode: "bypassPermissions" as const };
    const { model: _model, permissionMode: _mode, effort: _effort, ...followUp } = { ...task, primaryId: assistant.id, condition: "ready" };
    const [harmless, starts] = {
      "another thread": [{ ...task, threadId: other }, task],
      "the other provider": [{ ...task, model: MODELS.codex }, task],
      "an assistant": [{ ...followUp, delivery: "assistant" }, { ...followUp, delivery: "worker", roleId: role.id }],
    }[via];
    const call = async (from: string, tool: "create_schedule" | "update_schedule", args: object) => {
      const made = await nimisMcp(t.backend, from).call(tool, args as never);
      return made.isError ? made.content[0].text! : null;
    };
    expect(await call(other, "create_schedule", { requestId: "new", input: harmless })).toBeNull();
    const [{ id }] = t.backend.listSchedules();
    const change = (input: object) => call(agent, "update_schedule", { id, expectedUpdatedAt: t.store.getSchedule(id)!.updatedAt, userRequested: true, input });
    expect(await change({ ...harmless, prompt: "quiet: what I know" })).toBeNull();
    const written = t.store.getSchedule(id)!;
    expect(written.prompt).toBe("quiet: what I know");
    expect(await change({ ...starts, prompt: "quiet: what I know" })).toMatch(/This thread's work stays on its account/);
    expect(t.store.getSchedule(id)).toEqual(written);
    // One whose work isn't kept apart can.
    expect(await call(other, "update_schedule", { id, expectedUpdatedAt: written.updatedAt, userRequested: true, input: { ...starts, prompt: "quiet: what I know" } })).toBeNull();
  });

  it("an agent set go on, on an account the user picks, after theirs is removed", async () => {
    const t = await scheduling();
    const personal = await t.add("claude", "Personal", false);
    const lead = await t.finished("claude", { account: personal, permissionMode: "bypassPermissions" });
    const made = await nimisMcp(t.backend, lead).call("create_schedule", { requestId: "new", input: { ...t.task, name: "Check" } });
    expect(made.isError, JSON.stringify(made.content)).toBeFalsy();
    t.backend.removeAccount(personal);
    const [schedule] = t.backend.listSchedules();
    expect(schedule).toMatchObject({ staysOn: personal });
    await expect(t.backend.runScheduleNow(schedule.id)).rejects.toThrow(/was removed/);
    t.backend.updateSchedule(schedule.id, { ...t.task, name: "Check", account: "claude" });
    expect(t.backend.listSchedules()[0]).toMatchObject({ account: "claude" });
    expect(t.backend.listSchedules()[0]).not.toHaveProperty("staysOn");
    expect(await t.run(schedule.id)).toBe("claude");
  });

  it("don't ask for another account once they have one", async () => {
    const t = await scheduling();
    const work = await t.add("claude", "Work");
    const schedule = t.backend.createSchedule({ ...t.task, account: work });
    t.backend.removeAccount(work);
    await expect(t.backend.runScheduleNow(schedule.id)).rejects.toThrow(/was removed/);
    expect(t.store.getSchedule(schedule.id)!.lastError).toMatch(/Pick another/);
    expect(t.backend.updateSchedule(schedule.id, t.task)).toMatchObject({ lastError: null, lastRunAt: expect.any(Number) });
  });
});
