import { expect, it, vi } from "vitest";
import { DesktopForms, type Elicit } from "./desktopForms";
import { makeProject, waitFor } from "../test/helpers";

const form = { message: "only for desktop", server: "synthetic", fields: [] };
const request = { ...form, thread: "thread", title: "example", delegated: false };

it("binds a reply to one desktop port and pending prompt, ignoring wrong IDs and replay", async () => {
  const forms = new DesktopForms();
  const controller = new AbortController();
  const send = vi.fn();
  const first = forms.attach(send);
  const old = forms.ask(request, controller.signal);
  const oldId = send.mock.calls[0][0];
  const next = forms.attach(vi.fn());
  expect(await old).toBeUndefined();
  next.close();
  const port = forms.attach(send);
  const pending = forms.ask(request, controller.signal);
  const id = send.mock.calls.at(-1)![0];
  expect(id).not.toBe(oldId);
  port.answer(oldId, { action: "decline" });
  first.answer(id, { action: "decline" });
  port.answer(id, { action: "accept", values: {} });
  port.answer(id, { action: "decline" });
  expect(await pending).toEqual({ action: "accept", values: {} });
  expect(send).toHaveBeenLastCalledWith(id, undefined);
  const abandoned = forms.ask(request, controller.signal);
  controller.abort();
  expect(await abandoned).toEqual({ action: "cancel" });
});

it("identifies local owners and workers and rechecks inbound status before delivery", async () => {
  const elicit = vi.fn<Elicit>(async () => ({ action: "decline" }));
  const t = await makeProject({ backend: { elicit } });
  try {
    const start = async (parent?: string) => {
      const thread = await t.backend.createThread({ projectId: t.project.id, workspace: "local", prompt: "go" }, parent);
      await waitFor(() => t.runnerThreads.some(r => r.id === thread.id), "runner started");
      const hook = t.runners.at(-1)!["hooks"].elicit!;
      return { id: thread.id, ask: () => hook(form, new AbortController().signal) };
    };
    const owner = await start();
    expect(await owner.ask()).toEqual({ action: "decline" });
    expect(elicit.mock.calls[0][0]).toMatchObject({ delegated: false, thread: owner.id });
    const child = await start(owner.id);
    const answer = child.ask();
    expect(elicit.mock.calls[1][0]).toMatchObject({ delegated: true, thread: child.id });
    const spy = vi.spyOn(t.backend.desktops, "inbound").mockReturnValue({} as never);
    expect(await answer).toEqual({ action: "cancel" });
    expect(await child.ask()).toEqual({ action: "cancel" });
    spy.mockRestore();
    const read = t.store.getThread.bind(t.store);
    for (const privacy of ["private", "incognito", "unknown"]) {
      const hidden = vi.spyOn(t.store, "getThread").mockImplementation(id => ({ ...read(id), privacy } as ReturnType<typeof read>));
      expect(await child.ask()).toEqual({ action: "cancel" });
      hidden.mockRestore();
    }
    expect(elicit).toHaveBeenCalledTimes(2);
    expect(JSON.stringify([t.events, t.backend.getEvents(child.id)])).not.toContain(form.message);
  } finally {
    await t.backend.shutdown();
  }
});

it("keeps watcher replies available across missing or lost desktop ports, respecting explicit cancellation", async () => {
  const forms = new DesktopForms();
  const t = await makeProject({ backend: { elicit: forms.ask } });
  try {
    const { backend } = t;
    const start = () => backend.createThread({ projectId: t.project.id, workspace: "local", prompt: "go" });
    const lead = await start();
    const worker = await start();
    await waitFor(() => t.runnerThreads.some(r => r.id === worker.id), "worker session");
    const ask = t.runners[t.runnerThreads.findIndex(r => r.id === worker.id)]["hooks"].elicit!;
    backend.watchThread(lead.id, worker.id, ["needs-input"]);
    const controller = new AbortController();
    const pending = () => backend.pendingForms(lead.id, worker.id);
    expect(await ask({ ...form, unsupported: "Credentials" }, controller.signal)).toEqual({ action: "cancel" });
    expect(pending()).toEqual([]);
    for (const state of ["absent", "lost", "connected", "cancel"]) {
      const send = vi.fn();
      const port = state === "absent" ? undefined : forms.attach(send);
      const reply = ask(form, controller.signal);
      if (state === "lost") port!.close();
      await new Promise(resolve => setImmediate(resolve));
      const [{ approvalId }] = pending();
      if (state === "cancel") {
        port!.answer(send.mock.calls[0][0], { action: "cancel" });
        expect(await reply).toEqual({ action: "cancel" });
      } else {
        backend.answerForThread(lead.id, worker.id, approvalId, { allow: true, answers: {} });
        expect(await reply).toEqual({ action: "accept", values: {} });
        if (state === "connected") expect(send).toHaveBeenLastCalledWith(send.mock.calls[0][0], undefined);
      }
      expect(pending()).toEqual([]);
    }
  } finally {
    await t.backend.shutdown();
  }
});
