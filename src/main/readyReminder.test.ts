import { expect, it, vi } from "vitest";
import { linksInToolCall } from "./links";
import { busyWith, ghProject } from "../test/ghProject";
import { makeBackend, waitFor, liveHead } from "../test/helpers";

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

it("doesn't ask again once a review is recorded, when its checks pass or after another push", async () => {
  const t = await fixture();
  const reviewedHead = "a".repeat(40);
  t.github.setStatus("acme/app", t.number, { head: reviewedHead, checks: "pending", running: 1 });
  await t.refresh();
  await t.backend.notes.markReady(t.worker, { pr: t.ref, changed: "Feature", tested: "Tests", reviewedHead });
  for (const head of [reviewedHead, "b".repeat(40)]) {
    t.pass(head);
    await t.refresh();
    await t.refresh();
  }
  expect(t.reminders()).toEqual([]);
});

it("waits out a provider usage stop before spending the one reminder", async () => {
  const t = await fixture();
  const provider = t.thread(t.worker)!.provider;
  const stops = t.backend["usageStops"];
  stops[provider] = { name: "Claude Code", percent: 90, liftsAt: null,
    window: { id: "seven_day", utilization: 0.95, resetsAt: null, status: "allowed" } };
  t.pass();
  await t.refresh();
  await t.refresh();
  expect(t.reminders()).toEqual([]);
  expect(t.store.getValue("readyReminder:" + t.ref + ":first")).toBeFalsy();
  delete stops[provider];
  await t.refresh();
  await t.refresh();
  expect(t.reminders()).toHaveLength(1);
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
  store["db"].prepare("INSERT INTO dashboard_holds (target, at) VALUES (?, 1)").run("pr:" + ref);
  await t.refresh();
  store["db"].prepare("DELETE FROM dashboard_holds WHERE target = ?").run("pr:" + ref);
  const { id } = await backend.notes.markReady(worker, { pr: ref, notReady: "Reviewing" });
  await t.refresh();
  await backend.notes.markReady(worker, { pr: ref, changed: "New feature", tested: "Tests", reviewedHead: liveHead(backend, worker, ref) });
  await t.refresh();
  backend.dashboard.dismiss(id);
  store.dashboard.prune(t.now() + 1);
  t.pass("third");
  await t.refresh();
  await t.refresh();
  expect(t.reminders()).toEqual([]);
});

it("keeps the newest legacy note and honors a prior dismissal after history expires", async () => {
  const t = await fixture();
  const { dashboard } = t.store;
  await t.refresh();
  const first = await t.backend.notes.markReady(t.worker, { pr: t.ref, changed: "Feature", tested: "Tests", reviewedHead: liveHead(t.backend, t.worker, t.ref) });
  dashboard.close(first.id, "dismissed", t.now());
  expect(t.store.getValue("dismissedReady:" + t.ref)).toBeFalsy();
  const other = { ...first, pr: "acme/app#88", threadId: t.worker };
  dashboard.add(other, t.now());
  const newest = dashboard.add(other, t.now() + 1);
  await t.backend.shutdown();
  let now = t.now() + 2;
  const again = await makeBackend(t.dir, { github: t.github, backend: { now: () => now } });
  expect(again.store.dashboard.open().map(i => i.id)).toEqual([newest.id]);
  again.store.dashboard.prune(now + 1);
  expect(again.store.getValue("dismissedReady:" + t.ref)).toBe(t.worker);
  t.pass();
  await again.backend.refreshLinks();
  now += 60_001;
  await again.backend.refreshLinks();
  expect(again.runnersCreated()).toBe(0);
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

it.each(["create", "body", "stack"])("recognizes a %s receipt outside a worktree", async mode => {
  let now = Date.now();
  const t = await ghProject({ now: () => now });
  const worker = await t.start(mode === "create" ? "openpr" : "stack", "local");
  if (mode !== "create") {
    t.github.put("acme/app", { kind: "github-pr", number: 7, title: "Lower layer", state: "open" });
    const command = mode === "stack" ? "gh stack submit --open" : 'gh pr create --body "$(cat body.md)"';
    const url = "https://github.com/acme/app/pull/7";
    const { links } = linksInToolCall({ name: "Bash", input: { command } },
      mode === "stack" ? `✓ Created PR #7 (${url}) for feature/base` : url, { repo: "acme/app", jiraSite: "" });
    t.backend["threadLinks"].saveLinks(worker, links, "auto");
  }
  const { ref, number } = t.pr(worker);
  expect(t.link(worker, ref)?.source).toBe("auto");
  t.github.setStatus("acme/app", number, { head: "first", checks: "passing", running: 0 });
  await t.backend.refreshLinks();
  now += 60_001;
  await t.backend.refreshLinks();
  expect(t.store.getValue("readyReminder:" + ref + ":first")).toBe(worker);
});

it("waits for real ownership before a numbered lookup can trigger any work", async () => {
  let now = Date.now();
  const t = await ghProject({ now: () => now });
  const worker = await t.start("this broke our build, fixes #7", "local");
  const ref = "acme/app#7";
  t.github.put("acme/app", { kind: "github-pr", number: 7, title: "Other work", state: "open",
    status: { head: "first", checks: "passing", failed: [], running: 0, review: null, unresolved: 0 } });
  const twice = async () => {
    await t.backend.refreshLinks();
    now += 60_001;
    await t.backend.refreshLinks();
  };
  await twice();
  expect(t.link(worker, ref)).toMatchObject({ source: "auto", role: "implementing" });
  expect(t.store.getValue("readyReminder:" + ref + ":first")).toBeFalsy();
  expect(t.results(worker)).toHaveLength(1);
  const { links } = linksInToolCall({ name: "Bash", input: {
    command: "gh pr view 7 --json url --jq .url || gh pr create --fill",
  } }, "https://github.com/acme/app/pull/7", { repo: "acme/app", jiraSite: "" });
  t.backend["threadLinks"].saveLinks(worker, links, "auto");
  await twice();
  expect(t.store.getValue("readyReminder:" + ref + ":first")).toBeFalsy();
  expect(t.results(worker)).toHaveLength(1);
  t.backend.setLinkRole(worker, t.link(worker, ref)!.id, "implementing");
  await twice();
  await waitFor(() => t.results(worker).length === 2, "authorized reminder");
});

it("keeps a Plan-only recipient pending and honors the coordinator's PR filter", async () => {
  const t = await fixture();
  const lead = await t.start("lead", "local");
  t.store.updateThread(t.worker, { permissionMode: "plan" });
  t.store.updateThread(lead, { permissionMode: "plan" });
  const sent = vi.spyOn(t.runners.at(-1)!, "send");
  t.backend.watchThread(lead, t.worker, ["pr-ci"]);
  t.pass();
  await t.refresh();
  await waitFor(() => sent.mock.calls.length > 0 && t.statusOf(lead) === "idle", "CI delivery");
  expect(sent.mock.calls[0][0].preferences ?? "").not.toContain("No readiness decision");
  await t.refresh();
  t.store.updateThread(lead, { permissionMode: "auto" });
  t.store.setWatch(lead, t.worker, ["finished"], t.now(), "acme/app#987");
  await t.refresh();
  expect(sent).toHaveBeenCalledTimes(1);
  expect(t.reminders()).toEqual([]);
  t.store.updateThread(t.worker, { permissionMode: "auto" });
  await t.refresh();
  expect(t.reminders()).toHaveLength(1);
});

it.each(["create", "send"])("releases the worker on runner %s failure", async phase => {
  const t = await fixture();
  t.pass();
  await t.refresh();
  const fail = () => { throw new Error("runner broke"); };
  if (phase === "create") {
    await t.runners.at(-1)!.stop();
    vi.spyOn(t.backend as unknown as { createRunner(): never }, "createRunner").mockImplementationOnce(fail);
  } else vi.spyOn(t.runners.at(-1)!, "send").mockImplementationOnce(fail);
  await t.refresh();
  expect(t.statusOf(t.worker)).toBe("error");
});

it("steers the worker once when it has moved on to another PR", async () => {
  const t = await fixture();
  t.pass();
  await t.refresh();
  t.github.put("acme/app", { kind: "github-pr", number: 98, title: "Other work", state: "open" });
  expect(await t.backend.addLink(t.worker, "acme/app#98", "implementing")).toMatchObject({ kind: "github-pr" });
  const runner = t.runners.at(-1)!;
  const sent = vi.spyOn(runner, "send").mockImplementation(() => {});
  t.backend.sendMessage(t.worker, "work on #98");
  runner["hooks"].onEvent({ type: "turn-start" });
  await t.refresh();
  await t.refresh();
  expect(t.reminders()).toHaveLength(1);
  expect(sent.mock.calls.at(-1)?.[2]).toBe("next");
  expect(t.store.listQueue(t.worker)).toHaveLength(0);
});

it("does not start a paid turn on another agent's link, even when it sets the role", async () => {
  let now = Date.now();
  const t = await ghProject({ now: () => now });
  const worker = await t.start("unrelated", "local");
  const lead = await t.start("other", "local", "auto");
  const ref = "acme/app#7";
  t.github.put("acme/app", { kind: "github-pr", number: 7, title: "Work", state: "open",
    status: { head: "first", checks: "passing", failed: [], running: 0, review: null, unresolved: 0 } });
  const link = await t.backend.addLink(worker, ref, "reviewing", "agent", lead);
  t.backend.setLinkRole(worker, link.id, "implementing", "agent", lead);
  const twice = async () => {
    await t.backend.refreshLinks();
    now += 60_001;
    await t.backend.refreshLinks();
  };
  await twice();
  expect(t.store.getValue("readyReminder:" + ref + ":first")).toBeFalsy();
  expect(t.results(worker)).toHaveLength(1);
  await t.backend.addLink(worker, ref, "implementing", "agent", worker);
  // An unchanged link or role from another agent cannot revoke the worker's confirmation.
  await t.backend.addLink(worker, ref, "implementing", "agent", lead);
  t.backend.setLinkRole(worker, link.id, "implementing", "agent", lead);
  await twice();
  await waitFor(() => t.results(worker).length === 2, "worker accepted the PR");
});

it("does not spend a worker turn when a busy lead has the passing report queued", async () => {
  const t = await fixture();
  const lead = await t.start("lead", "local");
  t.backend.watchThread(lead, t.worker, ["pr-ci"]);
  const runner = t.runners.at(-1)!;
  vi.spyOn(runner, "send").mockImplementation(() => {});
  t.backend.sendMessage(lead, "working");
  runner["hooks"].onEvent({ type: "turn-start" });
  t.pass();
  await t.refresh();
  await waitFor(() => t.store.listQueue(lead).some(m => m.text.includes("CI rollup passing")), "queued CI");
  await t.refresh();
  expect(t.reminders()).toEqual([]);
  expect(t.store.getValue("readyReminder:" + t.ref + ":first")).toBeFalsy();
});

it("doesn't steer a budgeted worker on unrelated work after cancellation", async () => {
  const t = await fixture();
  t.pass();
  await t.refresh();
  t.github.put("acme/app", { kind: "github-pr", number: 98, title: "Other work", state: "open" });
  expect(await t.backend.addLink(t.worker, "acme/app#98", "implementing")).toMatchObject({ kind: "github-pr" });
  t.store.setSetting("readyBudget:" + t.worker + ":" + t.ref, true);
  const runner = t.runners.at(-1)!;
  const sent = vi.spyOn(runner, "send").mockImplementation(() => {});
  t.backend.sendMessage(t.worker, "other work");
  runner["hooks"].onEvent({ type: "turn-start" });
  await t.refresh();
  expect(sent).toHaveBeenCalledTimes(1);
  expect(t.reminders()).toHaveLength(0);
});

it("never spends a standalone turn on a budgeted worker acting as coordinator", async () => {
  const t = await fixture();
  const lead = await t.start("coordinator", "local");
  await t.backend.addLink(lead, t.ref, "implementing");
  t.backend.watchThread(lead, t.worker, ["finished"]);
  t.store.setSetting("readyBudget:" + lead + ":" + t.ref, true);
  expect(t.backend.canTakeReadyNow(lead, t.ref)).toBe(false);
  t.pass();
  await t.refresh();
  await t.refresh();
  expect(t.reminders()).toHaveLength(1);
  expect(t.store.getValue("readyReminder:" + t.ref + ":first")).toBe(t.worker);
  expect(t.backend.getEvents(lead).filter(e => e.event.kind === "user" && e.event.text.includes("No readiness decision"))).toEqual([]);
});

it("a settled worker no longer blocks a coordinator that took on the PR", async () => {
  const t = await fixture();
  const former = await t.start("earlier work", "local");
  await t.backend.addLink(former, t.ref, "implementing");
  t.backend.watchThread(t.worker, former, ["pr"]);
  await t.backend.settleThread(former);
  t.pass();
  await t.refresh();
  await t.refresh();
  expect(t.reminders()).toHaveLength(1);
});

it("an unconfirmed link on a watched thread does not block the owning worker", async () => {
  const t = await fixture();
  const other = await t.start("earlier work", "local");
  await t.backend.addLink(other, t.ref, "implementing", "agent", t.worker);
  t.backend.watchThread(t.worker, other, ["pr"]);
  t.pass();
  await t.refresh();
  await t.refresh();
  expect(t.reminders()).toHaveLength(1);
});

it("waits while the worker is still reviewing its only open PR", async () => {
  const t = await fixture();
  t.pass();
  await t.refresh();
  const runner = t.runners.at(-1)!;
  const sent = vi.spyOn(runner, "send").mockImplementation(() => {});
  t.backend.sendMessage(t.worker, "continue reviewing");
  runner["hooks"].onEvent({ type: "turn-start" });
  await t.refresh();
  expect(sent).toHaveBeenCalledTimes(1);
  expect(t.reminders()).toHaveLength(0);
});

it("reuses the held CI report when a worker wakes after the reminder delay", async () => {
  const t = await fixture();
  const lead = await t.start("lead", "local");
  const sent = vi.spyOn(t.runners.at(-1)!, "send");
  t.backend.watchThread(lead, t.worker, ["pr-ci"]);
  t.backend.snoozeThread(t.worker, 60);
  t.pass();
  await t.refresh();
  await t.refresh();
  expect(t.backend["watchDelivery"].held.some(r => r.worker === t.worker && r.status?.kind === "pr-ci")).toBe(true);
  t.backend.unsnoozeThread(t.worker);
  await waitFor(() => sent.mock.calls.length > 0 && t.statusOf(lead) === "idle", "held CI delivery");
  await t.refresh();
  expect(sent).toHaveBeenCalledTimes(1);
  expect(sent.mock.calls[0][0].preferences).toContain("No readiness decision");
  expect(sent.mock.calls[0][0].preferences).toContain("It grants no further work and leaves the user's existing requests, such as Ship, in place");
  expect(t.reminders()).toEqual([]);
});
