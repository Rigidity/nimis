import { expect, it, onTestFinished, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { makeProject, waitFor } from "../test/helpers";
import { Desktops } from "./desktops";
import { lanPost, endpoint } from "./desktopLan";
import { FakeRunner } from "../sandbox/fakeRunner";
import type { RunnerHooks } from "./runner";
import type { RelaunchInfo } from "@shared/types";

async function setup(lan = false) {
  const sessions = new Map<string, RunnerHooks>();
  const a = await makeProject({
    runner(t, h) {
      sessions.set(t.id, h);
      const runner = new FakeRunner(t, h);
      runner.send = () => {};
      return runner;
    },
  });
  const b = await makeProject();
  const x = lan ? new Desktops(a.backend, a.store, undefined, true) : a.backend.desktops;
  const y = lan ? new Desktops(b.backend, b.store, undefined, true) : b.backend.desktops;
  onTestFinished(async () => {
    x.shutdown();
    y.shutdown();
    await Promise.all([a.backend.shutdown(), b.backend.shutdown()]);
  });
  if (lan) {
    for (const peer of [x, y]) await peer.ui({ op: "lan", enabled: true, discovery: false });
  } else {
    for (const t of [a, b]) t.store.setSetting("remoteAccess", { enabled: true });
    x.transport = (_, ...args) => y.receive(...args);
    y.transport = (_, ...args) => x.receive(...args);
  }
  const { invite } = await x.ui({
    op: "invite",
    local: lan ? "" : "https://one.demo.ts.net",
    remote: lan ? "" : "https://two.demo.ts.net",
    address: x.state().lan.addresses[0],
  });
  await y.ui({ op: "pair", invite: invite!, address: y.state().lan.addresses[0] });
  await x.poll();
  await y.poll();
  await waitFor(() => x.state().projects.length > 0 && y.state().projects.length > 0, "pair");
  return { a, b, x, y, invite, sessions };
}
it("pairs over pinned LAN TLS alone and rejects untrusted addresses, credentials and replay", async () => {
  const { x, y, invite } = await setup(true);
  expect(x.state().path).toContain("LAN");
  expect(y.state().device).toEqual(x.state().id);
  expect(() => endpoint("example.org:4781")).toThrow();
  const wrong = await x.lan.credentials();
  const host = y.state().lan.addresses[0];
  await expect(lanPost(host, wrong.cert, "hello", "a".repeat(64), {})).rejects.toThrow();
  const cert = (await y.lan.credentials()).cert;
  expect(await lanPost(host, cert, "human", "a".repeat(64), { op: "view" })).toHaveProperty("error");
  await x.ui({ op: "revoke" });
  await waitFor(() => !y.state().device, "revocation");
  await expect(y.ui({ op: "pair", invite: invite! })).rejects.toThrow();
}, 30000);
for (const role of ["assistant", "ordinary"])
  it("delegates once, keeps " + role + " authority separate and routes fresh decisions", async () => {
    const { a, b, x, y, sessions } = await setup();
    const lead =
      role === "assistant"
        ? await a.backend.createAssistant({ permissionMode: "default" })
        : await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "lead" });
    if (role === "assistant") a.backend.sendMessage(lead.id, "lead");
    await waitFor(() => sessions.has(lead.id), "lead active");
    const tools = sessions.get(lead.id)!.nimis;
    const start = {
      action: "start",
      device: y.state().id,
      request: randomUUID(),
      project: b.project.id,
      text: "use a tool",
      reason: "Only there",
    };
    let lost = true;
    const wire = x.transport;
    x.transport = async (...args) => {
      const result = await wire(...args);
      if (args[1] === "work" && lost) {
        lost = false;
        throw new Error("lost response");
      }
      return result;
    };
    expect((await tools.call("manage_desktop_work", start)).isError).toBeFalsy();
    await x.poll();
    await waitFor(() => b.backend.pendingApprovals().length > 0, "remote approval");
    await x.poll();
    await x.poll();
    expect(b.backend.listThreads()).toHaveLength(1);
    const [worker] = b.backend.listThreads();
    expect(worker.permissionMode).toBe("default");
    expect(b.backend.getEvents(worker.id).find((e) => e.event.kind === "user")!.event).not.toHaveProperty("fromUser");
    expect(() => y.inspect(worker.id)).toThrow(/forwarded/);
    expect(() => b.backend.grantWorkMode(worker.id, "bad", "ship", "ship")).toThrow();
    const { view } = await x.ui({ op: "view" });
    const answer = { op: "human", device: y.state().id, method: "resolveApproval", args: [view!.approvals[0].id, true] } as const;
    await x.ui({ ...answer, args: [...answer.args] });
    await expect(x.ui({ ...answer, args: [...answer.args] })).rejects.toThrow(/expired/);
    await waitFor(() => b.statusOf(worker.id) === "idle", "finished");
    await x.poll();
    expect(x.inspect(lead.id).jobs[0].result).toBeTruthy();
    const other = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "other" });
    expect(() => x.submit(other.id, { device: start.device, request: randomUUID(), action: "stop", id: start.request })).toThrow();
    a.store.updateThread(lead.id, { permissionMode: "plan" });
    expect((await tools.call("manage_desktop_work", { ...start, request: randomUUID() })).isError).toBe(true);
  });
it("cancels offline work across a restart before any execution", async () => {
  const { a, b, x, y } = await setup();
  const lead = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "lead" });
  const request = randomUUID();
  x.transport = async () => {
    throw new Error("asleep");
  };
  x.submit(lead.id, { action: "start", request, device: y.state().id, project: b.project.id, text: "offline", reason: "only there" });
  await x.poll();
  expect(x.state().jobs[0].pending).toBe("start");
  x.shutdown();
  const restored = new Desktops(a.backend, a.store);
  onTestFinished(() => restored.shutdown());
  restored.transport = (_, ...args) => y.receive(...args);
  await restored.ui({ op: "cancel", id: request });
  await restored.poll();
  expect(restored.state().jobs[0].status).toBe("stopped");
  expect(b.backend.listThreads()).toHaveLength(0);
});
it("binds human relaunch to the boot, build and migration warning", async () => {
  const a = await makeProject();
  const info: RelaunchInfo = {
    running: { branch: "main", commit: "old" },
    state: { status: "ready", branch: "main", commit: "new", subject: "test", warning: null },
  };
  const launch = { info: async () => info, build: vi.fn(), relaunch: vi.fn() };
  const peer = new Desktops(a.backend, a.store, launch);
  onTestFinished(() => {
    peer.shutdown();
    return a.backend.shutdown();
  });
  const target = { op: "update", device: peer.state().id } as const;
  const { update } = await peer.ui({ ...target, action: "health" });
  const action = { ...target, action: "launch", boot: update!.boot, approved: structuredClone(info) } as const;
  await expect(peer.ui({ ...action, boot: "stale" })).rejects.toThrow();
  if (info.state.status !== "ready") throw new Error();
  info.state.warning = "older";
  await expect(peer.ui(action)).rejects.toThrow();
  await expect(peer.ui({ ...action, approved: info })).rejects.toThrow(/compatibility/);
  info.state.warning = null;
  await peer.ui(action);
  expect(launch.relaunch).toHaveBeenCalledTimes(1);
  expect((await peer.ui({ ...target, action: "health" })).update?.previous).toBe("old");
});
