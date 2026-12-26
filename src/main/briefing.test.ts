import { describe, expect, it } from "vitest";
import { replyText, type ScheduleInput, type Thread, type ThreadLink } from "@shared/types";
import { join } from "node:path";
import { makeBackend, makeProject, makeRepo, waitFor } from "../test/helpers";
import { hours, night } from "../test/githubUpdate";
import { withSenderNote } from "@shared/threadRefs";
import { briefingContext, MAX_LISTED_THREADS, STALE_GITHUB_MS, withoutBriefingContext } from "./briefing";
import { linksInPrompt } from "./links";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 15, 14);
const time = (ms: number) => `T${(ms - NOW) / HOUR}h`;

function thread(patch: Partial<Thread>): Thread {
  return {
    id: "t1", projectId: "p", title: "Fix login", titleSource: "user", titledAtTurn: 0, status: "idle", workspace: "worktree", cwd: "/x",
    worktreePath: null, branch: null, sessionId: null, provider: "claude", model: null, permissionMode: "auto", effort: "medium", costUsd: 0,
    error: null, position: 0, createdAt: NOW - 48 * HOUR, updatedAt: NOW - 48 * HOUR, settledAt: null, cleanupBlocked: null, snoozedUntil: null,
    attentionAt: null, links: [], parentId: null, forkedFrom: null, autoSettle: null, hideFromComputers: null, assistant: false, headline: null,
    ...patch,
  };
}

function pr(patch: Partial<ThreadLink> = {}): ThreadLink {
  return {
    id: "l", threadId: "t1", kind: "github-pr", ref: "o/r#12", url: "https://github.com/o/r/pull/12", role: "implementing", source: "auto",
    title: "Fix login", state: "open", createdAt: NOW - 48 * HOUR, updatedAt: NOW - HOUR,
    pr: { head: "abc", checks: "failing", failed: [{ name: "test", url: null, summary: null }], running: 0, review: "review-required", unresolved: 2 },
    ...patch,
  };
}

const fresh = { unavailable: false, checkedAt: NOW - 60_000 };

describe("briefing context", () => {
  it("leads with what waits on the user, then other activity since the previous briefing, with links", () => {
    const text = briefingContext({
      projectName: "nimis", since: NOW - 12 * HOUR, now: NOW, github: fresh, time,
      threads: [
        thread({ id: "a", title: "Waiting", status: "awaiting-approval" }),
        thread({ id: "b", title: "Broke", status: "error", error: "tests failed", attentionAt: NOW - HOUR }),
        thread({ id: "c", title: "Shipped", updatedAt: NOW - 2 * HOUR, settledAt: NOW - 2 * HOUR, links: [pr({ state: "merged", pr: null })], headline: { seq: 1, text: "Merged it.", source: "rule" } }),
        thread({ id: "d", title: "Old news" }),
      ],
    });
    expect(text).toContain("Changes since the previous briefing at T-12h.");
    const waiting = text.indexOf("Waiting on the user");
    const other = text.indexOf("Other threads with activity");
    expect(waiting).toBeGreaterThan(0);
    expect(other).toBeGreaterThan(waiting);
    expect(text).toContain(`"Waiting" (thread a): waiting for an approval or answer`);
    expect(text).toContain(`"Broke" (thread b): failed: tests failed`);
    expect(text).toContain(`"Shipped" (thread c): idle, settled`);
    expect(text).toContain("Latest reply: Merged it.");
    expect(text).toContain(`Changed: o/r#12, "Fix login", merged, https://github.com/o/r/pull/12`);
    expect(text).not.toContain("Old news");
    expect(text).toContain("GitHub status: checked at T-0.016666666666666666h.");
  });

  it("covers the last day the first time, and says when nothing changed", () => {
    const text = briefingContext({ projectName: "nimis", since: null, now: NOW, github: fresh, time, threads: [thread({})] });
    expect(text).toContain("This is the first briefing, so it covers the last 24 hours (since T-24h).");
    expect(text).toContain("No thread in this project has changed since then, and none is waiting on the user.");
  });

  it("tells stale or unavailable GitHub data apart from no changes", () => {
    const base = { projectName: "nimis", since: NOW - HOUR, now: NOW, time, threads: [thread({ updatedAt: NOW, links: [pr()] })] };
    expect(briefingContext({ ...base, github: { unavailable: true, checkedAt: NOW } })).toContain("GitHub status: unavailable right now");
    expect(briefingContext({ ...base, github: { unavailable: false, checkedAt: null } })).toContain("not checked yet since Nimis started");
    expect(briefingContext({ ...base, github: { unavailable: false, checkedAt: NOW - STALE_GITHUB_MS - 1 } })).toContain("so it may be stale");
    expect(briefingContext({ ...base, github: fresh })).toContain("checks failing (test), review-required, 2 unresolved review threads");
  });

  it("lists at most so many threads and counts the rest", () => {
    const threads = Array.from({ length: MAX_LISTED_THREADS + 5 }, (_, i) => thread({ id: `t${i}`, updatedAt: NOW - i }));
    const text = briefingContext({ projectName: "nimis", since: NOW - HOUR, now: NOW, github: fresh, time, threads });
    expect(text.match(/\(thread t\d+\)/g)).toHaveLength(MAX_LISTED_THREADS);
    expect(text).toContain("… and 5 more.");
  });
});

describe("a briefing's own links", () => {
  it("come from its prompt, not the issues and PRs its context lists", () => {
    const context = briefingContext({ projectName: "nimis", since: null, now: NOW, github: fresh, time, threads: [thread({ updatedAt: NOW, links: [pr({ url: "https://github.com/o/r/pull/12" })] })] });
    const prompt = `Brief me about https://github.com/o/r/issues/7\n\n${context}`;
    expect(context).toContain("https://github.com/o/r/pull/12");
    expect(withoutBriefingContext(prompt)).toBe("Brief me about https://github.com/o/r/issues/7");
    expect(withoutBriefingContext("plain")).toBe("plain");
    // A schedule another thread made keeps its sender's note, which is what lets its link count.
    const links = linksInPrompt(withoutBriefingContext(withSenderNote(prompt, "t1"))).links;
    expect(links.map((l) => l.ref)).toEqual(["o/r#7"]);
    expect(linksInPrompt(withoutBriefingContext(withSenderNote(`Brief me.\n\n${context}`, "t1"))).links).toEqual([]);
  });
});

describe("briefing schedules", () => {
  async function setUp(at = new Date(2026, 0, 1, 12).getTime()) {
    let clock = at;
    const sent: Record<string, unknown>[] = [];
    /** How many of the next sends to the phone fail. */
    const refuse = { next: 0 };
    const fetch: typeof globalThis.fetch = async (_url, init) => {
      if (refuse.next > 0) {
        refuse.next--;
        throw new TypeError("fetch failed");
      }
      sent.push(JSON.parse(String(init?.body)));
      return new Response("{}", { status: 200 });
    };
    const options = { backend: { fetch, briefingRetryMs: [20, 20], sweepIntervalMs: 0, snoozeTimer: false, scheduleTimer: false, now: () => clock } };
    const t = await makeProject(options);
    const input = (patch: Partial<ScheduleInput> = {}): ScheduleInput => ({
      projectId: t.project.id, name: "Morning briefing", prompt: "Brief me.", when: { kind: "cron", cron: "0 9 * * *" }, threadId: null,
      workspace: "local", model: "claude-haiku-5-5", permissionMode: "auto", effort: "low", briefing: true, ...patch,
    });
    const userText = (id: string) => t.backend.getEvents(id).find((e) => e.event.kind === "user")?.event as { text: string };
    const idle = (id: string) => t.statusOf(id) === "idle";
    const lastReply = (id: string) => t.backend.getEvents(id).flatMap((e) => (e.event.kind === "reply" && !e.event.agent ? [replyText(e.event).trim()] : [])).filter(Boolean).at(-1)!;
    return { ...t, options, sent, refuse, input, userText, idle, lastReply, advance: (ms: number) => (clock += ms), now: () => clock };
  }

  it("is a new thread each time", async () => {
    const t = await setUp();
    const other = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    expect(() => t.backend.createSchedule(t.input({ threadId: other.id }))).toThrow(/starts a new thread each time/);
    expect(t.backend.createSchedule(t.input()).briefing).toBe(true);
    expect(t.backend.createSchedule(t.input({ briefing: undefined, prompt: "plain" })).briefing).toBe(false);
    t.backend.shutdown();
  });

  it("adds what changed since the previous briefing, leaving out earlier briefings", async () => {
    const t = await setUp();
    await t.backend.refreshLinks();
    const s = t.backend.createSchedule(t.input());
    const first = await t.backend.runScheduleNow(s.id);
    expect(t.userText(first.id).text).toMatch(/^Brief me\.\n\nFrom Nimis: [^]*This is the first briefing[^]*GitHub status: checked at/);
    const ranAt = t.backend.listSchedules()[0].briefedAt;
    expect(ranAt).toBe(t.now());
    await waitFor(() => t.idle(first.id), "the first briefing");

    t.advance(HOUR);
    const work = await t.backend.createThread({ projectId: t.project.id, prompt: "fix the login page", workspace: "local" });
    await waitFor(() => t.idle(work.id), "the work");
    t.advance(HOUR);
    const second = await t.backend.runScheduleNow(s.id);
    const text = t.userText(second.id).text;
    expect(text).toContain("Changes since the previous briefing at");
    expect(text).toContain(`(thread ${work.id})`);
    expect(text).not.toContain(`(thread ${first.id})`);
    expect(t.backend.listSchedules()[0].briefedAt).toBe(t.now());
    await waitFor(() => t.idle(second.id), "the second briefing");
    t.backend.shutdown();
  });

  it("drops a briefing seen after quiet hours held its phone update", async () => {
    const t = await setUp(night);
    await t.backend.updateSettings({ ntfyTopic: "nimis-test", phoneQuietHours: hours });
    const result = await t.backend.runScheduleNow(t.backend.createSchedule(t.input()).id);
    await waitFor(() => !!t.thread(result.id)?.attentionAt, "briefing unread");
    expect(t.store.getValue("deferredPhoneUpdates")).toBeTruthy();
    t.backend.markThreadSeen(result.id);
    await t.backend.updateSettings({ phoneQuietHours: { ...hours, enabled: false } });
    expect(t.sent).toEqual([]);
    await t.backend.shutdown();
  });

  it("keeps only the current low priority update without promoting it on wake", async () => {
    const t = await setUp();
    await t.backend.updateSettings({ ntfyTopic: "nimis-test" });
    const { id } = await t.backend.createAssistant({ permissionMode: "auto" });
    t.backend.snoozeThread(id, 60);
    for (const message of ["old", "current"]) await t.backend.notifyUser(id, { message, priority: "low" });
    t.backend.unsnoozeThread(id);
    await waitFor(() => t.sent.length === 1, "latest alert");
    expect(t.sent[0]).toMatchObject({ priority: 2, message: "current" });
    t.backend.shutdown();
  });

  it("holds even urgent updates and overflow, dropping superseded turns", async () => {
    const t = await setUp();
    await t.backend.updateSettings({ ntfyTopic: "nimis-test" });
    const assistant = await t.backend.createAssistant({ permissionMode: "auto" });
    const id = assistant.id;
    t.backend.sendUserMessage(id, "first");
    await waitFor(() => t.idle(id), "initial reply");
    t.backend.sendUserMessage(id, "second");
    await waitFor(() => t.idle(id), "second reply");
    t.backend.snoozeThread(id, 60);
    for (let i = 0; i < 101; i++) await t.backend.notifyUser(id, { message: "old " + i, priority: "high" });
    expect(t.sent).toEqual([]);
    const hours = t.backend.getSettings().phoneQuietHours;
    await t.backend.updateSettings({ phoneQuietHours: { enabled: true, start: "00:00", end: "23:59" } });
    const other = await t.backend.runScheduleNow(t.backend.createSchedule(t.input()).id);
    await waitFor(() => t.idle(other.id), "unrelated briefing");
    await t.backend.updateSettings({ phoneQuietHours: hours });
    await waitFor(() => t.sent.length === 1, "unrelated phone alert");
    expect(t.sent[0].message).toContain("Morning briefing");
    t.backend.sendUserMessage(id, "superseding input");
    await waitFor(() => t.idle(id), "new turn");
    expect(t.sent).toHaveLength(1);
    t.backend.shutdown();
  });

  it("splits a quiet recap by snoozed source and releases only the held phone update after restart", async () => {
    const t = await setUp(new Date(2026, 0, 1, 23).getTime());
    const hours = t.backend.getSettings().phoneQuietHours;
    await t.backend.updateSettings({ ntfyTopic: "nimis-test", phoneQuietHours: { enabled: true, start: "22:00", end: "08:00" } });
    const assistant = await t.backend.createAssistant({ permissionMode: "auto" });
    await t.backend.notifyUser(assistant.id, { message: "pending assistant" }, true);
    t.backend.snoozeThread(assistant.id, 60);
    const s = t.backend.createSchedule(t.input());
    const quiet = await t.backend.runScheduleNow(s.id);
    await waitFor(() => t.idle(quiet.id), "quiet briefing");
    await t.backend.updateSettings({ phoneQuietHours: hours });
    await waitFor(() => t.sent.length === 1, "briefing");
    expect(t.sent[0].message).not.toContain("pending assistant");
    t.backend.shutdown();
    const u = await makeBackend(t.dir, t.options);
    expect(t.sent).toHaveLength(1);
    u.backend.unsnoozeThread(assistant.id);
    await waitFor(() => t.sent.length === 2, "deferred assistant");
    expect(t.sent[1].message).toBe("pending assistant");
    u.backend.shutdown();
  });

  it("tries again when its reply couldn't be sent to the phone, and gives up in the end", async () => {
    const t = await setUp();
    await t.backend.updateSettings({ ntfyTopic: "nimis-test" });
    const s = t.backend.createSchedule(t.input());
    t.refuse.next = 2;
    const { id } = await t.backend.runScheduleNow(s.id);
    await waitFor(() => t.sent.length === 1, "the briefing on the phone");
    expect(t.sent[0].message).toBe(t.lastReply(id));
    t.refuse.next = 4;
    await t.backend.runScheduleNow(s.id);
    await waitFor(() => t.refuse.next === 1, "every try");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(t.refuse.next).toBe(1);
    expect(t.sent).toHaveLength(1);
    await t.backend.shutdown();
  });

  it.each(["read it in Nimis", "send another message"])("doesn't try again once you %s", async (how) => {
    const t = await setUp();
    t.options.backend.briefingRetryMs.splice(0, 2, 400);
    await t.backend.updateSettings({ ntfyTopic: "nimis-test" });
    t.refuse.next = 1;
    const { id } = await t.backend.runScheduleNow(t.backend.createSchedule(t.input()).id);
    await waitFor(() => t.refuse.next === 0 && t.idle(id), "the first try");
    if (how === "read it in Nimis") t.backend.markThreadSeen(id);
    else t.backend.sendMessage(id, "thanks");
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(t.sent).toEqual([]);
    await t.backend.shutdown();
  });

  it("sends its reply to the phone once, and holds it for the quiet hours recap", async () => {
    const t = await setUp(new Date(2026, 0, 1, 23).getTime());
    const s = t.backend.createSchedule(t.input());
    // Without a topic nothing goes anywhere.
    const silent = await t.backend.runScheduleNow(s.id);
    await waitFor(() => t.idle(silent.id), "the briefing");
    expect(t.sent).toEqual([]);

    await t.backend.updateSettings({ ntfyTopic: "nimis-test" });
    const loud = await t.backend.runScheduleNow(s.id);
    await waitFor(() => t.sent.length === 1, "the briefing on the phone");
    expect(t.sent[0]).toMatchObject({ topic: "nimis-test", title: expect.stringMatching(/^Morning briefing · /), message: t.lastReply(loud.id) });
    // A later turn in the same thread isn't the briefing.
    t.backend.sendMessage(loud.id, "thanks");
    await waitFor(() => t.idle(loud.id) && t.backend.getEvents(loud.id).filter((e) => e.event.kind === "turn-end").length === 2, "the follow-up");
    expect(t.sent).toHaveLength(1);

    const hours = t.backend.getSettings().phoneQuietHours;
    await t.backend.updateSettings({ phoneQuietHours: { enabled: true, start: "22:00", end: "08:00" } });
    const quiet = await t.backend.runScheduleNow(s.id);
    await waitFor(() => t.idle(quiet.id), "the quiet briefing");
    expect(t.sent).toHaveLength(1);
    await t.backend.updateSettings({ phoneQuietHours: hours });
    await waitFor(() => t.sent.length === 2, "the quiet hours recap");
    expect(t.sent[1]).toMatchObject({ title: "Nimis · Quiet hours recap", message: expect.stringContaining(`Morning briefing · repo — ${t.lastReply(quiet.id)}`) });
    t.backend.shutdown();
  });

  it("picks up where the project's last briefing of any kind left off", async () => {
    const t = await setUp();
    const morning = t.backend.createSchedule(t.input());
    const evening = t.backend.createSchedule(t.input({ name: "Evening briefing", prompt: "Wrap up.", when: { kind: "cron", cron: "0 18 * * *" } }));
    const first = await t.backend.runScheduleNow(morning.id);
    await waitFor(() => t.idle(first.id), "the morning briefing");
    t.advance(HOUR);
    const eveningAt = t.now();
    const second = await t.backend.runScheduleNow(evening.id);
    await waitFor(() => t.idle(second.id), "the evening briefing");
    // A briefing in another project, later on, doesn't move this one's.
    t.advance(HOUR / 2);
    const other = await t.backend.addProject(makeRepo(join(t.dir, "other")));
    const elsewhere = await t.backend.runScheduleNow(t.backend.createSchedule(t.input({ projectId: other.id })).id);
    await waitFor(() => t.idle(elsewhere.id), "the other project's briefing");
    t.advance(HOUR);
    // Editing a briefing keeps where it picks up from.
    t.backend.updateSchedule(evening.id, { ...t.input(), name: "Evening briefing", prompt: "Wrap up, briefly.", when: { kind: "cron", cron: "0 18 * * *" } });
    expect(t.backend.listSchedules().find((x) => x.id === evening.id)?.briefedAt).toBe(eveningAt);
    const third = await t.backend.runScheduleNow(morning.id);
    const since = new Date(eveningAt).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
    expect(t.userText(third.id).text).toContain(`Changes since the previous briefing at ${since}.`);
    await waitFor(() => t.idle(third.id), "the next morning briefing");
    t.backend.shutdown();
  });

  it("calls GitHub status unknown when the last look failed, not fresh", async () => {
    const t = await setUp();
    const work = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await t.backend.addLink(work.id, "https://github.com/octo/demo/pull/42");
    // A look at one thread's links says nothing about the others'.
    await t.backend.refreshLinks(work.id);
    const partial = await t.backend.runScheduleNow(t.backend.createSchedule(t.input({ prompt: "Partial." })).id);
    expect(t.userText(partial.id).text).toContain("GitHub status: not checked yet since Nimis started");
    await waitFor(() => t.idle(partial.id), "the partial briefing");
    t.github.failWith = new Error("offline");
    await t.backend.refreshLinks();
    const s = t.backend.createSchedule(t.input());
    const briefing = await t.backend.runScheduleNow(s.id);
    expect(t.userText(briefing.id).text).toContain("GitHub status: not checked yet since Nimis started");
    await waitFor(() => t.idle(briefing.id) && t.idle(work.id), "the threads");
    t.github.failWith = null;
    // Past the back-off after a failure, which also leaves it unknown.
    t.advance(2 * HOUR);
    await t.backend.refreshLinks();
    const again = await t.backend.runScheduleNow(s.id);
    expect(t.userText(again.id).text).toContain("GitHub status: checked at");
    await waitFor(() => t.idle(again.id), "the second briefing");
    t.backend.shutdown();
  });

  it("sends a notice, not a later reply, when its turn fails or is stopped", async () => {
    const t = await setUp();
    await t.backend.updateSettings({ ntfyTopic: "nimis-test" });
    const failing = t.backend.createSchedule(t.input({ prompt: "fail" }));
    const failed = await t.backend.runScheduleNow(failing.id);
    await waitFor(() => t.sent.length === 1, "the failure notice");
    expect(t.sent[0]).toMatchObject({ message: expect.stringMatching(/^The briefing didn't finish/) });
    expect(t.statusOf(failed.id)).toBe("error");

    const slow = t.backend.createSchedule(t.input({ prompt: "slow" }));
    const stopped = await t.backend.runScheduleNow(slow.id);
    await waitFor(() => t.statusOf(stopped.id) === "running", "the slow briefing");
    await t.backend.interruptThread(stopped.id);
    await waitFor(() => t.sent.length === 2, "the stop notice");
    expect(t.sent[1]).toMatchObject({ message: expect.stringMatching(/^The briefing didn't finish/) });
    await waitFor(() => t.idle(stopped.id), "the stop");
    t.backend.sendMessage(stopped.id, "thanks");
    await waitFor(() => t.idle(stopped.id) && t.backend.getEvents(stopped.id).filter((e) => e.event.kind === "turn-end").length === 2, "the follow-up");
    expect(t.sent).toHaveLength(2);
    t.backend.shutdown();
  });

  it("never sends a briefing again after a restart, nor one cut off by the quit", async () => {
    const t = await setUp();
    await t.backend.updateSettings({ ntfyTopic: "nimis-test" });
    const s = t.backend.createSchedule(t.input());
    const done = await t.backend.runScheduleNow(s.id);
    await waitFor(() => t.sent.length === 1, "the briefing on the phone");
    // Bypass, since the fake agent answers the resume nudge with a tool call.
    const cut = t.backend.createSchedule(t.input({ prompt: "slow", permissionMode: "bypassPermissions" }));
    const cutOff = await t.backend.runScheduleNow(cut.id);
    await waitFor(() => t.statusOf(cutOff.id) === "running", "the slow briefing");
    t.backend.shutdown();

    const again = await makeBackend(t.dir, t.options);
    // The cut-off briefing's turn carries on, as with Resume on launch.
    await again.backend.resumeInterrupted();
    for (const id of [done.id, cutOff.id]) {
      await waitFor(() => again.statusOf(id) === "idle" || again.statusOf(id) === "error", `the thread after the restart (${again.statusOf(id)})`);
      const turns = again.backend.getEvents(id).filter((e) => e.event.kind === "turn-end").length;
      again.backend.sendMessage(id, "thanks");
      await waitFor(() => again.statusOf(id) === "idle" && again.backend.getEvents(id).filter((e) => e.event.kind === "turn-end").length === turns + 1, "the follow-up");
    }
    expect(t.sent).toHaveLength(1);
    again.backend.shutdown();
  });

  it("lets the fake agent answer the presets' prompts without setting off its triggers", async () => {
    const { BRIEFINGS } = await import("../renderer/src/scheduleDraft");
    const t = await setUp();
    await t.backend.createThread({ projectId: t.project.id, prompt: "redci tools", workspace: "local", title: "fail tools agent link" });
    for (const preset of BRIEFINGS) {
      const s = t.backend.createSchedule(t.input({ name: preset.name, prompt: preset.prompt }));
      const thread = await t.backend.runScheduleNow(s.id);
      await waitFor(() => t.idle(thread.id), `the ${preset.name}`);
    }
    t.backend.shutdown();
  });

  it("sends at most so much of a long reply", async () => {
    const t = await setUp();
    await t.backend.updateSettings({ ntfyTopic: "nimis-test" });
    const s = t.backend.createSchedule(t.input({ prompt: "essay" }));
    const thread = await t.backend.runScheduleNow(s.id);
    await waitFor(() => t.sent.length === 1, "the briefing on the phone");
    const message = String(t.sent[0].message);
    expect(t.lastReply(thread.id).length).toBeGreaterThan(1000);
    expect(message.length).toBeLessThanOrEqual(1000);
    expect(message.endsWith("…")).toBe(true);
    expect(t.lastReply(thread.id).startsWith(message.slice(0, -1))).toBe(true);
    t.backend.shutdown();
  });

  it("sends a notice when its session crashes, and not a later reply", async () => {
    const t = await setUp();
    await t.backend.updateSettings({ ntfyTopic: "nimis-test" });
    const s = t.backend.createSchedule(t.input({ prompt: "crash" }));
    const thread = await t.backend.runScheduleNow(s.id);
    await waitFor(() => t.sent.length === 1, "the crash notice");
    expect(t.sent[0]).toMatchObject({ message: expect.stringMatching(/^The briefing didn't finish/) });
    await waitFor(() => t.statusOf(thread.id) === "error", "the crash");
    t.backend.sendMessage(thread.id, "thanks");
    await waitFor(() => t.idle(thread.id) && t.backend.getEvents(thread.id).some((e) => e.event.kind === "turn-end" && e.event.ok), "the follow-up");
    expect(t.sent).toHaveLength(1);
    t.backend.shutdown();
  });

  it("sends the briefing's own reply when a follow-up was queued during it", async () => {
    const t = await setUp();
    await t.backend.updateSettings({ ntfyTopic: "nimis-test" });
    const s = t.backend.createSchedule(t.input({ prompt: "slow" }));
    const thread = await t.backend.runScheduleNow(s.id);
    await waitFor(() => t.statusOf(thread.id) === "running", "the slow briefing");
    t.backend.sendMessage(thread.id, "and another slow thing");
    // As soon as the briefing's turn ends, not after the follow-up's.
    await waitFor(() => t.sent.length === 1, "the briefing on the phone");
    expect(t.backend.getEvents(thread.id).filter((e) => e.event.kind === "turn-end")).toHaveLength(1);
    await waitFor(() => t.idle(thread.id) && !t.backend.getQueue(thread.id).items.length && t.backend.getEvents(thread.id).filter((e) => e.event.kind === "turn-end").length === 2, "the follow-up");
    const replies = t.backend.getEvents(thread.id).flatMap((e) => (e.event.kind === "reply" && !e.event.agent && replyText(e.event).trim() ? [replyText(e.event).trim()] : []));
    expect(t.sent[0].message).toBe(replies[0]);
    expect(t.sent[0].message).not.toBe(replies.at(-1));
    expect(t.sent).toHaveLength(1);
    t.backend.shutdown();
  });

  it("sends a notice, not partial text, when its turn ends in an API error", async () => {
    const t = await setUp();
    await t.backend.updateSettings({ ntfyTopic: "nimis-test" });
    const thread = await t.backend.runScheduleNow(t.backend.createSchedule(t.input({ prompt: "apierror" })).id);
    await waitFor(() => t.sent.length === 1, "the notice");
    expect(t.sent[0]).toMatchObject({ message: expect.stringMatching(/^The briefing didn't finish/) });
    await waitFor(() => !t.backend.getQueue(thread.id).items.length && t.statusOf(thread.id) !== "running", "the turn");
    t.backend.shutdown();
  });

  it("sends nothing for a briefing deleted while it runs", async () => {
    const t = await setUp();
    await t.backend.updateSettings({ ntfyTopic: "nimis-test" });
    const thread = await t.backend.runScheduleNow(t.backend.createSchedule(t.input({ prompt: "slow" })).id);
    await waitFor(() => t.statusOf(thread.id) === "running", "the slow briefing");
    await t.backend.deleteThread(thread.id, false);
    await waitFor(() => !t.thread(thread.id), "the deletion");
    await new Promise((r) => setTimeout(r, 50));
    expect(t.sent).toEqual([]);
    t.backend.shutdown();
  });

  it("waits for background work it started, and sends the reply that reports it", async () => {
    const t = await setUp();
    await t.backend.updateSettings({ ntfyTopic: "nimis-test" });
    const s = t.backend.createSchedule(t.input({ prompt: "background", permissionMode: "bypassPermissions" }));
    const thread = await t.backend.runScheduleNow(s.id);
    await waitFor(() => t.sent.length === 1, "the briefing on the phone");
    const turns = t.backend.getEvents(thread.id).filter((e) => e.event.kind === "turn-end");
    expect(turns.length).toBeGreaterThan(1);
    expect(t.sent[0].message).toBe(t.lastReply(thread.id));
    expect(t.sent[0].message).not.toMatch(/running in the background/);
    t.backend.shutdown();
  });

  it("counts a message steered into the briefing's turn as part of it", async () => {
    const t = await setUp();
    await t.backend.updateSettings({ ntfyTopic: "nimis-test" });
    const thread = await t.backend.runScheduleNow(t.backend.createSchedule(t.input({ prompt: "slow" })).id);
    await waitFor(() => t.statusOf(thread.id) === "running", "the slow briefing");
    t.backend.sendMessage(thread.id, "also this");
    await t.backend.sendQueuedMessage(t.backend.getQueue(thread.id).items[0].id, "steer");
    await waitFor(() => t.sent.length === 1, "the briefing on the phone");
    expect(t.sent[0].message).toBe(t.lastReply(thread.id));
    t.backend.shutdown();
  });

});
