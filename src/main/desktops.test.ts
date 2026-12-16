import { expect, it, onTestFinished, vi } from "vitest";
import { EventEmitter } from "node:events";
import type Bonjour from "bonjour-service";
import { randomUUID } from "node:crypto";
import { makeBackend, makeProject, waitFor } from "../test/helpers";
import { Desktops } from "./desktops";
import * as desktopLan from "./desktopLan";
import { FakeRunner } from "../sandbox/fakeRunner";
import type { RunnerHooks } from "./runner";
import type { RelaunchInfo } from "@shared/types";

async function unpaired(lan: boolean, both = false) {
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
  }
  if (!lan || both) {
    for (const t of [a, b]) t.store.setSetting("remoteAccess", { enabled: true });
    x.transport = (_, ...args) => y.receive(...args);
    y.transport = (_, ...args) => x.receive(...args);
  }
  return { a, b, x, y, sessions };
}
async function setup(lan = false, both = false) {
  const { a, b, x, y, sessions } = await unpaired(lan, both);
  const { invite } = await x.ui({
    op: "invite",
    local: lan && !both ? "" : "https://one.demo.ts.net",
    remote: lan && !both ? "" : "https://two.demo.ts.net",
    address: x.state().lan.addresses[0],
  });
  const invitation = x.state().trustId!;
  await y.ui({ op: "pair", invite: invite!, address: y.state().lan.addresses[0] });
  await expect(x.ui({ op: "revoke", trustId: invitation })).rejects.toThrow(/Trust changed/);
  await x.poll();
  await y.poll();
  await waitFor(() => x.state().projects.length > 0 && y.state().projects.length > 0, "pair");
  return { a, b, x, y, invite, sessions };
}
it("distinguishes LAN pairing failures in each direction and retries discovered addresses", async () => {
  const { x, y } = await unpaired(true);
  const first = x.state().lan.addresses[0];
  const second = y.state().lan.addresses[0];
  const { invite } = await x.ui({ op: "invite", local: "", remote: "", address: second });
  const pair = () => y.ui({ op: "pair", invite: invite!, address: first });
  // Each selected address points back to the sender, whose certificate must be rejected.
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(AbortSignal.abort(new DOMException("", "TimeoutError")));
  try {
    await expect(pair()).rejects.toThrow(/^LAN pairing failed to the inviting Mac\. Last attempt timed out\.$/);
  } finally {
    timeout.mockRestore();
  }
  const browse = () => Object.assign(new EventEmitter(), { stop: vi.fn() });
  let browser = browse();
  y.lan["bonjour"] = { find: () => (browser = browse()), destroy() {} } as unknown as Bonjour;
  y.lan.refreshDiscovery();
  const old = browser;
  const service = { txt: { id: x.state().id }, referer: { address: "127.0.0.1" }, port: 4781 };
  browser.emit("up", service);
  expect(y.lan.candidates(x.state().id, second)).toEqual([second, "127.0.0.1:4781"]);
  browser.emit("down", service);
  expect(y.state().lan.discovered).toEqual([]);
  browser.emit("up", { ...service, txt: { id: randomUUID() } });
  const certificate = "Could not verify the certificate. Check the selected LAN addresses and use a fresh invitation.";
  await expect(pair()).rejects.toThrow(new Error("LAN pairing failed to the inviting Mac. " + certificate));
  expect(old.stop).toHaveBeenCalled();
  expect(browser).not.toBe(old);
  old.emit("up", service);
  expect(y.state().lan.discovered).toEqual([]);
  y.lan["found"].set(x.state().id, first);
  await expect(y.ui({ op: "pair", invite: invite! })).rejects.toThrow(/back to this Mac.*No LAN address/);
  await expect(pair()).rejects.toThrow(new Error("LAN pairing failed back to this Mac. " + certificate));
  expect(x.state().device).toBeUndefined();
  expect(y.state().device).toBeUndefined();
  x.lan["found"].set(y.state().id, second);
  await pair();
  expect(x.state().device).toBe(y.state().id);
  expect(y.state().device).toBe(x.state().id);
}, 30000);

it("keeps raw LAN errors out of pairing messages", async () => {
  const { x, y } = await unpaired(true);
  const { invite } = await x.ui({ op: "invite", local: "", remote: "", address: x.state().lan.addresses[0] });
  const post = vi.spyOn(desktopLan, "lanPost");
  try {
    for (const [code, reason] of [
      ["EPERM", "Permission denied. Check Local Network access for Nimis."],
      ["ECONNREFUSED", "Connection refused. Check that Nimis is listening on port 4781."],
      ["CERT_NOT_YET_VALID", "Check the certificate dates and both Macs’ clocks."],
      ["UNKNOWN", "No valid response. Check the LAN address selected on each Mac."],
      ["INVALID_JSON", "Invalid reply from the LAN address. Check that both Macs are running compatible versions."],
    ]) {
      const error = code === "INVALID_JSON" ? new SyntaxError("private detail") : new Error("private detail");
      post.mockRejectedValueOnce(Object.assign(error, { code }));
      await expect(y.ui({ op: "pair", invite: invite! })).rejects.toThrow(new Error("LAN pairing failed to the inviting Mac. " + reason));
    }
  } finally {
    post.mockRestore();
  }
});

it("distinguishes LAN-only invitations from invitations with a working fallback", async () => {
  const { x, y } = await unpaired(true, true);
  const first = x.state().lan.addresses[0];
  const lan = await x.ui({ op: "invite", local: "", remote: "", address: first });
  await y.ui({ op: "lan", enabled: false, discovery: false });
  await expect(y.ui({ op: "pair", invite: lan.invite! })).rejects.toThrow(/LAN is disabled on this Mac/);
  await y.ui({ op: "lan", enabled: true, discovery: false });
  const mixed = await x.ui({
    op: "invite",
    local: "https://one.demo.ts.net",
    remote: "https://two.demo.ts.net",
    address: y.state().lan.addresses[0],
  });
  await y.ui({ op: "pair", invite: mixed.invite!, address: first });
  expect(x.state().path).toBe("Tailscale");
  expect(y.state().path).toBe("Tailscale");
  expect(x.state().device).toBe(y.state().id);
  expect(y.state().device).toBe(x.state().id);
});

it("pairs over pinned LAN TLS alone and rejects untrusted addresses, credentials and replay", async () => {
  const { x, y, invite } = await setup(true);
  expect(x.state().path).toContain("LAN");
  expect(y.state().device).toEqual(x.state().id);
  expect(() => desktopLan.endpoint("example.org:4781")).toThrow();
  const wrong = await x.lan.credentials();
  const host = y.state().lan.addresses[0];
  await expect(desktopLan.lanPost(host, wrong.cert, "hello", "a".repeat(64), {})).rejects.toThrow();
  const cert = (await y.lan.credentials()).cert;
  expect(await desktopLan.lanPost(host, cert, "human", "a".repeat(64), { op: "view" })).toHaveProperty("error");
  await x.ui({ op: "revoke", trustId: x.state().trustId! });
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
      text: "use tools",
      reason: "Only there",
    };
    const report = vi.spyOn(a.backend, "desktopReport");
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
    a.store.appendEvent(lead.id, { kind: "user", fromUser: true, text: "Report on the existing worker." });
    await x.poll();
    await x.poll();
    expect(b.backend.listThreads()).toHaveLength(1);
    const [worker] = b.backend.listThreads();
    const preview = await x.ui({
      op: "human",
      trustId: x.state().trustId!,
      device: y.state().id,
      method: "getEvents",
      args: [worker.id, null],
    });
    expect(preview.events!.length).toBeLessThanOrEqual(20);
    expect(preview.events!.some((e) => e.event.kind === "user")).toBe(true);
    expect(worker.permissionMode).toBe("default");
    expect(b.backend.getEvents(worker.id).find((e) => e.event.kind === "user")!.event).not.toHaveProperty("fromUser");
    expect(() => y.inspect(worker.id)).toThrow(/forwarded/);
    expect(b.backend).not.toHaveProperty("grantWorkMode");
    const { view } = await x.ui({ op: "view", device: y.state().id, trustId: x.state().trustId! });
    const answer = {
      op: "human",
      trustId: x.state().trustId!,
      device: y.state().id,
      method: "resolveApproval",
      args: [view!.approvals[0].id, true],
    } as const;
    await x.ui({ ...answer, args: [...answer.args] });
    await expect(x.ui({ ...answer, args: [...answer.args] })).rejects.toThrow(/expired/);
    expect(report).toHaveBeenCalledTimes(1);
    await waitFor(() => b.backend.pendingApprovals().length === 1, "second approval");
    await x.poll();
    await x.poll();
    expect(report).toHaveBeenCalledTimes(2);
    const next = b.backend.pendingApprovals()[0];
    await x.ui({ ...answer, args: [next.id, false] });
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

it("delivers serialized approval answers over LAN, rejecting stale and wrong-device answers", async () => {
  const { x, b, y } = await setup(true);
  await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "use a tool" });
  await waitFor(() => b.backend.pendingApprovals().length === 1, "approval");
  const request = (await x.ui({ op: "view", device: y.state().id, trustId: x.state().trustId! })).view!.approvals[0];
  const answer = {
    op: "human",
    trustId: x.state().trustId!,
    device: y.state().id,
    method: "resolveApproval",
    args: [request.id, true, undefined],
  } as const;
  await expect(x.ui({ ...answer, trustId: "old", args: [...answer.args] })).rejects.toThrow(/Pairing changed/);
  expect(b.backend.pendingApprovals()).toHaveLength(1);
  await expect(x.ui({ ...answer, device: x.state().id, args: [...answer.args] })).rejects.toThrow();
  await x.ui({ ...answer, args: [...answer.args] });
  expect(b.backend.pendingApprovals()).toEqual([]);
  await expect(x.ui({ ...answer, args: [...answer.args] })).rejects.toThrow(/expired/);
});
it("rejects a spoofed discovery target, recovers over Tailscale and reconciles a lost receipt on LAN", async () => {
  const { a, b, x, y } = await setup(true, true);
  const owner = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "lead" });
  const valid = y.state().lan.addresses[0];
  const spoof = vi.spyOn(x.lan, "candidates").mockReturnValue([x.state().lan.addresses[0]]);
  const wire = x.transport;
  x.transport = async (...args) => {
    const result = await wire(...args);
    if (args[1] === "work") throw new Error("Disconnected after receipt");
    return result;
  };
  const id = randomUUID();
  x.submit(owner.id, { request: id, action: "start", project: b.project.id, device: y.state().id, text: "one task", reason: "Only there" });
  await x.poll();
  expect(x.state().path).toBe("Tailscale");
  expect(x.state().jobs[0].pending).toBe("start");
  expect(b.backend.listThreads()).toHaveLength(1);
  spoof.mockReturnValue([valid]);
  await x.poll();
  await x.poll();
  expect(x.state().path).toContain("LAN");
  expect(x.state().jobs[0].pending).toBeUndefined();
  expect(b.backend.listThreads()).toHaveLength(1);
  await x.ui({ op: "lan", enabled: false, discovery: false, manual: "invalid" });
  await x.poll();
  expect(x.state().path).toBe("Tailscale");
});
it("continues management when work versions diverge and never starts an incompatible assignment", async () => {
  const { a, b, x, y } = await setup();
  const owner = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "lead" });
  const wire = x.transport;
  x.transport = async (...args) => (args[1] === "hello" ? { id: y.state().id, features: ["work/9", "management/1"] } : wire(...args));
  x.submit(owner.id, {
    request: randomUUID(),
    action: "start",
    project: b.project.id,
    device: y.state().id,
    text: "queued",
    reason: "only there",
  });
  await x.poll();
  expect(x.state().error).toMatch(/incompatible/i);
  expect(b.backend.listThreads()).toHaveLength(0);
  expect((await x.ui({ op: "update", device: y.state().id, action: "health" })).update?.boot).toBeTruthy();
  await expect(x.ui({ op: "view", device: y.state().id, trustId: x.state().trustId! })).rejects.toThrow();
});
it("requires the approved rollout, changed boot and matching health before the second build", async () => {
  const { a, b, x, y } = await setup();
  x.shutdown();
  y.shutdown();
  const target = "a".repeat(40);
  const info: RelaunchInfo = { running: { branch: "main", commit: "old" }, state: { status: "idle" } };
  const fake = { info: async () => structuredClone(info), build: vi.fn(async () => {}), relaunch: vi.fn(async () => {}) };
  const localInfo = structuredClone(info);
  const localLaunch = vi.fn(async () => {
    throw new Error("Verification failed");
  });
  const lead = new Desktops(a.backend, a.store, { ...fake, info: async () => structuredClone(localInfo), relaunch: localLaunch });
  let peer = new Desktops(b.backend, b.store, fake);
  onTestFinished(() => {
    lead.shutdown();
    peer.shutdown();
  });
  lead.transport = (_, ...args) => peer.receive(...args);
  await lead.poll();
  const device = peer.state().id;
  const health = async (device: string) => (await lead.ui({ op: "update", device, action: "health" })).update!;
  const remote = {
    op: "update",
    trustId: lead.state().trustId!,
    device,
    boot: (await health(device)).boot,
    revision: "main",
    rolling: true,
  } as const;
  await lead.ui({ ...remote, action: "build" });
  const launchId = lead.state().rolling!.id;
  const local = {
    ...remote,
    boot: (await health(lead.state().id)).boot,
    device: lead.state().id,
    action: "build",
    launchId,
    revision: target,
  } as const;
  info.state = { status: "ready", branch: "main", commit: target, subject: "change", warning: null };
  await expect(lead.ui({ ...remote, action: "launch", trustId: "old", launchId, approved: structuredClone(info) })).rejects.toThrow(
    /Pairing changed/,
  );
  expect(fake.relaunch).not.toHaveBeenCalled();
  await lead.ui({ ...remote, action: "launch", launchId, approved: structuredClone(info) });
  info.state = { status: "idle" };
  await expect(lead.ui(local)).rejects.toThrow(/verified/);
  peer.shutdown();
  peer = new Desktops(b.backend, b.store, fake);
  await expect(lead.ui(local)).rejects.toThrow(/verified/);
  expect((await health(device)).failed).toMatch(/different revision/);
  info.running.commit = target;
  await lead.ui(local);
  expect(fake.build).toHaveBeenCalledTimes(2);
  localInfo.state = { status: "ready", branch: target, commit: target, subject: "local", warning: null };
  await expect(lead.ui({ ...local, action: "launch", approved: structuredClone(localInfo) })).rejects.toThrow(/Verification failed/);
  expect(localLaunch).toHaveBeenCalledOnce();
  expect(lead.state().rolling?.id).toBe(launchId);
  expect((await health(lead.state().id)).failed).toMatch(/Verification failed/);
  await expect(lead.ui({ ...local, rolling: false })).rejects.toThrow(/End the current/);
  await expect(lead.ui({ ...remote, action: "build" })).rejects.toThrow(/End the current/);
  await lead.ui({ ...remote, launchId, boot: (await health(device)).boot, action: "build" });
  await expect(lead.ui(local)).rejects.toThrow(/fresh/);
  expect(fake.relaunch).toHaveBeenCalledOnce();
  await expect(lead.ui({ op: "endRolling", id: launchId })).rejects.toThrow();
  await lead.ui({ op: "endRolling", id: lead.state().rolling!.id });
  expect(lead.state().rolling).toBeUndefined();
});

it("waits for the background session to stop before reporting cancellation", async () => {
  const { a, b, x, y } = await setup();
  const owner = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "lead" });
  const id = randomUUID();
  // FakeRunner simulates the background task entirely in memory.
  a.store.updateThread(owner.id, { permissionMode: "bypassPermissions" });
  b.store.setSetting("defaultPermissionMode", "bypassPermissions");
  x.submit(owner.id, {
    request: id,
    action: "start",
    project: b.project.id,
    device: y.state().id,
    text: "background slow",
    reason: "Only there",
  });
  await x.poll();
  const [worker] = b.backend.listThreads();
  await waitFor(() => b.statusOf(worker.id) === "idle" && b.backend.desktopStatus(b.thread(worker.id)!) === "running", "background task");
  const runner = b.runners.at(-1)!;
  const stop = vi.spyOn(runner, "stop");
  await x.ui({ op: "cancel", id });
  await x.poll();
  expect(stop).toHaveBeenCalledOnce();
  expect(b.backend.desktopStatus(b.thread(worker.id)!)).not.toBe("running");
  expect(x.state().jobs[0].status).toBe("stopped");
});
it("closes completed assignments before later local messages and keeps a retry tombstone", async () => {
  const { a, b, x, y } = await setup();
  const owner = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "lead" });
  const start = {
    request: randomUUID(),
    action: "start",
    project: b.project.id,
    device: y.state().id,
    text: "first",
    reason: "Only there",
  } as const;
  x.submit(owner.id, start);
  await x.poll();
  const [worker] = b.backend.listThreads();
  await waitFor(() => b.statusOf(worker.id) === "idle", "finished");
  const report = vi.spyOn(a.backend, "desktopReport").mockReturnValueOnce(false);
  b.store.updateThread(worker.id, { snoozedUntil: Date.now() + 60000 });
  await x.poll();
  expect(report).not.toHaveBeenCalled();
  expect(x.state().jobs[0].status).toBe("snoozed");
  b.store.updateThread(worker.id, { snoozedUntil: null });
  x.submit(owner.id, { action: "steer", id: start.request, request: randomUUID(), device: y.state().id, text: "Pending edit" });
  a.store.appendEvent(owner.id, { kind: "user", fromUser: true, text: "Never mind" });
  await x.poll();
  const [job] = x.state().jobs;
  expect(job.result).toBeTruthy();
  expect(job.closed).toBeFalsy();
  b.backend.sendUserMessage(worker.id, "private follow-up");
  await waitFor(() => b.statusOf(worker.id) === "idle", "second turn");
  await x.poll();
  expect(x.state().jobs[0]).toEqual({ ...job, closed: true });
  expect(x.submit(owner.id, start)).toBe(start.request);
  expect(x.submit(owner.id, { ...start, request: randomUUID() })).not.toBe(start.request);
});

it("keeps a stopped setup out of recovery after another restart", async () => {
  const a = await makeProject();
  const { id } = await a.backend.createThread({ projectId: a.project.id, workspace: "worktree", prompt: "test" });
  await waitFor(() => a.statusOf(id) === "idle", "initial worker");
  a.store.updateThread(id, { status: "creating" });
  await a.backend.shutdown();
  const b = await makeBackend(a.dir);
  await b.backend.stopDesktopWorker(id);
  await b.backend.shutdown();
  const c = await makeBackend(a.dir);
  try {
    await c.backend.resumeInterrupted();
    expect(c.statusOf(id)).toBe("error");
    expect(c.runnersCreated()).toBe(0);
  } finally {
    await c.backend.shutdown();
  }
});
it("cuts off fallback on revocation and retires old assignments across re-pair", async () => {
  const { a, b, x, y } = await setup(true, true);
  const owner = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "lead" });
  const task = { action: "start", device: y.state().id, project: b.project.id, text: "check", reason: "only there" } as const;
  const first = x.submit(owner.id, { ...task, request: randomUUID() });
  const wire = vi.fn(x.transport);
  x.transport = wire;
  const spoof = vi.spyOn(x.lan, "candidates").mockReturnValue([x.state().lan.addresses[0]]);
  const oldTrust = x.state().trustId!;
  const pending = x.ui({ op: "view", device: y.state().id, trustId: x.state().trustId! });
  await x.ui({ op: "revoke", trustId: x.state().trustId! });
  await expect(pending).rejects.toThrow();
  expect(wire.mock.calls.some((args) => args[1] === "human")).toBe(false);
  await waitFor(() => !y.state().device, "revoked");
  spoof.mockRestore();
  const { invite } = await x.ui({
    op: "invite",
    local: "https://one.demo.ts.net",
    remote: "https://two.demo.ts.net",
    address: x.state().lan.addresses[0],
  });
  await y.ui({ op: "pair", invite: invite!, address: y.state().lan.addresses[0] });
  await x.poll();
  await expect(x.ui({ op: "update", action: "build", revision: "main", device: y.state().id, trustId: oldTrust })).rejects.toThrow(
    /Pairing changed/,
  );
  await expect(x.ui({ op: "view", device: y.state().id, trustId: oldTrust })).rejects.toThrow(/Pairing changed/);
  expect(x.state().jobs[0].closed).toBe(true);
  await expect(x.ui({ op: "cancel", id: first })).rejects.toThrow();
  expect(x.submit(owner.id, { ...task, request: randomUUID() })).not.toBe(first);
}, 30000);
it("rejects legacy optional answers on paired desktops", async () => {
  const { x, y, b } = await setup(true);
  const create = async (prompt: string) => {
    const { id } = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt });
    await waitFor(() => b.statusOf(id) === "idle", "finished reply");
    return id;
  };
  const plain = await create("Would you like a summary?");
  const choice = await create("Exports ready.\n\n**Your choice:** CSV or JSON?");
  const view = async () => (await x.ui({ op: "view", device: y.state().id, trustId: x.state().trustId! })).view!;
  const snapshot = await view();
  for (const threads of [b.backend.listThreads(), snapshot.threads]) {
    for (const id of [plain, choice]) expect(threads.find(t => t.id === id)?.headline).not.toHaveProperty("choice");
  }
  const answer = (threadId: string) =>
    x.ui({
      op: "human",
      trustId: x.state().trustId!,
      device: y.state().id,
      method: "respondDecision",
      args: [{ kind: "reply", threadId, seq: snapshot.threads.find((t) => t.id === threadId)!.headline!.seq, text: "CSV" }],
    });
  const history = b.backend.getEvents(choice);
  await expect(answer(plain)).rejects.toThrow();
  await expect(answer(choice)).rejects.toThrow();
  expect(b.backend.getEvents(choice)).toEqual(history);
}, 30000);
it("lets a human stop the same worker after its mode changes without granting the agent that permission", async () => {
  const { a, b, x, y } = await setup();
  const owner = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "lead" });
  const id = randomUUID(),
    device = y.state().id;
  x.submit(owner.id, { action: "start", request: id, project: b.project.id, text: "slow", reason: "only there", device });
  await x.poll();
  const [worker] = b.backend.listThreads();
  await waitFor(() => b.statusOf(worker.id) === "running", "worker running");
  b.store.updateThread(worker.id, { permissionMode: "acceptEdits" });
  x.submit(owner.id, { action: "stop", request: randomUUID(), id, device });
  await x.poll();
  expect(x.state().jobs[0].error).toMatch(/permissions changed/);
  const notice = vi.spyOn(a.backend, "desktopReport");
  await x.poll();
  await x.poll();
  expect(notice).toHaveBeenCalledTimes(1);
  expect(notice).toHaveBeenCalledWith(owner.id, expect.stringContaining("rejected stop"));
  await x.ui({ op: "cancel", id });
  await x.poll();
  expect(x.state().jobs[0].status).toBe("stopped");
});
it("routes structured questions once to the owner over LAN", async () => {
  const { a, b, x, y } = await setup(true);
  await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "question" });
  await waitFor(() => b.backend.pendingApprovals().length === 1, "question");
  const [request] = b.backend.pendingApprovals();
  const respond = () =>
    x.ui({
      op: "human",
      device: y.state().id,
      trustId: x.state().trustId!,
      method: "answerQuestion",
      args: [request.id, { "Which date library should I use?": "Day.js", "Which checks should run before each commit?": "Typecheck" }],
    });
  await respond();
  expect(a.backend.pendingApprovals()).toHaveLength(0);
  expect(b.backend.pendingApprovals()).toHaveLength(0);
  await expect(respond()).rejects.toThrow(/expired/);
}, 30000);

it("rejects an expired LAN certificate even when pinned", async () => {
  const { a, x } = await unpaired(true);
  const { generate } = await import("selfsigned");
  const expired = await generate([{ name: "commonName", value: x.state().id }], {
    notBeforeDate: new Date(Date.now() - 2 * 86400000),
    notAfterDate: new Date(Date.now() - 86400000),
  });
  x.shutdown();
  a.store.setSetting("desktopIdentity", { key: expired.private, cert: expired.cert });
  const peer = new Desktops(a.backend, a.store, undefined, true);
  onTestFinished(() => peer.shutdown());
  await peer.ui({ op: "lan", enabled: true, discovery: false });
  await expect(desktopLan.lanPost(peer.state().lan.addresses[0], expired.cert, "hello", "a".repeat(64), {}))
    .rejects.toMatchObject({ code: "CERT_HAS_EXPIRED" });
});
