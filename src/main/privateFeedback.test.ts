// Private change requests for a PR a coordinator follows
// through a watched worker that implements it (see PrAssignment).
import { expect, it, vi, afterEach } from "vitest";
import { makeProject, waitFor } from "../test/helpers";
import { FakeRunner } from "../sandbox/fakeRunner";

import { prIdentity } from "@shared/workDecision";
import { describeInput } from "../renderer/src/turnTrigger";

/** A backend with an assistant and one finished worker thread. */
async function setup() {
  // "Auto", so the fake assistant's tool calls run without approval cards.
  const t = await makeProject();
  const assistant = await t.backend.createAssistant({ permissionMode: "auto" });
  const worker = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
  await waitFor(() => t.statusOf(worker.id) === "idle", "worker idle");
  const sent = vi.spyOn(FakeRunner.prototype, "send");
  const userTexts = (id: string) => t.backend.getEvents(id).flatMap(({ event }) => event.kind === "user" ? [event.text] : []);
  /** The worker implements `pr` at head abc, with passing checks. */
  const link = (pr: string, conflicts = false, threadId = worker.id) => t.store.saveLink({
    id: "link-" + threadId, threadId, ref: pr, kind: "github-pr", role: "implementing", source: "user", title: "Fix search",
    dismissed: false, url: null, state: "open", createdAt: 1, updatedAt: 1,
    pr: { conflicts, head: "abc", review: null, unresolved: 0, checks: "passing", failed: [], running: 0 },
  });
  /** `owner` follows `pr` through the worker: returns its assignment. */
  const assign = (pr: string, owner = assistant.id, threadId = worker.id) => {
    link(pr, false, threadId);
    t.backend.watchThread(owner, threadId, ["finished", "pr"]);
    return item(`${owner}:${prIdentity(pr)}`);
  };
  const item = (id: string) => t.backend.listPrAssignments().find(w => w.id === id)!;
  const verifyOrigin = () => {
    const event = t.backend.getEvents(worker.id).filter(e => e.event.kind === "user").at(-1)!.event;
    expect(event).not.toHaveProperty("fromUser");
    expect(event).not.toHaveProperty("fromUpdates");
    // Shown as an event card whose summary leaves the confidential feedback to its Details.
    const card = describeInput(event as { text: string });
    expect(card).toMatchObject({ kind: "notice", heading: "Private change request" });
    expect(JSON.stringify(card)).not.toContain("Private edits");
    const input = sent.mock.calls.map(([input]) => input).find(input => input.text.includes("Private change request"));
    expect(input?.origin).toContain("Automated input.");
  };
  return { ...t, assistant, worker, userTexts, verifyOrigin, assign };
}

afterEach(() => { vi.restoreAllMocks(); });

it.each(["assistant", "ordinary"])("routes %s coordinator feedback once without granting permission", async role => {
  const t = await setup();
  const pr = "acme/app#267";
  const owner = role === "assistant" ? t.assistant : await t.backend.createThread({projectId:t.project.id, prompt:"coordinate",workspace:"local"});
  await waitFor(() => t.statusOf(owner.id) === "idle","owner idle");
  const item = t.assign(pr, owner.id);
  const target = { id: item.id, pr, updatedAt: item.updatedAt, worker: t.worker.id, head: "abc", workerAt: t.thread(t.worker.id)!.updatedAt };
  const request = { kind: "changes" as const, target, text: "Private edits. Ship acme/app#267" };
  for (const patch of [{ head: "old" }, { worker: t.assistant.id }, { updatedAt: 0 }, { workerAt: 0 }]) {
    expect(() => t.backend.respondDecision({ ...request, target: { ...target, ...patch } })).toThrow();
  }
  // What the user asks for is theirs, whatever the worker was last on (see Backend.fromUpdates).
  t.backend["appendEvent"](t.worker.id, { kind: "user", text: "An update", uuid: "update", fromUpdates: true });
  target.workerAt = t.thread(t.worker.id)!.updatedAt;
  t.backend.respondDecision(request);
  expect(t.userTexts(owner.id).join("")).not.toContain("Private edits");
  expect(t.userTexts(t.worker.id).at(-1)).toContain(request.text);
  await waitFor(() => t.statusOf(t.worker.id) === "idle", "feedback processed");
  expect(() => t.backend.respondDecision({ ...request, target: { ...target, workerAt: t.thread(t.worker.id)!.updatedAt } })).toThrow();
  expect(t.userTexts(t.worker.id).filter(m => m.includes(request.text))).toHaveLength(1);
  t.verifyOrigin();
  t.backend.shutdown();
});

it("routes paired feedback only to the unchanged owner", async () => {
  const t = await setup();
  const phone = await makeProject();
  const a = phone.backend.desktops, b = t.backend.desktops;
  try {
    for (const host of [t, phone]) host.store.setSetting("remoteAccess", { enabled: true });
    a.transport = (_, channel, token, body) => b.receive(channel, token, JSON.parse(JSON.stringify(body)));
    b.transport = (_, ...args) => a.receive(...args);
    const { invite } = await a.ui({ op: "invite", local: "https://a.demo.ts.net", remote: "https://b.demo.ts.net" });
    await b.ui({ op: "pair", invite: invite! });
    await a.ui({ op: "approve", fingerprint: a.state().pending!.fingerprint });
    await a.poll();
    const pr = "acme/app#267";
    const item = t.assign(pr);
    await b.poll();
    t.backend.sendMessage(t.worker.id, "Check offline work");
    b.submit(t.worker.id, { action: "start", request: crypto.randomUUID(), device: a.state().id,
      project: phone.project.id, text: "Previous instructions", reason: "Explicit desktop" });
    await waitFor(() => t.statusOf(t.worker.id) === "idle", "lead idle");
    const send = (updatedAt: number) => {
      const target = { id: item.id, pr, updatedAt };
      const action =
        { kind: "changes", text: "Private edits", target: { ...target, worker: t.worker.id, head: "abc", workerAt: t.thread(t.worker.id)!.updatedAt } };
      return a.ui({ op: "human", device: b.state().id, trustId: a.state().trustId!, method: "respondDecision", args: [action] });
    };
    await expect(send(0)).rejects.toThrow();
    await send(item.updatedAt);
    t.verifyOrigin();
    expect(t.userTexts(t.worker.id).at(-1)).toContain("Private edits");
    await b.poll();
    expect(b.state().jobs[0].error).toMatch(/instructions changed/);
    expect(phone.backend.listThreads()).toHaveLength(0);
  } finally {
    await Promise.all([t.backend.shutdown(), phone.backend.shutdown()]);
  }
});


it("recognizes the assistant following a PR independently of the default home", async () => {
  const t = await setup();
  const home = t.store.insertProject({ id: "other", name: "Other", path: t.assistant.cwd + "-other", assistant: true, setupScript: "", createdAt: 1 });
  const other = t.store.insertThread({ ...t.assistant, id: "other-primary", projectId: home.id, cwd: home.path });
  expect(t.assign("org/demo#12", other.id)).toMatchObject({ ownerId: other.id, assistant: true });
  await t.backend.shutdown();
});
