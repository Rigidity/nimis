import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { choiceStage, holdTarget, MAX_CLOSED_SHOWN, prReady, questionMode, resultItemId, type AnswerDelivery, type QuestionBody } from "@shared/dashboard";
import type { PrStatus, ThreadLink } from "@shared/types";
import { makeProject, tempDir, waitFor } from "../test/helpers";
import { MIGRATIONS, Store } from "./db";
import { DASHBOARD_TABLES, type NewAnswer } from "./dashboardStore";

const waiting: QuestionBody = {
  kind: "question", question: "Should guests still see a booking after they cancel it?", context: "The cancellation email links to the booking page.",
  options: [{ label: "Keep it", consequence: "Their list gets longer." }, { label: "Hide it", consequence: "The email link stops working." }],
  recommended: "Keep it", why: "The link keeps working.", held: "Cancellation emails", carryingOn: "Receipts", decided: null,
};
const decided: QuestionBody = { ...waiting, held: null, decided: { costNow: "One short turn", costLater: "Moving files", until: "merge", reached: null, step: null, reliedOnBy: [], instructed: false } };
const passing: PrStatus = { head: "abc", checks: "passing", failed: [], running: 0, review: null, unresolved: 0, conflicts: false };
const pr = (state: string, status: PrStatus | null = passing): Pick<ThreadLink, "kind" | "ref" | "state" | "pr"> => ({ kind: "github-pr", ref: "acme/harbor#212", state, pr: status });
const says = (choice: string | null, note = "", more: Partial<NewAnswer> = {}): NewAnswer => ({ kind: "answer", choice, note, device: null, client: "page", ...more });

async function dashboard() {
  const t = await makeProject();
  const { store, project } = t;
  const thread = await t.backend.createThread({ projectId: project.id, prompt: "hello", workspace: "local" });
  await waitFor(() => t.thread(thread.id)?.status === "idle", "the first turn");
  const add = (body = waiting, more: object = {}) =>
    store.dashboard.add({ body, threadId: thread.id, threadTitle: "Photo upload", projectId: thread.projectId, projectName: "Harbor", ...more }, 100);
  return { ...t, thread, add, items: store.dashboard };
}

afterEach(() => vi.restoreAllMocks());

describe("answers", () => {
  it("lets the first of two devices answer, and shows the other what was said", async () => {
    const { add, items } = await dashboard();
    const { id } = add();
    expect(items.answer(id, 1, says("Keep it", "but shorter", { device: "My phone" }), 200)).toMatchObject({
      status: "done", item: { state: "closed", closed: { at: 200, reason: "answered" }, answer: { kind: "answer", choice: "Keep it", note: "but shorter", device: "My phone", delivery: "saved" } },
    });
    expect(items.answer(id, 1, says("Hide it"), 201)).toMatchObject({ status: "answered", item: { answer: { choice: "Keep it", device: "My phone" } } });
    expect(items.answers(id)).toHaveLength(1);
  });

  it("changes an answer only from the one the user saw", async () => {
    const { add, items } = await dashboard();
    const { id } = add();
    const first = items.answer(id, 1, says("Keep it"), 200).item.answer!;
    const second = items.answer(id, 1, says("Hide it", "", { replaces: first.id }), 200);
    expect(second).toMatchObject({ status: "done", item: { answer: { choice: "Hide it", replaces: first.id } } });
    expect(items.answer(id, 1, says("Keep it", "", { replaces: first.id }), 201).status).toBe("answered");
    expect(items.answers(id).map((a) => a.choice)).toEqual(["Keep it", "Hide it"]);
  });

  it("refuses an answer to a question that was reworded or withdrawn since", async () => {
    const { add, items } = await dashboard();
    const { id } = add();
    expect(items.reword(id, { ...waiting, question: "Should cancelled bookings stay?" }, 150)).toMatchObject({ revision: 2, updatedAt: 150 });
    expect(items.answer(id, 1, says("Keep it"), 200)).toMatchObject({ status: "reworded", item: { revision: 2 } });
    items.close(id, "withdrawn", 210, "Not needed");
    expect(items.answer(id, 2, says("Keep it"), 220)).toMatchObject({ status: "closed", item: { closed: { note: "Not needed" } } });
    expect(items.answers(id)).toEqual([]);
  });

  it("keeps a choice made for now, or has it changed", async () => {
    const { add, items } = await dashboard();
    expect(items.answer(add(decided).id, 1, says("Keep it", "fine for now"), 200).item).toMatchObject({ state: "closed", closed: { reason: "kept" }, answer: { kind: "keep" } });
    const { id } = add(decided);
    expect(items.answer(id, 1, says("Hide it"), 200).item).toMatchObject({ state: "changing", closed: null, answer: { kind: "change" } });
    expect(items.answer(add(decided).id, 1, says(null, "Ask each guest"), 200).item).toMatchObject({ state: "changing", answer: { choice: null } });
  });

  it("stays unanswered while the user asks back, and takes an answer without waiting for the reply", async () => {
    const { add, items } = await dashboard();
    const { id } = add();
    expect(items.answer(id, 1, says(null, "How long are they kept?", { kind: "ask-back" }), 200).item).toMatchObject({ state: "asked-back", closed: null, answer: { kind: "ask-back" } });
    expect(items.answer(id, 1, says("Hide it"), 210)).toMatchObject({ status: "done", item: { closed: { reason: "answered" } } });
  });

  it("can still change a choice that was folded away unreviewed", async () => {
    const { add, items } = await dashboard();
    const { id } = add(decided);
    items.close(id, "unreviewed", 200);
    expect(items.answer(id, 1, says("Hide it"), 210)).toMatchObject({ status: "done", item: { state: "changing", closed: null } });
  });

  it("counts going back to the agent's choice as a change once the work was redone, until it asks again", async () => {
    const { add, items } = await dashboard();
    const { id } = add(decided);
    const { id: replaces } = items.answer(id, 1, says("Hide it"), 200).item.answer!;
    items.setDelivery([replaces], "sent");
    expect(items.answer(id, 1, says("Keep it", "", { replaces }), 210).item).toMatchObject({ state: "changing", answer: { kind: "change" } });
    const early = add(decided).id;
    const { id: unheard } = items.answer(early, 1, says("Hide it"), 200).item.answer!;
    expect(items.answer(early, 1, says("Keep it", "", { replaces: unheard }), 210).item).toMatchObject({ state: "closed", answer: { kind: "keep" } });
    items.setDelivery([items.get(id)!.answer!.id], "sent");
    items.reword(id, decided, 220);
    expect(items.answer(id, 2, says("Keep it"), 230).item).toMatchObject({ closed: { reason: "kept" } });
    const chat = add(decided).id;
    const { id: said } = items.answer(chat, 1, says(null, "hide them", { kind: "chat" }), 200).item.answer!;
    items.setDelivery([said], "sent");
    expect(items.answer(chat, 1, says("Keep it", "", { replaces: said }), 210).item).toMatchObject({ state: "changing", answer: { kind: "change" } });
  });

  it("asks the rest of a question that was partly answered, once the thread has the answer", async () => {
    const { add, items } = await dashboard();
    const { id } = add();
    const answer = items.answer(id, 1, says("Keep it"), 200).item.answer!;
    expect(() => items.reword(id, waiting, 210)).toThrow("on its way to you");
    expect(items.answersIn("saved", "queued")).toEqual([answer]);
    items.setDelivery([answer.id], "sent", { messageId: "m" });
    expect(items.getAnswer(answer.id)).toMatchObject({ delivery: "sent", messageId: "m", problem: null });
    expect(items.reword(id, waiting, 210)).toMatchObject({ state: "open", closed: null });
    items.answer(id, 2, says("Hide it"), 220);
    expect(items.answers(id).map((a) => a.choice)).toEqual(["Keep it", "Hide it"]);
  });

  it("keeps an answer over a later withdrawal, and doesn't take a question back for one", async () => {
    const { add, items } = await dashboard();
    const answered = add().id;
    items.answer(answered, 1, says("Keep it"), 200);
    expect(items.close(answered, "withdrawn", 210).closed).toMatchObject({ at: 200, reason: "answered" });
    const { id } = add();
    items.answer(id, 1, says(null, "How long?", { kind: "ask-back" }), 200);
    items.close(id, "settled", 210);
    expect(items.answer(id, 1, says("Keep it"), 220).status).toBe("closed");
  });

  it("lists an answer its thread hasn't got however much closed since, newest first and without what needs no sending", async () => {
    const { add, items, thread } = await dashboard();
    const answered = (at: number, delivery: AnswerDelivery, body = waiting, answer = says("Keep it")) => {
      const { id } = add(body);
      items.setDelivery([items.answer(id, 1, answer, at).item.answer!.id], delivery);
      return id;
    };
    const old = (["unsent", "saved", "queued"] as const).map((delivery, i) => answered(200 + i, delivery));
    old.push(answered(203, "unsent", decided, says("Keep it", "but shorter")), answered(204, "unsent", waiting, says(null, "yes", { kind: "chat" })));
    expect(old.map((id) => items.get(id)!.closed!.reason)).toEqual(["answered", "answered", "answered", "kept", "chat"]);
    old.reverse();
    for (const delivery of ["sent", "quiet"] as const) answered(210, delivery);
    items.close(answered(210, "unsent"), "dismissed", 211);
    // Only the last answer counts.
    const changed = answered(212, "unsent");
    items.setDelivery([items.answer(changed, 1, says("Hide it", "", { replaces: items.get(changed)!.answer!.id }), 212).item.answer!.id], "sent");
    const newest = Array.from({ length: MAX_CLOSED_SHOWN }, (_, i) => answered(300 + i, i ? "sent" : "unsent")).reverse();
    for (const closed of [items.closed(), items.closed(thread.id), items.closed(thread.id, true)]) expect(closed.map((i) => i.id)).toEqual([...newest, ...old]);
    expect(items.closed("another")).toEqual([]);
  });

  it("lets the agent take back or ask again only what it knows the answer to", async () => {
    const { add, items } = await dashboard();
    for (const delivery of ["saved", "queued", "quiet", "unsent"] as const) {
      const { id } = add(decided);
      const { id: answer } = items.answer(id, 1, says("Hide it"), 200).item.answer!;
      items.setDelivery([answer], delivery);
      for (const act of [() => items.reword(id, decided, 210), () => items.close(id, "withdrawn", 210), () => items.close(id, "changed", 210)]) expect(act, delivery).toThrow(/^The user/);
      items.setDelivery([answer], "sent");
      expect(items.close(id, "changed", 210).closed).toMatchObject({ reason: "changed" });
    }
  });

  it("goes back to where it was when it's brought back", async () => {
    const { add, items } = await dashboard();
    for (const [answer, state] of [[says("Hide it"), "changing"], [says(null, "Why?", { kind: "ask-back" }), "asked-back"]] as const) {
      const { id } = add(decided);
      const { id: answerId } = items.answer(id, 1, answer, 200).item.answer!;
      items.close(id, "settled", 210);
      expect(items.reopen(id, Date.now()).state).toBe(state);
      items.setDelivery([answerId], "sent");
      items.close(id, "settled", 215);
      // The thread was told what they asked, and stopped without answering. A change is still its to make.
      expect(items.reopen(id, Date.now()).state).toBe(state === "changing" ? state : "open");
      items.reword(id, decided, 220);
      items.close(id, "settled", 230);
      expect(items.reopen(id, Date.now()).state).toBe("open");
    }
  });

  it("doesn't take an answer to an earlier wording for one to this", async () => {
    const { add, items } = await dashboard();
    const { id } = add(decided);
    const { id: replaces } = items.answer(id, 1, says("Hide it"), 200).item.answer!;
    items.setDelivery([replaces], "sent");
    items.reword(id, decided, 210);
    items.close(id, "settled", 220);
    expect(items.answer(id, 2, says("Keep it", "", { replaces }), 230).status).toBe("closed");
    items.reopen(id, Date.now());
    items.close(id, "unreviewed", 240);
    expect(items.answer(id, 2, says("Keep it"), 250)).toMatchObject({ status: "done", item: { closed: { reason: "kept" } } });
  });

  it("takes several picks only where the agent's native question did, and quotes from chat", async () => {
    const { add, items } = await dashboard();
    const options = ["CSV", "PDF", "PDF, A4", "Print"].map((label) => ({ label, consequence: "" }));
    const native: QuestionBody = { ...waiting, options, multiSelect: true, recommended: null, why: null };
    for (const picks of ["CSV, PDF, A4", "PDF, A4, Print", "PDF, PDF, A4", "CSV, Print"]) expect(items.answer(add(native).id, 1, says(picks), 200).status, picks).toBe("done");
    for (const bad of ["CSV, Fax", "Print, CSV", "CSV, ", "CSV, CSV", ""]) expect(() => items.answer(add(native).id, 1, says(bad), 200), bad).toThrow("isn't one of");
    expect(() => items.answer(add({ ...native, multiSelect: undefined }).id, 1, says("CSV, Print"), 200)).toThrow("isn't one of");
    expect(items.answer(add().id, 1, says(null, "yes, keep them", { kind: "chat" }), 200).item).toMatchObject({ closed: { reason: "chat", note: "yes, keep them" }, answer: { kind: "chat" } });
  });

  it("takes nothing that isn't an answer", async () => {
    const { add, items } = await dashboard();
    const { id } = add();
    expect(() => items.answer(id, 1, says("Burn it"), 200)).toThrow("isn't one of the question's choices");
    expect(() => items.answer(id, 1, says(null, "  "), 200)).toThrow("Pick a choice");
    const outcome = add({ kind: "outcome", title: "Done", text: "All of it" } as never);
    expect(() => items.answer(outcome.id, 1, says("Keep it"), 200)).toThrow("Only a question");
    expect(items.get(id)).toMatchObject({ state: "open", answer: null });
  });
});

describe("items", () => {
  it("outlive their thread and project, with their last names", async () => {
    const { store, thread, add, items } = await dashboard();
    const { id } = add(waiting, { leadId: thread.id });
    store.updateThread(thread.id, { title: "Guest photos" });
    expect(items.get(id)).toMatchObject({ threadId: thread.id, threadTitle: "Guest photos" });
    store.deleteThread(thread.id);
    expect(items.get(id)).toMatchObject({ threadId: null, leadId: null, threadTitle: "Guest photos", projectId: thread.projectId, state: "open" });
    store.deleteProject(thread.projectId);
    expect(items.get(id)).toMatchObject({ projectId: null, projectName: "repo" });
  });

  it("follow an assistant that's replaced", async () => {
    const { backend, add, items } = await dashboard();
    const assistant = await backend.createAssistant({ permissionMode: "auto" });
    const [own, led] = [add(waiting, { threadId: assistant.id }), add(waiting, { leadId: assistant.id })];
    backend.dashboard.setMode(assistant.id, "ask");
    await backend.manageAssistant(assistant.id, "reset");
    const next = backend.listThreads().find((t) => t.assistant)!;
    expect(next).toMatchObject({ questionMode: "ask", startedByAgent: true });
    expect(next.id).not.toBe(assistant.id);
    expect([items.get(own.id)!.threadId, items.get(led.id)!.leadId]).toEqual([next.id, next.id]);
  });

  it("follow their PR, and remember it", async () => {
    const { add, items } = await dashboard();
    const { id } = add(decided, { pr: "Acme/Harbor#212" });
    expect(items.get(id)!.stage).toBe("cheap");
    expect(items.sawPr(pr("open", { ...passing, checks: "pending", running: 1 }))).toBe(false);
    expect(items.sawPr(pr("open"))).toBe(true);
    expect(items.get(id)!.stage).toBe("soon");
    expect(items.sawPr({ ...pr("merged", null), ref: "acme/other#212" })).toBe(false);
    expect(items.sawPr(pr("merged", null))).toBe(true);
    expect(items.get(id)!.stage).toBe("hard");
    expect(items.reword(id, decided, 300).stage).toBe("hard");
    expect(items.reword(id, decided, 300, "acme/harbor#213").stage).toBe("cheap");
  });

  it("know a PR that was already linked, and one that merged while they were closed", async () => {
    const { backend, store, thread, add, items } = await dashboard();
    const [other, third] = await Promise.all([1, 2].map(() => backend.createThread({ projectId: thread.projectId, prompt: "hello", workspace: "local" })));
    const link = { id: "l", threadId: thread.id, kind: "github-pr", ref: "acme/harbor#212", url: null, title: "Photos", state: "open", pr: passing, role: "implementing", source: "agent", dismissed: false, createdAt: 1, updatedAt: 1 };
    store.saveLink(link as never);
    const { id } = add(decided, { pr: "acme/harbor#212" });
    expect(items.get(id)!.stage).toBe("soon");
    items.close(id, "settled", 200);
    items.sawPr(pr("merged", null));
    store.saveLink({ ...link, id: "m", threadId: other.id, state: null, pr: null, updatedAt: 9 } as never);
    expect(items.reopen(id, Date.now()).stage).toBe("hard");
    // A link that was removed keeps what it last knew.
    store.saveLink({ ...link, id: "n", threadId: third.id, pr: { ...passing, checks: "pending", running: 1 }, dismissed: true, updatedAt: 10 } as never);
    // A thread that just linked it doesn't know its state yet.
    expect(add(decided, { pr: "acme/harbor#212" }).stage).toBe("soon");
  });

  it("keep holds and closed items apart, and forget old ones with their answers", async () => {
    const { add, items } = await dashboard();
    const { id } = add();
    items.hold(holdTarget.item(id), "after launch", 120);
    expect(items.open()[0].held).toEqual({ at: 120, note: "after launch" });
    items.answer(id, 1, says(null, "Why?", { kind: "ask-back" }), 200);
    expect(items.get(id)!.held).toBeNull();
    items.answer(id, 1, says("Keep it"), 200);
    expect([items.open(), items.closed().map((i) => i.id)]).toEqual([[], [id]]);
    expect([items.prune(200), items.prune(201)]).toEqual([0, 1]);
    expect([items.get(id), items.answers(id)]).toEqual([undefined, []]);
  });
});

describe("the dashboard", () => {
  it("shows, holds, puts away and brings back items, telling every page", async () => {
    const { backend, events, thread, add, items } = await dashboard();
    const { id } = add();
    const outcome = add({ kind: "outcome", title: "Formats compared", text: "Use CSV." } as never);
    const changes = () => events.filter((e) => e.type === "dashboard-changed").length;
    expect(backend.dashboard.snapshot()).toMatchObject({ items: [{ id }, { id: outcome.id }], closed: [], holds: [] });
    backend.dashboard.hold(holdTarget.pr("Acme/Harbor#0212"), true);
    backend.dashboard.hold(holdTarget.item(id), true, " later ");
    expect(backend.dashboard.snapshot()).toMatchObject({ holds: [{ target: holdTarget.pr("acme/harbor.git#212"), note: null }], items: [{ held: { note: "later" } }, { held: null }] });
    for (const bad of ["pr:nope", "item:gone", `thread:${thread.id}`, "x", null as never]) expect(() => backend.dashboard.hold(bad, true), String(bad)).toThrow();
    expect(() => backend.dashboard.hold(holdTarget.item(id), true, "x".repeat(501))).toThrow("too long");
    backend.dashboard.hold("pr:acme/harbor#212", false);
    expect(() => backend.dashboard.dismiss(id)).toThrow("Answer this question");
    backend.dashboard.dismiss(outcome.id);
    expect(items.get(outcome.id)).toMatchObject({ closed: { reason: "dismissed" } });
    expect(backend.dashboard.reopen(outcome.id).state).toBe("open");
    items.answer(id, 1, says("Keep it"), 200);
    expect(() => backend.dashboard.reopen(id)).toThrow("Change its answer");
    expect(changes()).toBe(5);
    expect(() => backend.dashboard.reopen("gone")).toThrow("no longer");
  });

  it("has pages read it again when a project is renamed or removed", async () => {
    const { add, backend, project, thread, events } = await dashboard();
    add();
    const told = () => events.splice(0).some((e) => e.type === "dashboard-changed");
    told();
    backend.updateProject(project.id, { name: "Harbour" });
    expect(told()).toBe(true);
    expect(backend.dashboard.snapshot().items[0].projectName).toBe("Harbour");
    await backend.deleteThread(thread.id, false);
    told();
    await backend.removeProject(project.id);
    expect(told()).toBe(true);
    expect(backend.dashboard.snapshot().items[0]).toMatchObject({ projectId: null, projectName: "Harbour" });
  });

  it("has pages read it again when a name on it changes", async () => {
    const { backend, events, thread, add } = await dashboard();
    const changes = () => events.splice(0).filter((e) => e.type === "dashboard-changed").length;
    changes();
    await backend.renameThread(thread.id, "Guest photos");
    expect(changes()).toBe(0);
    add();
    await backend.renameThread(thread.id, "Guest pictures");
    expect(changes()).toBe(1);
    await backend.deleteThread(thread.id, false);
    expect(changes()).toBe(1);
  });
});

describe("how a thread asks", () => {
  it("follows the setting for who started it, unless it has its own or is in Plan", async () => {
    const { backend, store, thread, project } = await dashboard();
    const child = await backend.createThread({ projectId: project.id, prompt: "help", workspace: "local" }, thread.id);
    const mode = (id: string) => questionMode(store.getThread(id)!, backend.getSettings());
    const assistant = await backend.createAssistant({ permissionMode: "auto" });
    expect([mode(thread.id), mode(child.id), mode(assistant.id)]).toEqual(["ask", "decide", "decide"]);
    await backend.updateSettings({ questionModes: { agents: "dashboard", own: "ask" } });
    store.deleteThread(thread.id);
    expect([store.getThread(child.id)!.parentId, mode(child.id)]).toEqual([null, "dashboard"]);
    backend.dashboard.setMode(child.id, "decide");
    expect(mode(child.id)).toBe("decide");
    backend.dashboard.setMode(child.id, null);
    expect([mode(child.id), store.getThread(child.id)!.questionMode]).toEqual(["dashboard", null]);
    store.updateThread(child.id, { permissionMode: "plan" });
    expect(mode(child.id)).toBe("ask");
    expect(() => backend.dashboard.setMode(child.id, "guess" as never)).toThrow();
    await expect(backend.updateSettings({ questionModes: { agents: "guess", own: "ask" } as never })).rejects.toThrow("Choose how agents ask");
  });

  it("knows who started the threads that were there before", async () => {
    const file = join(tempDir(), "old.db");
    const before = MIGRATIONS.slice(0, MIGRATIONS.indexOf(DASHBOARD_TABLES));
    const old = new Store(file, before);
    const project = { id: "p", name: "Harbor", path: "/harbor", setupScript: "", createdAt: 1 };
    old.insertProject(project);
    const row = (id: string, parentId: string | null) => ({ id, projectId: "p", title: id, titleSource: "auto", titledAtTurn: 0, status: "idle", workspace: "local", cwd: "/harbor", worktreePath: null,
      branch: null, sessionId: null, provider: "claude", model: null, permissionMode: "auto", effort: "high", costUsd: 0, error: null, createdAt: 1, updatedAt: 1, parentId }) as never;
    for (const [id, parent] of [["mine", null], ["lead", null], ["worker", "mine"], ["orphan", "lead"]] as const) old.insertThread(row(id, parent));
    old.insertThread({ ...(row("home", null) as object), assistant: true } as never);
    old.deleteThread("lead");
    old.setSetting("pairedLead:orphan", { device: "other", owner: "lead" });
    old.insertThread(row("assigned", null));
    old.setSetting("pairedDesktops.v1", { receipts: { one: { thread: "assigned" } } });
    old["db"].close();
    const store = new Store(file);
    expect(["mine", "worker", "orphan", "home"].map((id) => store.getThread(id)!.startedByAgent)).toEqual([false, true, true, true]);
    // Only a native question gets from one led on a linked computer to its lead.
    expect(["mine", "orphan", "assigned"].map((id) => store.getThread(id)!.questionMode)).toEqual([null, "ask", "ask"]);
    expect(store.dashboard.open()).toEqual([]);
  });
});

it("tells a ready PR, and what merging it does to a choice", () => {
  expect(prReady(pr("open"))).toBe(true);
  expect(prReady(pr("open", { ...passing, checks: null, review: "review-required" }))).toBe(true);
  for (const bad of [pr("draft"), pr("merged", null), pr("open", null), ...([{ checks: "failing" }, { running: 1 }, { conflicts: true }, { conflicts: null }, { review: "changes-requested" }, { unresolved: 1 }] as Partial<PrStatus>[])
    .map((s) => pr("open", { ...passing, ...s }))]) expect(prReady(bad), JSON.stringify(bad)).toBe(false);
  expect(choiceStage({ until: "never", reached: "hard" }, pr("merged", null))).toBe("cheap");
  expect(choiceStage({ until: "merge", reached: null }, null)).toBe("cheap");
  // Only the agent sees these happen.
  for (const reached of ["soon", "hard"] as const) expect(choiceStage({ until: "release", reached }, pr("merged", null))).toBe(reached);
});

it("finds the item in ask_user's result", () => {
  expect(resultItemId('{"itemId":"a1","note":"Recorded"}')).toBe("a1");
  for (const other of ["", "Refused", "null", "[]", '{"itemId":4}']) expect(resultItemId(other)).toBeNull();
});
