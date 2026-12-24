import { beforeEach, expect, it } from "vitest";
import { watchNoteLines } from "@shared/watchNote";
import { FakeGitHub } from "../sandbox/fakeGitHub";
import { resetFakeUsage } from "../sandbox/fakeRunner";
import { holdNextTurn, makeBackend, makeClone, sh, tempDir, waitFor } from "../test/helpers";
import { nimisMcp } from "./mcp";
import { WATCH_EVENTS } from "./watches";

const USAGE_PAUSE = /weekly usage limit/;
const STOPPED = /Nimis stopped Claude Code's threads/;
const settle = () => new Promise((r) => setTimeout(r, 300));

beforeEach(resetFakeUsage);

/** A Claude coordinator watching a Codex worker, both idle, with the coordinator told of the worker's first turn. */
async function setUp(watchBatchMs = 20) {
  const github = new FakeGitHub({ repo: "acme/app" });
  const dir = tempDir();
  const { clone } = makeClone(dir);
  sh(clone, "config", "remote.origin.gh-resolved", "acme/app");
  const t = await makeBackend(dir, { github, backend: { watchBatchMs } });
  await t.backend.updateSettings({ providers: ["claude", "codex"], usageStopPercent: 40 });
  const project = await t.backend.addProject(clone);
  const start = (prompt: string) => t.backend.createThread({ projectId: project.id, prompt, workspace: "local", permissionMode: "bypassPermissions" });
  const self = (await start("hello")).id;
  await waitFor(() => t.results(self).length === 1 && t.statusOf(self) === "idle", "the coordinator's first turn");
  const child = async (prompt: string, provider: string) => {
    const made = await nimisMcp(t.backend, self).call("create_thread", { prompt, workspace: "local", watch: [...WATCH_EVENTS], provider });
    expect(made.isError, made.content[0].text).not.toBe(true);
    return JSON.parse(made.content[0].text).id as string;
  };
  const notes = (backend = t.backend) => backend.getEvents(self).flatMap(({ event }) =>
    event.kind === "user" && watchNoteLines(event.text) ? [event.text] : []);
  /** Uses up Claude's weekly limit, which stops its threads. */
  const reachLimit = async () => {
    await start("burn");
    await waitFor(() => !!t.backend["usageStops"].claude, "the usage stop");
    expect(() => t.backend.sendMessage(self, "anything")).toThrow(STOPPED);
  };
  const told = (count: number) => waitFor(() => notes().length === count && t.statusOf(self) === "idle", `note ${count}`);
  return { ...t, dir, github, self, child, notes, told, reachLimit };
}

it("queues routine and urgent news at a usage stop, until the queue is resumed", async () => {
  const t = await setUp();
  const worker = await t.child("quiet hello", "codex");
  await t.told(1);
  await t.reachLimit();

  t.backend.sendUserMessage(worker, "quiet one");
  await waitFor(() => t.backend.getQueue(t.self).items.length === 1, "the finished note");
  expect(t.backend.getQueue(t.self).paused).toMatch(USAGE_PAUSE);
  t.backend.sendUserMessage(worker, "quiet apierror");
  await waitFor(() => /failed/i.test(t.backend.getQueue(t.self).items[0].text), "the failure");
  const { items } = t.backend.getQueue(t.self);
  expect(items).toHaveLength(1);
  expect(watchNoteLines(items[0].text)!.join("\n")).toMatch(/Finished[\s\S]*Failed/i);

  // Usage resets. Nothing goes by itself, not even the failure.
  await t.backend.updateSettings({ usageStopPercent: null });
  await settle();
  expect(t.notes()).toHaveLength(1);
  expect(t.backend.getQueue(t.self).paused).toMatch(USAGE_PAUSE);

  t.backend.resumeQueue(t.self);
  await t.told(2);
  expect(t.notes()[1]).toBe(items[0].text);
  await t.backend.shutdown();
});

it("tells a coordinator of workers the same stop cut off, even after a restart", async () => {
  const t = await setUp();
  const worker = await t.child("hello", "claude");
  await t.told(1);
  const release = holdNextTurn(t.runners[t.runnerThreads.findLastIndex((r) => r.id === worker)]);
  t.backend.sendMessage(worker, "more", t.self);
  await waitFor(() => t.statusOf(worker) === "running", "the worker's turn");
  await t.reachLimit();
  release();
  await waitFor(() => t.backend.getQueue(t.self).items.length === 1, "the stopped note");
  const [{ text }] = t.backend.getQueue(t.self).items;
  expect(text).toMatch(/Stopped/i);
  await t.backend.shutdown();

  const u = await makeBackend(t.dir, { github: t.github, backend: { watchBatchMs: 20 } });
  await u.backend.updateSettings({ usageStopPercent: null });
  await settle();
  expect(u.backend.getQueue(t.self)).toMatchObject({ paused: expect.stringMatching(USAGE_PAUSE), items: [{ text }] });
  expect(t.notes(u.backend)).toHaveLength(1);
  u.backend.resumeQueue(t.self);
  await waitFor(() => t.notes(u.backend).length === 2, "the note after resuming");
  await u.backend.shutdown();
});

it("keeps news held for a snoozed coordinator from starting a turn after the stop", async () => {
  const t = await setUp();
  const worker = await t.child("quiet hello", "codex");
  await t.told(1);
  await t.reachLimit();
  t.backend.snoozeThread(t.self, 60);
  t.backend.sendUserMessage(worker, "quiet one");
  await waitFor(() => t.backend["watchDelivery"].holdsFor(t.self), "the held news");
  await t.backend.updateSettings({ usageStopPercent: null });
  t.backend.unsnoozeThread(t.self);
  await waitFor(() => t.backend.getQueue(t.self).items.length === 1, "the queued note");
  await settle();
  expect(t.backend.getQueue(t.self).paused).toMatch(USAGE_PAUSE);
  expect(t.notes()).toHaveLength(1);
  t.backend.resumeQueue(t.self);
  await t.told(2);
  await t.backend.shutdown();
});

it("keeps news still being gathered at a quit from starting a turn after the stop", async () => {
  const t = await setUp(60_000);
  const worker = await t.child("quiet hello", "codex");
  await t.reachLimit();
  t.backend.sendUserMessage(worker, "quiet one");
  await waitFor(() => t.results(worker).length === 2 && t.backend["watchDelivery"].gathering(t.self), "the gathered news");
  await t.backend.shutdown();

  // Usage resets before Nimis starts again.
  const u = await makeBackend(t.dir, { github: t.github, backend: { watchBatchMs: 20, now: () => Date.now() + 8 * 24 * 60 * 60_000 } });
  expect(u.backend["usageStops"].claude).toBeUndefined();
  await u.backend.resumeInterrupted();
  await waitFor(() => u.backend.getQueue(t.self).items.length === 1, "the queued note");
  await settle();
  expect(u.backend.getQueue(t.self).paused).toMatch(USAGE_PAUSE);
  expect(t.notes(u.backend)).toEqual([]);
  await u.backend.shutdown();
});

it("takes a linked desktop's news into the paused queue", async () => {
  const t = await setUp();
  await t.reachLimit();
  expect(t.backend.pairedWatchNote(t.self, "Something happened.")).toBe(true);
  expect(t.backend.getQueue(t.self)).toMatchObject({ paused: expect.stringMatching(USAGE_PAUSE), items: [{}] });
  await t.backend.shutdown();
});

it("leaves an assistant's GitHub updates in their own outbox at a usage stop", async () => {
  const t = await setUp();
  const assistant = (await t.backend.createAssistant({ permissionMode: "bypassPermissions" })).id;
  await t.reachLimit();
  const { deliver } = t.backend["assistantUpdater"]["host" as never] as { deliver(id: string, items: unknown[]): void };
  expect(() => deliver(assistant, [{ key: "a", line: "GitHub acme/app: new issue #1 Title", urgent: false }])).toThrow(STOPPED);
  expect(t.backend.getQueue(assistant).items).toEqual([]);
  await t.backend.shutdown();
});
