// Decisions' PR cards: Ship, Hold and private change requests for a PR a coordinator follows
// through a watched worker that implements it (see PrAssignment).
import { expect, it } from "vitest";
import { makeProject, waitFor } from "../test/helpers";
import { replyText } from "@shared/types";
import { prIdentity } from "@shared/workDecision";

/** A backend with an assistant and one finished worker thread. */
async function setup() {
  // "Auto", so the fake assistant's tool calls run without approval cards.
  const t = await makeProject();
  const assistant = await t.backend.createAssistant({ permissionMode: "auto" });
  const worker = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
  await waitFor(() => t.statusOf(worker.id) === "idle", "worker idle");
  const replies = (id: string) => t.backend.getEvents(id).flatMap(({ event }) => {
    const text = replyText(event);
    return text ? [text] : [];
  });
  const userTexts = (id: string) => t.backend.getEvents(id).flatMap(({ event }) => event.kind === "user" ? [event.text] : []);
  const ask = async (text: string) => {
    const count = t.results(assistant.id).length;
    t.backend.sendUserMessage(assistant.id, text);
    await waitFor(() => t.results(assistant.id).length > count && t.statusOf(assistant.id) === "idle", `reply to ${text}`);
    return replies(assistant.id).at(-1)!;
  };
  /** The worker implements `pr` at head abc, with passing checks. */
  const link = (pr: string, conflicts = false, threadId = worker.id) => t.store.saveLink({
    id: "link-" + threadId, threadId, ref: pr, kind: "github-pr", role: "implementing", source: "user", title: "Fix search",
    dismissed: false, url: null, state: "open", createdAt: 1, updatedAt: 1,
    pr: { conflicts, head: "abc", review: null, unresolved: 0, checks: "passing", failed: [], running: 0 },
  });
  /** `owner` follows `pr` through the worker: returns its card's assignment. */
  const assign = (pr: string, owner = assistant.id, threadId = worker.id) => {
    link(pr, false, threadId);
    t.backend.watchThread(owner, threadId, ["finished", "pr"]);
    return item(`${owner}:${prIdentity(pr)}`);
  };
  const item = (id: string) => t.backend.listPrAssignments().find(w => w.id === id)!;
  return { ...t, assistant, worker, userTexts, ask, link, assign, item };
}

it("scopes a Decisions confirmation to the unchanged PR and the answering assistant turn", async () => {
  const t = await setup();
  const pr = "acme/app#267";
  const prior = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
  await waitFor(() => t.statusOf(prior.id) === "idle", "prior worker idle");
  t.backend.watchThread(t.assistant.id, prior.id, ["finished"]);
  const item = t.assign(pr);
  const saved = t.backend.changeAssistantMemory(t.backend.getAssistantMemory().version, {
    action: "save", id: null, note: { category: "Holds", text: "Pause release", why: "", when: "",
      projectId: t.project.id, threadId: prior.id },
  });
  await t.backend.deleteThread(prior.id, false);
  const target = { id: item.id, pr, updatedAt: item.updatedAt, head: "abc" };
  const link = (conflicts: boolean) => t.link(pr, conflicts);
  link(false);
  // Only the assistant's own cards can be shipped from Decisions.
  expect(() => t.backend.shipDecision({ ...target, id: `${t.worker.id}:${pr}` })).toThrow(/changed/);
  expect(() => t.backend.shipDecision(target)).toThrow(/hold/);
  t.backend.changeAssistantMemory(saved.version, { action: "delete", id: saved.entries[0].id });
  link(true);
  expect(() => t.backend.shipDecision(target)).toThrow(/changed/);
  link(false);
  expect(() => t.backend.shipDecision({ ...target, head: "old" })).toThrow(/changed/);
  expect(() => t.backend.shipDecision({ ...target, pr: "acme/app#268" })).toThrow(/changed/);
  t.backend.shipDecision(target);
  expect(t.userTexts(t.assistant.id).at(-1)).toContain("Ship acme/app#267");
  expect(t.userTexts(t.assistant.id).at(-1)).not.toContain("grant_work_mode");
  expect(t.backend.getEvents(t.assistant.id).filter(e => e.event.kind === "user-answer").at(-1)?.event)
    .toMatchObject({ choices: [{ workId: item.id, answer: "Ship acme/app#267" }] });
  await waitFor(() => t.statusOf(t.assistant.id) === "idle", "assistant idle");
  await t.ask("stop shipping");
  const hold = { question: "Ship ACME/app#0267?", answer: "Hold ACME/app#0267" };
  const ship = { question: "Ship acme/app#267?", answer: "Ship acme/app#267", workId: item.id };
  for (const choices of [[ship, hold], [hold, ship]]) {
    t.store.recordUserAnswer(t.assistant.id, { kind: "user-answer", uuid: "hold", choices }, new Set([item.id]));
    expect(t.item(item.id)?.shippingHeld).toBe(true);
    expect(() => t.backend.shipDecision({ ...target, updatedAt: t.item(item.id).updatedAt })).toThrow(/hold/);
  }
  t.backend.shutdown();
});

it("routes change requests to the assigned implementer once and records a durable hold without granting permission", async () => {
  const t = await setup();
  const pr = "acme/app#267";
  const item = t.assign(pr);
  const target = { id: item.id, pr, updatedAt: item.updatedAt, holdSeq: 0, held: false, shipSent: false, worker: t.worker.id, head: "abc", workerAt: t.thread(t.worker.id)!.updatedAt };
  const request = { kind: "changes" as const, target, text: "Private edits. Ship acme/app#267" };
  for (const patch of [{ shipSent: true }, { head: "old" }, { worker: t.assistant.id }, { updatedAt: 0 }, { workerAt: 0 }]) {
    expect(() => t.backend.respondDecision({ ...request, target: { ...target, ...patch } })).toThrow();
  }
  expect(t.store.shippingHolds(t.assistant.id).size).toBe(0);
  t.backend.respondDecision(request);
  expect(t.store.shippingHolds(t.assistant.id).has(pr)).toBe(true);
  expect(t.store.workNotice(t.assistant.id)).toContain(pr);
  expect(t.store.claimConflict(pr, t.worker.id)).toBe(false);
  expect(t.userTexts(t.assistant.id).join("")).not.toContain("Private edits");
  expect(t.userTexts(t.worker.id).at(-1)).toContain(request.text);
  expect(t.item(item.id).shippingHeld).toBe(true);
  expect(() => t.backend.shipDecision(target)).toThrow(/hold/);
  await waitFor(() => t.statusOf(t.worker.id) === "idle", "feedback processed");
  expect(() => t.backend.respondDecision({ ...request, target: { ...target, held: true, holdSeq: t.store.holdSequences(t.assistant.id).get(pr)!, workerAt: t.thread(t.worker.id)!.updatedAt } })).toThrow();
  expect(t.userTexts(t.worker.id).filter(m => m.includes(request.text))).toHaveLength(1);
  t.backend.shutdown();
});

it("answers only the current idle reply once", async () => {
  const t = await setup();
  await t.ask("Exports ready.\n\n**Your choice:** CSV or JSON?");
  const seq = t.thread(t.assistant.id)!.headline!.seq;
  const answer = { kind: "reply" as const, threadId: t.assistant.id, seq, text: "CSV" };
  expect(() => t.backend.respondDecision({ ...answer, seq: seq - 1 })).toThrow();
  t.backend.respondDecision(answer);
  expect(() => t.backend.respondDecision(answer)).toThrow();
  expect(t.userTexts(t.assistant.id).at(-1)).toBe("CSV");
  t.backend.shutdown();
});

it.each(["ordinary", "assistant"])("holds active work once from Decisions (%s)", async role => {
  const t = await setup();
  const pr = "acme/app#267";
  let owner = t.assistant;
  if (role === "ordinary") {
    owner = t.worker;
    const worker = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(worker.id) === "idle", "second worker idle");
    t.assign(pr, owner.id, worker.id);
  } else t.assign(pr);
  const item = t.item(`${owner.id}:${pr}`);
  t.backend.sendUserMessage(owner.id, "ship the change");
  const response = { kind: "hold" as const, target: { id: item.id, pr, updatedAt: item.updatedAt } };
  t.backend.respondDecision(response);
  expect(t.item(item.id).shippingHeld).toBe(true);
  expect(t.store.shippingHolds(owner.id).has(pr)).toBe(true);
  expect(t.store.claimConflict(pr, t.worker.id)).toBe(false);
  t.backend.respondDecision(response);
  expect(t.backend.getEvents(owner.id).filter(e => e.event.kind === "user-answer")).toHaveLength(1);
  t.backend.shutdown();
});

it("rejects a replay after the Ship turn ends and respects another coordinator's Hold", async () => {
  const t = await setup();
  const pr = "acme/app#267";
  const item = t.assign(pr);
  const target = { id: item.id, pr, updatedAt: item.updatedAt, head: "abc" };
  t.backend.shipDecision(target);
  await waitFor(() => t.statusOf(t.assistant.id) === "idle", "Ship processed");
  expect(() => t.backend.shipDecision(target)).toThrow(/Already submitted/);
  expect(t.backend.getEvents(t.assistant.id).filter(e => e.event.kind === "user-answer")).toHaveLength(1);
  // Another coordinator follows the same PR through its own worker, and holds it.
  const coordinator = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
  await waitFor(() => t.statusOf(coordinator.id) === "idle", "coordinator idle");
  const other = t.assign(pr, coordinator.id);
  t.backend.respondDecision({ kind: "hold", target: { id: other.id, pr, updatedAt: other.updatedAt } });
  expect(t.item(item.id).shippingHeld).toBe(true);
  expect(() => t.backend.shipDecision(target)).toThrow(/hold/);
  t.backend.shutdown();
});

it.each(["changes", "hold", "ship"] as const)("routes paired %s only to the unchanged owner", async kind => {
  const t = await setup();
  const phone = await makeProject();
  const a = phone.backend.desktops, b = t.backend.desktops;
  try {
    for (const host of [t, phone]) host.store.setSetting("remoteAccess", { enabled: true });
    a.transport = (_, channel, token, body) => b.receive(channel, token, JSON.parse(JSON.stringify(body)));
    b.transport = (_, ...args) => a.receive(...args);
    const { invite } = await a.ui({ op: "invite", local: "https://a.demo.ts.net", remote: "https://b.demo.ts.net" });
    await b.ui({ op: "pair", invite: invite! });
    await a.poll();
    const pr = "acme/app#267";
    const item = t.assign(pr);
    if (kind === "changes") {
      await b.poll();
      t.backend.sendMessage(t.worker.id, "Check offline work");
      b.submit(t.worker.id, { action: "start", request: crypto.randomUUID(), device: a.state().id,
        project: phone.project.id, text: "Previous instructions", reason: "Explicit desktop" });
      await waitFor(() => t.statusOf(t.worker.id) === "idle", "lead idle");
    }
    const send = (updatedAt: number) => {
      const target = { id: item.id, pr, updatedAt };
      const action = kind === "ship" ? { ...target, head: "abc" } : kind === "hold" ? { kind, target } :
        { kind, text: "Private edits", target: { ...target, holdSeq: 0, held: false, shipSent: false, worker: t.worker.id, head: "abc", workerAt: t.thread(t.worker.id)!.updatedAt } };
      return a.ui({ op: "human", device: b.state().id, trustId: a.state().trustId!, method: kind === "ship" ? "shipDecision" : "respondDecision", args: [action] });
    };
    await expect(send(0)).rejects.toThrow();
    await send(item.updatedAt);
    if (kind === "ship") expect(t.userTexts(t.assistant.id).at(-1)).toContain(pr);
    else expect(t.store.shippingHolds(t.assistant.id).has(pr)).toBe(true);
    if (kind === "changes") expect(t.userTexts(t.worker.id).at(-1)).toContain("Private edits");
    if (kind === "changes") {
      await b.poll();
      expect(b.state().jobs[0].error).toMatch(/instructions changed/);
    }
    expect(phone.backend.listThreads()).toHaveLength(0);
  } finally {
    await Promise.all([t.backend.shutdown(), phone.backend.shutdown()]);
  }
});

