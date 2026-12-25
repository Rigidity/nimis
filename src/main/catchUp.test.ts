// What a page gets when its connection comes back: only what it lacks, or everything when its copy can't be trusted.

import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { EventsAnswer } from "@shared/types";
import { timelinePage } from "../test/timelinePage";
import { createHandlers } from "./api";
import { makeBackend, makeProject, waitFor } from "../test/helpers";

async function setup() {
  const t = await makeProject();
  onTestFinished(() => t.backend.shutdown());
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
  await waitFor(() => t.statusOf(id) === "idle" && t.results(id).length === 1, "the first turn");
  const page = timelinePage(id, t);
  await page.open();
  /** Appends as the backend does, telling connected pages. */
  const say = (text: string) => t.backend["appendEvent"](id, { kind: "user", text })!;
  const all = () => t.backend.getEvents(id);
  /** The events in the last answer: all of them, or those the page lacked. */
  const last = () => (page.answers.at(-1) as EventsAnswer).events;
  expect(page.shown()).toEqual(all());
  return { ...t, id, page, say, all, last };
}

describe("a page whose connection comes back", () => {
  it("gets only the events it missed", async () => {
    const t = await setup();
    t.say("heard");
    t.page.drop();
    const missed = [t.say("missed"), t.say("missed too")];
    await t.page.reconnect();
    expect(t.last()).toEqual(missed);
    expect(t.page.shown()).toEqual(t.all());
    // And again, with nothing new.
    t.page.drop();
    await t.page.reconnect();
    expect(t.last()).toEqual([]);
    expect(t.page.shown()).toEqual(t.all());
    t.say("live again");
    expect(t.page.shown()).toEqual(t.all());
  });

  it("gets an event sent while it catches up once", async () => {
    const t = await setup();
    t.page.drop();
    t.say("missed");
    await t.page.reconnect(undefined, () => void t.say("meanwhile"));
    expect(t.last()).toHaveLength(1);
    expect(t.page.shown()).toEqual(t.all());
    expect(t.page.shown().at(-1)!.event).toMatchObject({ text: "meanwhile" });
  });

  it("gets everything after nimis restarted", async () => {
    const t = await setup();
    t.page.drop();
    t.say("missed");
    await t.backend.shutdown();
    const next = await makeBackend(t.dir);
    onTestFinished(() => next.backend.shutdown());
    await t.page.reconnect(next);
    expect(t.last()).toEqual(next.backend.getEvents(t.id));
    expect(t.page.shown()).toEqual(next.backend.getEvents(t.id));
  });

  it("gets everything when an event it has was changed in place", async () => {
    const t = await setup();
    const sent = t.say("sent again later");
    t.page.drop();
    t.store.holdInterrupted(t.id, "Review the queue", [], [{ seq: sent.seq, direct: false, report: false, text: "sent again later" }]);
    await t.page.reconnect();
    expect(t.last()).toEqual(t.all());
    expect(t.page.shown()).toEqual(t.all());
    expect(t.page.shown().find((e) => e.seq === sent.seq)!.event).toMatchObject({ requeued: true });
  });

  it("gets everything when an event it has was removed and another took its number", async () => {
    const t = await setup();
    const run = (sql: string) => t.store["db"].prepare(sql).run(t.id);
    t.page.drop();
    run("DELETE FROM message_text WHERE thread_id = ? AND seq = (SELECT max(seq) FROM events WHERE thread_id = message_text.thread_id)");
    run("DELETE FROM events WHERE thread_id = ? AND seq = (SELECT max(seq) FROM events e WHERE e.thread_id = events.thread_id)");
    t.say("instead");
    await t.page.reconnect();
    expect(t.last()).toEqual(t.all());
    expect(t.page.shown()).toEqual(t.all());
  });

  it("still gets only what it missed when another thread was deleted", async () => {
    const t = await setup();
    const other = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.results(other.id).length === 1, "the other thread");
    t.page.drop();
    await t.backend.deleteThread(other.id, false);
    await t.page.reconnect();
    expect(t.last()).toEqual([]);
  });

  it("gets everything when it's missing an event in the middle", async () => {
    const t = await setup();
    t.page.drop();
    t.say("missed");
    // The catch-up fails, and the stream carries on.
    const failing = vi.spyOn(t.backend, "eventsSince").mockImplementation(() => {
      throw new Error("offline");
    });
    const had = t.page.shown();
    await t.page.reconnect();
    // What it has stays, and it says that events may be missing after that.
    expect(t.page.gaps()).toEqual([had.at(-1)!.seq]);
    expect(t.page.errors).toEqual([]);
    expect(t.page.missing()).toBeNull();
    expect(t.page.shown()).toEqual(had);
    failing.mockRestore();
    t.say("heard");
    expect(t.page.shown()).toHaveLength(t.all().length - 1);
    expect(t.page.gaps()).toEqual([had.at(-1)!.seq]);
    t.page.drop();
    await t.page.reconnect();
    expect(t.last()).toEqual(t.all());
    expect(t.page.shown()).toEqual(t.all());
    expect(t.page.gaps()).toEqual([]);
  });

  it("gets everything after its first load failed, though it heard events since", async () => {
    const t = await setup();
    const page = timelinePage(t.id, t);
    const failing = vi.spyOn(t.backend, "eventsSince").mockImplementation(() => {
      throw new Error("offline");
    });
    await page.open();
    expect(page.missing()).toMatchObject({ message: "offline" });
    expect(page.errors).toEqual([]);
    const heard = t.say("heard");
    expect(page.shown()).toEqual([heard]);
    failing.mockRestore();
    // As "Try again" does.
    await page.open();
    expect(page.missing()).toBeNull();
    expect(page.shown()).toEqual(t.all());
  });

  it("catches up on a thread settled meanwhile, and is told nothing is left of a deleted one", async () => {
    const t = await setup();
    t.page.drop();
    const missed = t.say("missed");
    await t.backend.settleThread(t.id);
    await t.page.reconnect();
    expect(t.last()[0]).toEqual(missed);
    expect(t.page.shown()).toEqual(t.all());
    t.page.drop();
    await t.backend.deleteThread(t.id, false);
    await t.page.reconnect();
    expect(t.last()).toEqual([]);
  });
});

describe("a page and a nimis of different versions", () => {
  it("gives an older page the plain list it asks for", async () => {
    const t = await setup();
    expect(await createHandlers(t.backend, {} as never).getEvents(t.id)).toEqual(t.backend.getEvents(t.id));
  });

  it("works with an older nimis, which always answers with the plain list", async () => {
    const t = await setup();
    const older = { ...t, getEvents: (id: string) => t.backend.getEvents(id) };
    const page = timelinePage(t.id, older);
    await page.open();
    expect(page.shown()).toEqual(t.all());
    page.drop();
    t.say("missed");
    await page.reconnect(undefined, () => void t.say("meanwhile"));
    expect(page.answers.at(-1)).toBeInstanceOf(Array);
    expect(page.shown()).toEqual(t.all());
    // Which then becomes this one.
    page.drop();
    t.say("missed again");
    await page.reconnect(t);
    expect(page.answers.at(-1)).toMatchObject({ events: t.all() });
    expect(page.shown()).toEqual(t.all());
  });
});
