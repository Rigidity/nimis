import { randomUUID } from "node:crypto";
import { reviewTarget } from "@shared/dashboardReview";
import { expect, it, onTestFinished, type vi } from "vitest";
import type { DesktopAction } from "@shared/desktop";
import { call, freePort, pair } from "../test/pairedClient";
import { setup, unpaired } from "../test/pairedDesktops";
import { legacyPair } from "../test/legacyPair";
import { holdNextTurn, liveHead, waitFor } from "../test/helpers";
import { FakeSpeech } from "../sandbox/fakeSpeech";
import { createHandlers } from "./api";
import { RemoteAccess, type CallTable } from "./remote";

const ref = "acme/app#12";
const note = { changed: "Show tax.", tested: "Receipts" };

async function worker(b: Awaited<ReturnType<typeof setup>>["b"], number = 12, below: number | null = null, head="first") {
  const { backend, project, github } = b;
  const { id } = await backend.createThread({ projectId: project.id, workspace: "local", prompt: "work", permissionMode: "auto" });
  await waitFor(() => b.statusOf(id) === "idle", "worker");
  github.put("acme/app", { kind: "github-pr", number, title: "Receipts " + number, state: "open",
    status: { head, checks: "passing", failed: [], running: 0, review: null, unresolved: 0, conflicts: false, below } });
  const pr = "acme/app#" + number;
  await backend.addLink(id, pr, "implementing");
  await backend.refreshLinks(id);
  const mark = (notReady?: string) => backend.notes.markReady(id, { pr, ...note, ...(notReady ? { notReady } : { reviewedHead: liveHead(backend, id, pr) }), ...(below && { stackTitle: "Receipts" }) });
  return { id, mark, item: await mark() };
}

it("refreshes linked PRs and questions together without one action resolving the other", async () => {
  const { b, x } = await setup();
  const t = await worker(b);
  await b.backend.updateSettings({ questionModes: { own: "dashboard", agents: "ask" } });
  const { device, trustId, directory } = x.state();
  const target = { device: device!, trustId: trustId! };
  const { created } = await x.ui({ op: "thread", ...target, grant: directory!.grant, request: {
    kind: "create", operation: randomUUID(), id: b.project.id, text: "askuser", workspace: "local", revision: directory!.defaults.revision,
  } });
  await waitFor(() => b.statusOf(created!) === "idle", "question");
  await x.poll();
  const { questions, readyPrs } = x.state();
  expect(questions).toHaveLength(1);
  expect(readyPrs).toMatchObject([{ ref, note }]);
  await x.ui({ op: "dismissReady", ...target, dismiss: readyPrs![0].dismiss! });
  expect(x.state().readyPrs).toEqual([]);
  expect(x.state().questions).toEqual(questions);
  b.backend.dashboard.reopen(t.item.id);
  await x.poll();
  await x.ui({ op: "answerLinked", ...target, answer: {
    receipt: questions![0].receipt, response: { choice: questions![0].body.options[0].label, note: "" },
  } });
  expect(x.state().questions).toEqual([]);
  expect(x.state().readyPrs).toMatchObject([{ ref, note }]);
});

it("shares one live note over loopback, revalidates concurrent actions and refreshes after a merge offline", async () => {
  const { a, b, x, y } = await setup(true);
  const t = await worker(b);
  await x.poll();
  const state = () => x.state().peers![0];
  const dismiss = (): DesktopAction => ({ op: "dismissReady", trustId: state().trustId!, device: state().device!, dismiss: state().readyPrs![0].dismiss! });
  expect(state().readyPrs).toMatchObject([{ ref, note, threadId: t.id }]);
  expect(a.backend.dashboard.snapshot().items).toEqual([]);
  const old = dismiss();
  await t.mark("Review pending");
  await expect(x.ui(old)).rejects.toThrow(/changed/);
  await x.poll();
  expect(state().readyPrs).toEqual([]);
  await t.mark();
  await x.poll();
  const stale = dismiss();
  b.backend.setHideFromComputers(t.id, true);
  await expect(x.ui(stale)).rejects.toThrow(/changed/);
  await x.poll();
  expect(state().readyPrs).toEqual([]);
  expect(JSON.stringify(state())).not.toContain("Receipts");
  b.backend.setHideFromComputers(t.id, false);
  await x.poll();
  const simultaneous = x.ui(dismiss());
  b.backend.dashboard.dismiss(t.item.id);
  await simultaneous.catch(e => expect(String(e)).toMatch(/changed/));
  await x.poll();
  expect(state().readyPrs).toEqual([]);
  expect(b.backend.dashboard.snapshot().items).toEqual([]);
  expect(b.backend.dashboard.snapshot().dismissed).toEqual([ref]);
  b.backend.dashboard.reopen(t.item.id);
  expect(b.backend.dashboard.snapshot().dismissed).toBeUndefined();
  expect(b.store.getValue("dismissedReady:" + ref)).toBeFalsy();
  await x.poll();
  expect(state().readyPrs).toHaveLength(1);
  await y.ui({ op: "lan", enabled: false, discovery: false });
  await x.poll();
  expect(state().online).toBe(false);
  expect(state().readyPrs).toBeUndefined();
  b.github.setState("acme/app", 12, "merged");
  await b.backend.refreshLinks();
  await y.ui({ op: "lan", enabled: true, discovery: false });
  await x.ui({ op: "reconnect", trustId: state().trustId!, manual: y.state().lan.addresses[0] });
  await x.poll();
  await waitFor(() => state().online, "reconnected");
  expect(state().readyPrs).toEqual([]);
}, 30000);

it("shares a review recorded while checks ran only once they pass on that commit", async () => {
  const { b, x } = await setup();
  const t = await worker(b);
  const head = "a".repeat(40);
  const listed = async (status: object) => {
    b.github.setStatus("acme/app", 12, status);
    await b.backend.refreshLinks();
    await x.poll();
    return x.state().readyPrs!.map(p => p.ref);
  };
  await listed({ head, checks: "pending", running: 1 });
  await b.backend.notes.markReady(t.id, { pr: ref, ...note, reviewedHead: head });
  expect(await listed({})).toEqual([]);
  // The computer that owns the decision keeps it, so the other one doesn't ask for one or list its own copy.
  expect(x.hasReadyDecision(ref)).toBe(true);
  expect(await listed({ checks: "passing", running: 0 })).toEqual([ref]);
  expect(await listed({ head: "b".repeat(40) })).toEqual([]);
  expect(await listed({ head })).toEqual([ref]);
});

it("uses the visible stack and keeps dashboard prose private while any thread is hidden", async () => {
  const { b, x } = await setup();
  const top = await worker(b, 13, 12);
  await x.poll();
  expect(x.state().readyPrs).toEqual([]);
  const bottom = await worker(b);
  await x.poll();
  expect(x.state().readyPrs?.map(r => r.ref)).toEqual([ref, "acme/app#13"]);
  b.backend.setHideFromComputers(top.id, true);
  await x.poll();
  expect(x.state().readyPrs).toHaveLength(1);
  expect(x.state().readyPrs![0].note).toBeUndefined();
  b.store.dashboard.close(bottom.item.id, "withdrawn", Date.now(), "private coordinator detail");
  await x.poll();
  const projected = x.state().directory!.dashboard!.snapshot.closed.find(i => i.id === bottom.item.id);
  expect(projected?.closed).toMatchObject({ reason: "withdrawn", note: null });
  expect(JSON.stringify(x.state())).not.toContain("private coordinator detail");
  b.backend.setHideFromComputers(bottom.id, true);
  b.backend.setHideFromComputers(top.id, false);
  await x.poll();
  expect(x.state().readyPrs).toEqual([]);
  b.github.setState("acme/app", 13, "closed");
  await b.backend.refreshLinks();
  expect(b.store.dashboard.get(top.item.id)?.state).toBe("closed");
});

it("allows only a fresh control grant to dismiss, and tolerates a directory without readiness", async () => {
  const { a, b } = await unpaired(false);
  const { x, y } = await legacyPair(a, b);
  const share = (access: "control" | "view" | "off") => y.ui({ op: "sharing", access, trustId: y.state().trustId! });
  await worker(b);
  await share("control");
  await x.poll();
  const { device, trustId, readyPrs } = x.state();
  const request = { op: "dismissReady", trustId: trustId!, device: device!, dismiss: readyPrs![0].dismiss! } as const;
  await share("view");
  await expect(x.ui(request)).rejects.toThrow(/disabled/);
  await x.poll();
  expect(x.state().readyPrs![0].dismiss).toBeUndefined();
  expect(x.pairedReady()).toEqual([]);
  await expect(x.ui({ op: "thread", device: device!, trustId: trustId!, grant: x.state().directory!.grant, request: {
    kind: "replyReady", id: readyPrs![0].threadId, mark: request.dismiss, text: "Go", revision: "old", operation: crypto.randomUUID(),
  } })).rejects.toThrow(/view only/i);
  await expect(x.ui(request)).rejects.toThrow();
  await share("off");
  await x.poll();
  expect(x.state().readyPrs).toBeUndefined();
  await share("control");
  // An old desktop ignores the opt-in field and returns just its directory.
  const send = x.transport;
  x.transport = (url, channel, auth, body) => send(url, channel, auth, channel === "human" ? { ...body as object, ready: undefined } : body);
  await x.poll();
  expect(x.state().directory?.control).toBe(true);
  expect(x.state().readyPrs).toBeUndefined();
  x.transport = send;
  await x.poll();
  await expect(x.ui(request)).rejects.toThrow();
  expect(x.state().readyPrs).toHaveLength(1);
});

async function dashboardPhone({ backend, store }: Awaited<ReturnType<typeof setup>>["a"]) {
  const handlers = createHandlers(backend, { pickDirectory: async () => null, openPath: async () => {}, launch: async () => {}, speech: new FakeSpeech(() => {}) });
  const remote = new RemoteAccess({
    store, serveApp: (_req, res) => res.end(), onChange: () => {}, proposal: id => backend.remoteProposal(id), approvalThread: id => backend.approvalThread(id),
  });
  onTestFinished(() => remote.stop());
  await remote.start(handlers as unknown as CallTable);
  const port = await freePort();
  await remote.update({ enabled: true, port });
  const phone = { base: `http://127.0.0.1:${port}` };
  const cookie = (await pair(phone, remote.startPairing().pairing!.code)).headers.get("set-cookie")!.split(";")[0];
  return { phone, cookie };
}

it("shares the same ready list and thread directory with a phone while keeping routing work private", async () => {
  const { a, b, x } = await setup();
  const { backend, store } = a;
  createHandlers(b.backend,{openPath:async()=>{},launch:async()=>{}} as never);
  const { item } = await worker(b,12,null,"c".repeat(40));
  const quiet = await worker(b, 16);
  b.backend.snoozeThread(quiet.id, 10);
  await x.poll();
  const { phone, cookie } = await dashboardPhone(a);
  const state = (await (await call(phone, "desktop", [{ op: "state" }], cookie)).json() as import("@shared/desktop").DesktopResponse).state!;
  const { readyPrs, device, trustId } = x.state();
  expect(state.readyPrs).toEqual(readyPrs);
  expect(x.state().projects.flatMap(p => p.work).some(w => w.refs.includes("acme/app#16"))).toBe(true);
  expect(JSON.stringify(state.peers![0].projects)).not.toContain("acme/app#16");
  expect(state.peers![0].directory!.grant).toBe(x.state().directory!.grant);
  expect(state.peers![0].directory!.threads).toContainEqual(expect.objectContaining({ id: quiet.id }));
  const response = await call(phone, "desktop", [{ op: "dismissReady", device, trustId, dismiss: readyPrs![0].dismiss }], cookie);
  expect(response.status).toBe(200);
  expect(b.store.dashboard.get(item.id)?.closed?.reason).toBe("dismissed");
  expect(x.state().readyPrs).toEqual([]);
  await x.poll();
  const d = x.state().directory!;
  expect(d.dashboard?.snapshot.closed.some((i) => i.id === item.id)).toBe(true);
  const undo = {
    op: "thread",
    device,
    trustId,
    grant: d.grant,
    request: { kind: "call", id: item.threadId, operation: randomUUID(), call: "reopenDashboardItem", args: [item.id] },
  };
  expect((await call(phone, "desktop", [undo], cookie)).ok).toBe(true);
  await x.poll();
  expect(x.state().directory?.dashboard?.snapshot.items.some((i) => i.id === item.id)).toBe(true);
  expect((await call(phone, "desktop", [undo], cookie)).ok).toBe(false);
  const id="paired/"+trustId+"/"+item.threadId;
  const target=reviewTarget(id,b.backend.getThread(item.threadId!)!.links[0]);
  const request={op:"review",id,input:{target,text:"Ship it"}};
  expect((await call(phone,"desktop",[request])).ok).toBe(false);
  expect((await call(phone,"desktop",[request],cookie)).ok).toBe(true);
  expect((await call(phone,"desktop",[request],cookie)).ok).toBe(false);
  expect(b.backend.getDashboard().actions).toMatchObject([{threadId:item.threadId,ship:true}]);
  expect(backend.getDashboard().actions).toEqual([]);
});

it("transfers the mark to the new worker, uses the latest visible status and protects a hidden replacement", async () => {
  const { b, x } = await setup();
  const first = await worker(b);
  await x.poll();
  const old = x.state().readyPrs![0];
  await b.backend.settleThread(first.id);
  const next = await worker(b);
  expect(next.item.id).not.toBe(first.item.id);
  expect(next.item.threadId).toBe(next.id);
  b.backend.setHideFromComputers(next.id, true);
  await x.poll();
  expect(x.state().readyPrs).toEqual([]);
  expect(x.state().readyElsewhere).toEqual([]);
  expect(x.hasReadyDecision(ref)).toBe(false);
  b.backend.unsettleThread(first.id);
  await expect(first.mark()).rejects.toThrow(/Another worker/);
  b.backend.setHideFromComputers(next.id, false);
  await next.mark();
  await x.poll();
  expect(x.state().readyPrs![0]).toMatchObject({ threadId: next.id });
  expect(x.state().readyPrs![0].dismiss).not.toBe(old.dismiss);
  b.github.setStatus("acme/app", 12, { checks: "failing", failed: [{ name: "tests", url: null, summary: null }] });
  await b.backend.refreshLinks(first.id);
  await x.poll();
  expect(x.state().readyPrs).toEqual([]);
  await b.backend.settleThread(first.id);
  await next.mark();
  await x.poll();
  expect(x.state().readyPrs![0].threadId).toBe(next.id);
});

it("picks one home for two independent marks and keeps its decision after dismissal", async () => {
  const { a, b, x, y, hold } = await setup();
  hold.a = false;
  const [left, right] = await Promise.all([worker(a), worker(b)]);
  const [home, viewer, mark] = left.id < right.id ? [x, y, left] : [y, x, right];
  const poll = () => Promise.all([x.poll(), y.poll()]);
  await poll();
  expect(home.state().readyPrs).toEqual([]);
  expect(home.state().readyElsewhere).toEqual([]);
  expect(viewer.state().readyPrs).toMatchObject([{ threadId: mark.id }]);
  expect(viewer.state().readyElsewhere).toEqual([ref]);
  expect(home.pairedReady()).toEqual([]);
  await mark.mark("More review");
  await poll();
  expect(viewer.state().readyPrs).toEqual([]);
  expect(viewer.state().readyElsewhere).toEqual([ref]);
  await mark.mark();
  await poll();
  const { device, trustId, readyPrs } = viewer.state();
  await viewer.ui({ op: "dismissReady", trustId: trustId!, device: device!, dismiss: readyPrs![0].dismiss! });
  await poll();
  expect(viewer.state().readyElsewhere).toEqual([ref]);
  expect(viewer.state().readyPrs).toEqual([]);
  expect(home.state().readyPrs).toEqual([]);
  const transport = viewer.transport;
  viewer.transport = async () => { throw new Error("offline"); };
  await viewer.poll();
  expect(viewer.state().readyPrs).toBeUndefined();
  expect(viewer.state().readyElsewhere).toEqual([ref]);
  await home.poll();
  expect(home.state().readyPrs).toEqual([]);
  const elsewhere = new Set<string>();
  viewer.pairedReady(elsewhere);
  expect(elsewhere.has(ref)).toBe(true);
  viewer.transport = transport;
  await poll();
  expect(viewer.state().readyElsewhere).toEqual([ref]);
});

it.each(["view", "control"] as const)("elects a single worker with %s access before either computer has a decision", async access => {
  const { a, b, hold } = await unpaired(false);
  const { x, y } = await legacyPair(a, b);
  for (const host of [x, y]) await host.ui({ op: "sharing", access, trustId: host.state().trustId! });
  hold.a = false;
  const ids = await Promise.all([a, b].map(async t => {
    const { id } = await t.backend.createThread({ projectId: t.project.id, workspace: "local", prompt: "work", permissionMode: "auto" });
    await waitFor(() => t.statusOf(id) === "idle", "worker");
    t.github.put("acme/app", { kind: "github-pr", number: 12, title: "Change", state: "open",
      status: { head: "first", checks: "passing", failed: [], running: 0, review: null, unresolved: 0, conflicts: false, below: null } });
    await t.backend.addLink(id, ref, "implementing");
    await t.backend.refreshLinks();
    for (const since of t.backend["linkStatus"]["passingSince"].values()) since.at -= 60_001;
    return id;
  }));
  await Promise.all([x.poll(), y.poll()]);
  await Promise.all([a.backend.refreshLinks(), b.backend.refreshLinks()]);
  const reminders = [a, b].flatMap((t, i) => t.backend.getEvents(ids[i]).filter(e => e.event.kind === "user" && e.event.text.includes("No readiness decision")));
  expect(reminders).toHaveLength(1);
});

it("resolves split stacks on both computers and blocks the top after dismissing the base", async () => {
  const { a, b, x, y, hold } = await setup();
  hold.a = false;
  const base = await worker(a);
  const top = await worker(b, 13, 12);
  const poll = () => Promise.all([x.poll(), y.poll()]);
  await poll();
  expect(x.state().readyPrs?.map(r => r.ref)).toEqual(["acme/app#13"]);
  expect(y.state().readyPrs?.map(r => r.ref)).toEqual([ref]);
  expect(x.pairedReady().map(r => r.pr)).toEqual(["acme/app#13"]);
  await poll(); // The top's owner has now seen the base.
  expect(b.backend.notes.whyNotListed(top.item)).toBeNull();
  const { device, trustId, readyPrs, directory } = x.state();
  const action = { op: "thread" as const, device: device!, trustId: trustId!, grant: directory!.grant };
  const { conversation } = await x.ui({ ...action, request: { kind: "read", id: top.id, after: 0 } });
  const mark = readyPrs![0].dismiss!;
  expect(mark).toBeTruthy();
  a.backend.dashboard.dismiss(base.item.id);
  // The owner still sees the base. Refuse before forwarding the reply.
  await expect(x.ui({ ...action, request: { kind: "replyReady", id: top.id, mark, text: "Go",
    revision: conversation!.revision, operation: crypto.randomUUID() } })).rejects.toThrow(/changed/);
  expect(b.backend.getEvents(top.id).filter(e => e.event.kind === "user")).toHaveLength(1);
  await poll();
  expect(x.state().readyPrs).toEqual([]);
  expect(y.state().readyPrs).toEqual([]);
  expect(b.backend.notes.whyNotListed(top.item)).toContain("#12");
  await expect(x.ui({ op: "dismissReady", trustId: trustId!, device: device!, dismiss: readyPrs![0].dismiss! })).rejects.toThrow();
});

it.each(["view", "control"] as const)("respects an earlier prompt when the second owner arrives later with %s access", async access => {
  const pair = access === "control" ? await setup() : await unpaired(false);
  const { a, b, hold } = pair;
  const { x, y } = access === "control" ? pair : await legacyPair(a, b);
  if (access === "view") for (const host of [x, y]) await host.ui({ op: "sharing", access, trustId: host.state().trustId! });
  hold.a = false;
  const [left, right] = await Promise.all([worker(a), worker(b)]);
  const [first, second, earlier, later] = left.id > right.id ? [a, b, left, right] as const : [b, a, right, left] as const;
  first.store.dashboard.close(earlier.item.id, "withdrawn", Date.now());
  second.store.dashboard.close(later.item.id, "withdrawn", Date.now());
  for (const t of [a, b]) for (const since of t.backend["linkStatus"]["passingSince"].values()) since.at -= 60_001;
  await first.backend.refreshLinks();
  await Promise.all([x.poll(), y.poll()]);
  await second.backend.refreshLinks();
  const key = "readyReminder:" + ref + ":first";
  expect(first.store.getValue(key)).toBe(earlier.id);
  expect(second.store.getValue(key)).toBe(true);
  expect(first.backend.getEvents(earlier.id).filter(e => e.event.kind === "user")).toHaveLength(2);
  expect(second.backend.getEvents(later.id).filter(e => e.event.kind === "user")).toHaveLength(1);
});

it.each([["user", "first"], ["agent", "first"], ["user", "second"]] as const)("elects one coordinator for %s links and %s head before the next directory poll", async (source, head) => {
  const { a, b, x, y, hold } = await setup();
  hold.a = false;
  const workers = await Promise.all([a, b].map(async t => {
    const start = async () => {
      const { id } = await t.backend.createThread({ projectId: t.project.id, workspace: "local", prompt: "work", permissionMode: "auto" });
      await waitFor(() => t.statusOf(id) === "idle", "worker");
      return id;
    };
    const id = await start();
    const lead = await start();
    t.github.put("acme/app", { kind: "github-pr", number: 12, title: "Change", state: "open",
      status: { head: "first", checks: "pending", failed: [], running: 1, review: null, unresolved: 0, conflicts: false, below: null } });
    await t.backend.addLink(id, ref, "implementing", source, id);
    await t.backend.refreshLinks();
    t.backend.watchThread(lead, id, ["pr-ci"]);
    return { id, lead };
  }));
  await Promise.all([x.poll(), y.poll()]);
  await Promise.all([a, b].map(async t => {
    t.github.setStatus("acme/app", 12, { head, checks: "passing", running: 0 });
    await t.backend.refreshLinks();
  }));
  await waitFor(() => [a, b].every((t, i) => t.backend.getEvents(workers[i].lead).filter(e => e.event.kind === "user").length > 1), "both CI reports");
  const receipts = [a, b].flatMap(t => t.store.getValue<string>("readyReminder:" + ref + ":" + head) ?? []);
  expect(receipts).toEqual([workers.map(w => w.id).sort()[0]]);
});

it("reports success after the owner dismisses even if the immediate refresh fails", async () => {
  const { b, x } = await setup();
  const t = await worker(b);
  await x.poll();
  const { device, trustId, readyPrs } = x.state();
  const transport = x.transport;
  x.transport = async (url, channel, auth, body) => {
    if (b.store.dashboard.get(t.item.id)?.state === "closed") throw new Error("offline");
    return transport(url, channel, auth, body);
  };
  await x.ui({ op: "dismissReady", trustId: trustId!, device: device!, dismiss: readyPrs![0].dismiss! });
  expect(b.store.dashboard.get(t.item.id)?.closed?.reason).toBe("dismissed");
  expect(x.state().readyPrs).toBeUndefined();
  x.transport = transport;
  await x.poll();
  expect(x.state().readyPrs).toEqual([]);
});

it("shows a split stack with one-way sharing without offering an unverifiable dismissal", async () => {
  const { a, b, hold } = await unpaired(false);
  hold.a = false;
  const { x, y } = await legacyPair(a, b);
  await y.ui({ op: "sharing", access: "control", trustId: y.state().trustId! });
  await worker(a);
  await worker(b, 13, 12);
  await x.poll();
  expect(x.state().readyPrs).toMatchObject([{ ref: "acme/app#13", missingBase: true }]);
  expect(x.state().readyPrs![0].dismiss).toBeUndefined();
});

it("respects a decision on a view-only peer without exposing it through the agent list", async () => {
  const { a, b, hold } = await unpaired(false);
  hold.a = false;
  const { x, y } = await legacyPair(a, b);
  await y.ui({ op: "sharing", access: "view", trustId: y.state().trustId! });
  const local = await worker(a);
  a.store.dashboard.close(local.item.id, "withdrawn", Date.now());
  const second = await worker(a);
  a.store.dashboard.close(second.item.id, "withdrawn", Date.now());
  const remote = await worker(b);
  b.backend.dashboard.dismiss(remote.item.id);
  await x.poll();
  expect(x.pairedReady()).toEqual([]);
  expect(x.hasReadyDecision(ref)).toBe(true);
  x.transport = async () => { throw new Error("offline"); };
  await x.poll();
  for (const since of a.backend["linkStatus"]["passingSince"].values()) since.at -= 60_001;
  await a.backend.refreshLinks();
  expect(a.store.getValue("readyReminder:" + ref + ":first")).toBeFalsy();
});

it.each(["view", "control"] as const)("keeps a one-way %s peer’s earlier reminder through disconnection", async access => {
  const { a, b, hold } = await unpaired(false);
  hold.a = false;
  const { x, y } = await legacyPair(a, b);
  await y.ui({ op: "sharing", access, trustId: y.state().trustId! });
  const [left, right] = await Promise.all([worker(a), worker(b)]);
  a.store.dashboard.close(left.item.id, "withdrawn", Date.now());
  b.store.dashboard.close(right.item.id, "withdrawn", Date.now());
  for (const t of [a, b]) for (const since of t.backend["linkStatus"]["passingSince"].values()) since.at -= 60_001;
  await b.backend.refreshLinks();
  await x.poll();
  x.transport = async () => { throw new Error("offline"); };
  await x.poll();
  await a.backend.refreshLinks();
  expect(a.backend.getEvents(left.id).filter(e => e.event.kind === "user")).toHaveLength(1);
  expect(b.backend.getEvents(right.id).filter(e => e.event.kind === "user")).toHaveLength(2);
});

it.each(["merged", "closed"] as const)("keeps the superseded note hidden when only the home sees %s", async state => {
  const { a, b, x, y, hold } = await setup();
  hold.a = false;
  const [left, right] = await Promise.all([worker(a), worker(b)]);
  const [home, viewer, owner] = left.id < right.id ? [x, y, a] : [y, x, b];
  await Promise.all([x.poll(), y.poll()]);
  expect(viewer.state().readyPrs).toHaveLength(1);
  owner.github.setState("acme/app", 12, state);
  await owner.backend.refreshLinks();
  await viewer.poll();
  await home.poll();
  expect(viewer.state().readyElsewhere).toEqual([ref]);
  expect(viewer.state().readyPrs).toEqual([]);
  expect(home.state().readyPrs).toEqual([]);
});

it("defers to a one-way host even when the viewer’s implementing thread ranks first", async () => {
  const { a, b, hold } = await unpaired(false);
  hold.a = false;
  const { x, y } = await legacyPair(a, b);
  const [left, right] = await Promise.all([worker(a), worker(b)]);
  const [viewer, host, owner, mark] = left.id < right.id ? [x, y, b, right] as const : [y, x, a, left] as const;
  await host.ui({ op: "sharing", access: "control", trustId: host.state().trustId! });
  await viewer.poll();
  expect(viewer.state().readyPrs).toMatchObject([{ threadId: mark.id }]);
  // The viewer's old note must not claim ownership when sharing becomes mutual.
  await viewer.ui({ op: "sharing", access: "control", trustId: viewer.state().trustId! });
  await host.poll();
  await viewer.poll();
  expect(host.state().readyElsewhere).toEqual([]);
  expect(viewer.state().readyPrs).toMatchObject([{ threadId: mark.id }]);
  const [local, duplicate] = left.id < right.id ? [a, left] as const : [b, right] as const;
  local.backend.setHideFromComputers(duplicate.id, true);
  viewer.state();
  owner.backend.dashboard.dismiss(mark.item.id);
  await viewer.poll();
  local.backend.setHideFromComputers(duplicate.id, false);
  await host.poll();
  await viewer.poll();
  expect(host.state().readyPrs).toEqual([]);
  expect(viewer.state().readyPrs).toEqual([]);
  expect(viewer.state().readyElsewhere).toEqual([ref]);
});

it("binds a linked dashboard reply to the visible worker, turn and reviewed mark", async () => {
  const { b, x } = await setup();
  const t = await worker(b);
  const other = await worker(b, 14);
  await x.poll();
  const peer = x.state().peers![0];
  const base = { op: "thread" as const, trustId: peer.trustId!, device: peer.device!, grant: peer.directory!.grant };
  const read = async (id: string) => (await x.ui({ ...base, request: { kind: "read", id, after: 0 } })).conversation!.revision;
  const mark = () => x.state().readyPrs!.find(r => r.ref === ref)!.dismiss!;
  const reply = (id: string, revision: string, token: string) => x.ui({ ...base, request: {
    kind: "replyReady", id, revision, mark: token, text: "Explain the receipt", operation: crypto.randomUUID(),
  } });
  const first = mark();
  await expect(reply(other.id, await read(other.id), first)).rejects.toThrow(/changed/);
  await t.mark();
  await expect(reply(t.id, await read(t.id), first)).rejects.toThrow(/changed/);
  await b.backend.addLink(other.id, ref, "implementing");
  await b.backend.refreshLinks(other.id);
  b.backend.watchThread(t.id, other.id, ["finished"]);
  b.backend.setHideFromComputers(other.id, true);
  await x.poll();
  const revision = await read(t.id);
  const current = mark();
  expect((await reply(t.id, revision, current)).sent).toBe("sent");
  await expect(reply(t.id, revision, current)).rejects.toThrow(/changed/);
  expect(b.backend.getEvents(t.id).findLast(e => e.event.kind === "user")?.event).toMatchObject({ text: expect.stringMatching(/acme\/app#12.*Explain the receipt/s), fromUser: true });
  expect(JSON.stringify(b.backend.getEvents(t.id).findLast(e => e.event.kind === "user"))).not.toContain(other.id);
  b.backend.setHideFromComputers(t.id, true);
  await expect(reply(t.id, revision, current)).rejects.toThrow();
});

it("puts a linked dashboard reply about a PR into the worker's running turn, on its own computer", async () => {
  const { b, x } = await setup();
  const t = await worker(b);
  const runner = b.runners.at(-1)!;
  const release = holdNextTurn(runner);
  b.backend.sendUserMessage(t.id, "the task");
  await x.poll();
  const peer = x.state().peers![0];
  const base = { op: "thread" as const, trustId: peer.trustId!, device: peer.device!, grant: peer.directory!.grant };
  const { conversation } = await x.ui({ ...base, request: { kind: "read", id: t.id, after: 0 } });
  const mark = x.state().readyPrs!.find((r) => r.ref === ref)!.dismiss!;
  expect((await x.ui({ ...base, request: { kind: "replyReady", id: t.id, revision: conversation!.revision, mark, text: "Ship it", operation: crypto.randomUUID() } })).sent).toBe("sent");
  expect((runner.send as ReturnType<typeof vi.fn>).mock.calls.slice(1).map(([input, , priority]) => [(input as { text: string }).text.includes("Ship it"), priority])).toEqual([[true, "next"]]);
  expect(b.queued(t.id)).toEqual([]);
  release();
  await waitFor(() => b.statusOf(t.id) === "idle", "the turn");
});

it.each(["auto", "plan"] as const)("elects a worker over its own coordinator across desktops (%s worker)", async mode => {
  const { a, b, x, y, hold } = await setup();
  hold.a = false;
  const [left, right] = await Promise.all([worker(a), worker(b)]);
  for (const [t, w] of [[a, left], [b, right]] as const) t.store.dashboard.close(w.item.id, "withdrawn", Date.now());
  const [home, mine] = left.id < right.id ? [a, left] as const : [b, right] as const;
  const { id: lead } = await home.backend.createThread({ projectId: home.project.id, workspace: "local", prompt: "lead", permissionMode: "auto" });
  await waitFor(() => home.statusOf(lead) === "idle", "lead");
  await home.backend.addLink(lead, ref, "implementing");
  home.backend.watchThread(lead, mine.id, ["finished"]);
  home.store.updateThread(mine.id, { permissionMode: mode });
  await home.backend.refreshLinks();
  const candidates = home.backend.readyCandidates(home.backend.pollThreads());
  expect(candidates).toEqual([home.thread(mine.id)!.links[0].id]);
  await Promise.all([x.poll(), y.poll()]);
  for (const t of [a, b]) for (const since of t.backend["linkStatus"]["passingSince"].values()) since.at -= 60_001;
  await Promise.all([a.backend.refreshLinks(), b.backend.refreshLinks()]);
  expect([a, b].flatMap(t => t.store.getValue<string>("readyReminder:" + ref + ":first") ?? [])).toEqual([mine.id]);
  expect(home.backend.getEvents(lead).findLast(e => e.event.kind === "user")?.event).toMatchObject({ text: expect.stringContaining("No readiness decision") });
});

it("keeps the elected reminder worker when both computers go offline before delivery", async () => {
  const { a, b, x, y, hold } = await setup();
  hold.a = false;
  const [left, right] = await Promise.all([worker(a), worker(b)]);
  for (const [t, w] of [[a, left], [b, right]] as const) t.store.dashboard.close(w.item.id, "withdrawn", Date.now());
  await Promise.all([x.poll(), y.poll()]);
  x.transport = y.transport = async () => { throw Error("offline"); };
  await Promise.all([x.poll(), y.poll()]);
  for (const t of [a, b]) for (const since of t.backend["linkStatus"]["passingSince"].values()) since.at -= 60_001;
  await Promise.all([a.backend.refreshLinks(), b.backend.refreshLinks()]);
  expect([a, b].flatMap(t => t.store.getValue<string>("readyReminder:" + ref + ":first") ?? [])).toEqual([[left.id, right.id].sort()[0]]);
});

it("withdraws a pending Ship from linked dashboards and rejects an old reply after removal", async () => {
  const { b, x } = await setup();
  const t = await worker(b);
  await x.poll();
  const peer = x.state().peers![0];
  const base = { op: "thread" as const, trustId: peer.trustId!, device: peer.device!, grant: peer.directory!.grant };
  const reply = async (mark: string) => {
    const { conversation } = await x.ui({ ...base, request: { kind: "read", id: t.id, after: 0 } });
    return x.ui({ ...base, request: { kind: "replyReady", id: t.id, revision: conversation!.revision,
      mark, text: "Ship it", operation: crypto.randomUUID() } });
  };
  const first = peer.readyPrs![0].dismiss!;
  b.backend.sendUserMessage(t.id, "question");
  await waitFor(() => b.statusOf(t.id) === "awaiting-approval", "worker waits for input");
  b.backend.pauseForUser(t.id);
  expect((await reply(first)).sent).toBe("paused");
  await x.poll();
  expect(x.state().readyPrs).toEqual([]);
  expect(b.backend.getDashboard().actions).toMatchObject([{ ship: true, status: "paused" }]);
  const [message] = b.backend.getQueue(t.id).items;
  b.backend.removeQueuedMessage(message.id);
  await expect(reply(first)).rejects.toThrow(/changed/);
  expect(b.backend.getQueue(t.id).items).toEqual([]);
  await x.poll();
  const fresh = x.state().readyPrs![0];
  expect(fresh.dismiss).not.toBe(first);
  expect(JSON.stringify(fresh)).not.toContain(message.id);
  expect((await reply(fresh.dismiss!)).sent).toBe("paused");
  expect(b.backend.getQueue(t.id).items).toHaveLength(1);
});

it("blocks a stale linked reply when the viewer has already queued Ship for the same PR", async () => {
  const { a, b, hold } = await unpaired(false);
  hold.a = false;
  const { x, y } = await legacyPair(a, b);
  await y.ui({ op: "sharing", access: "control", trustId: y.state().trustId! });
  const remote = await worker(b);
  await x.poll();
  const peer = x.state().peers![0];
  const mark = peer.readyPrs![0].dismiss!;
  const base = { op: "thread" as const, trustId: peer.trustId!, device: peer.device!, grant: peer.directory!.grant };
  const { conversation } = await x.ui({ ...base, request: { kind: "read", id: remote.id, after: 0 } });
  const transport = x.transport;
  x.transport = async () => { throw new Error("offline"); };
  await x.poll();
  const local = await worker(a);
  a.backend.sendUserMessage(local.id, "question");
  await waitFor(() => a.statusOf(local.id) === "awaiting-approval", "worker waits for input");
  const target = reviewTarget(local.id, a.thread(local.id)!.links[0]);
  expect(a.backend.dashboardReply(local.id, { target, text: "Ship it" })).toBe("queued");
  a.backend.pauseForUser(local.id);
  x.transport = transport;
  await x.poll();
  expect(x.state().readyElsewhere).toEqual([ref]);
  expect(x.state().readyPrs).toEqual([]);
  const ship = (token: string) => x.ui({ ...base, request: { kind: "replyReady", id: remote.id, mark: token, text: "Ship it",
    revision: conversation!.revision, operation: crypto.randomUUID() } });
  await expect(ship(mark)).rejects.toThrow(/list changed/);
  expect(a.backend.getDashboard().actions).toMatchObject([{ threadId: local.id, status: "paused" }]);
  expect(b.backend.getDashboard().actions).toEqual([]);

  a.backend.snoozeThread(local.id, 5);
  expect(a.backend.getDashboard().actions).toEqual([]);
  expect(x.state().readyPrs).toEqual([]);
  await expect(ship(mark)).rejects.toThrow(/list changed/);
  a.backend.unsnoozeThread(local.id);
  const [queued] = a.backend.getQueue(local.id).items;
  a.backend.removeQueuedMessage(queued.id);
  const fresh = x.state().readyPrs![0].dismiss!;
  expect(fresh).not.toBe(mark);
  const afterEdit = a.backend.getDashboard().edits[ref];
  expect(() => a.backend.dashboardReply(local.id, { target: { ...target, afterEdit }, text: "Ship it" })).toThrow(/another computer/);
  await expect(ship(mark)).rejects.toThrow(/list changed/);
  expect(b.backend.getDashboard().actions).toEqual([]);
  expect((await ship(fresh)).sent).toBe("sent");
});

it.each(["single", "stack", "split"])("rechecks %s before delivering exactly one request to the linked bottom worker", async (kind) => {
  const { a, b, x, y, hold } = await setup();
  hold.a = false;
  createHandlers(b.backend, { openPath: async () => {}, launch: async () => {} } as never);
  const base = await worker(b, 12, null, "a".repeat(40));
  const upper = kind === "split" ? a : b;
  const top = kind === "single" ? undefined : await worker(upper, 13, 12, "b".repeat(40));
  await y.poll();
  await x.poll();
  const paired = (id: string) => "paired/" + x.state().trustId + "/" + id;
  const id = paired(base.id);
  const first = reviewTarget(id, b.backend.getThread(base.id)!.links[0]);
  const second = top && reviewTarget(upper === a ? top.id : paired(top.id), upper.backend.getThread(top.id)!.links[0]);
  const action: DesktopAction = {
    op: "review",
    id,
    input: { target: second ? { stack: [first, second] } : first, text: second ? "Ship the stack" : "Ship it" },
  };
  expect(x.state().directory?.dashboard?.snapshot.items.some((i) => i.threadId === base.id)).toBe(true);
  if (top) await expect(x.ui({ ...action, input: { target: first, text: "Ship it" } })).rejects.toThrow(/changed/);
  await expect(
    x.ui({ ...action, input: { target: { ...first, revision: first.revision.replace(/"[0-9a-f]{40}"/, '"wrong"') }, text: "Ship it" } }),
  ).rejects.toThrow();
  const { id: question } = b.store.dashboard.add(
    {
      ...b.backend.dashboard.about(b.backend.getThread(base.id)!),
      pr: ref,
      body: { kind: "question", question: "Wait for review?", decided: null } as never,
    },
    Date.now(),
  );
  await expect(x.ui(action)).rejects.toThrow(/changed/);
  b.store.dashboard.close(question, "withdrawn", Date.now());
  const results = await Promise.allSettled([x.ui(action), x.ui(action)]);
  expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(b.backend.getDashboard().actions).toMatchObject([
    { threadId: base.id, ship: true, reviews: second ? [{ ref }, { ref: second.ref }] : [{ ref }] },
  ]);
  expect(a.backend.getDashboard().actions).toEqual([]);
  await x.poll();
  expect(x.state().directory?.dashboard?.snapshot.actions).toMatchObject([{ threadId: base.id, ship: true }]);
});

it("checks newly added remote members before accepting an old local preview and dispatches the full stack locally once",async()=>{
  const {a,b,x,hold}=await setup();
  hold.a=false;
  const base=await worker(a,12,null,"a".repeat(40));
  await x.poll();
  const first=reviewTarget(base.id,a.backend.getThread(base.id)!.links[0]);
  const top=await worker(b,13,12,"b".repeat(40));
  await expect(x.ui({op:"review",id:base.id,input:{target:first,text:"Ship it"}})).rejects.toThrow(/changed/);
  const second=reviewTarget("paired/"+x.state().trustId+"/"+top.id,b.backend.getThread(top.id)!.links[0]);
  const request:DesktopAction={op:"review",id:base.id,input:{target:{stack:[first,second]},text:"Ship the stack"}};
  await x.ui(request);
  await expect(x.ui(request)).rejects.toThrow();
  expect(a.backend.getDashboard().actions).toMatchObject([{threadId:base.id,ship:true,reviews:[{ref},{ref:second.ref}]}]);
  expect(b.backend.getDashboard().actions).toEqual([]);
});

it.each([true, false])(
  "preserves split-stack holds and lets a fresh preview replace a withdrawn request (bottom here: %s)",
  async (here) => {
    const { a, b, x, y, hold } = await setup();
    hold.a = false;
    createHandlers(b.backend, { openPath: async () => {}, launch: async () => {} } as never);
    const bottom = here ? a : b,
      upper = here ? b : a;
    const base = await worker(bottom, 12, null, "a".repeat(40)),
      top = await worker(upper, 13, 12, "b".repeat(40));
    await y.poll();
    await x.poll();
    const member = (home: typeof a, id: string) =>
      reviewTarget(home === a ? id : "paired/" + x.state().trustId + "/" + id, home.backend.getThread(id)!.links[0]);
    const first = member(bottom, base.id),
      second = member(upper, top.id);
    const send = (text: string, afterEdit?: string) =>
      x.ui({ op: "review", id: first.threadId, input: { text, target: { stack: [{ ...first, afterEdit }, second] } } });
    bottom.backend.sendUserMessage(base.id, "question");
    await waitFor(() => bottom.statusOf(base.id) === "awaiting-approval", "worker waiting");
    bottom.backend.pauseForUser(base.id);
    expect((await send("Ship the stack")).sent).toBe("paused");
    const [message] = bottom.backend.getQueue(base.id).items;
    bottom.backend.removeQueuedMessage(message.id);
    await x.poll();
    await expect(send("Ship the stack")).rejects.toThrow();
    const edits = here ? a.backend.getDashboard().edits : x.state().directory!.dashboard!.snapshot.edits;
    expect((await send("Ship the stack", edits![ref])).sent).toBe("paused");
    const paused = () => [bottom.thread(base.id), upper.thread(top.id)].map((t) => !!t!.links[0].conflictResolution?.paused);
    await send("Pause conflict resolution on acme/app#13");
    expect(paused()).toEqual([false, true]);
    await send("Do not push");
    expect(paused()).toEqual([true, true]);
    expect(upper.backend.getQueue(top.id).items).toEqual([]);
  },
);

it("does not forward an upper PR hidden while the bottom worker refreshes", async () => {
  const { a, b, x, hold } = await setup();
  hold.a = false;
  const base = await worker(b, 12, null, "a".repeat(40)),
    top = await worker(a, 13, 12, "b".repeat(40));
  await x.poll();
  const id = "paired/" + x.state().trustId + "/" + base.id;
  const stack = [reviewTarget(id, b.thread(base.id)!.links[0]), reviewTarget(top.id, a.thread(top.id)!.links[0])];
  const wire = x.transport;
  let changed = false;
  x.transport = async (...args) => {
    const result = await wire(...args);
    if (!changed) {
      changed = true;
      a.backend.setHideFromComputers(top.id, true);
    }
    return result;
  };
  await expect(x.ui({ op: "review", id, input: { target: { stack }, text: "Ship the stack" } })).rejects.toThrow(/unavailable/);
  expect(changed).toBe(true);
  expect(b.backend.getDashboard().actions).toEqual([]);
});

it("keeps the lower Ship incomplete across disconnect until the upper worker refreshes", async () => {
  const { a, b, x, hold } = await setup();
  hold.a = false;
  const base = await worker(a, 12, null, "a".repeat(40));
  await worker(b, 13, 12, "b".repeat(40));
  await x.poll();
  const wire = x.transport;
  x.transport = async () => { throw Error("offline"); };
  await x.poll();
  expect(x.state().missingStackBases).toEqual([ref]);
  const { phone, cookie } = await dashboardPhone(a);
  const state = await call(phone, "desktop", [{ op: "state" }], cookie);
  expect(await state.json()).toMatchObject({ state: { peers: [{ missingStackBases: [ref] }] } });
  const input = { target: reviewTarget(base.id, a.thread(base.id)!.links[0]), text: "Ship it" };
  expect(() => a.backend.dashboardReply(base.id, input)).toThrow(/Reconnect/);
  expect((await call(phone, "dashboardReply", [base.id, input], cookie)).ok).toBe(false);
  expect((await call(phone, "desktop", [{ op: "review", id: base.id, input }], cookie)).ok).toBe(false);
  await expect(x.ui({ op: "review", id: base.id, input })).rejects.toThrow(/Reconnect/);
  x.transport = wire;
  await x.poll();
  expect(x.state().missingStackBases).toBeUndefined();
  // A stale phone may still assume it can use the local-only route.
  const stale = await call(phone, "dashboardReply", [base.id, input], cookie);
  expect(stale.ok).toBe(false);
  expect(await stale.text()).toContain("changed");
  await expect(x.ui({ op: "review", id: base.id, input })).rejects.toThrow(/changed/);
  expect(a.backend.getDashboard().actions).toEqual([]);
});

it("rechecks newer failing checks held by a duplicate implementer after preview", async () => {
  const { a, b, x, y, hold } = await setup();
  hold.a = false;
  const head = "a".repeat(40);
  const left = await worker(a, 12, null, head);
  const right = await worker(b, 12, null, head);
  await y.poll();
  await x.poll();
  const remote = x.state().electedReviews?.includes(ref);
  const id = remote ? "paired/" + x.state().trustId + "/" + right.id : left.id;
  const target = reviewTarget(id, a.thread(left.id)!.links[0]);
  const duplicate = remote ? a : b;
  duplicate.github.put("acme/app", { kind: "github-pr", number: 12, title: "Receipts 12", state: "open",
    status: { head, checks: "failing", failed: [{ name: "test", url: null, summary: null }], running: 0, review: null, unresolved: 0, conflicts: false, below: null } });
  await duplicate.backend.refreshLinks(remote ? left.id : right.id);
  await expect(x.ui({ op: "review", id, input: { target, text: "Ship it" } })).rejects.toThrow(/changed/);
  expect(a.backend.getDashboard().actions).toEqual([]);
  expect(b.backend.getDashboard().actions).toEqual([]);
});

it("checks the upper revision on a relayed phone request and sends once to the linked bottom", async () => {
  const { a, b, x, y, hold } = await setup();
  hold.a = false;
  createHandlers(b.backend, { openPath: async () => {}, launch: async () => {} } as never);
  const first = await worker(b, 12, null, "a".repeat(40));
  const top = await worker(a, 13, 12, "b".repeat(40));
  await y.poll();
  await x.poll();
  const { phone, cookie } = await dashboardPhone(a);
  const id = "paired/" + x.state().trustId + "/" + first.id;
  const base = reviewTarget(id, b.thread(first.id)!.links[0]);
  const upper = reviewTarget(top.id, a.thread(top.id)!.links[0]);
  const send = (revision: string) => call(phone, "desktop", [{ op: "review", id, input: {
    target: { stack: [base, { ...upper, revision }] }, text: "Ship the stack",
  } }], cookie);
  expect((await send(upper.revision.replace("b".repeat(40), "c".repeat(40)))).ok).toBe(false);
  expect(b.backend.getDashboard().actions).toEqual([]);
  expect((await send(upper.revision)).ok).toBe(true);
  expect((await send(upper.revision)).ok).toBe(false);
  expect(b.backend.getDashboard().actions).toMatchObject([{ threadId: first.id, ship: true }]);
  expect(a.backend.getDashboard().actions).toEqual([]);
});

it("quotes external blockers without copying private explanations to the receiving thread", async () => {
  const { a, b, x, y, hold } = await setup();
  hold.a = false;
  createHandlers(b.backend, { openPath: async () => {}, launch: async () => {} } as never);
  const first = await worker(b, 12, null, "a".repeat(40));
  const top = await worker(a, 13, 12, "b".repeat(40));
  await top.mark("private review explanation");
  a.store.dashboard.add({ ...a.backend.dashboard.about(a.thread(top.id)!), pr: "acme/app#13",
    body: { kind: "question", question: "Private question?", decided: null } as never }, Date.now());
  await y.poll();
  await x.poll();
  const id = "paired/" + x.state().trustId + "/" + first.id;
  const stack = [reviewTarget(id, b.thread(first.id)!.links[0]), reviewTarget(top.id, a.thread(top.id)!.links[0])];
  await x.ui({ op: "review", id, input: { target: { stack }, text: "Ship both once CI passes" } });
  const event = JSON.stringify(b.backend.getEvents(first.id).findLast(e => e.event.kind === "user"));
  expect(event).toContain("not marked ready or blocked");
  expect(event).toContain("a question about it is still open");
  expect(event).not.toMatch(/private review explanation|Private question|\bundefined\b/);
});

it("refuses a replaced mark even when its revision and the reviewed commit match", async () => {
  const { b, x } = await setup();
  const first = await worker(b, 12, null, "a".repeat(40));
  await x.poll();
  const id = "paired/" + x.state().trustId + "/" + first.id;
  const target = { ...reviewTarget(id, b.thread(first.id)!.links[0]), mark: first.item.revision, markId: first.item.id };
  b.backend.dashboard.dismiss(first.item.id);
  const replacement = await first.mark();
  expect(replacement.id).not.toBe(first.item.id);
  expect(replacement.revision).toBe(first.item.revision);
  await expect(x.ui({ op: "review", id, input: { target, text: "Ship it" } })).rejects.toThrow(/changed/);
  expect(b.backend.getDashboard().actions).toEqual([]);
});

it("preserves a written local instruction with an unknown head while another dashboard is connected", async () => {
  const { a, x, hold } = await setup();
  hold.a = false;
  const first = await worker(a);
  await x.poll();
  const target = reviewTarget(first.id, a.thread(first.id)!.links[0]);
  expect(await x.dashboardReply(first.id, { target, text: "Ship it", written: true })).toBe("sent");
  expect(JSON.stringify(a.backend.getEvents(first.id).findLast(e => e.event.kind === "user"))).toContain("commit unknown");
});
