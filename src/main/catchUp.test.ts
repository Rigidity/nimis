// What a page gets when its connection comes back: only what it lacks, or everything when its copy can't be trusted.

import { describe, expect, it, onTestFinished } from "vitest";
import type { EventsAnswer, StoredEvent } from "@shared/types";
import { timelinePage } from "../test/timelinePage";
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
  const all = () => JSON.parse(JSON.stringify(t.backend.getEvents(id))) as StoredEvent[];
  const last = () => page.answers.at(-1) as EventsAnswer;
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
    expect(t.last()).toMatchObject({ whole: false, events: missed });
    expect(t.page.shown()).toEqual(t.all());
    // And again, with nothing new.
    t.page.drop();
    await t.page.reconnect();
    expect(t.last()).toMatchObject({ whole: false, events: [] });
    expect(t.page.shown()).toEqual(t.all());
    t.say("live again");
    expect(t.page.shown()).toEqual(t.all());
  });

  it("gets an event sent while it catches up once", async () => {
    const t = await setup();
    t.page.drop();
    t.say("missed");
    await t.page.reconnect(undefined, () => void t.say("meanwhile"));
    expect(t.last().whole).toBe(false);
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
    expect(t.last().whole).toBe(true);
    expect(t.page.shown()).toEqual(JSON.parse(JSON.stringify(next.backend.getEvents(t.id))));
  });

  it("gets everything when an event it has was changed in place", async () => {
    const t = await setup();
    const sent = t.say("sent again later");
    t.page.drop();
    t.store.holdInterrupted(t.id, "Review the queue", [], [{ seq: sent.seq, direct: false, report: false, text: "sent again later" }]);
    await t.page.reconnect();
    expect(t.last().whole).toBe(true);
    expect(t.page.shown()).toEqual(t.all());
    expect(t.page.shown().find((e) => e.seq === sent.seq)!.event).toMatchObject({ requeued: true });
  });

  it("gets everything when stored events were changed or removed any other way", async () => {
    const t = await setup();
    const run = (sql: string) => t.store["db"].prepare(sql).run(t.id);
    t.page.drop();
    run("UPDATE events SET json = json_set(json, '$.text', 'edited') WHERE thread_id = ? AND seq = 1");
    await t.page.reconnect();
    expect(t.last()).toMatchObject({ whole: true, events: t.all() });
    expect(t.page.shown()).toEqual(t.all());
    // Another thread's changes don't matter.
    const other = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.results(other.id).length === 1, "the other thread");
    t.store["db"].prepare("UPDATE events SET json = json_set(json, '$.text', 'edited') WHERE thread_id = ? AND seq = 1").run(other.id);
    t.page.drop();
    await t.page.reconnect();
    expect(t.last().whole).toBe(false);
    t.page.drop();
    run("DELETE FROM events WHERE thread_id = ? AND seq = 2");
    await t.page.reconnect();
    expect(t.last()).toMatchObject({ whole: true, events: t.all() });
  });

  it("gets everything when it's missing an event in the middle", async () => {
    const t = await setup();
    t.page.drop();
    t.say("missed");
    // The catch-up fails, and the stream carries on.
    const { getEvents } = t.backend;
    t.backend.getEvents = () => {
      throw new Error("offline");
    };
    await t.page.reconnect();
    expect(t.page.errors).toHaveLength(1);
    t.backend.getEvents = getEvents;
    t.say("heard");
    expect(t.page.shown()).toHaveLength(t.all().length - 1);
    t.page.drop();
    await t.page.reconnect();
    expect(t.last().whole).toBe(true);
    expect(t.page.shown()).toEqual(t.all());
  });

  it("catches up on a thread settled meanwhile, and is told nothing is left of a deleted one", async () => {
    const t = await setup();
    t.page.drop();
    t.say("missed");
    await t.backend.settleThread(t.id);
    await t.page.reconnect();
    expect(t.last().whole).toBe(false);
    expect(t.page.shown()).toEqual(t.all());
    t.page.drop();
    await t.backend.deleteThread(t.id, false);
    await t.page.reconnect();
    expect(t.last()).toMatchObject({ whole: true, events: [] });
  });

  it("doesn't trust what a page can't have", async () => {
    const t = await setup();
    const { version } = t.last();
    const { seq } = t.all().at(-1)!;
    const count = t.all().length;
    expect(t.backend.getEvents(t.id, { version, seq, count }).whole).toBe(false);
    for (const held of [{ version, seq: seq + 5, count: count + 5 }, { version, seq, count: count - 1 }, { version: null, seq, count }, { version: "x", seq, count }, { version, seq: "9", count }, { version }, {}]) {
      expect(t.backend.getEvents(t.id, held as never)).toMatchObject({ whole: true, events: t.all() });
    }
  });
});

describe("a page and a nimis of different versions", () => {
  it("gives an older page the plain list it asks for", async () => {
    const t = await setup();
    expect(t.backend.getEvents(t.id)).toBeInstanceOf(Array);
  });

  it("works with an older nimis, which always answers with the plain list", async () => {
    const t = await setup();
    const older = { backend: { getEvents: (id: string) => t.backend.getEvents(id) }, events: t.events };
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
    expect(page.answers.at(-1)).toMatchObject({ whole: true });
    expect(page.shown()).toEqual(t.all());
  });
});
