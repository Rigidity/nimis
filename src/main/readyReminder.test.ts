import { expect, it, vi } from "vitest";
import { busyWith, ghProject } from "../test/ghProject";
import { makeBackend, waitFor } from "../test/helpers";

async function fixture() {
  let now = Date.now();
  const t = await ghProject({ now: () => now });
  const worker = await t.start("openpr");
  const { number, ref } = t.pr(worker);
  const pass = (head = "first") => t.github.setStatus("acme/app", number, { head, checks: "passing", running: 0 });
  const refresh = async () => {
    now += 60_001;
    await t.backend.refreshLinks();
  };
  const reminders = () => t.backend.getEvents(worker).flatMap(({ event }) =>
    event.kind === "user" && event.text.includes("No readiness decision") ? [event.text] : []);
  return { ...t, worker, ref, number, pass, refresh, reminders, now: () => now };
}

it("prompts once per settled passing head across reruns and restarts, without marking it", async () => {
  const t = await fixture();
  t.pass();
  await t.refresh();
  expect(t.reminders()).toEqual([]);
  await t.refresh();
  await waitFor(() => t.statusOf(t.worker) === "idle", "reminder");
  expect(t.reminders()).toEqual([expect.stringContaining(t.ref + " at first")]);
  expect(t.backend.dashboard.snapshot().items).toEqual([]);
  t.github.setStatus("acme/app", t.number, { checks: "passing", running: 1 });
  await t.refresh();
  await t.refresh();
  t.pass();
  await t.refresh();
  await t.refresh();
  expect(t.reminders()).toHaveLength(1);
  t.pass("second");
  await t.refresh();
  await t.refresh();
  await waitFor(() => t.statusOf(t.worker) === "idle", "second reminder");
  expect(t.reminders()).toHaveLength(2);
  await t.backend.shutdown();
  let now = t.now();
  const again = await makeBackend(t.dir, { github: t.github, backend: { now: () => now } });
  await again.backend.refreshLinks();
  now += 60_001;
  await again.backend.refreshLinks();
  expect(again.runnersCreated()).toBe(0);
});

it("respects pauses, missing authority, either decision and a dismissal even after history is pruned", async () => {
  const t = await fixture();
  const { backend, worker, ref, store } = t;
  t.pass();
  await t.refresh();
  for (const [why, busy] of Object.entries(busyWith(backend, worker))) {
    const undo = busy();
    await t.refresh();
    undo();
    expect(t.reminders(), why).toEqual([]);
  }
  store.pauseConflict(ref, true);
  await t.refresh();
  store.pauseConflict(ref, false);
  backend.dashboard.hold("pr:" + ref, true);
  await t.refresh();
  backend.dashboard.hold("pr:" + ref, false);
  const { id } = await backend.notes.markReady(worker, { pr: ref, notReady: "Reviewing" });
  await t.refresh();
  await backend.notes.markReady(worker, { pr: ref, changed: "New feature", tested: "Tests" });
  await t.refresh();
  backend.dashboard.dismiss(id);
  store.dashboard.prune(t.now() + 1);
  t.pass("third");
  await t.refresh();
  await t.refresh();
  expect(t.reminders()).toEqual([]);
});

it("uses the existing watch delivery to the coordinator and spends no extra worker turn", async () => {
  const t = await fixture();
  const lead = await t.start("lead", "local");
  const sent = vi.spyOn(t.runners.at(-1)!, "send");
  t.backend.watchThread(lead, t.worker, ["pr-ci"]);
  t.pass();
  await t.refresh();
  await waitFor(() => sent.mock.calls.length > 0, "CI delivery");
  expect(sent.mock.calls[0][0].preferences).toContain("No readiness decision");
  await t.refresh();
  expect(t.reminders()).toEqual([]);
});

it("won't revive removed links or ask about reviews, drafts, failed or running checks", async () => {
  const t = await fixture();
  const twice = async () => { await t.refresh(); await t.refresh(); };
  await twice();
  t.github.setStatus("acme/app", t.number, { checks: "failing", running: 0 });
  await twice();
  t.pass();
  t.github.setState("acme/app", t.number, "draft");
  await twice();
  t.github.setState("acme/app", t.number, "open");
  const id = t.link(t.worker, t.ref)!.id;
  t.backend.setLinkRole(t.worker, id, "reviewing");
  await twice();
  t.backend.removeLink(t.worker, id);
  await twice();
  expect(t.reminders()).toEqual([]);
});
