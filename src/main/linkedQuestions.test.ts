import { randomUUID } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import { heldDirectories, withDirectories, type DesktopAction, type DesktopResponse } from "@shared/desktop";
import { FakeSpeech } from "../sandbox/fakeSpeech";
import { waitFor } from "../test/helpers";
import { call, freePort, pair } from "../test/pairedClient";
import { setup } from "../test/pairedDesktops";
import { createHandlers } from "./api";
import { questionSource } from "./linkedQuestions";
import { PairedThreads } from "./pairedThreads";
import { RemoteAccess, type CallTable } from "./remote";

async function work(agent = false, prompt = "askuser") {
  const { a, b, x, y, sessions } = await setup();
  await b.backend.updateSettings({ questionModes: { own: agent ? "ask" : "dashboard", agents: agent ? "decide" : "ask" } });
  const { device, trustId, directory } = x.state();
  const destination = { device: device!, trustId: trustId! };
  if (agent) {
    const lead = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "lead" });
    await waitFor(() => sessions.has(lead.id), "lead active");
    const result = await sessions.get(lead.id)!.nimis.call("create_thread", {
      device, project: b.project.id, workspace: "local", prompt: "askuser", watch: [],
    });
    expect(result.isError, result.content[0].text).toBeFalsy();
  } else {
    await x.ui({ op: "thread", ...destination, grant: directory!.grant, request: {
      kind: "create", operation: randomUUID(), id: b.project.id, text: prompt, workspace: "local", revision: directory!.defaults.revision,
    } });
  }
  const [thread] = b.backend.listThreads();
  await waitFor(() => b.statusOf(thread.id) === "idle", "question");
  const [item] = b.backend.dashboard.snapshot().items;
  expect(item).toMatchObject({ linkedOrigin: true, threadId: thread.id, state: "open" });
  expect(thread).toMatchObject({ startedByAgent: agent, questionMode: null });
  expect(b.backend.questionStep(thread)).toBe(agent ? "decide" : "dashboard");
  await x.poll();
  const questions = () => x.state().questions;
  expect(questions()).toHaveLength(1);
  const [row] = questions()!;
  expect(row.body).toEqual(item.body);
  expect(JSON.stringify(row)).not.toContain(item.id);
  expect(x.state("agent").questions).toBeUndefined();
  expect(a.backend.dashboard.snapshot().items).toEqual([]);
  const answer = { op: "answerLinked", ...destination, answer: {
    receipt: row.receipt, response: { choice: row.body.options[0].label, note: "From the linked dashboard" },
  } } satisfies DesktopAction;
  const answers = () => b.store.dashboard.answers(item.id);
  const delivered = () => b.backend.getEvents(thread.id).filter(({ event }) => event.kind === "user" && event.dashboardAnswers?.length);
  return { a, b, x, y, item, row, answer, thread, questions, answers, delivered };
}

it("takes the first answer on the owner and closes both dashboards, even if the response is lost", async () => {
  const { x, b, item, answer, answers, delivered, questions } = await work(true);
  const wire = x.transport;
  x.transport = async (...args) => {
    const result = await wire(...args);
    if (args[1] === "human") throw new Error("lost response");
    return result;
  };
  await expect(x.ui(answer)).rejects.toThrow(/before sending again/);
  expect(questions()).toBeUndefined();
  expect(x.state().directory?.threads).toHaveLength(1);
  expect(answers()).toHaveLength(1);
  x.transport = wire;
  await expect(x.ui(answer)).rejects.toThrow(/changed|answered/);
  expect(b.backend.dashboard.answer({ id: item.id, revision: 1, choice: null, note: "Too late" }).status).toBe("answered");
  await waitFor(() => delivered().length === 1, "one answer");
  await x.poll();
  expect(questions()).toEqual([]);
  expect(answers()).toHaveLength(1);
  expect(delivered()).toHaveLength(1);
  expect(b.backend.dashboard.snapshot().items).toHaveLength(0);
});

it("serializes concurrent desktop answers without overwriting the winner", async () => {
  const { x, b, item, answer, answers, delivered, questions } = await work();
  const remote = x.ui(answer);
  const local = b.backend.dashboard.answer({ id: item.id, revision: 1, choice: null, note: "Local" });
  const accepted = await remote.then(() => true, () => false);
  expect(accepted).toBe(local.status !== "done");
  await waitFor(() => delivered().length === 1, "delivery");
  expect(answers()).toHaveLength(1);
  await x.poll();
  expect(questions()).toEqual([]);
});

it("keeps question and choice images on the owner and retires the previous reply even if the text is unchanged", async () => {
  const { b, x, item, row, answer, questions, answers } = await work();
  const images = [
    { file: "question.png", alt: "Owner dashboard", option: null },
    { file: "choice.png", alt: "Private preview", option: row.body.options[0].label },
  ];
  b.store.dashboard.reword(item.id, { ...row.body, images }, b.backend.now());
  expect(b.backend.dashboard.snapshot().items[0].images).toEqual(images);
  await expect(x.ui(answer)).rejects.toThrow(/changed/);
  expect(answers()).toEqual([]);
  await x.poll();
  const [updated] = questions()!;
  expect(updated).toMatchObject({ id: row.id, revision: row.revision + 1 });
  expect(updated.body).toEqual(row.body);
  expect(updated).not.toHaveProperty("images");
  expect(x.state().directory?.dashboard?.snapshot.items[0].images).toEqual(images);
  for (const { file, alt } of images) {
    expect(JSON.stringify(updated)).not.toContain(file);
    expect(JSON.stringify(updated)).not.toContain(alt);
  }
});

it("only accepts a currently visible question on the same controlling grant and revision", async () => {
  const { a, b, x, y, thread, item, answer, questions, answers, row } = await work();
  await expect(x.ui({ ...answer, answer: { ...answer.answer, response: { choice: null, note: " " } } })).rejects.toThrow();
  await expect(x.ui({ ...answer, answer: { ...answer.answer, response: { choice: null, note: "a".repeat(4001) } } }))
    .rejects.toThrow("Your answer can be up to 4000 characters.");
  await expect(x.ui({ ...answer, trustId: "other" })).rejects.toThrow();
  b.backend.setHideFromComputers(thread.id, true);
  await expect(x.ui(answer)).rejects.toThrow(/changed/);
  await x.poll();
  expect(questions()).toEqual([]);
  b.backend.setHideFromComputers(thread.id, false);
  await x.poll();
  const peer = y["peers"].get(x.state().id)!;
  peer.host = new PairedThreads(b.backend, b.store, false);
  await expect(x.ui(answer)).rejects.toThrow(/Control/);
  peer.host = new PairedThreads(b.backend, b.store, true);
  await expect(x.ui(answer)).rejects.toThrow(/changed/);
  // Bypass the sender's cached view-only check to exercise the renewed grant on the owner too.
  await expect(x["send"](x["peers"].get(answer.device)!, "human", answer)).rejects.toThrow(/changed/);
  expect(answers()).toEqual([]);
  await x.poll();
  expect(questions()![0].id).toBe(row.id);
  expect(questions()![0].receipt).not.toBe(row.receipt);
  const current = { ...answer, answer: { ...answer.answer, receipt: questions()![0].receipt } };
  b.store.dashboard.reword(item.id, { ...questions()![0].body, question: "Keep it forever?" }, Date.now(), null);
  await expect(x.ui(current)).rejects.toThrow(/changed/);
  await x.poll();
  expect(questions()![0]).toMatchObject({ id: row.id, revision: 2 });
  expect(answers()).toEqual([]);
  expect(a.store.dashboard.any()).toBe(false);
});

it("hides offline rows, restores them on reconnect, and falls back for older callers without changing stored choices", async () => {
  const { x, y, b, thread, answer, questions, answers } = await work(true);
  const wire = x.transport;
  x.transport = async () => { throw new Error("offline"); };
  await x.poll();
  expect(questions()).toBeUndefined();
  await expect(x.ui(answer)).rejects.toThrow();
  const duringSync: unknown[] = [];
  x.transport = async (...args) => {
    if (args[1] === "sync") duringSync.push(questions());
    return wire(...args);
  };
  await x.poll();
  expect(duringSync).toEqual([undefined]);
  expect(questions()).toHaveLength(1);
  const peer = y["peers"].get(x.state().id)!;
  peer.acceptsQuestions = false;
  expect(b.backend.questionStep(thread)).toBe("ask");
  expect(() => b.backend.dashboard.setMode(thread.id, "dashboard")).toThrow(/linked computer/);
  await expect(x.ui(answer)).rejects.toThrow(/Control/);
  b.backend.dashboard.setMode(thread.id, "ask");
  await x.poll();
  expect(b.backend.questionStep(b.thread(thread.id)!)).toBe("ask");
  b.backend.dashboard.setMode(thread.id, null);
  expect(b.backend.questionStep(b.thread(thread.id)!)).toBe("decide");
  expect(answers()).toEqual([]);
});

it("lets an authenticated phone answer through the initiating computer with only visible threads", async () => {
  const { a: { backend, store }, b, x, answer, answers, delivered } = await work();
  const other = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "Private", hideFromComputers: true });
  await x.poll();
  expect(x.state().questions).toHaveLength(1);
  expect(x.state().directory?.threads.some(t => t.id === other.id)).toBe(false);
  const handlers = createHandlers(backend, {
    pickDirectory: async () => null, openPath: async () => {}, launch: async () => {}, speech: new FakeSpeech(() => {}),
  });
  const remote = new RemoteAccess({
    store, serveApp: (_req, res) => res.end(), onChange: () => {}, proposal: id => backend.remoteProposal(id), approvalThread: id => backend.approvalThread(id),
  });
  onTestFinished(() => remote.stop());
  await remote.start(handlers as unknown as CallTable);
  const port = await freePort();
  await remote.update({ enabled: true, port });
  const phone = { base: `http://127.0.0.1:${port}` };
  const cookie = (await pair(phone, remote.startPairing().pairing!.code)).headers.get("set-cookie")!.split(";")[0];
  const response = await (await call(phone, "desktop", [{ op: "state" }], cookie)).json() as DesktopResponse;
  const peer = response.state!.peers![0];
  expect(peer.directory).toEqual(JSON.parse(JSON.stringify(x.state().directory)));
  expect(JSON.stringify(response)).not.toContain(other.id);
  const read = { op: "thread", device: peer.device, trustId: peer.trustId, grant: peer.directory!.grant,
    request: { kind: "read", id: other.id, after: 0 } };
  expect(await (await call(phone, "desktop", [read], cookie)).json()).toEqual({ missingThread: true });
  expect(response.state!.peers![0].questions).toEqual(x.state().questions);
  expect((await call(phone, "desktop", [answer])).ok).toBe(false);
  expect((await call(phone, "desktop", [answer], cookie)).ok).toBe(true);
  await waitFor(() => delivered().length === 1, "phone answer");
  expect(answers()).toMatchObject([{ note: "From the linked dashboard" }]);
  expect(x.state().questions).toEqual([]);
});

it("withdraws only the hidden thread’s question and leaves it answerable on its owner", async () => {
  const { b, x, thread, item, answer, questions, answers, delivered } = await work();
  b.backend.setHideFromComputers(thread.id, true);
  await expect(x.ui(answer)).rejects.toThrow(/changed/);
  await x.poll();
  expect(questions()).toEqual([]);
  expect(x.state().directory?.questions).toEqual([]);
  expect(b.backend.questionStep(thread)).toBe("ask");
  expect(answers()).toEqual([]);
  expect(b.backend.dashboard.answer({ id: item.id, revision: item.revision, choice: null, note: "Here" }).status).toBe("done");
  await waitFor(() => delivered().length === 1, "answer sent to original thread");
  expect(answers()).toHaveLength(1);
});

it("keeps a visible question actionable through hiding, deletion and reconnect", async () => {
  const { b, x, thread, answer, row, questions, delivered } = await work(true);
  const { device, trustId, directory } = x.state();
  const { created } = await x.ui({ op: "thread", device: device!, trustId: trustId!, grant: directory!.grant, request: {
    kind: "create", operation: randomUUID(), id: b.project.id, text: "Private booking askuser", workspace: "local", revision: directory!.defaults.revision,
  } });
  await waitFor(() => b.statusOf(created!) === "idle", "second question");
  const [privateItem] = b.store.dashboard.open({ threadId: created! });
  expect(privateItem.threadId).toBe(created);
  await x.poll();
  expect(questions()).toHaveLength(2);
  const before = x.state();
  const cached = x.state(undefined, heldDirectories(before));
  expect(cached.questions).toBeUndefined();
  expect(withDirectories(before, cached)?.peers?.[0].questions).toEqual(questions());
  const hidden = questions()!.find(q => q.id !== row.id)!;
  const stale = { ...answer, answer: { ...answer.answer, receipt: hidden.receipt } };
  b.backend.setHideFromComputers(created!, true);
  // Send the old receipt before the initiating computer has seen the hide.
  await expect(x.ui(stale)).rejects.toThrow(/changed/);
  expect(questions()).toMatchObject([{ id: row.id, receipt: row.receipt, body: row.body }]);
  expect(withDirectories(before, x.state(undefined, heldDirectories(before)))?.peers?.[0].questions).toMatchObject([{ id: row.id, receipt: row.receipt, body: row.body }]);
  expect(x.state().directory?.questions).toMatchObject([{ id: row.id, receipt: row.receipt, body: row.body }]);
  expect(b.backend.questionStep(thread)).toBe("decide");

  const wire = x.transport;
  x.transport = async () => { throw new Error("offline"); };
  await x.poll();
  expect(questions()).toBeUndefined();
  await b.backend.deleteThread(created!, false);
  x.transport = wire;
  await x.poll();
  expect(questions()).toMatchObject([{ id: row.id, receipt: row.receipt, body: row.body }]);
  expect(x.state().directory?.questions).toMatchObject([{ id: row.id, receipt: row.receipt, body: row.body }]);
  expect(b.backend.questionStep(thread)).toBe("decide");
  const peer = x["peers"].get(device!)!;
  await expect(x["send"](peer, "human", stale)).rejects.toThrow(/changed/);
  expect(b.store.dashboard.answers(privateItem.id)).toEqual([]);
  await x.ui(answer);
  await waitFor(() => delivered().length === 1, "visible answer");
  expect(questions()).toEqual([]);
});

it.each(["snoozed", "settled"])("still lets a linked answer reach a %s thread with an open item", async state => {
  const { b, x, thread, answer, questions, delivered } = await work(false, state === "snoozed" ? "askuser" : "decidefornow");
  if (state === "snoozed") b.backend.snoozeThread(thread.id, 60);
  else await b.backend.settleThread(thread.id);
  await x.poll();
  expect(questions()).toHaveLength(1);
  await x.ui({ ...answer, answer: { ...answer.answer, response: { choice: null, note: "Please change this" } } });
  await waitFor(() => delivered().length === 1, "delivery");
  expect(b.thread(thread.id)).toMatchObject({ snoozedUntil: null, settledAt: null });
});

it("folds expired decisions without waiting for the owner to open the dashboard", async () => {
  const { b, x, thread, item, questions, answers } = await work(false, "decidefornow");
  await b.backend.settleThread(thread.id);
  vi.spyOn(b.backend, "now").mockReturnValue(b.backend.now() + 8 * 86400000);
  await x.poll();
  expect(questions()).toEqual([]);
  expect(b.store.dashboard.get(item.id)?.closed?.reason).toBe("unreviewed");
  expect(answers()).toEqual([]);
});

it("reports a saved but unsent answer without sending the folder name", async () => {
  const { b, x, thread, answer, answers, delivered } = await work();
  b.store.updateThread(thread.id, { cwd: thread.cwd + "/missing" });
  expect(await x.ui(answer)).toEqual({ answerDelivery: "unsent" });
  expect(answers()).toMatchObject([{ delivery: "unsent" }]);
  expect(delivered()).toEqual([]);
});

it("shows the current reply after asking back and suppresses it after an unanswered follow-up", async () => {
  const { b, x, thread, item, answer, questions } = await work();
  await x.ui({ ...answer, answer: { ...answer.answer, response: { choice: null, note: "How long?" } } });
  await waitFor(() => b.statusOf(thread.id) === "idle" && b.store.dashboard.get(item.id)?.revision === 2, "reply");
  await x.poll();
  expect(questions()![0].body.reply).toContain("account");
  expect(JSON.stringify(questions())).not.toContain("How long?");
  // A question back from before the single reply field, left unanswered.
  b.store.dashboard.answer(item.id, 2, { kind: "ask-back", choice: null, note: "Really?", device: null, client: null }, Date.now());
  b.store.dashboard.returnToUser(item.id);
  await x.poll();
  expect(questions()![0].unanswered).toBe(true);
  expect(questions()![0].body.reply).toBeFalsy();
  expect(JSON.stringify(questions())).not.toContain("Really?");
});

it("routes Codex and ordinary ask_user calls only after a compatible hello", async () => {
  const { b, x, y, hold, remote } = await setup();
  await b.backend.updateSettings({ providers: ["codex"], questionModes: { own: "ask", agents: "dashboard" } });
  const hidden = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "Private", hideFromComputers: true });
  await waitFor(() => b.statusOf(hidden.id) === "idle", "private work");
  hold.b = true;
  y["peers"].get(x.state().id)!.acceptsQuestions = false;
  const { id } = await b.backend.createThread({
    projectId: b.project.id, workspace: "local", prompt: "task", provider: "codex",
  }, undefined, [], undefined, undefined, { pairedLead: "lead", pairedDevice: x.state().id });
  await waitFor(() => remote.has(id), "Codex active");
  const hooks = remote.get(id)!;
  const optionalQuestions = [{ title: "Which color?", options: ["Blue", "Red"] }];
  const optional = () => hooks.onEvent({ type: "record", event: { kind: "reply", blocks: [{ type: "text", text: "Context.", optionalQuestions }] } });
  const ask = () => hooks.nimis.call("ask_user", {
    question: "Which color?", context: "The theme needs a color.", held: "The theme", recommended: "Blue", why: "It matches.",
    options: [{ label: "Blue", consequence: "Matches." }, { label: "Red", consequence: "Stands out." }],
  });
  optional();
  expect(b.backend.latestReply(id)?.optional).toEqual(optionalQuestions);
  expect((await ask()).content[0].text).toContain("native question");
  expect(b.backend.dashboard.snapshot().items).toEqual([]);
  await x.poll();
  optional();
  expect(b.backend.latestReply(id)?.optional).toBeUndefined();
  const result = await ask();
  expect(result.isError, result.content[0].text).toBeFalsy();
  await x.poll();
  expect(b.backend.dashboard.snapshot().items).toHaveLength(1);
  expect(x.state().questions).toHaveLength(1);
});

it("keeps a hidden worker’s question local after transfer to its visible lead and Undo", async () => {
  const { b, x, thread, row, questions } = await work();
  const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "Private", hideFromComputers: true });
  await waitFor(() => b.statusOf(worker.id) === "idle", "worker");
  const { id } = b.store.dashboard.add({ ...b.backend.dashboard.about(worker), leadId: thread.id,
    body: { ...row.body, question: "Keep private bookings?" } }, Date.now());
  await b.backend.deleteThread(worker.id, false);
  const closed = b.store.dashboard.answer(id, 1, { kind: "chat", choice: null, note: "Yes.", device: null, client: null }, Date.now());
  b.backend.dashboard.deliver(closed.item.answer!, thread.id);
  expect(b.backend.dashboard.reopen(id)).toMatchObject({ threadId: thread.id, state: "open" });
  await x.poll();
  expect(questions()).toMatchObject([{ id: row.id, receipt: row.receipt, body: row.body }]);
  expect(JSON.stringify(x.state().directory?.dashboard)).not.toContain("Keep private bookings?");
});

it.each(["disconnect", "restart"])("discards a directory reply delayed across a %s", async reason => {
  const { b, x, y, thread, questions, answer } = await work();
  const peer = x["peers"].get(answer.device)!;
  const wire = x.transport;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let held = false;
  x.transport = async (...args) => {
    const response = await wire(...args);
    held = true;
    await gate;
    return response;
  };
  // An answer or a new linked worker can trigger a read independently of polling.
  const delayed = x["refreshDirectory"](peer);
  await waitFor(() => held, "directory reply");
  if (reason === "disconnect") {
    x.transport = async () => { throw new Error("offline"); };
    await x.poll();
    expect(questions()).toBeUndefined();
  } else {
    y["boot"] = randomUUID();
  }
  b.backend.setHideFromComputers(thread.id, true);
  x.transport = wire;
  const reconnect = x.ui({ op: "reconnect", trustId: answer.trustId });
  await waitFor(() => x.state().online && peer.boot === y["boot"], "reconnected");
  expect(JSON.stringify(x.state().directory?.dashboard??{})).not.toContain(thread.id);
  release();
  await Promise.all([delayed, reconnect]);
  expect(questions()).toEqual([]);
  expect(x.state().directory?.threads).toEqual([]);
});

it("ignores delayed capability announcements across a downgrade and upgrade", async () => {
  const { b, x, thread, answer } = await work();
  const peer = x["peers"].get(answer.device)!;
  const hello = (boot: string, questions: boolean) => x["send"](peer, "hello", { boot, questions, group: x["data"].group });
  const old = randomUUID();
  await hello(old, false);
  await hello(x["boot"], true);
  expect(b.backend.questionStep(thread)).toBe("ask");
  await hello(randomUUID(), true);
  await hello(old, false);
  expect(b.backend.questionStep(thread)).toBe("dashboard");
});

it("shares a new scheduled thread with the computer that scheduled it", async () => {
  const { a, b, x, sessions } = await setup();
  await b.backend.updateSettings({ questionModes: { own: "ask", agents: "dashboard" } });
  const lead = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "lead" });
  await waitFor(() => sessions.has(lead.id), "lead active");
  const response = await sessions.get(lead.id)!.nimis.call("create_schedule", {
    device: x.state().device, requestId: randomUUID(), input: {
      projectId: b.project.id, name: "check", prompt: "askuser", threadId: null, workspace: "local",
      model: "claude-haiku-5-5", permissionMode: "auto", effort: "low", when: { kind: "cron", cron: "@daily" },
    },
  });
  expect(response.isError, response.content[0].text).toBeFalsy();
  await b.backend.runScheduleNow(JSON.parse(response.content[0].text).id);
  await waitFor(() => b.store.dashboard.any(), "scheduled question");
  const [thread] = b.backend.listThreads();
  expect(b.backend.questionStep(thread)).toBe("dashboard");
  await x.poll();
  expect(x.state().questions).toHaveLength(1);
});

it.each([[false,false],[false,true],[true,false],[true,true]])("changes a visible decision without starting hidden dependencies (paused: %s, native: %s)", async (paused,native) => {
  const { b, x, thread, item, row, answer, answers, delivered, questions } = await work(false, "decidefornow");
  const other = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "Private", hideFromComputers: !paused });
  await waitFor(() => b.statusOf(other.id) === "idle", "other thread");
  const reliedOnBy = [{ label: "Private bookings", threadId: other.id, pr: "acme/private#2" }];
  b.store.dashboard.reword(item.id, { ...row.body, decided: { ...row.body.decided!, reliedOnBy } }, Date.now(), null);
  await x.poll();
  const [decision] = questions()!;
  expect(decision.body.decided?.reliedOnBy).toEqual([{ label: "Private bookings" }]);
  createHandlers(b.backend,{openPath:async()=>{},launch:async()=>{}} as never);
  const response={ choice: decision.body.options[1].label, note: "Change it" };
  const change:DesktopAction = native ? {op:"thread",device:answer.device,trustId:answer.trustId,grant:x.state().directory!.grant,
    request:{kind:"call",id:thread.id,operation:randomUUID(),call:"answerDashboardItem",args:[item.id,{...response,revision:decision.revision,client:"phone"}]}}
    : { ...answer, answer: { receipt: decision.receipt, response } };
  if (paused) {
    const stop = vi.spyOn(b.backend as unknown as { stopped: () => unknown }, "stopped").mockReturnValue({
      provider: "claude", percent: 90, window: { id: "seven_day", utilization: 0.95, resetsAt: null, status: "allowed" }, liftsAt: null,
    });
    expect(await x.ui(change)).toMatchObject(native ? {outcome:{value:{item:{answer:{delivery:"saved"}}}}} : { answerDelivery: "saved" });
    expect(b.backend.getQueue(thread.id).paused).toMatch(/weekly usage limit/);
    expect(delivered()).toEqual([]);
    stop.mockRestore();
    b.backend.setHideFromComputers(other.id, true);
    b.backend.resumeQueue(thread.id);
  } else {
    await x.ui(change);
  }
  await waitFor(() => delivered().length === 1, "visible delivery");
  expect(answers()).toMatchObject([{ kind: "change" }]);
  if (!paused) expect(JSON.stringify(delivered())).not.toContain(other.id);
  expect(b.backend.getEvents(other.id).filter(r => r.event.kind === "user")).toHaveLength(1);
  expect(b.backend.getQueue(other.id).items).toHaveLength(0);
});

it("keeps unrelated directory state when only the refresh after an answer fails", async () => {
  const { x, answer, questions, answers } = await work();
  const wire = x.transport;
  let writes = 0;
  x.transport = async (...args) => {
    if (args[1] === "human" && ++writes > 1) throw new Error("Refresh failed");
    return wire(...args);
  };
  expect(await x.ui(answer)).toEqual({ answerDelivery: "sent" });
  expect(questions()).toBeUndefined();
  expect(x.state().directory?.threads).toHaveLength(1);
  x.transport = wire;
  await x.poll();
  expect(questions()).toEqual([]);
  expect(answers()).toHaveLength(1);
});

it.each(["project", "thread"])("keeps the origin when reopening and forgets it on %s removal", async which => {
  const { b, thread, item } = await work();
  await b.backend.settleThread(thread.id);
  expect(b.backend.dashboard.reopen(item.id)).toMatchObject({ linkedOrigin: true, state: "open" });
  expect(b.store.getValue(questionSource(thread.id))).toBeTruthy();
  if (which === "project") await b.backend.removeProject(b.project.id);
  else await b.backend.deleteThread(thread.id, false);
  expect(b.store.getValue(questionSource(thread.id))).toBeNull();
});

it("syncs an owner-started question, its first answer and a correction through a controlling directory", async () => {
  const { b, x } = await setup();
  createHandlers(b.backend, { openPath: async () => {}, launch: async () => {} } as never);
  await b.backend.updateSettings({ questionModes: { own: "dashboard", agents: "ask" } });
  const { id } = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "askuser" });
  await waitFor(() => b.statusOf(id) === "idle", "owner question");
  await x.poll();
  const { directory, device, trustId } = x.state();
  const item = directory!.dashboard!.snapshot.items[0];
  if (item.body.kind !== "question") throw Error("expected question");
  expect(x.state().questions).toEqual([]);
  const submit = (choice: string, replaces?: string) =>
    x.ui({
      op: "thread",
      device: device!,
      trustId: trustId!,
      grant: directory!.grant,
      request: {
        kind: "call",
        call: "answerDashboardItem",
        id,
        operation: randomUUID(),
        args: [item.id, { choice, revision: item.revision, replaces }],
      },
    });
  const choices = item.body.options;
  const first = await submit(choices[0].label);
  expect(first.outcome).toMatchObject({ state: "done", value: { status: "done" } });
  await x.poll();
  const previous = x.state().directory!.dashboard!.snapshot.closed.find((i) => i.id === item.id)!.answer!;
  expect(previous.choice).toEqual(choices[0].label);
  expect((await submit(choices[1].label)).outcome).toMatchObject({ value: { status: "answered" } });
  expect((await submit(choices[1].label, previous.id)).outcome).toMatchObject({ value: { status: "done" } });
  await x.poll();
  expect(x.state().directory!.dashboard!.snapshot.closed.find((i) => i.id === item.id)?.answer?.choice).toBe(choices[1].label);
  b.backend.setHideFromComputers(id, true);
  await expect(submit(choices[0].label)).rejects.toThrow();
  await x.poll();
  expect(JSON.stringify(x.state().directory?.dashboard)).not.toContain(item.id);
});

it("keeps both copies of a hidden coordinator's chat answer off the shared dashboard", async () => {
  const { b, x, thread, row } = await work();
  const lead = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "Private" });
  await waitFor(() => b.statusOf(lead.id) === "idle", "coordinator");
  const { id } = b.store.dashboard.add({ ...b.backend.dashboard.about(thread), leadId: lead.id,
    body: { ...row.body, question: "Which booking?" } }, Date.now());
  const note = "The private booking on Friday.";
  b.store.dashboard.answer(id, 1, { kind: "chat", choice: null, note, device: null, client: null }, Date.now());
  b.backend.setHideFromComputers(lead.id, true);
  await x.poll();
  expect(b.store.dashboard.get(id)).toMatchObject({ answer: { note }, closed: { note } });
  const snapshot = x.state().directory!.dashboard!.snapshot;
  expect(snapshot.closed.find(i => i.id === id)).toMatchObject({ answer: { note: "" }, closed: { note: null } });
  expect(JSON.stringify(snapshot)).not.toContain(note);
});

it.each([false, true])("organizes results and starts suggested work once on the linked owner (hidden threads: %s)", async hidden => {
  const { b, x, thread } = await work();
  createHandlers(b.backend, { openPath: async () => {}, launch: async () => {} } as never);
  const about = b.backend.dashboard.about(thread);
  const result = b.store.dashboard.add({ ...about, body: { kind: "outcome", title: "Formats", text: "Use CSV." } }, Date.now());
  const idea = b.store.dashboard.add({ ...about, body: { kind: "suggestion", title: "Sort", why: "Out of order", prompt: "Sort rows" } }, Date.now());
  await x.poll();
  const { device, trustId, directory } = x.state();
  const send = (call: "organizeOutcome" | "startDashboardItem", args: unknown[]) => x.ui({
    op: "thread", device: device!, trustId: trustId!, grant: directory!.grant,
    request: { kind: "call", call, id: thread.id, operation: randomUUID(), args },
  });
  await send("organizeOutcome", [result.id, 1, "save"]);
  await x.poll();
  expect(x.state().directory!.dashboard!.snapshot.items.find(i => i.id === result.id)?.body).toMatchObject({ saved: true });
  if (hidden) {
    await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "Private", hideFromComputers: true });
    await expect(send("startDashboardItem", [idea.id, 1])).rejects.toThrow(/Started.*hidden/);
  } else {
    const started = await send("startDashboardItem", [idea.id, 1]);
    expect(started.outcome).toMatchObject({ state: "done", value: { title: "Sort" } });
  }
  await expect(send("startDashboardItem", [idea.id, 1])).rejects.toThrow();
  await x.poll();
  expect(x.state().directory!.dashboard!.snapshot.closed.find(i => i.id === idea.id)?.closed?.reason).toBe("started");
  expect(b.backend.listThreads().filter(t => t.title === "Sort")).toHaveLength(1);
  expect(x.state().directory!.threads.some(t => t.title === "Sort")).toBe(!hidden);
});
