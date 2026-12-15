import { describe, expect, it } from "vitest";
import type { ScheduleInput, Thread, ThreadLink } from "@shared/types";
import { makeProject, waitFor } from "../test/helpers";
import { briefingContext, MAX_BRIEFING_THREADS, STALE_GITHUB_MS } from "./briefing";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 15, 14);
const time = (ms: number) => `T${(ms - NOW) / HOUR}h`;

function thread(patch: Partial<Thread>): Thread {
  return {
    id: "t1", projectId: "p", title: "Fix login", titleSource: "user", titledAtTurn: 0, status: "idle", workspace: "worktree", cwd: "/x",
    worktreePath: null, branch: null, sessionId: null, provider: "claude", model: null, permissionMode: "default", effort: "medium", costUsd: 0,
    error: null, position: 0, createdAt: NOW - 48 * HOUR, updatedAt: NOW - 48 * HOUR, settledAt: null, cleanupBlocked: null, snoozedUntil: null,
    attentionAt: null, links: [], parentId: null, forkedFrom: null, autoSettle: null, assistant: false, headline: null,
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
    const threads = Array.from({ length: MAX_BRIEFING_THREADS + 5 }, (_, i) => thread({ id: `t${i}`, updatedAt: NOW - i }));
    const text = briefingContext({ projectName: "nimis", since: NOW - HOUR, now: NOW, github: fresh, time, threads });
    expect(text.match(/\(thread t\d+\)/g)).toHaveLength(MAX_BRIEFING_THREADS);
    expect(text).toContain("… and 5 more.");
  });
});

describe("briefing schedules", () => {
  async function setUp(at = new Date(2026, 0, 1, 12).getTime()) {
    let clock = at;
    const sent: Record<string, unknown>[] = [];
    const fetch: typeof globalThis.fetch = async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response("{}", { status: 200 });
    };
    const t = await makeProject({ backend: { fetch, sweepIntervalMs: 0, snoozeTimer: false, scheduleTimer: false, now: () => clock } });
    const input = (patch: Partial<ScheduleInput> = {}): ScheduleInput => ({
      projectId: t.project.id, name: "Morning briefing", prompt: "Brief me.", when: { kind: "cron", cron: "0 9 * * *" }, threadId: null,
      workspace: "local", model: "claude-haiku-5-5", permissionMode: "acceptEdits", effort: "low", briefing: true, ...patch,
    });
    const userText = (id: string) => t.backend.getEvents(id).find((e) => e.event.kind === "user")?.event as { text: string };
    const idle = (id: string) => t.statusOf(id) === "idle";
    return { ...t, sent, input, userText, idle, advance: (ms: number) => (clock += ms), now: () => clock };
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
    expect(t.sent[0]).toMatchObject({ topic: "nimis-test", title: expect.stringMatching(/^Morning briefing · /), message: expect.any(String) });
    expect(String(t.sent[0].message).length).toBeGreaterThan(0);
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
    expect(t.sent[1]).toMatchObject({ title: "Nimis · Quiet hours recap", message: expect.stringContaining("Morning briefing · ") });
    t.backend.shutdown();
  });
});
