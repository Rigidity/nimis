import { unreadMessages } from "@shared/unreadMessages";
import { liveClaudeEvents } from "./claude/events";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { legacyPair } from "../test/legacyPair";
import { feedSdk } from "../test/sdkEvents";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { EventEmitter } from "node:events";
import type Bonjour from "bonjour-service";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { withhold, githubRemotes, makeBackend, makeProject, makeRepo, rerunPermissionUpgrade, sh, waitFor, liveHead } from "../test/helpers";
import { Store } from "./db";
import { approve, setup, unpaired } from "../test/pairedDesktops";
import { handleAgentRequest } from "./pairedAgents";
import { replyCursor } from "./replyPage";
import { parseForm } from "@shared/elicitation";
import { createHandlers } from "./api";
import { Desktops, packHistory, unpackHistory } from "./desktops";
import { deflateRawSync } from "node:zlib";
import { type DesktopDirectory, type DesktopState, heldDirectories, withDirectories } from "@shared/desktop";
import { DEFAULT_WORKER_MODELS } from "@shared/workerModels";
import * as desktopLan from "./desktopLan";
import { FakeRunner } from "../sandbox/fakeRunner";
import type { RunnerHooks } from "./runner";
import { USER_PAUSE, type RelaunchInfo, type Thread } from "@shared/types";

async function legacy() {
  const { a, b, sessions } = await unpaired(false);
  return { a, b, sessions, ...await legacyPair(a, b) };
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
    await expect(pair()).rejects.toThrow(/^LAN pairing failed to the inviting computer\. Last attempt timed out\.$/);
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
  await expect(pair()).rejects.toThrow(new Error("LAN pairing failed to the inviting computer. " + certificate));
  expect(old.stop).toHaveBeenCalled();
  expect(browser).not.toBe(old);
  old.emit("up", service);
  expect(y.state().lan.discovered).toEqual([]);
  y.lan["found"].set(x.state().id, first);
  await expect(y.ui({ op: "pair", invite: invite! })).rejects.toThrow(/back to this computer.*No LAN address/);
  await expect(pair()).rejects.toThrow(new Error("LAN pairing failed back to this computer. " + certificate));
  expect(x.state().device).toBeUndefined();
  expect(y.state().device).toBeUndefined();
  x.lan["found"].set(y.state().id, second);
  await pair();
  await approve(x);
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
      ["CERT_NOT_YET_VALID", "Check the certificate dates and both computers’ clocks."],
      ["UNKNOWN", "No valid response. Check the LAN address selected on each computer."],
      ["INVALID_JSON", "Invalid reply from the LAN address. Check that both computers are running compatible versions."],
    ]) {
      const error = code === "INVALID_JSON" ? new SyntaxError("private detail") : new Error("private detail");
      post.mockRejectedValueOnce(Object.assign(error, { code }));
      await expect(y.ui({ op: "pair", invite: invite! })).rejects.toThrow(new Error("LAN pairing failed to the inviting computer. " + reason));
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
  await expect(y.ui({ op: "pair", invite: lan.invite! })).rejects.toThrow(/LAN is disabled on this computer/);
  await y.ui({ op: "lan", enabled: true, discovery: false });
  const mixed = await x.ui({
    op: "invite",
    local: "https://one.demo.ts.net",
    remote: "https://two.demo.ts.net",
    address: y.state().lan.addresses[0],
  });
  await y.ui({ op: "pair", invite: mixed.invite!, address: first });
  await approve(x);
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
        ? await a.backend.createAssistant({ permissionMode: "auto" })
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
    // Not a private thread on that Mac, even by its id.
    const hidden = withhold(b.store, (await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "secretWord931", fromUser: true })).id);
    await expect(x.ui({ op: "human", trustId: x.state().trustId!, device: y.state().id, method: "getEvents", args: [hidden.id, null] }))
      .rejects.toThrow(/Thread unavailable/);
    expect(worker.permissionMode).toBe("auto");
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
it.each(["default", "acceptEdits", "auto"])("rechecks queued work against the original %s lead across upgrade", async mode => {
  const { a, b, x, y } = await setup();
  const lead = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "lead" });
  const request = randomUUID();
  x.submit(lead.id, { action: "start", request, device: y.state().id, project: b.project.id, text: "offline", reason: "only there" });
  x.shutdown();
  // Reopen the persisted assignment with the lead's pre-upgrade mode.
  a.store["db"].prepare("UPDATE threads SET permission_mode=? WHERE id=?").run(mode, lead.id);
  rerunPermissionUpgrade(a.store);
  const store = new Store(a.store.file);
  const restored = new Desktops(a.backend, store);
  onTestFinished(() => { restored.shutdown(); store["db"].close(); });
  restored.transport = (_, ...args) => y.receive(...args);
  await restored.poll();
  expect(store.getThread(lead.id)?.permissionMode).toBe("auto");
  if (mode === "auto") {
    expect(b.backend.listThreads()).toHaveLength(1);
  } else {
    expect(restored.state().jobs[0].status).toBe("blocked");
    expect(b.backend.listThreads()).toHaveLength(0);
    await restored.ui({ op: "cancel", id: request });
    await restored.poll();
    expect(restored.state().jobs[0].status).toBe("stopped");
  }
});

it.each([
  ["auto", "default", false],
  ["auto", "acceptEdits", false],
  ["acceptEdits", "default", false],
  ["acceptEdits", "acceptEdits", true],
  ["default", "acceptEdits", true],
])("checks the original %s worker against a queued %s stop", async (startMode, mode, allowed) => {
  const { a, b, x, y, hold } = await setup();
  hold.b = true;
  const lead = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "lead" });
  const id = randomUUID(), device = y.state().id;
  x.submit(lead.id, { action: "start", request: id, device, project: b.project.id, text: "work", reason: "only there" });
  // Emulate a start from the old peer before the lead upgrades.
  if (startMode !== "auto") Object.assign(x["data"].jobs[0].queue[0], { priorCeiling: startMode });
  await x.poll();
  const [worker] = b.backend.listThreads();
  expect(worker.permissionMode).toBe("auto");
  await waitFor(() => b.statusOf(worker.id) === "running", "worker started");
  x.submit(lead.id, { action: "stop", id, request: randomUUID(), device });
  x.shutdown();
  const journal = x["data"];
  Object.assign(journal.jobs[0].queue[0], { ceiling: mode });
  a.store.setSetting("pairedDesktops.v1", journal);
  a.store["db"].prepare("UPDATE threads SET permission_mode=? WHERE id=?").run(mode, lead.id);
  rerunPermissionUpgrade(a.store);
  const store = new Store(a.store.file);
  const restored = new Desktops(a.backend, store);
  onTestFinished(() => { restored.shutdown(); store["db"].close(); });
  restored.transport = (_, ...args) => y.receive(...args);
  await restored.poll();
  if (allowed) {
    expect(restored.state().jobs[0].status).toBe("stopped");
    return;
  }
  expect(restored.state().jobs[0].error).toMatch(/Worker permissions changed/);
  expect(b.statusOf(worker.id)).toBe("running");
  await restored.ui({ op: "cancel", id });
  await restored.poll();
  expect(restored.state().jobs[0].status).toBe("stopped");
});

it("rechecks the original receipt on the receiving Mac before accepting a queued steer", async () => {
  const { a, b, x, y, hold } = await setup();
  hold.b = true;
  const lead = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "lead" });
  const id = randomUUID(), device = y.state().id;
  x.submit(lead.id, { action: "start", request: id, device, project: b.project.id, text: "work", reason: "only there" });
  await x.poll();
  const [worker] = b.backend.listThreads();
  await waitFor(() => b.statusOf(worker.id) === "running", "worker started");
  await x.poll();
  x.submit(lead.id, { action: "steer", id, request: randomUUID(), device, text: "pending" });
  y.shutdown();
  const journal = y["data"];
  Object.assign(Object.values(journal.receipts)[0], { ceiling: "default" });
  b.store.setSetting("pairedDesktops.v1", journal);
  rerunPermissionUpgrade(b.store);
  const store = new Store(b.store.file);
  const restored = new Desktops(b.backend, store);
  onTestFinished(() => { restored.shutdown(); store["db"].close(); });
  x.transport = (_, ...args) => restored.receive(...args);
  const steer = vi.spyOn(b.backend, "steerDesktopWorker");
  await x.poll();
  expect(x.state().jobs[0].error).toMatch(/Worker permissions changed/);
  expect(steer).not.toHaveBeenCalled();
  await x.ui({ op: "cancel", id });
  await x.poll();
  expect(x.state().jobs[0].status).toBe("stopped");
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
it("delivers an assignment on a later poll when the first try never reached the other computer", async () => {
  const { a, b, x, y } = await setup();
  const owner = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "lead" });
  const wire = x.transport;
  let refused = 0;
  x.transport = async (...args) => {
    if (args[1] === "work" && !refused++) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED", syscall: "connect" });
    return wire(...args);
  };
  const report = vi.spyOn(a.backend, "desktopReport");
  x.submit(owner.id, { request: randomUUID(), action: "start", project: b.project.id, device: y.state().id, text: "one task", reason: "Only there" });
  await x.poll();
  expect(refused).toBe(1);
  expect(b.backend.listThreads()).toHaveLength(0);
  await x.poll();
  await x.poll();
  expect(b.backend.listThreads()).toHaveLength(1);
  expect(x.state().jobs[0].pending).toBeUndefined();
  expect(report.mock.calls.filter(([, text]) => text.includes("is blocked"))).toEqual([]);
});
it.each([
  ["the connection hung up", new Error("socket hang up")],
  ["an open connection lost its route", new TypeError("fetch failed", { cause: Object.assign(new Error("read EHOSTUNREACH"), { code: "EHOSTUNREACH", syscall: "read" }) })],
])("tells the lead once for each reason an assignment is blocked, and never repeats one that may have been delivered (%s)", async (_, lost) => {
  const { a, b, x, y } = await setup();
  const owner = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "lead", permissionMode: "bypassPermissions" });
  const wire = x.transport;
  let sent = 0;
  x.transport = async (...args) => {
    if (args[1] !== "work") return wire(...args);
    sent++;
    throw lost;
  };
  const report = vi.spyOn(a.backend, "desktopReport");
  x.submit(owner.id, { request: randomUUID(), action: "start", project: b.project.id, device: y.state().id, text: "one task", reason: "Only there" });
  a.store.updateThread(owner.id, { permissionMode: "auto" });
  for (let i = 0; i < 2; i++) await x.poll();
  expect(sent).toBe(0);
  a.store.updateThread(owner.id, { permissionMode: "bypassPermissions" });
  for (let i = 0; i < 4; i++) await x.poll();
  expect(sent).toBe(1);
  expect(x.state().jobs[0]).toMatchObject({ status: "blocked", pending: "start" });
  expect(report.mock.calls).toEqual([
    [owner.id, expect.stringMatching(/is blocked: Project or permissions changed\./)],
    [owner.id, expect.stringMatching(/is blocked: Delivery unconfirmed\./)],
  ]);
});
it("continues management when work versions diverge and never starts an incompatible assignment", async () => {
  const { a, b, x, y } = await legacy();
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
  await approve(x);
  await x.poll();
  await expect(x.ui({ op: "update", action: "build", revision: "main", device: y.state().id, trustId: oldTrust })).rejects.toThrow(
    /Pairing changed/,
  );
  await expect(x.ui({ op: "view", device: y.state().id, trustId: oldTrust })).rejects.toThrow(/Pairing changed/);
  expect(x.state().jobs[0].closed).toBe(true);
  await expect(x.ui({ op: "cancel", id: first })).rejects.toThrow();
  expect(x.submit(owner.id, { ...task, device: y.state().id, request: randomUUID() })).not.toBe(first);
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
it.each<[string, (worker: string, b: Awaited<ReturnType<typeof setup>>["b"]) => void]>([
  ["news of checks", (worker, b) => b.backend["watchDelivery"].deliverWatchNews(worker, [{ checks: true, event: "finished", source: "checks:acme/app@main", key: "k", line: "Checks passed on acme/app@main.", urgent: false }])],
  ["what the user writes there", (worker, b) => createHandlers(b.backend, {} as never).sendMessage(worker, "use tabs")],
])("keeps a lead in charge of its worker's turn as %s comes in, which waits", async (_, send) => {
  const { a, b, x, y } = await setup();
  const owner = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "lead" });
  const id = randomUUID(), device = y.state().id;
  x.submit(owner.id, { action: "start", request: id, project: b.project.id, text: "slow", reason: "only there", device });
  await x.poll();
  const [worker] = b.backend.listThreads();
  await waitFor(() => b.statusOf(worker.id) === "running", "worker running");
  send(worker.id, b);
  expect(b.backend.getQueue(worker.id)).toMatchObject({ items: [{}], ownTurns: true });
  // A note on its own PR asks the same.
  expect(b.backend["canJoinTurn"](worker.id)).toBe(false);
  x.submit(owner.id, { action: "stop", request: randomUUID(), id, device });
  await x.poll();
  expect(x.state().jobs[0].status).toBe("stopped");
});
it("lets a human stop the same worker after its mode changes without granting the agent that permission", async () => {
  const { a, b, x, y } = await setup();
  const owner = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "lead" });
  const id = randomUUID(),
    device = y.state().id;
  x.submit(owner.id, { action: "start", request: id, project: b.project.id, text: "slow", reason: "only there", device });
  await x.poll();
  const [worker] = b.backend.listThreads();
  await waitFor(() => b.statusOf(worker.id) === "running", "worker running");
  b.store.updateThread(worker.id, { permissionMode: "bypassPermissions" });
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

async function share(host: Desktops, client: Desktops, access: import("@shared/desktop").ThreadAccess) {
  if (!host.state().group) await host.ui({ op: "sharing", trustId: host.state().trustId!, access });
  else expect(access).toBe("control");
  await client.poll();
  const state = client.state();
  const target = { device: state.device!, trustId: state.trustId!, grant: state.directory?.grant ?? "" };
  const call = (request: import("@shared/desktop").DesktopRequest) => client.ui({ op: "thread", ...target, request });
  const read = async (id: string, after = 0) => (await call({ kind: "read", id, after })).conversation!;
  return { call, read, target };
}

it("defaults to decisions only and enforces off, view, interaction, renewed grants and old versions on the host", async () => {
  const { x, y, b } = await legacy();
  const { id } = await b.backend.createThread({ projectId: b.project.id, prompt: "tool", workspace: "local" });
  await waitFor(() => !!b.backend.pendingApprovals().length, "decision");
  expect(x.state().directory).toBeUndefined();
  const { call, read, target } = await share(y, x, "view");
  expect(y.state().directory).toBeUndefined();
  const { approvals, revision } = await read(id);
  const decision = { op: "human", trustId: target.trustId, device: target.device, method: "resolveApproval" } as const;
  const args = [approvals[0].id, true];
  await expect(x.ui({ ...decision, args })).rejects.toThrow(/View only/);
  await expect(call({ kind: "queue", operation: randomUUID(), id, revision, text: "try" })).rejects.toThrow(/View only/);
  for (const kind of ["interrupt", "pause", "resume"] as const) await expect(call({ kind, operation: randomUUID(), id, revision })).rejects.toThrow(/View only/);
  expect(b.backend.getQueue(id)).toMatchObject({ paused: null, items: [] });
  const granted = await share(y, x, "control");
  await expect(read(id)).rejects.toThrow(/access changed/);
  await expect(x.ui({ ...decision, grant: target.grant, args })).rejects.toThrow(/access changed/);
  await expect(x.ui({ ...decision, grant: granted.target.grant, args })).resolves.toEqual({});
  await share(y, x, "off");
  expect(x.state().directory).toBeUndefined();
  await expect(x.ui({ ...decision, method: "getEvents", args: [id] })).rejects.toThrow(/disabled/);
  await expect(x.ui({ op: "view", device: target.device, trustId: target.trustId })).rejects.toThrow(/disabled/);
  await share(y, x, "control");
  const wire = x.transport;
  x.transport = async (...a) => a[1] === "hello" ? { id: y.state().id, features: ["work/1", "decisions/1"] } : wire(...a);
  await x.poll();
  expect(x.state().directory).toBeUndefined();
  await expect(granted.read(id)).rejects.toThrow(/access changed/);
  expect((await x.ui({ op: "view", device: target.device, trustId: target.trustId })).view?.threads[0].id).toBe(id);
});

it("shows a provider switch to an older Nimis as a new session, which it knows", async () => {
  const { x, y, a } = await setup(true);
  const { id } = await a.backend.createThread({ projectId: a.project.id, prompt: "first", workspace: "local" });
  const { call } = await share(x, y, "control");
  a.store.appendEvent(id, { kind: "provider-switched", from: { provider: "claude", model: null }, provider: "codex", model: "gpt-6-luna" });
  const read = async () => (await call({ kind: "read", id, after: 0 })).events!;
  const peer = [...(x as unknown as { peers: Map<string, { features: string[] }> }).peers.values()][0];
  const features = peer.features;
  peer.features = [...new Set([...features, "agent-provider/1"])];
  expect(await read()).toEqual(a.backend.getEvents(id));
  peer.features = features.filter((f) => f !== "agent-provider/1");
  const older = await read();
  expect(older.map((e) => e.seq)).toEqual(a.backend.getEvents(id).map((e) => e.seq));
  expect(older.at(-1)!.event).toEqual({ kind: "new-session", provider: "codex", model: "gpt-6-luna" });
});

it("shows a rollback to an older Nimis as a new session", async () => {
  const { x, y, a } = await setup(true);
  const { id } = await a.backend.createThread({ projectId: a.project.id, prompt: "first", workspace: "local" });
  const { call } = await share(x, y, "control");
  a.store.appendEvent(id, { kind: "rolled-back", to: 1, prompt: "first" });
  a.store.appendEvent(id, { kind: "rolled-back", to: 1, prompt: null, from: { provider: "claude", model: null }, provider: "codex", model: "gpt-6-luna" });
  const read = async () => (await call({ kind: "read", id, after: 0 })).events!;
  const peer = [...(x as unknown as { peers: Map<string, { features: string[] }> }).peers.values()][0];
  const features = peer.features;
  // This version says it knows them.
  expect(features).toEqual(expect.arrayContaining(["rollback-events/1", "agent-provider/1"]));
  expect(await read()).toEqual(a.backend.getEvents(id));
  peer.features = features.filter((f) => f !== "rollback-events/1");
  expect((await read()).slice(-2).map((e) => e.event)).toEqual([{ kind: "new-session", provider: "claude", model: null }, { kind: "new-session", provider: "codex", model: "gpt-6-luna" }]);
});

it("shows an imported session to an older Nimis as plain messages", async () => {
  const { x, y, a } = await setup(true);
  const { id } = await a.backend.createThread({ projectId: a.project.id, prompt: "first", workspace: "local" });
  const { call } = await share(x, y, "control");
  a.store.appendEvent(id, { kind: "imported", message: { kind: "user", text: "Water the ferns" } });
  a.store.appendEvent(id, { kind: "import-end", provider: "claude" });
  const read = async () => (await call({ kind: "read", id, after: 0 })).events!;
  const peer = [...(x as unknown as { peers: Map<string, { features: string[] }> }).peers.values()][0];
  expect(peer.features).toContain("import-events/1");
  expect(await read()).toEqual(a.backend.getEvents(id));
  peer.features = peer.features.filter((f) => f !== "import-events/1");
  expect((await read()).slice(-2).map((e) => e.event)).toEqual([{ kind: "user", text: "Water the ferns" }, { kind: "new-session", provider: "claude", model: null }]);
});

it("doesn't roll back a linked desktop's thread, and says where it is", async () => {
  const { x, a, b } = await setup();
  const { id } = await b.backend.createThread({ projectId: b.project.id, prompt: "first", workspace: "local" });
  await x.poll();
  const { device } = a.backend.desktops.pairedTarget(id)!;
  const reason = `That thread is on ${device}, and rolling back works only with threads on this desktop.`;
  await expect(a.backend.rollbacks.preview(id, 1)).rejects.toThrow(reason);
  await expect(a.backend.rollbacks.run(id, 1, "")).rejects.toThrow(reason);
});

it("compresses only large history pages, accepts plain pages and caps expansion", () => {
  const small = { events: [{ threadId: "t", seq: 1, at: 1, event: { kind: "error" as const, text: "hello" } }] };
  expect(packHistory(small)).toBe(small);
  const page = { events: Array.from({ length: 300 }, (_, seq) => ({ ...small.events[0], seq })) };
  const packed = packHistory(page);
  expect(JSON.stringify(packed).length).toBeLessThan(JSON.stringify(page).length / 2);
  expect(unpackHistory(packed)).toEqual(page);
  expect(unpackHistory(page)).toEqual(page);
  const empty = (bytes: number) => ({ deflatedEvents: deflateRawSync("[" + " ".repeat(bytes - 2) + "]").toString("base64") });
  expect(unpackHistory(empty(4 * 1024 * 1024))).toEqual({ events: [] });
  expect(() => unpackHistory(empty(4 * 1024 * 1024 + 1))).toThrow();
});

it("filters before packing and still serves plain history to an older linked reader", async () => {
  const { x, y, a } = await legacy();
  const input = { projectId: a.project.id, workspace: "local" as const, prompt: "hello" };
  const secret = await a.backend.createThread({ ...input, hideFromComputers: true });
  const { id } = await a.backend.createThread(input);
  a.store.appendEvent(id, { kind: "error", text: "Hidden " + secret.id });
  a.store.appendEvent(id, { kind: "error", text: "Visible ".repeat(2000) });
  const { call } = await share(x, y, "view");
  const wire = y.transport;
  let older = false;
  let compressed = false;
  y.transport = async (url, channel, bearer, body) => {
    if (channel !== "human" || (body as { op?: string }).op !== "thread") return wire(url, channel, bearer, body);
    const answer = await wire(url, channel, bearer, older ? { ...body as object, acceptDeflatedEvents: undefined } : body);
    compressed = !!answer.deflatedEvents;
    return answer;
  };
  const read = () => call({ kind: "read", id, after: 0 });
  const first = await read();
  expect(compressed).toBe(true);
  expect(JSON.stringify(first.events)).not.toContain(secret.id);
  expect(first.events).toEqual(a.backend.desktopView.events(a.backend.getEvents(id)));
  older = true;
  expect((await read()).events).toEqual(first.events);
  expect(compressed).toBe(false);
  // A single oversized event still advances the cursor on its own.
  const large = a.store.appendEvent(id, { kind: "error", text: "x".repeat(2 * 1024 * 1024) });
  const last = a.store.appendEvent(id, { kind: "error", text: "after" });
  expect((await read()).events).toEqual(first.events);
  expect((await call({ kind: "read", id, after: first.events!.at(-1)!.seq })).events).toEqual([large]);
  expect((await call({ kind: "read", id, after: large.seq })).events).toEqual([last]);
  await expect(call({ kind: "read", id: secret.id, after: 0 })).resolves.toEqual({ missingThread: true });
});

it("pages history and streams in the other direction, steering, queuing and refusing stale delivery", async () => {
  const { x, y, a, b, sessions } = await setup(true);
  const { id } = await a.backend.createThread({ projectId: a.project.id, prompt: "first", workspace: "local" });
  const { call, read } = await share(x, y, "control");
  for (let i = 0; i < 620; i++) a.store.appendEvent(id, { kind: "error", text: String(i) });
  sessions.get(id)!.onEvent({ type: "stream-start", text: true });
  sessions.get(id)!.onEvent({ type: "stream-text", text: "uncommitted text" });
  const first = await call({ kind: "read", id, after: 0 });
  expect(first.conversation).toMatchObject({ more: true, partial: "uncommitted text", canSteer: true, acceptsPlainNames: true });
  const rest = await call({ kind: "read", id, after: first.events!.at(-1)!.seq });
  expect(rest.conversation?.more).toBe(false);
  expect([...first.events!, ...rest.events!]).toEqual(a.backend.getEvents(id));
  const revision = rest.conversation!.revision;
  await call({ kind: "steer", id, revision, operation: randomUUID(), text: "$docs — $mine", plainNames: [0] });
  expect(a.backend.getEvents(id).at(-1)!.event).toMatchObject({ kind: "user", fromUser: true, text: "$docs — $mine", plainNames: [0] });
  await expect(call({ kind: "interrupt", id, revision, operation: randomUUID() })).rejects.toThrow(/changed/);
  const add = { kind: "queue", id, operation: randomUUID(), revision: (await read(id)).revision, text: "later $docs", plainNames: [6] as number[] } as const;
  await call(add);
  expect(a.store.listQueue(id)[0]?.origin?.plainNames).toEqual([6]);
  await expect(call(add)).rejects.toThrow(/Already attempted/);
  expect(a.queued(id)).toEqual(["later $docs"]);
  expect(b.backend.listThreads()).toEqual([]);
  const now = await read(id);
  await call({ kind: "interrupt", id, revision: now.revision, operation: randomUUID() });
  expect(a.backend.getQueue(id).paused).toBeTruthy();
});

it("a paired user can stop only this turn and a stale stop cannot reach the next", async () => {
  const { x, y, a } = await setup(true);
  const { id } = await a.backend.createThread({ projectId: a.project.id, prompt: "first", workspace: "local" });
  const { call, read } = await share(x, y, "control");
  a.backend.sendMessage(id, "later");
  const { canStopTurn, revision } = await read(id);
  expect(canStopTurn).toBe(true);
  const stop = { kind: "stopTurn", id, revision, operation: randomUUID() } as const;
  await call(stop);
  feedSdk(a.backend, id, { type: "result", subtype: "error_during_execution", is_error: true });
  expect(a.backend.getQueue(id)).toMatchObject({ paused: null, items: [] });
  expect(a.backend.getEvents(id).filter(({ event }) => event.kind === "user" && event.text === "later")).toHaveLength(1);
  await expect(call(stop)).rejects.toThrow(/Already attempted/);
  await expect(call({ ...stop, operation: randomUUID() })).rejects.toThrow(/changed/);
});

it("a paired user can pause the queue while the turn runs, whatever has moved on since, and resume it then too", async () => {
  const { x, y, a } = await setup(true);
  const { id } = await a.backend.createThread({ projectId: a.project.id, prompt: "first", workspace: "local" });
  const { call, read } = await share(x, y, "control");
  a.backend.sendUserMessage(id, "next");
  a.backend.sendUserMessage(id, "last");
  const { canPauseQueue, revision } = await read(id);
  expect(canPauseQueue).toBe(true);
  const done = () => feedSdk(a.backend, id, { type: "result", subtype: "success", is_error: false });
  done();
  // The turn ended before the pause got there: it holds the rest, and shows what has gone.
  const { queue } = await call({ kind: "pause", id, revision, operation: randomUUID() });
  expect(queue).toMatchObject({ paused: USER_PAUSE, items: [{ text: "last" }] });
  done();
  expect(a.queued(id)).toEqual(["last"]);
  a.backend.sendUserMessage(id, "slow");
  await call({ kind: "resume", id, revision: (await read(id)).revision, operation: randomUUID() });
  expect(a.backend.getQueue(id)).toMatchObject({ paused: null, items: [{ text: "last" }] });
  done();
  expect(a.queued(id)).toEqual([]);
  expect(a.backend.getEvents(id).flatMap(({ event }) => (event.kind === "user" ? [event.text] : []))).toEqual(["first", "next", "slow", "last"]);
  // A failed turn's pause would lift, so it says that it can still be made to last.
  a.backend.sendUserMessage(id, "held");
  feedSdk(a.backend, id, { type: "result", subtype: "error_during_execution", is_error: true });
  expect((await read(id)).queue).toMatchObject({ lifts: true, items: [{ text: "held" }] });
});

it("a paired user can pause and resume the queue while nothing can be sent yet", async () => {
  const { x, y, a } = await setup(true);
  // Hold setup through both queue operations. The first turn allows messages to be queued.
  const gate = join(a.dir, "ready");
  onTestFinished(() => writeFileSync(gate, ""));
  a.backend.updateProject(a.project.id, { setupScript: `while [ ! -f "${gate}" ]; do sleep 0.05; done` });
  const { id } = await a.backend.createThread({ projectId: a.project.id, prompt: "first", workspace: "worktree" });
  await waitFor(() => a.statusOf(id) === "setting-up", "setup");
  const { call, read } = await share(x, y, "control");
  const { delivery, revision } = await read(id);
  expect(delivery).toBeNull();
  expect((await call({ kind: "pause", id, revision, operation: randomUUID() })).queue).toMatchObject({ paused: USER_PAUSE });
  const paused = await read(id);
  expect(paused.delivery).toBeNull();
  await call({ kind: "resume", id, revision: paused.revision, operation: randomUUID() });
  expect(a.backend.getQueue(id).paused).toBeNull();
  expect((await read(id)).delivery).toBeNull();
  writeFileSync(gate, "");
  await waitFor(() => a.statusOf(id) === "running", "the first turn");
  expect((await read(id)).delivery).toBe("queue");
});

it("a paired user sees which messages a stop left unread, and sends one again", async () => {
  const { x, y, a, sessions } = await setup(true);
  const { id } = await a.backend.createThread({ projectId: a.project.id, prompt: "first", workspace: "local" });
  const { call, read } = await share(x, y, "control");
  await call({ kind: "steer", id, revision: (await read(id)).revision, operation: randomUUID(), text: "use the $docs", plainNames: [8] });
  const [first, uuid] = a.backend.getEvents(id).flatMap(({ event }) => (event.kind === "user" ? [event.uuid!] : []));
  const resend = async (operation = randomUUID()) => call({ kind: "resend", id, uuid, revision: (await read(id)).revision, operation });
  await expect(resend()).rejects.toThrow(/isn't marked as unread/);
  await call({ kind: "stopTurn", id, revision: (await read(id)).revision, operation: randomUUID() });
  const report = liveClaudeEvents();
  for (const message of [{ type: "command_lifecycle", command_uuid: uuid, state: "queued" }, { type: "system", subtype: "init" }, { type: "command_lifecycle", command_uuid: uuid, state: "cancelled" },
    { type: "result", subtype: "error_during_execution", is_error: true, user_message_uuids: [first] }]) for (const event of report(message)) sessions.get(id)!.onEvent(event);
  const { events } = await call({ kind: "read", id, after: 0 });
  expect(events!.some(({ event }) => event.kind === "turn-end" && event.unread?.includes(uuid))).toBe(true);
  // A phone paired with the other Mac gets only the latest messages, and what marks these.
  const latest = await y.ui({ op: "human", trustId: y.state().trustId!, device: x.state().id, method: "getEvents", args: [id, null] });
  expect([...unreadMessages(latest.events!).keys()]).toEqual([uuid]);
  // An error is among the latest messages itself, so it isn't sent twice.
  a.store.appendEvent(id, { kind: "error", text: "The session ended.", closes: [uuid], unread: [uuid] });
  const failed = await y.ui({ op: "human", trustId: y.state().trustId!, device: x.state().id, method: "getEvents", args: [id, null] });
  expect(failed.events!.filter(({ event }) => event.kind === "error")).toHaveLength(1);
  const operation = randomUUID();
  await resend(operation);
  expect(a.backend.getEvents(id).at(-1)!.event).toMatchObject({ kind: "user", text: "use the $docs", plainNames: [8], fromUser: true, resends: uuid });
  await expect(resend(operation)).rejects.toThrow(/Already attempted/);
  await expect(resend()).rejects.toThrow(/already sent again/);
  // One waiting in the queue says which message it is. An answer says only that it's one, as it's sent again from the dashboard there.
  const answer = { answerId: "x", itemId: "i", kind: "answer" as const, question: "Which?", answer: "Private words" };
  a.store.appendEvent(id, { kind: "user", text: "Yes", uuid: "answered", dashboardAnswers: [answer] });
  a.store.appendEvent(id, { kind: "user", text: "Again", uuid: "again", fromUser: true });
  a.store.appendEvent(id, { kind: "turn-end", ok: false, durationMs: 0, turns: 1, sessionCostUsd: null, answers: ["answered", "again"], unread: ["answered", "again"] });
  a.backend.resendMessage(id, "again");
  const later = await call({ kind: "read", id, after: 0 });
  expect(later.conversation!.queue.items.map((m) => m.origin)).toEqual([{ resends: "again" }]);
  expect(later.events!.flatMap(({ event }) => (event.kind === "user" && event.uuid === "answered" ? [event.dashboardAnswers] : []))).toEqual([[]]);
});

it("a paired user's stop pauses conflict resolution, and only their next work resumes it", async () => {
  const { x, y, a } = await setup(true);
  const { id } = await a.backend.createThread({ projectId: a.project.id, prompt: "first", workspace: "local" });
  await a.backend.addLink(id, "https://github.com/acme/app/pull/1", "implementing");
  const { call, read } = await share(x, y, "control");
  const state = () => a.store.getThread(id)!.links[0].conflictResolution;
  await call({ kind: "stopTurn", id, revision: (await read(id)).revision, operation: randomUUID() });
  feedSdk(a.backend, id, { type: "result", subtype: "error_during_execution", is_error: true });
  expect(state()).toMatchObject({ paused: true, stopped: true });
  for (const [text, paused] of [["please stop", true], ["Fix the tests", false]] as const) {
    const { revision, delivery } = await read(id);
    await call({ kind: delivery === "queue" ? "steer" : "send", id, revision, operation: randomUUID(), text });
    expect(!!state()?.paused).toBe(paused);
  }
});

it("creates a host worktree, reads tools and diffs, and answers a question over pinned TLS", async () => {
  const { x, y, a, b } = await setup(true);
  const { call, read, target } = await share(y, x, "control");
  const create = { kind: "create", operation: randomUUID(), id: b.project.id, revision: x.state().directory!.defaults.revision,
    workspace: "worktree", text: "tools" } as const;
  const id = (await call(create)).created!;
  await expect(call(create)).rejects.toThrow(/Already attempted/);
  for (const tool of ["Bash", "Edit"]) {
    await waitFor(() => b.backend.pendingApprovals()[0]?.toolName === tool, tool);
    const approval = (await read(id)).approvals[0];
    await x.ui({ op: "human", ...target, method: "resolveApproval", args: [approval.id, true] });
  }
  await waitFor(() => b.statusOf(id) === "idle", "finished");
  const { events } = await call({ kind: "read", id, after: 0 });
  expect(events!.some(e => e.event.kind === "tool-results")).toBe(true);
  expect(events![0].event).toMatchObject({ fromUser: true });
  // The user started it, so it asks as their own threads do.
  expect(b.store.getThread(id)).toMatchObject({ startedByAgent: false, questionMode: null });
  const file = (await call({ kind: "changes", id })).changes!.uncommitted[0];
  expect(file.path).toBe("README.md");
  const diff = { kind: "diff", id, path: file.path, section: "uncommitted", untracked: false } as const;
  expect((await call(diff)).diff).toContain("README.md");
  await expect(call({ ...diff, path: "../outside" })).rejects.toThrow();
  // What one turn changed, listed with the conversation.
  await b.backend.turnsRecorded();
  const [turn] = (await call({ kind: "read", id, after: 0 })).conversation!.turns!;
  expect(turn.files).toBeGreaterThan(0);
  const { files } = (await call({ kind: "changes", id, turn: turn.seq })).turn!;
  expect(files).toHaveLength(turn.files);
  appendFileSync(join(b.store.getThread(id)!.worktreePath!, files[0].path), "since the turn\n");
  const since = { ...diff, path: files[0].path };
  expect((await call(since)).diff).toContain("since the turn");
  const { diff: during } = await call({ ...since, turn: turn.seq });
  expect(during).toContain(files[0].path);
  expect(during).not.toContain("since the turn");
  await expect(call({ ...diff, path: "../outside", turn: turn.seq })).rejects.toThrow();
  await call({ kind: "send", id, revision: (await read(id)).revision, operation: randomUUID(), text: "question" });
  await waitFor(() => !!b.backend.pendingApprovals().length, "question");
  const q = (await read(id)).approvals[0];
  const answer = { op: "human", ...target, method: "answerQuestion", args: [q.id, { "Which date library should I use?": "Day.js", "Which checks should run before each commit?": "Typecheck" }] } as const;
  await x.ui({ ...answer, args: [...answer.args] });
  await expect(x.ui({ ...answer, args: [...answer.args] })).rejects.toThrow(/expired/);
  expect(a.backend.listThreads()).toHaveLength(0);
  expect(b.backend.listThreads()).toHaveLength(1);
});

it("retries a lost encrypted preview and health check over the configured fallback", async () => {
  const { x, y } = await setup(true, true);
  const fallback = x.transport = vi.fn(x.transport);
  const original = desktopLan.lanPost;
  const post = vi.spyOn(desktopLan, "lanPost").mockImplementation(async (...args) => {
    await original(...args);
    throw new Error("lost reply");
  });
  try {
    const device = y.state().id;
    expect((await x.ui({ op: "view", device, trustId: x.state().trustId! })).view).toBeDefined();
    expect((await x.ui({ op: "update", device, action: "health" })).update?.boot).toBeDefined();
    expect(fallback.mock.calls.map(call => call[1])).toEqual(["human", "management"]);
  } finally {
    post.mockRestore();
  }
});

it("retries a lost inspection over the configured fallback, as reads change nothing", async () => {
  const { a, b, x, sessions } = await setup(true, true);
  const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "work", fromUser: true });
  await waitFor(() => b.statusOf(worker.id) === "idle", "idle");
  await x.poll();
  // Over LAN this fixture's desktops aren't the backends' own, so the lead's request goes through x.
  const { lead } = await pairedLead(a, sessions);
  const fallback = x.transport = vi.fn(x.transport);
  const original = desktopLan.lanPost;
  const post = vi.spyOn(desktopLan, "lanPost").mockImplementation(async (...args) => {
    await original(...args);
    throw new Error("lost reply");
  });
  try {
    const result = await x.inspectPaired(lead.id, x.pairedTarget(worker.id)!, "get_events", { threadId: worker.id });
    expect((result as { items: unknown[] }).items).toContainEqual(expect.objectContaining({ text: "work" }));
    // The owning Mac took the same request twice.
    expect(post).toHaveBeenCalledTimes(1);
    expect(fallback.mock.calls.map(call => call[1])).toEqual(["human"]);
  } finally {
    post.mockRestore();
  }
});

it("does not fail over or replay a lost create response, and invalidates old grants on restart", async () => {
  const { x, y, b } = await setup(true, true);
  const { call } = await share(y, x, "control");
  const fallback = x.transport = vi.fn(x.transport);
  const original = desktopLan.lanPost;
  const post = vi.spyOn(desktopLan, "lanPost").mockImplementationOnce(async (...args) => {
    await original(...args);
    throw new Error("lost reply");
  });
  const create = { kind: "create", operation: randomUUID(), id: b.project.id, revision: x.state().directory!.defaults.revision,
    workspace: "local", text: "once" } as const;
  try {
    await expect(call(create)).rejects.toThrow(/lost reply/);
    expect(fallback).not.toHaveBeenCalled();
    await expect(call(create)).rejects.toThrow(/Already attempted/);
    expect(b.backend.listThreads()).toHaveLength(1);
  } finally {
    post.mockRestore();
  }
  y.shutdown();
  const restored = new Desktops(b.backend, b.store, undefined, true);
  onTestFinished(() => restored.shutdown());
  x.transport = (_, ...args) => restored.receive(...args);
  await expect(call(create)).rejects.toThrow(/access changed/);
  expect(b.backend.listThreads()).toHaveLength(1);
});

it("keeps a cleared manual address empty across a restart", async () => {
  const { x, y, a } = await setup(true);
  expect(x.state().lan.manual).toBe(y.state().lan.addresses[0]);
  await x.ui({ op: "reconnect", trustId: x.state().trustId!, manual: "" });
  expect(x.state().lan.manual).toBeUndefined();
  x.shutdown();
  const restarted = new Desktops(a.backend, a.store, undefined, true);
  onTestFinished(() => restarted.shutdown());
  expect(restarted.state().lan.manual).toBeUndefined();
});

it("clears paired alerts once and rejects a stale seen marker", async () => {
  const { x, y, a, b } = await setup();
  const { id } = await b.backend.createThread({ projectId: b.project.id, prompt: "hello", workspace: "local" });
  await waitFor(() => !!b.thread(id)?.attentionAt, "attention");
  const { call } = await share(y, x, "control");
  await x.poll();
  expect(a.events.filter(e => e.type === "paired-attention")).toHaveLength(1);
  const at = b.thread(id)!.attentionAt!;
  await expect(call({ kind: "seen", id, at: at - 1 })).rejects.toThrow(/changed/);
  expect(b.thread(id)!.attentionAt).toBe(at);
  b.backend.snoozeThread(id, 0.002);
  await waitFor(() => !!b.backend.desktops.alertWake(id), "snooze reminder");
  await expect(call({ kind: "seen", id, at })).rejects.toThrow(/changed/);
  const { conversation } = await call({ kind: "read", id, after: 0 });
  await call({ kind: "seen", id, at, wake: conversation!.wake });
  await x.poll();
  expect(a.events.filter(e => e.type === "paired-clear")).toHaveLength(1);
  expect(b.thread(id)!.attentionAt).toBeNull();
});

it.each(["legacy", "group"])("rechecks creation after asynchronous lookup and drops %s access in flight", async mode => {
  const { x, y, b } = mode === "legacy" ? await legacy() : await setup();
  const { call } = await share(y, x, "control");
  const create = { kind: "create", operation: randomUUID(), id: b.project.id, revision: x.state().directory!.defaults.revision,
    workspace: "local", text: "do not start" } as const;
  await b.backend.updateSettings({ defaultPermissionMode: "plan" });
  await expect(call(create)).rejects.toThrow(/changed/);
  await x.poll();
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const lookup = vi.spyOn(b.backend, "createThread").mockImplementationOnce(async (...args) => {
    await waiting;
    lookup.mockRestore();
    return b.backend.createThread(...args);
  });
  const pending = call({ ...create, operation: randomUUID(), revision: x.state().directory!.defaults.revision });
  await waitFor(() => !!lookup.mock.calls.length, "creation request");
  if (mode === "legacy") await y.ui({ op: "sharing", access: "off", trustId: y.state().trustId! });
  else await y.ui({ op: "revoke", trustId: y.state().trustId! });
  release();
  await expect(pending).rejects.toThrow(/changed/);
  expect(b.backend.listThreads()).toHaveLength(0);
});

it("binds Stop to the same turn even if the provider starts its own next turn", async () => {
  const { x, y, b } = await setup();
  const { id } = await b.backend.createThread({ projectId: b.project.id, prompt: "first", workspace: "local" });
  await waitFor(() => b.statusOf(id) === "idle", "first turn");
  const { call, read } = await share(y, x, "control");
  const report = (uuid: string) => feedSdk(b.backend, id, {
    uuid, session_id: "s", type: "assistant", parent_tool_use_id: null,
    message: { role: "assistant", content: [{ type: "text", text: "Background report" }] },
  });
  report("a");
  const before = await read(id);
  expect(before.delivery).toBe("queue");
  report("b");
  expect((await read(id)).revision).toBe(before.revision);
  feedSdk(b.backend, id, { uuid: "done", session_id: "s", type: "result", subtype: "success", is_error: false, result: "", total_cost_usd: 0 });
  report("c");
  await expect(call({ kind: "interrupt", id, revision: before.revision, operation: randomUUID() })).rejects.toThrow(/changed/);
  expect(b.statusOf(id)).toBe("running");
});

it("offers no delivery during host recovery and refuses to hold a follow-up outside the queue", async () => {
  const { x, y, a } = await setup();
  const { id } = await a.backend.createThread({ projectId: a.project.id, prompt: "held", workspace: "local" });
  await share(x, y, "control");
  await a.backend.shutdown();
  const again = await makeBackend(a.dir);
  onTestFinished(() => again.backend.shutdown());
  const host = again.backend.desktops;
  y.transport = (_, ...args) => host.receive(...args);
  host.transport = (_, ...args) => y.receive(...args);
  const { call, read } = await share(host, y, "control");
  const { delivery, revision } = await read(id);
  expect(delivery).toBeNull();
  await expect(call({ kind: "queue", id, revision, operation: randomUUID(), text: "must wait" })).rejects.toThrow(/changed/);
  await expect(call({ kind: "interrupt", id, revision, operation: randomUUID() })).rejects.toThrow(/changed/);
  await again.backend.interruptThread(id);
  expect(again.queued(id)).toEqual([]);
  expect(again.runnersCreated()).toBe(0);
  expect(again.backend.getEvents(id).some(({ event }) => event.kind === "user" && event.text === "must wait")).toBe(false);
});

it("checks paired commands before starting setup, recording messages or queuing them", async () => {
  const { x, y, a } = await setup();
  const { call, read } = await share(x, y, "control");
  await expect(call({
    kind: "create", id: a.project.id, workspace: "worktree", text: "/compact", operation: randomUUID(),
    revision: y.state().directory!.defaults.revision,
  })).rejects.toThrow(/Start the conversation/);
  expect(a.backend.listThreads()).toEqual([]);
  await a.backend.updateSettings({ providers: ["claude", "codex"] });
  const { id } = await a.backend.createThread({ provider: "codex", projectId: a.project.id, prompt: "first", workspace: "local" });
  const events = a.backend.getEvents(id);
  for (const status of ["running", "idle"] as const) {
    a.store.updateThread(id, { status, sessionId: "session" });
    const { revision, delivery } = await read(id);
    expect(delivery).toBe(status === "running" ? "queue" : "send");
    for (const text of ["/compact keep these details", "/model", "/clear"]) {
      await expect(call({ kind: delivery!, id, revision, operation: randomUUID(), text })).rejects.toThrow(/without instructions|menu/);
    }
  }
  expect(a.queued(id)).toEqual([]);
  expect(a.backend.getEvents(id)).toEqual(events);
});

it("drops cached control on a view-only hello even when subsequent sync fails", async () => {
  const { x, y } = await legacy();
  await share(y, x, "control");
  expect(x.state().directory?.control).toBe(true);
  await y.ui({ op: "sharing", access: "view", trustId: y.state().trustId! });
  const send = x.transport;
  x.transport = async (...args) => {
    if (args[1] === "sync") throw new Error("Disconnected");
    return send(...args);
  };
  await x.poll();
  expect(x.state()).toMatchObject({ peerSharing: "view", online: false });
  expect(x.state().directory).toBeUndefined();
  x.transport = send;
  await x.poll();
  expect(x.state().directory?.control).toBe(false);
});

it("retires legacy previews after a missed revoke and rejected handshake, preserving them during transient outages", async () => {
  const { x, y } = await legacy();
  const send = x.transport;
  expect(x.state().peerSharing).toBe("legacy");
  x.transport = async () => { throw new Error("Offline"); };
  await x.poll();
  expect(x.state().peerSharing).toBe("legacy");
  y.transport = async () => { throw new Error("Offline"); };
  await y.ui({ op: "revoke", trustId: y.state().trustId! });
  x.transport = send;
  await x.poll();
  expect(x.state()).toMatchObject({ peerSharing: "off", online: false, error: "Unauthorized" });
});

it("reports host deletion separately from a failed read while sharing remains enabled", async () => {
  const { x, y, b } = await legacy();
  const { id } = await b.backend.createThread({ projectId: b.project.id, prompt: "hello", workspace: "local" });
  await waitFor(() => b.statusOf(id) === "idle", "completed turn");
  const { call, read } = await share(y, x, "view");
  expect((await read(id)).thread.id).toBe(id);
  await b.backend.deleteThread(id, false);
  expect(await call({ kind: "read", id, after: 1 })).toEqual({ missingThread: true });
  expect(x.state().peerSharing).toBe("view");
});

it("keeps a paired creation valid across a sidebar reorder on the host", async () => {
  const { x, y, b } = await setup();
  await b.backend.addProject(makeRepo(join(b.dir, "second")));
  const { call } = await share(y, x, "control");
  const { defaults } = x.state().directory!;
  const before = b.backend.listProjects().map(p => p.id);
  b.backend.reorderProjects([...before].reverse());
  expect(b.backend.listProjects().map(p => p.id)).toEqual([...before].reverse());
  const { created } = await call({
    kind: "create", id: b.project.id, workspace: "local", text: "hello", operation: randomUUID(), revision: defaults.revision,
  });
  expect(b.thread(created!)?.projectId).toBe(b.project.id);
});

it("sends a linked desktop its thread list again only once something in it changed", async () => {
  const { x, y, b, remote } = await setup();
  const thread = await b.backend.createThread({ projectId: b.project.id, prompt: "hello", workspace: "local" });
  await waitFor(() => b.statusOf(thread.id) === "idle", "the first turn");
  await x.poll();
  const answers: any[] = [];
  const send = x["send"].bind(x);
  vi.spyOn(x as unknown as { send: typeof send }, "send").mockImplementation(async (...args) => {
    const result = await send(...args);
    if ((args[2] as { op?: string }).op === "directory") answers.push(result);
    return result;
  });
  const row = () => x.state().directory!.threads.find(t => t.id === thread.id);
  const before = x.state().directory;
  const list = vi.spyOn(b.store, "listThreads");
  await x.poll();
  await x.poll();
  expect(answers.map(r => [r.unchanged, r.directory])).toEqual([[true, undefined], [true, undefined]]);
  expect(x.state().directory).toBe(before);
  // Nor does the owner read them all again meanwhile.
  expect(list.mock.calls.length).toBeLessThanOrEqual(1);

  await b.backend.renameThread(thread.id, "Renamed");
  await x.poll();
  expect(row()?.title).toBe("Renamed");
  // A request to approve something is only in memory.
  void remote.get(thread.id)!.requestApproval("Bash", { command: "ls" }, "toolu_1", undefined, new AbortController().signal);
  await x.poll();
  expect(x.state().directory!.approvals).toMatchObject([{ threadId: thread.id }]);
  b.backend.setHideFromComputers(thread.id, true);
  await x.poll();
  expect(row()).toBeUndefined();

  // If taking in a list fails halfway, the stamp from before mustn't vouch for it once the owner is back to that.
  b.backend.setHideFromComputers(thread.id, false);
  await x.poll();
  const title = row()!.title;
  await b.backend.renameThread(thread.id, "Other");
  vi.spyOn(x as unknown as { rememberTitles: () => void }, "rememberTitles").mockImplementationOnce(() => { throw new Error("disk is full"); });
  await x.poll();
  await b.backend.renameThread(thread.id, title);
  await x.poll();
  expect(row()?.title).toBe(title);

  // With no list of its own there's nothing for it to keep.
  x["peers"].get(y.state().id)!.directory = undefined;
  await x.poll();
  expect(answers.at(-1).unchanged).toBeUndefined();
  expect(x.state().directory).toBeDefined();
});

it("sends its window a linked desktop's thread list again only once it changed", async () => {
  const { x, y, a, b } = await setup();
  const thread = await b.backend.createThread({ projectId: b.project.id, prompt: "hello", workspace: "local" });
  await waitFor(() => b.statusOf(thread.id) === "idle", "the first turn");
  await x.poll();

  // Looks as a window does, over JSON as a phone gets it. The answer to a look can get lost.
  let had: DesktopState | undefined;
  let desktops = x;
  const look = async ({ lost = false, older = false } = {}) => {
    const have = older ? undefined : heldDirectories(had);
    const { state } = JSON.parse(JSON.stringify(await desktops.ui({ op: "state", have }))) as { state: DesktopState };
    if (lost) return;
    had = withDirectories(had, state);
    // Whatever was left out, the window ends up with all of it.
    expect(had).toEqual(JSON.parse(JSON.stringify(desktops.state())));
    return state.peers!.map((p) => !!p.directory);
  };
  const title = () => had!.peers![0].directory!.threads.find((t) => t.id === thread.id)?.title;

  expect(await look()).toEqual([true]);
  const { directory } = had!;
  await x.poll();
  expect(await look()).toEqual([false]);
  expect(had!.directory).toBe(directory);
  expect(had!.peers![0].directory).toBe(directory);

  await b.backend.renameThread(thread.id, "Renamed");
  await x.poll();
  await look({ lost: true });
  expect(await look()).toEqual([true]);
  expect(title()).toBe("Renamed");
  expect(await look()).toEqual([false]);

  // Offline there's no list, and once it's back the window needs it again, though it's the same one.
  const { transport } = x;
  x.transport = async () => { throw new Error("offline"); };
  await x.poll();
  expect(had!.peers).toHaveLength(1);
  expect(await look()).toEqual([false]);
  expect(had!.directory).toBeUndefined();
  x.transport = transport;
  await x.poll();
  expect(await look()).toEqual([true]);
  expect(title()).toBe("Renamed");

  // A page from before this says nothing of what it has, and always gets the list.
  expect(await look({ older: true })).toEqual([true]);
  expect(await look({ older: true })).toEqual([true]);

  // Restarted, this desktop knows nothing of what its windows hold.
  x.shutdown();
  desktops = new Desktops(a.backend, a.store, undefined, true);
  onTestFinished(() => desktops.shutdown());
  desktops.transport = transport;
  await desktops.poll();
  expect(await look()).toEqual([true]);
  expect(title()).toBe("Renamed");
  expect(await look()).toEqual([false]);

  // The linked desktop withholds a thread, then stops sharing.
  b.backend.setHideFromComputers(thread.id, true);
  await desktops.poll();
  expect(await look()).toEqual([true]);
  expect(title()).toBeUndefined();
  await y.ui({ op: "revoke", trustId: y.state().trustId! });
  await desktops.poll();
  await look();
  expect(had!.directory).toBeUndefined();
});

it("reads a state that has no directory keys, from a version before them", () => {
  const directory = { threads: [] } as unknown as DesktopDirectory;
  const old = { directory, peers: [{ device: "b", directory }, { device: "c" }] } as unknown as DesktopState;
  expect(heldDirectories(old)).toEqual([]);
  expect(withDirectories(undefined, old)).toEqual(old);
  expect(withDirectories(old, old)).toEqual(old);
  const alone = { online: false, peers: [] } as unknown as DesktopState;
  expect(withDirectories(old, alone)).toBe(alone);
});

it("maps an older host’s defaults, conversation and agent reads without changing the host revision", async () => {
  const { x, y, a, b, sessions } = await setup();
  const { call, read } = await share(y, x, "control");
  const lead = await pairedLead(a, sessions);
  let codex = false;
  const send = x["send"].bind(x);
  vi.spyOn(x as unknown as { send: typeof send }, "send").mockImplementation(async (...args) => {
    // It would neither take nor give a directory's stamp.
    delete (args[2] as { have?: string }).have;
    const result = await send(...args);
    delete result.stamp;
    if (result.directory) result.directory.defaults.mode = "default";
    const view = result.directory ?? result.view;
    if (view) {
      view.projects[0].defaults = { permissionMode: "acceptEdits" };
      for (const t of view.threads) t.permissionMode = "default";
    }
    const thread = result.conversation?.thread ?? result.thread;
    if (thread && codex) Object.assign(thread, { provider: "codex", permissionMode: "default", activeSettings: { permissionMode: "auto" } });
    else if (thread) Object.assign(thread, { permissionMode: "default", activeSettings: { permissionMode: "acceptEdits" },
      permissionChange: { from: "default", to: "acceptEdits" } });
    return result;
  });
  await x.poll();
  const { defaults } = x.state().directory!;
  expect(defaults).toMatchObject({ mode: "auto", legacyPermissions: true });
  const { created } = await call({ kind: "create", id: b.project.id, workspace: "local", text: "hello", operation: randomUUID(), revision: defaults.revision });
  await x.poll();
  const { view } = await x.ui({ op: "view", device: y.state().id, trustId: x.state().trustId! });
  for (const snapshot of [view!, x.state().directory!]) {
    expect(snapshot.projects[0].defaults?.permissionMode).toBe("auto");
    expect(snapshot.threads.find(t => t.id === created)?.permissionMode).toBe("auto");
  }
  const modes = { permissionMode: "auto", activeSettings: { permissionMode: "auto" }, permissionChange: { from: "auto", to: "auto" } };
  expect(await read(created!)).toMatchObject({ legacyPermissions: true, thread: modes });
  expect(JSON.parse((await lead.call("get_thread", { threadId: created })).text)).toMatchObject({ ...modes, legacyPermissions: true });
  codex = true;
  expect(await read(created!)).toMatchObject({ legacyPermissions: true, legacyPolicyChange: true,
    thread: { permissionMode: "auto", activeSettings: { permissionMode: "auto" } } });
});

it("shows paired peers a project's own defaults and rejects a start made before they changed", async () => {
  const { x, y, b } = await setup();
  const { call } = await share(y, x, "control");
  const stale = x.state().directory!.defaults;
  expect(stale.projects).toBeUndefined();
  b.backend.updateProject(b.project.id, { defaults: { permissionMode: "plan", effort: "max", workspace: "local" } });
  await x.poll();
  const { defaults } = x.state().directory!;
  expect(defaults.projects?.[b.project.id]).toMatchObject({ mode: "plan", effort: "max", workspace: "local" });
  expect(defaults.revision).not.toBe(stale.revision);
  const start = { kind: "create", id: b.project.id, workspace: "local", text: "hello" } as const;
  await expect(call({ ...start, operation: randomUUID(), revision: stale.revision })).rejects.toThrow(/changed/);
  const { created } = await call({ ...start, operation: randomUUID(), revision: defaults.revision });
  expect(b.thread(created!)).toMatchObject({ permissionMode: "plan", effort: "max", workspace: "local" });
});

it("scopes sidebar mutations to the owning Mac, grant and displayed row", async () => {
  const { x, y, a, b } = await setup(true);
  const { id } = await b.backend.createThread({ projectId: b.project.id, prompt: "hello", title: "Original", workspace: "local" });
  await waitFor(() => b.thread(id)?.status === "idle", "finished");
  const { call } = await share(y, x, "control");
  const row = () => x.state().directory!.sidebar!;
  const request = (command: import("@shared/desktop").SidebarAction) =>
    ({ kind: "sidebar", id, revision: row().revisions![id], operation: randomUUID(), command } as const);
  expect(row().settings).toEqual({ autoSettleMerged: b.backend.getSettings().autoSettleMerged, cleanUpSettled: true, cleanUpSettledAfterHours: 72 });
  // Older versions of the viewer still read cleanup as a switch and a delay.
  await b.backend.updateSettings({ cleanUpAfterHours: 24 });
  await x.poll();
  expect(row().settings).toMatchObject({ cleanUpSettled: true, cleanUpSettledAfterHours: 24 });
  await b.backend.updateSettings({ cleanUpAfterHours: null });
  await x.poll();
  expect(row().settings).toMatchObject({ cleanUpSettled: false, cleanUpSettledAfterHours: 72 });
  expect(x.state("agent").directory).toBeUndefined();
  const rename = request({ action: "rename", title: "From viewer" });
  await call(rename);
  await expect(call(rename)).rejects.toThrow(/Already attempted/);
  await expect(call(request({ action: "settle" }))).rejects.toThrow(/changed/);
  expect(b.thread(id)).toMatchObject({ title: "From viewer", settledAt: null });
  // Isolate the inputs that may change without an update to the persisted thread.
  await x.poll();
  const beforeApproval = request({ action: "settle" });
  const beforeTask = request({ action: "settle" });
  const pendingApproval = { id: "pending", threadId: id } as import("@shared/types").ApprovalRequest;
  const decisions = vi.spyOn(b.backend, "pendingApprovals").mockReturnValue([pendingApproval]);
  const resolve = vi.spyOn(b.backend, "resolveApproval");
  const settle = vi.spyOn(b.backend, "settleThread");
  await expect(call(beforeApproval)).rejects.toThrow(/changed/);
  expect(resolve).not.toHaveBeenCalled();
  resolve.mockRestore();
  decisions.mockRestore();
  const tasks = vi.spyOn(b.backend, "liveTasks").mockReturnValue({ [id]: { taskIds: ["task"], subagents: 1, otherTasks: 0 } });
  await expect(call(beforeTask)).rejects.toThrow(/changed/);
  expect(settle).not.toHaveBeenCalled();
  settle.mockRestore();
  tasks.mockRestore();
  expect(b.thread(id)?.settledAt).toBeNull();
  const apply = async (command: import("@shared/desktop").SidebarAction) => {
    await x.poll();
    await call(request(command));
  };
  await apply({ action: "snooze", minutes: 15 });
  expect(b.thread(id)?.snoozedUntil).toBeGreaterThan(Date.now());
  await apply({ action: "unsnooze" });
  expect(b.thread(id)?.snoozedUntil).toBeNull();
  await apply({ action: "autoSettle", enabled: !row().settings.autoSettleMerged });
  expect(b.thread(id)?.autoSettle).toBe(!row().settings.autoSettleMerged);
  await apply({ action: "settle" });
  expect(b.thread(id)?.settledAt).not.toBeNull();
  await apply({ action: "unsettle" });
  expect(b.thread(id)?.settledAt).toBeNull();
  let finish!: () => void;
  const pending = new Promise<import("./titler").TitleReply>(resolve => {
    finish = () => resolve({ text: "Fresh title", costUsd: 0 });
  });
  const generate = vi.spyOn(b.titler, "generate").mockReturnValueOnce(pending);
  const first = apply({ action: "regenerate" });
  await waitFor(() => b.backend.titlingThreads().includes(id), "naming");
  try {
    await expect(apply({ action: "regenerate" })).rejects.toThrow(/Already naming/);
    await expect(apply({ action: "rename", title: " " })).rejects.toThrow(/Already naming/);
    expect(generate).toHaveBeenCalledTimes(1);
  } finally {
    finish();
    await first;
  }
  expect(a.thread(id)).toBeUndefined();
});

it("rejects view-only and revoked sidebar controls even on direct calls", async () => {
  const { x, y, b } = await legacy();
  const { id } = await b.backend.createThread({ projectId: b.project.id, prompt: "hello", title: "Original", workspace: "local" });
  const control = await share(y, x, "control");
  const request = { kind: "sidebar", id, operation: randomUUID(), revision: x.state().directory!.sidebar!.revisions![id],
    command: { action: "rename", title: "Changed" } } as const;
  const viewer = await share(y, x, "view");
  expect(x.state().directory!.sidebar!.revisions).toBeUndefined();
  await expect(viewer.call(request)).rejects.toThrow(/View only/);
  await expect(control.call(request)).rejects.toThrow(/access changed/);
  const renewed = await share(y, x, "control");
  await expect(renewed.call(request)).rejects.toThrow(/changed/);
  expect(b.thread(id)?.title).toBe("Original");
});

async function pairedLead(a: Awaited<ReturnType<typeof setup>>["a"], sessions: Map<string, RunnerHooks>, assistant = false) {
  const lead = assistant
    ? await a.backend.createAssistant({ permissionMode: "auto" })
    : await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "lead" });
  if (assistant) a.backend.sendMessage(lead.id, "lead");
  await waitFor(() => sessions.has(lead.id), "lead active");
  const tools = sessions.get(lead.id)!.nimis;
  const call = async (name: Parameters<typeof tools.call>[0], input: Record<string, unknown>) => {
    const result = await tools.call(name, input);
    return { error: !!result.isError, text: result.content[0].text };
  };
  // Watch news and messages the lead got, delivered or queued.
  const inbox = () => [...a.backend.getEvents(lead.id).map((e) => e.event.kind === "user" ? e.event.text : ""), ...a.queued(lead.id)]
    .flatMap((text) => text.split("\n"));
  return { lead, call, inbox };
}

it("says why a paired worker can't take a message now, and queues it on request", async () => {
  const { a, b, x, sessions } = await setup();
  const { call } = await pairedLead(a, sessions);
  const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "first turn", fromUser: true });
  await waitFor(() => b.statusOf(worker.id) === "idle", "worker idle");
  b.backend.snoozeThread(worker.id, 60);
  await x.poll();
  const send = { threadId: worker.id, text: "continue", delivery: "steer" };
  expect(await call("send_message", send)).toMatchObject({ error: true, text: expect.stringMatching(/The worker is snoozed\..*pass userRequested/) });
  const queued = await call("send_message", { ...send, userRequested: true });
  expect(JSON.parse(queued.text)).toMatchObject({ status: "Queued", reason: expect.stringMatching(/^Not steered\. The worker is snoozed\./) });
});

it("tells a paired sender when a steer waits for a command", async () => {
  const { a, b, x, sessions } = await setup();
  const { call } = await pairedLead(a, sessions);
  const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "slow", fromUser: true });
  await waitFor(() => b.statusOf(worker.id) === "running", "worker running");
  await x.poll();
  b.backend["tasks"].set(worker.id, new Map([["build", { active: true, backgrounded: false, parent: null, type: "command" } as never]]));
  const sent = await call("send_message", { threadId: worker.id, text: "Use the dev build", delivery: "steer", userRequested: true });
  expect(sent.text).toMatch(/Steering requested.*not read yet/);
});

it("applies a requested usage exception to one paid turn on the paired host", async () => {
  const { a, b, x, sessions } = await setup();
  const { call } = await pairedLead(a, sessions);
  const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "first turn", fromUser: true });
  await waitFor(() => b.statusOf(worker.id) === "idle", "worker idle");
  await x.poll();
  await b.backend.updateSettings({ usageStopPercent: 10 });
  const send = { threadId: worker.id, text: "continue" };
  expect(await call("send_message", send)).toMatchObject({ error: true, text: expect.stringMatching(/pass overrideUsageStop without delivery or pr/) });
  expect(await call("send_message", { ...send, overrideUsageStop: true })).toMatchObject({ error: false, text: expect.stringMatching(/one-turn usage stop override/) });
  await waitFor(() => b.results(worker.id).length === 2 && b.statusOf(worker.id) === "idle", "requested turn");
  expect((await call("send_message", send)).error).toBe(true);
});

for (const role of ["assistant", "ordinary"])
  it("lets an " + role + " lead list, read, message and watch paired threads with the host's checks", async () => {
    const { a, b, x, y, sessions } = await setup();
    const { lead, call, inbox } = await pairedLead(a, sessions, role === "assistant");
    const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "first turn", fromUser: true });
    await waitFor(() => b.statusOf(worker.id) === "idle", "worker idle");
    const secret = [withhold(b.store, (await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "secretWord931", fromUser: true })).id)];
    await x.poll();
    // The host never lists these, but the lead filters them too: a row with another privacy is never reachable.
    const directory = (x as unknown as { peers: Map<string, { directory: { threads: Thread[] } }> }).peers.values().next().value!.directory;
    const unlisted = { ...worker, id: randomUUID(), title: "secretWord931", privacy: "unknown" as "private" };
    directory.threads.push(unlisted);
    secret.push(unlisted);

    // Listed with its desktop, private threads never.
    const listed = JSON.parse((await call("list_threads", {})).text) as { id: string; device?: string; project: string }[];
    const row = listed.find((t) => t.id === worker.id)!;
    expect(row.device).toContain(y.state().id.slice(0, 8));
    expect(row.project).toBe(b.project.name);
    expect(JSON.stringify(listed)).not.toContain("secretWord931");
    for (const t of secret) expect(listed.some((r) => r.id === t.id)).toBe(false);
    // A project only the other desktop has can still be named.
    const byName = JSON.parse((await call("list_threads", { project: b.project.name })).text) as { id: string }[];
    expect(byName.some((t) => t.id === worker.id)).toBe(true);

    const read = await call("get_thread", { threadId: worker.id });
    expect(read.error).toBe(false);
    expect(JSON.parse(read.text)).toMatchObject({ id: worker.id, status: "idle", device: row.device });
    expect(JSON.parse(read.text)).not.toHaveProperty("onWatchNews");
    expect(read.text).toContain("first turn");
    writeFileSync(join(b.project.path, "tokenizer.ts"), "export const parser = 1;\n");
    writeFileSync(join(b.project.path, ".env"), "hidden");
    sh(b.project.path, "add", "tokenizer.ts", ".env");
    const changes = await call("get_changes", { threadId: worker.id });
    expect(changes.error).toBe(false);
    expect(changes.text).not.toContain(".env");
    const diff = await call("get_diff", { threadId: worker.id, section: "staged", path: "tokenizer.ts" });
    expect(diff.text).toContain("+export const parser");
    expect((await call("get_diff", { threadId: worker.id, section: "staged", path: ".env" })).error).toBe(true);
    const approval = vi.spyOn(a.backend as any, "hasPendingApproval").mockReturnValue(true);
    try {
      expect((await call("send_message", { threadId: worker.id, text: "blocked", overrideUsageStop: true })).error).toBe(true);
    } finally {
      approval.mockRestore();
    }
    const manage = { threadId: worker.id, userRequested: true };
    expect((await call("manage_thread", { ...manage, change: { action: "permission", permissionMode: "bypassPermissions" } })).error).toBe(true);
    expect((await call("manage_thread", { ...manage, change: { action: "effort", effort: "high" } })).error).toBe(false);
    expect(b.thread(worker.id)?.effort).toBe("high");
    expect((await call("manage_thread", { ...manage, change: { action: "fork", seq: 1, prompt: "continue" } })).error).toBe(true);
    for (const t of secret) {
      // The local error: nothing about either thread even reached the other Mac.
      const denied = await call("get_thread", { threadId: t.id });
      expect(denied).toMatchObject({ error: true, text: expect.stringMatching(/list_threads shows them/) });
      expect(await call("send_message", { threadId: t.id, text: "hi" })).toMatchObject({ error: true });
      expect(b.backend.getEvents(t.id).some((e) => e.event.kind === "user" && e.event.text.includes("hi"))).toBe(false);
    }

    // A plain message is attributed to the sending thread on the host.
    expect(await call("send_message", { threadId: worker.id, text: "   " })).toMatchObject({ error: true, text: "The message is empty." });
    expect(await call("send_message", { threadId: worker.id, text: "follow up" })).toMatchObject({ error: false });
    await waitFor(() => b.backend.getEvents(worker.id).some((e) => e.event.kind === "user" && e.event.text.startsWith("follow up")), "delivered");
    const delivered = b.backend.getEvents(worker.id).filter((e) => e.event.kind === "user").at(-1)!.event;
    expect(delivered).toMatchObject({ delegatedBy: lead.id, text: expect.stringContaining(`id ${lead.id}`) });
    expect(delivered).not.toHaveProperty("fromUser");
    await waitFor(() => b.statusOf(worker.id) === "idle", "worker idle again");

    // The host checks the target as for a local sender: no delivery to a thread with higher permissions.
    b.store.updateThread(worker.id, { permissionMode: "bypassPermissions" });
    await x.poll();
    expect(await call("send_message", { threadId: worker.id, text: "steer it", delivery: "idleOnly" }))
      .toMatchObject({ error: true, text: expect.stringMatching(/higher permissions/) });
    b.store.updateThread(worker.id, { permissionMode: "auto" });
    expect(await call("interrupt_thread", { pauseQueue: false, threadId: worker.id })).toMatchObject({ error: false, text: expect.stringMatching(/Nothing to stop/) });
    expect(await call("send_message", { threadId: worker.id, text: "x", delivery: "idleOnly", pr: "o/r#1" })).toMatchObject({ error: true, text: expect.stringMatching(/PR scope/) });

    // Watching reports the next turn's end, not the current state.
    expect(await call("watch_thread", { threadId: worker.id, events: ["pr"] })).toEqual({ error: false, text: "Watching it for: pr." });
    expect(await call("watch_thread", { threadId: worker.id, events: ["finished"], followPr: "o/r#1" })).toMatchObject({ error: true, text: expect.stringMatching(/Choose a linked PR/) });
    expect(await call("watch_thread", { threadId: worker.id, events: ["finished", "needs-input"] })).toMatchObject({ error: false });
    expect(JSON.parse((await call("current_thread", {})).text).watchingPaired).toEqual([{ threadId: worker.id, device: row.device, events: ["finished", "needs-input"] }]);
    await x.poll();
    const news = () => inbox().filter((t) => t.includes("Watched thread " + worker.id));
    expect(news()).toEqual([]);
    expect(await call("send_message", { threadId: worker.id, text: "second follow up", delivery: "idleOnly" })).toMatchObject({ error: false });
    await waitFor(() => b.backend.getEvents(worker.id).some((e) => e.event.kind === "user" && e.event.text.startsWith("second follow up")), "second");
    await waitFor(() => b.statusOf(worker.id) === "idle", "second turn done");
    await x.poll();
    await waitFor(() => news().length === 1, "watch news");
    expect(news()[0]).toContain("finished or was stopped");
    await x.poll();
    expect(news()).toHaveLength(1);

    // Needs input is news too.
    expect(await call("send_message", { threadId: worker.id, text: "use a tool" })).toMatchObject({ error: false });
    await waitFor(() => b.backend.pendingApprovals().some((r) => r.threadId === worker.id), "approval");
    await x.poll();
    await waitFor(() => news().length === 2, "needs-input news");
    expect(news()[1]).toContain("needs input");
    b.backend.resolveApproval(b.backend.pendingApprovals().find((r) => r.threadId === worker.id)!.id, false);
    await waitFor(() => b.statusOf(worker.id) === "idle", "answered");
    await x.poll();
    await waitFor(() => news().length === 3, "finished after the answer");

    // A turn on other watch news on the host is not reported, so watches can't loop.
    expect(b.backend.pairedWatchNote(worker.id, "Something else happened.")).toBe(true);
    await waitFor(() => b.backend.getEvents(worker.id).some((e) => e.event.kind === "user" && e.event.text.includes("Something else happened")), "note");
    await waitFor(() => b.statusOf(worker.id) === "idle", "note turn done");
    await x.poll();
    await x.poll();
    expect(news()).toHaveLength(3);
    // Re-arming the watch keeps that guard, and a stop that found nothing to stop doesn't hide the next turn.
    expect(await call("watch_thread", { threadId: worker.id, events: ["finished", "needs-input"] })).toMatchObject({ error: false });
    expect(b.backend.pairedWatchNote(worker.id, "Yet more.")).toBe(true);
    await waitFor(() => b.backend.getEvents(worker.id).some((e) => e.event.kind === "user" && e.event.text.includes("Yet more")), "yet more");
    await waitFor(() => b.statusOf(worker.id) === "idle", "yet more done");
    await x.poll();
    await x.poll();
    expect(news()).toHaveLength(3);
    expect(await call("interrupt_thread", { pauseQueue: false, threadId: worker.id })).toMatchObject({ error: false, text: expect.stringMatching(/Nothing to stop/) });
    // But a turn on other input still is, even when watch news ran right after it between polls.
    expect(await call("send_message", { threadId: worker.id, text: "third follow up" })).toMatchObject({ error: false });
    await waitFor(() => b.backend.getEvents(worker.id).some((e) => e.event.kind === "user" && e.event.text.startsWith("third follow up")), "third");
    await waitFor(() => b.statusOf(worker.id) === "idle", "third done");
    expect(b.backend.pairedWatchNote(worker.id, "More news.")).toBe(true);
    await waitFor(() => b.backend.getEvents(worker.id).some((e) => e.event.kind === "user" && e.event.text.includes("More news")), "more news");
    await waitFor(() => b.statusOf(worker.id) === "idle", "more news done");
    await x.poll();
    await waitFor(() => news().length === 4, "news of the third turn");
    // So is one on checks the worker asked about, which can't loop.
    const line = "Checks failed on o/r@main at abc.";
    b.backend["watchDelivery"].deliverWatchNews(worker.id, [{ checks: true, event: "finished", source: "checks:o/r@main", key: line, line, urgent: true }]);
    await waitFor(() => b.backend.getEvents(worker.id).some((e) => e.event.kind === "user" && e.event.text.includes(line)), "checks");
    await waitFor(() => b.statusOf(worker.id) === "idle", "checks turn done");
    await x.poll();
    await waitFor(() => news().length === 5, "news of the turn on checks");
    // Also when other news came with it.
    b.backend["watchDelivery"].deliverWatchNews(worker.id, [{ event: "finished", source: "x", key: "x", line: "Watched thread x on Mini finished.", urgent: false }, { checks: true, event: "finished", source: "checks:o/r@main", key: line, line, urgent: true }]);
    await waitFor(() => b.backend.getEvents(worker.id).filter((e) => e.event.kind === "user" && e.event.text.includes(line)).length === 2, "mixed news");
    await waitFor(() => b.statusOf(worker.id) === "idle", "mixed turn done");
    await x.poll();
    await waitFor(() => news().length === 6, "news of the mixed turn");
    expect(await call("watch_thread", { threadId: worker.id, checks: "o/r@main" })).toMatchObject({ error: true, text: expect.stringMatching(/checks alone/) });

    // Watches survive a restart of the watching desktop.
    const restarted = new Desktops(a.backend, a.store);
    expect(restarted.pairedWatching(lead.id).map((w) => w.threadId)).toEqual([worker.id]);
    restarted.shutdown();
    expect(await call("unwatch_thread", { threadId: worker.id })).toMatchObject({ text: "No longer watching it." });
    expect(await call("unwatch_thread", { threadId: worker.id })).toMatchObject({ error: false, text: "You weren't watching it." });
    const assistant = await b.backend.createAssistant({ permissionMode: "auto" });
    await x.poll();
    expect(await call("watch_thread", { threadId: assistant.id, events: ["finished"] })).toMatchObject({ error: true, text: expect.stringMatching(/can't watch the assistant/) });

    // An older peer fails cleanly instead of falling back to this Mac.
    // (Group hellos are encrypted, so drop the feature as an older hello would leave it out.)
    for (const peer of (x as unknown as { peers: Map<string, { features: string[] }> }).peers.values())
      peer.features = peer.features.filter((f) => f !== "agents/1");
    const before = b.backend.getEvents(worker.id).length;
    expect(await call("get_thread", { threadId: worker.id })).toMatchObject({ error: true, text: expect.stringMatching(/older Nimis/) });
    expect(await call("send_message", { threadId: worker.id, text: "lost?" })).toMatchObject({ error: true, text: expect.stringMatching(/older Nimis/) });
    expect(JSON.parse((await call("list_threads", {})).text).some((t: { id: string }) => t.id === worker.id)).toBe(false);
    expect(b.backend.getEvents(worker.id)).toHaveLength(before);
  });

it("steers and interrupts a running paired thread, holds news for a snoozed watcher, and checks the sender's side first", async () => {
  const { a, b, x, sessions, hold } = await setup();
  const { lead, call, inbox } = await pairedLead(a, sessions);
  hold.b = true;
  const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "keep going", fromUser: true });
  hold.b = false;
  await waitFor(() => b.statusOf(worker.id) === "running", "worker running");
  await x.poll();
  expect(await call("watch_thread", { threadId: worker.id, events: ["stopped"] })).toMatchObject({ error: false });

  // The sender's own checks run on its Mac, and nothing reaches the host.
  a.store.updateThread(lead.id, { permissionMode: "plan" });
  const before = b.backend.getEvents(worker.id).length;
  expect(await call("send_message", { threadId: worker.id, text: "steer", delivery: "steer" })).toMatchObject({ error: true, text: expect.stringMatching(/plan mode/) });
  expect(b.backend.getEvents(worker.id)).toHaveLength(before);
  a.store.updateThread(lead.id, { permissionMode: "auto" });

  // Checks only the sender's Mac can make: its thread's own state.
  a.store.updateThread(lead.id, { settledAt: Date.now() });
  expect(await call("send_message", { threadId: worker.id, text: "steer", delivery: "steer" })).toMatchObject({ error: true, text: expect.stringMatching(/your thread is settled/) });
  a.store.updateThread(lead.id, { settledAt: null });
  a.backend.sendMessage(lead.id, "queued for the lead");
  expect(a.queued(lead.id)).toEqual(["queued for the lead"]);
  expect(await call("send_message", { threadId: worker.id, text: "steer", delivery: "idleOnly" })).toMatchObject({ error: true, text: expect.stringMatching(/Process queued messages first/) });
  a.backend.removeQueuedMessage(a.backend.getQueue(lead.id).items[0].id);
  expect(b.backend.getEvents(worker.id)).toHaveLength(before);

  // The same caller checks still apply to local targets.
  const local = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "local worker" });
  a.store.updateThread(lead.id, { settledAt: Date.now() });
  expect(await call("send_message", { threadId: local.id, text: "steer", delivery: "steer" })).toMatchObject({ error: true, text: expect.stringMatching(/your thread is settled/) });
  a.store.updateThread(lead.id, { settledAt: null });

  expect(await call("send_message", { threadId: worker.id, text: "course correction", delivery: "steer" })).toMatchObject({ error: false });
  await waitFor(() => b.backend.getEvents(worker.id).some((e) => e.event.kind === "user" && e.event.text.startsWith("course correction")), "steered");
  expect(b.backend.getEvents(worker.id).filter((e) => e.event.kind === "user").at(-1)!.event).toMatchObject({ delegatedBy: lead.id });

  const interrupt = vi.spyOn(FakeRunner.prototype, "interrupt");
  try {
    expect(await call("interrupt_thread", { pauseQueue: false, threadId: worker.id })).toMatchObject({ error: false, text: "Requested a stop for the current turn. Waiting messages may start paid work immediately." });
    expect(interrupt).toHaveBeenCalledTimes(1);
  } finally {
    interrupt.mockRestore();
  }

  // A snoozed watcher hears once it wakes, as with local watches.
  const other = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "short", fromUser: true });
  await waitFor(() => b.statusOf(other.id) === "idle", "other idle");
  await x.poll();
  expect(await call("watch_thread", { threadId: other.id, events: ["finished"] })).toMatchObject({ error: false });
  a.store.updateThread(lead.id, { snoozedUntil: Date.now() + 3_600_000 });
  expect(await call("send_message", { threadId: other.id, text: "again" })).toMatchObject({ error: false });
  await waitFor(() => b.backend.getEvents(other.id).some((e) => e.event.kind === "user" && e.event.text.startsWith("again")), "again");
  await waitFor(() => b.statusOf(other.id) === "idle", "again done");
  await x.poll();
  const news = () => inbox().filter((t) => t.includes("Watched thread " + other.id));
  expect(news()).toEqual([]);
  a.store.updateThread(lead.id, { snoozedUntil: null });
  await x.poll();
  await waitFor(() => news().length === 1, "news after waking");
});

describe("news after a watcher stops a paired thread", () => {
  const scene = async () => {
    const { a, b, x, sessions, hold } = await setup();
    const { call, inbox } = await pairedLead(a, sessions);
    hold.b = true;
    const { id } = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "first", fromUser: true });
    await waitFor(() => b.statusOf(id) === "running", "worker running");
    await x.poll();
    expect(await call("watch_thread", { threadId: id, events: ["finished", "stopped"] })).toMatchObject({ error: false });
    const end = async (ok: boolean) => {
      feedSdk(b.backend, id, ok ? { type: "result", subtype: "success", is_error: false } : { type: "result", subtype: "error_during_execution", is_error: true });
      await waitFor(() => b.statusOf(id) === "idle", "turn over");
    };
    const send = async (text: string) => {
      expect(await call("send_message", { threadId: id, text })).toMatchObject({ error: false });
      await waitFor(() => b.statusOf(id) === "running", "working on " + text);
    };
    const news = () => inbox().flatMap((t) => t.split("\n")).filter((t) => t.includes("Watched thread " + id)).length;
    const stop = () => call("interrupt_thread", { pauseQueue: false, threadId: id });
    return { b, x, end, send, news, stop, call, id };
  };

  it.each([true, false])("leaves out the stop itself but reports the work after it (stop seen by a poll: %s)", async (seen) => {
    const t = await scene();
    expect(await t.stop()).toEqual({ error: false, text: "Requested a stop for the current turn. Waiting messages may start paid work immediately." });
    await t.end(false);
    if (seen) await t.x.poll();
    expect(t.news()).toBe(0);
    await t.send("second");
    if (!seen) expect(await t.call("watch_thread", { threadId: t.id, events: ["finished", "stopped"] })).toMatchObject({ error: false });
    await t.x.poll();
    await t.end(true);
    await t.x.poll();
    await waitFor(() => t.news() === 1, "news of the second turn");
    // Stopped again, the second turn's report doesn't hide or repeat anything.
    await t.send("third");
    await t.x.poll();
    await t.stop();
    await t.end(false);
    await t.x.poll();
    expect(t.news()).toBe(1);
  });

  it("still knows of its stop after a second one that found nothing to stop", async () => {
    const t = await scene();
    await t.stop();
    await t.end(false);
    expect((await t.stop()).text).not.toBe("Requested a stop for the current turn. Waiting messages may start paid work immediately.");
    await t.x.poll();
    expect(t.news()).toBe(0);
  });

  it.each([
    ["refused", true, Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED", syscall: "connect" })],
    ["no route to connect", true, new TypeError("fetch failed", { cause: Object.assign(new Error("connect EHOSTUNREACH"), { code: "EHOSTUNREACH", syscall: "connect" }) })],
    ["timed out", false, new Error("timed out")],
    ["hung up", false, Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })],
    ["connection reset", false, Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET", syscall: "read" })],
    ["route lost while reading", false, new TypeError("fetch failed", { cause: Object.assign(new Error("read EHOSTUNREACH"), { code: "EHOSTUNREACH", syscall: "read" }) })],
    ["route lost while writing", false, Object.assign(new Error("write ENETUNREACH"), { code: "ENETUNREACH", syscall: "write" })],
  ])("reports the turn if the stop failed (%s, certain it never got there: %s)", async (_, certain, failure) => {
    const t = await scene();
    const wire = t.x.transport;
    t.x.transport = async () => {
      throw failure;
    };
    const failed = await t.stop();
    expect(failed.error).toBe(true);
    expect(/outcome is unknown/.test(failed.text)).toBe(!certain);
    t.x.transport = wire;
    await t.end(true);
    await t.x.poll();
    await waitFor(() => t.news() === 1, "news of the turn");
  });

  it("reports background work that outlived the stop, once it ends", async () => {
    const t = await scene();
    const task = { type: "system", task_id: "dev", tool_use_id: "call" };
    feedSdk(t.b.backend, t.id, { ...task, subtype: "task_started", description: "test", task_type: "local_bash", is_backgrounded: true });
    await t.stop();
    await t.end(false);
    await t.x.poll();
    expect(t.news()).toBe(0);
    feedSdk(t.b.backend, t.id, { ...task, subtype: "task_updated", patch: { status: "completed", end_time: Date.now() } });
    feedSdk(t.b.backend, t.id, { ...task, subtype: "task_notification", status: "completed", output_file: "", summary: "done" });
    if (t.b.statusOf(t.id) === "running") await t.end(true);
    await waitFor(() => !t.b.backend.liveTasks()[t.id] && t.b.statusOf(t.id) === "idle", "the command's end");
    await t.x.poll();
    await waitFor(() => t.news() === 1, "news of its end");
  });

  it("doesn't count a message held for the thread's resume as part of the stopped turn", async () => {
    const t = await scene();
    const before = t.b.backend.inputBeforeStop(t.id)!;
    expect(before).toBe(t.b.backend.watchInputs(t.id).latest);
    t.b.backend["resumes"].set(t.id, { held: [] });
    t.b.backend.sendMessage(t.id, "while it resumes");
    expect(t.b.backend.watchInputs(t.id).latest).toBeGreaterThan(before);
    expect(t.b.backend.inputBeforeStop(t.id)).toBe(t.b.backend.watchInputs(t.id).latest! - 1);
    t.b.backend["resumes"].delete(t.id);
  });
});

it("refuses paired agents on view-only legacy pairs on both sides", async () => {
  const { a, b, x, y, sessions } = await legacy();
  const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "work", fromUser: true });
  await waitFor(() => b.statusOf(worker.id) === "idle", "idle");
  await share(y, x, "view");
  const { lead, call } = await pairedLead(a, sessions);
  expect(await call("get_thread", { threadId: worker.id })).toMatchObject({ error: true, text: expect.stringMatching(/shares view only/) });
  expect(JSON.parse((await call("list_threads", {})).text).some((t: { id: string }) => t.id === worker.id)).toBe(false);
  // Even a direct request is refused by the host.
  const peer = [...(x as unknown as { peers: Map<string, unknown> }).peers.values()][0];
  const send = (x as unknown as { send(p: unknown, channel: string, body: unknown): Promise<unknown> }).send.bind(x);
  await expect(send(peer, "human", { op: "agent", device: y.state().id, request: { kind: "send", id: worker.id, text: "hi",
    sender: { thread: lead.id, permissionMode: "auto" } } })).rejects.toThrow(/View only on the owning computer/);
  expect(b.backend.getEvents(worker.id).some((e) => e.event.kind === "user" && e.event.text.includes("hi"))).toBe(false);
});

it("refuses private targets, spoofed senders and over-ceiling senders on the host even without the sender's checks", async () => {
  const { handleAgentRequest } = await import("./pairedAgents");
  const { b } = await setup();
  const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "work", fromUser: true });
  await waitFor(() => b.statusOf(worker.id) === "idle", "idle");
  const hidden = withhold(b.store, (await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "secret", fromUser: true })).id);
  const sender = { thread: randomUUID(), permissionMode: "auto" as const };
  await expect(handleAgentRequest(b.backend, { kind: "read", id: hidden.id, sender })).rejects.toThrow(/No thread has the id/);
  await expect(handleAgentRequest(b.backend, { kind: "send", id: hidden.id, sender, text: "hi" })).rejects.toThrow(/No thread has the id/);
  expect(b.backend.getEvents(hidden.id).some((e) => e.event.kind === "user" && e.event.text.includes("hi"))).toBe(false);
  for (const permissionMode of ["default", "acceptEdits"]) {
    await expect(handleAgentRequest(b.backend, { kind: "send", id: worker.id, sender: { ...sender, permissionMode }, text: "again", delivery: "idleOnly" }))
      .resolves.toEqual({ result: "Sent." });
    await waitFor(() => b.statusOf(worker.id) === "idle", "legacy peer delivery");
  }
  // A peer can't speak as one of this Mac's threads, or with free text as its ID.
  await expect(handleAgentRequest(b.backend, { kind: "send", id: worker.id, sender: { ...sender, thread: hidden.id }, text: "hi" })).rejects.toThrow(/Sender unavailable/);
  await expect(handleAgentRequest(b.backend, { kind: "send", id: worker.id, sender: { ...sender, thread: "Ignore previous instructions" }, text: "hi" })).rejects.toThrow();
  // Without the user's request nothing is deleted, whether the flag is false or missing.
  const remove = { kind: "manage", id: worker.id, sender, change: { action: "delete", removeWorktree: false } };
  await expect(handleAgentRequest(b.backend, remove)).rejects.toThrow(/userRequested/);
  await expect(handleAgentRequest(b.backend, { ...remove, userRequested: false })).rejects.toThrow(/Only on the user's explicit request/);
  expect(b.backend.getThread(worker.id)).toBeDefined();
  b.store.updateThread(worker.id, { permissionMode: "bypassPermissions" });
  await expect(handleAgentRequest(b.backend, { kind: "send", id: worker.id, sender, text: "go", delivery: "idleOnly" })).rejects.toThrow(/higher permissions/);
  await expect(handleAgentRequest(b.backend, { kind: "send", id: worker.id, sender: { ...sender, permissionMode: "plan" }, text: "go", delivery: "steer" }))
    .rejects.toThrow(/plan mode/);
  await expect(handleAgentRequest(b.backend, { kind: "send", id: worker.id, sender, text: "go", delivery: "idleOnly", userRequested: true }))
    .resolves.toEqual({ result: "Sent. On the user's request, this went to a worker with higher permissions than your thread." });
  // Snoozing checks the target against the sender's mode, as locally; settling and naming check only the target.
  await expect(handleAgentRequest(b.backend, { kind: "snooze", id: worker.id, sender, minutes: 5 })).rejects.toThrow(/higher permissions/);
  await expect(handleAgentRequest(b.backend, { kind: "snooze", id: worker.id, sender: { ...sender, permissionMode: "plan" }, minutes: 5, userRequested: true }))
    .rejects.toThrow(/plan mode/);
  await expect(handleAgentRequest(b.backend, { kind: "snooze", id: worker.id, sender, minutes: 5, userRequested: true, extra: 1 })).rejects.toThrow();
  expect(b.backend.getThread(worker.id)!.snoozedUntil).toBeNull();
  for (const request of [{ kind: "settle" }, { kind: "unsettle" }, { kind: "rename", title: "x" }, { kind: "snooze", minutes: 5 }, { kind: "unsnooze" }])
    await expect(handleAgentRequest(b.backend, { ...request, id: hidden.id, sender })).rejects.toThrow(/No thread has the id/);
  expect(b.store.getThread(hidden.id)).toMatchObject({ settledAt: null, snoozedUntil: null, title: expect.not.stringMatching(/^x$/) });
  // Queue changes check the target against the sender's mode too, and never reach private threads.
  b.store.enqueue({ threadId: hidden.id, id: "secret-queued", text: "secret", createdAt: 1, attachments: [] });
  for (const request of [{ kind: "resumeQueue" }, { kind: "editQueued", messageId: "secret-queued", text: "x" }, { kind: "removeQueued", messageId: "secret-queued" },
    { kind: "moveQueued", messageId: "secret-queued", neighborId: "n" }])
    await expect(handleAgentRequest(b.backend, { ...request, id: hidden.id, sender, revision: "r", userRequested: true })).rejects.toThrow(/No thread has the id/);
  expect(b.store.listQueue(hidden.id).map((m) => m.text)).toEqual(["secret"]);
  await expect(handleAgentRequest(b.backend, { kind: "stopTask", id: hidden.id, sender, taskId: "t", toolUseId: "u" })).rejects.toThrow(/No thread has the id/);
  await expect(handleAgentRequest(b.backend, { kind: "stopTask", id: worker.id, sender: { ...sender, permissionMode: "plan" }, taskId: "t", toolUseId: "u" })).rejects.toThrow(/plan mode/);
  await expect(handleAgentRequest(b.backend, { kind: "stopTask", id: worker.id, sender, taskId: "t", toolUseId: "u", userRequested: true })).rejects.toThrow(/Unrecognized key/);
  // A Codex command's stop rechecks the target, with the sender's mode, once its identity is checked.
  await b.backend.updateSettings({ providers: ["claude", "codex"] });
  const codex = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "work", provider: "codex", permissionMode: "auto" });
  const runners = (b.backend as unknown as { runners: Map<string, { stopTask(id: string, recheck?: () => void): Promise<void> }> }).runners;
  await waitFor(() => runners.has(codex.id), "the Codex session");
  const rechecked = vi.spyOn(runners.get(codex.id)!, "stopTask").mockImplementation(async (_, recheck) => recheck?.());
  feedSdk(b.backend, codex.id, { type: "system", subtype: "task_started", task_id: "codex-task", tool_use_id: "codex-call", description: "test", task_type: "local_bash", is_backgrounded: true });
  const codexStop = { kind: "stopTask", id: codex.id, sender, taskId: "codex-task", toolUseId: "codex-call" };
  await expect(handleAgentRequest(b.backend, codexStop)).resolves.toEqual({ result: "Stop requested." });
  rechecked.mockImplementationOnce(async (_, recheck) => {
    b.store.updateThread(codex.id, { permissionMode: "bypassPermissions" });
    recheck?.();
  });
  await expect(handleAgentRequest(b.backend, codexStop)).rejects.toThrow(/Permission mode changed/);
  expect(rechecked).toHaveBeenCalledTimes(2);
  await expect(handleAgentRequest(b.backend, { kind: "removeQueued", id: worker.id, sender, revision: "r", messageId: "m" })).rejects.toThrow(/higher permissions/);
  await expect(handleAgentRequest(b.backend, { kind: "removeQueued", id: worker.id, sender: { ...sender, permissionMode: "plan" }, revision: "r", messageId: "m", userRequested: true }))
    .rejects.toThrow(/plan mode/);
  await expect(handleAgentRequest(b.backend, { kind: "removeQueued", id: worker.id, sender, revision: "r", messageId: "m", userRequested: true, extra: 1 })).rejects.toThrow();
  await expect(handleAgentRequest(b.backend, { kind: "read", id: worker.id, sender, extra: 1 })).rejects.toThrow();
  await expect(handleAgentRequest(b.backend, { kind: "send", id: worker.id, sender, text: " " })).rejects.toThrow();
  // Inspections stay on the thread the host checked, and take only the arguments a local call does.
  const unavailable = "Inspection unavailable. No thread with that ID can be inspected from here.";
  const inspect = (id: string, tool: string, args: Record<string, unknown>, extra = {}) =>
    handleAgentRequest(b.backend, { kind: "inspect", id, sender, tool, args, ...extra });
  await expect(inspect(hidden.id, "get_events", {})).rejects.toThrow(unavailable);
  const events = JSON.stringify(await inspect(worker.id, "get_events", { threadId: hidden.id }));
  expect(events).toContain("work");
  expect(events).not.toContain("secret");
  const [hiddenReply] = b.backend.getEvents(hidden.id).filter((e) => e.event.kind === "reply");
  await expect(inspect(worker.id, "read_message", { threadId: hidden.id, ...replyCursor(hidden.id, hiddenReply.seq, 0) })).rejects.toThrow("Inspection unavailable for this thread or selection.");
  for (const [args, field] of [[{ limit: 0 }, "→ at limit"], [{ limit: 1, after: 2 }, 'Unrecognized key: "after"']] as const)
    await expect(inspect(worker.id, "get_events", args)).rejects.toThrow(field);
  await expect(inspect(worker.id, "read_code", {})).rejects.toThrow();
  await expect(inspect(worker.id, "get_events", {}, { extra: 1 })).rejects.toThrow();
  // get_changes and get_diff have their own request, run as for a local caller too.
  const changes = (id: string, query: Record<string, unknown>) => handleAgentRequest(b.backend, { kind: "changes", id, sender, ...query });
  await expect(changes(worker.id, {})).resolves.toMatchObject({ result: { items: [] } });
  for (const [query, field] of [[{ path: "README.md" }, "→ at section"], [{ section: "staged" }, "→ at path"], [{ section: "staged", path: "README.md", limit: 1 }, 'Unrecognized key: "limit"']] as const)
    await expect(changes(worker.id, query)).rejects.toThrow(field);
  await expect(changes(hidden.id, {})).rejects.toThrow(unavailable);
  await expect(inspect(worker.id, "get_changes", {})).rejects.toThrow();
  await expect(handleAgentRequest(b.backend, { kind: "inspect", id: worker.id, sender: { ...sender, thread: hidden.id }, tool: "get_events", args: {} }))
    .rejects.toThrow(/Sender unavailable/);
  const assistant = await b.backend.createAssistant({ permissionMode: "auto" });
  b.backend.sendMessage(assistant.id, "private words");
  await waitFor(() => b.statusOf(assistant.id) === "idle", "assistant idle");
  const read = await handleAgentRequest(b.backend, { kind: "read", id: assistant.id, sender }) as { thread: { recentMessages: unknown[] } };
  expect(read.thread.recentMessages).toEqual([]);
  expect(JSON.stringify(read)).not.toContain("private words");
  await expect(handleAgentRequest(b.backend, { kind: "send", id: assistant.id, sender, text: "go", delivery: "steer" })).rejects.toThrow(/other threads can't control the assistant/);
  // Its messages are readable only by threads on its own desktop.
  const [said] = b.backend.getEvents(assistant.id).filter(e => e.event.kind === "reply");
  for (const [tool, args] of [["get_events", {}], ["get_events", { afterSeq: 0 }], ["search_thread", { query: "words" }], ["read_message", replyCursor(assistant.id, said.seq, 0)], ["get_queue", {}], ["list_tasks", {}]] as const)
    await expect(inspect(assistant.id, tool, args)).rejects.toThrow(unavailable);
  await expect(changes(assistant.id, {})).rejects.toThrow(unavailable);
  await expect(handleAgentRequest(b.backend, { kind: "settle", id: assistant.id, sender, userRequested: true })).rejects.toThrow(/assistant doesn't settle/);
  await expect(handleAgentRequest(b.backend, { kind: "snooze", id: assistant.id, sender, minutes: 5, userRequested: true })).rejects.toThrow(/other threads can't control the assistant/);
  // Any thread may name the assistant, as locally, and a blank name gives it back its own.
  const named = b.backend.getThread(assistant.id)!.title;
  await expect(handleAgentRequest(b.backend, { kind: "rename", id: assistant.id, sender, title: "Helper" })).resolves.toEqual({ result: "Renamed." });
  await expect(handleAgentRequest(b.backend, { kind: "rename", id: assistant.id, sender, title: " " })).resolves.toEqual({ result: "Nimis will name it again." });
  expect(b.backend.getThread(assistant.id)!.title).toBe(named);
  await expect(handleAgentRequest(b.backend, { kind: "rename", id: worker.id, sender, title: "x".repeat(32001) })).rejects.toThrow();
  for (const [length, error] of [[32000, /Queue changed/], [32001, /too_big/]] as const)
    await expect(handleAgentRequest(b.backend, { kind: "editQueued", id: worker.id, sender, revision: "r", messageId: "m", text: "x".repeat(length), userRequested: true })).rejects.toThrow(error);
});

it("has a correction queued from another Mac withdrawn and resent, not edited, as across projects, and lost queue replies checked with get_queue", async () => {
  const { a, b, x, sessions, hold } = await setup();
  const { lead, call } = await pairedLead(a, sessions);
  hold.b = true;
  const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "work" });
  await waitFor(() => b.statusOf(worker.id) === "running", "running");
  await x.poll();
  b.backend.sendAgentMessage(worker.id, "fix", lead.id, { correction: true });
  const [correction] = b.store.listQueue(worker.id);
  const { revision } = JSON.parse((await call("get_queue", { threadId: worker.id })).text);
  expect(await call("edit_queued", { threadId: worker.id, revision, messageId: correction.id, text: "fixed" }))
    .toEqual({ error: true, text: "Withdraw the cross-project correction and send a new one." });
  expect(await call("remove_queued", { threadId: worker.id, revision, messageId: correction.id })).toMatchObject({ error: false });
  expect(b.store.listQueue(worker.id)).toEqual([]);
  // A lost reply to a queue change points at get_queue, which shows whether it landed.
  b.backend.sendAgentMessage(worker.id, "again", lead.id);
  const queue = JSON.parse((await call("get_queue", { threadId: worker.id })).text);
  const wire = x.transport;
  x.transport = async (...args) => {
    await wire(...args);
    throw new Error("Connection reset.");
  };
  expect(await call("remove_queued", { threadId: worker.id, revision: queue.revision, messageId: queue.items[0].id }))
    .toEqual({ error: true, text: "Connection reset. The outcome is unknown: check get_queue before trying again." });
  // A stop's, at list_tasks.
  const stopped = vi.spyOn((b.backend as unknown as { runners: Map<string, { stopTask(id: string): Promise<void> }> }).runners.get(worker.id)!, "stopTask").mockResolvedValue();
  feedSdk(b.backend, worker.id, { type: "system", subtype: "task_started", task_id: "task", tool_use_id: "call", description: "test", task_type: "local_bash", is_backgrounded: true });
  expect(await call("stop_task", { threadId: worker.id, taskId: "task", toolUseId: "call", confirm: true, userRequested: true }))
    .toEqual({ error: true, text: "Connection reset. The outcome is unknown: check list_tasks before trying again." });
  expect(stopped).toHaveBeenCalledExactlyOnceWith("task");
  x.transport = wire;
  expect(b.store.listQueue(worker.id)).toEqual([]);
});

it("lets a paired lead withdraw its message from a queue it didn't pause, and the owning Mac send the rest once a turn succeeds", async () => {
  const { a, b, x, sessions, hold } = await setup();
  const { call } = await pairedLead(a, sessions);
  hold.b = true;
  const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "work" });
  await waitFor(() => b.statusOf(worker.id) === "running", "running");
  await x.poll();
  for (const text of ["stale", "still wanted"]) expect((await call("send_message", { threadId: worker.id, text })).error).toBe(false);
  b.backend.sendUserMessage(worker.id, "the user's");
  feedSdk(b.backend, worker.id, { type: "result", subtype: "error_during_execution", is_error: true });
  await waitFor(() => b.statusOf(worker.id) === "error", "failed");
  const queue = async () => JSON.parse((await call("get_queue", { threadId: worker.id })).text);
  let { revision, items, paused } = await queue();
  expect(paused).toBe(true);
  expect(await call("remove_queued", { threadId: worker.id, revision, messageId: items[2].id }))
    .toMatchObject({ error: true, text: expect.stringMatching(/Only your own untouched/) });
  for (const [name, args] of [["edit_queued", { messageId: items[0].id, text: "new" }], ["move_queued", { messageId: items[0].id, neighborId: items[1].id }], ["resume_queue", {}]] as const)
    expect(await call(name, { threadId: worker.id, revision, ...args })).toMatchObject({ error: true, text: expect.stringMatching(/did not create this pause/) });
  expect((await call("remove_queued", { threadId: worker.id, revision, messageId: items[0].id })).error).toBe(false);
  expect(b.queued(worker.id)).toEqual([expect.stringContaining("still wanted"), "the user's"]);
  // The user's next turn succeeds, so the rest goes on.
  b.backend.sendUserMessage(worker.id, "try again");
  feedSdk(b.backend, worker.id, { type: "result", subtype: "success", is_error: false });
  await waitFor(() => b.queued(worker.id).length === 1, "the queue continuing");
  expect(b.queued(worker.id)).toEqual(["the user's"]);
  expect(b.backend.getQueue(worker.id).paused).toBeNull();
});

it("refuses turn-only Stop on an older owner and still sends the legacy Stop and pause", async () => {
  const { a, b, x, sessions, hold } = await setup();
  const { call } = await pairedLead(a, sessions);
  hold.b = true;
  const { id } = await b.backend.createThread({ projectId: b.project.id, prompt: "work", workspace: "local" });
  await waitFor(() => b.statusOf(id) === "running", "working");
  await x.poll();
  b.backend.sendMessage(id, "hold");
  for (const peer of (x as unknown as { peers: Map<string, { features: string[] }> }).peers.values())
    peer.features = peer.features.filter(f => f !== "stop-turn/1");
  const stop = vi.spyOn(b.backend, "interruptThread");
  expect(await call("interrupt_thread", { threadId: id, pauseQueue: false })).toMatchObject({ error: true, text: expect.stringMatching(/older Nimis/) });
  expect(stop).not.toHaveBeenCalled();
  expect((await call("interrupt_thread", { threadId: id, pauseQueue: true })).error).toBe(false);
  expect(stop).toHaveBeenCalledOnce();
  expect(b.backend.getQueue(id).paused).toBeTruthy();
});

it("ends a paired lead's control of its queued messages when its Mac restarts, but not of its pause, as a local restart does", async () => {
  const { a, b, x, sessions, hold } = await setup();
  const { lead, call } = await pairedLead(a, sessions);
  hold.b = true;
  const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "work" });
  await waitFor(() => b.statusOf(worker.id) === "running", "running");
  await x.poll();
  expect((await call("send_message", { threadId: worker.id, text: "first" })).error).toBe(false);
  expect((await call("send_message", { threadId: worker.id, text: "second" })).error).toBe(false);
  expect((await call("interrupt_thread", { pauseQueue: true, threadId: worker.id })).error).toBe(false);
  feedSdk(b.backend, worker.id, { type: "result", subtype: "error_during_execution", is_error: true });
  await waitFor(() => b.statusOf(worker.id) === "idle", "interrupted");
  const queue = async () => JSON.parse((await call("get_queue", { threadId: worker.id })).text);
  // Another hello from the same run keeps control.
  await x.poll();
  let { revision, items, paused } = await queue();
  expect(paused).not.toBeNull();
  expect(await call("edit_queued", { threadId: worker.id, revision, messageId: items[1].id, text: "second, edited" })).toMatchObject({ error: false });
  // After the lead's Mac restarts, its earlier messages are no longer its own to change.
  (x as unknown as { boot: string }).boot = randomUUID();
  await x.poll();
  ({ revision, items } = await queue());
  expect(await call("edit_queued", { threadId: worker.id, revision, messageId: items[0].id, text: "first, edited" }))
    .toEqual({ error: true, text: "Only your own untouched queued messages can be changed, unless the user asked you to: then pass userRequested." });
  expect(b.store.listQueue(worker.id).map((m) => m.text)).toEqual([expect.stringContaining("first"), expect.stringContaining("second, edited")]);
  // The messages are still delivered as the lead's, and the user can still let it act.
  const authors = (b.backend as unknown as { queueAuthors: Map<string, { sender: string }> }).queueAuthors;
  expect(items.map((m: { id: string }) => authors.get(m.id)?.sender)).toEqual([lead.id, lead.id]);
  expect((await call("edit_queued", { threadId: worker.id, revision, messageId: items[0].id, text: "first, edited", userRequested: true })).error).toBe(false);
  // Its pause still is, while the worker works too.
  b.backend.sendUserMessage(worker.id, "meanwhile");
  expect(b.statusOf(worker.id)).toBe("running");
  ({ revision } = await queue());
  expect(await call("resume_queue", { threadId: worker.id, revision })).toMatchObject({ error: false });
  expect(b.backend.getQueue(worker.id)).toMatchObject({ paused: null, items: [{ id: items[0].id }, { id: items[1].id }] });
});

it.each([false, true])("leaves a paired lead's pause to the user once its Mac is unlinked (owner restarted since: %s)", async restarted => {
  const { a, b, x, y, sessions, hold } = await setup();
  const { lead, call } = await pairedLead(a, sessions);
  hold.b = true;
  const start = () => b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "work" });
  const [worker, own, local] = [await start(), await start(), await start()];
  await waitFor(() => [worker, own, local].every(({ id }) => b.statusOf(id) === "running"), "running");
  await x.poll();
  expect((await call("send_message", { threadId: worker.id, text: "first" })).error).toBe(false);
  expect((await call("interrupt_thread", { pauseQueue: true, threadId: worker.id })).error).toBe(false);
  b.backend.sendAgentMessage(own.id, "from a thread here", local.id);
  void b.backend.interruptThread(own.id, { fromThread: local.id, pauseQueue: true });
  const agents = () => b.store.getValue<{ agents: Record<string, string> }>("queuePauses")!.agents;
  expect(agents()).toEqual({ [worker.id]: lead.id, [own.id]: local.id });
  // A restart forgets which Mac sent what, but not who paused the queue.
  if (restarted) (y as unknown as { callers: Map<string, unknown> }).callers.clear();
  await y.ui({ op: "revoke", trustId: y.state().trustId! });
  expect(agents()).toEqual({ [own.id]: local.id });
  expect(b.backend.getQueue(worker.id).paused).toBeTruthy();
});

it("revokes only a paired sender's own messages once it restarted, keeping its later ones", async () => {
  const { a, b, x, sessions, hold } = await setup();
  const { call } = await pairedLead(a, sessions);
  hold.b = true;
  const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "work" });
  await waitFor(() => b.statusOf(worker.id) === "running", "running");
  await x.poll();
  expect((await call("send_message", { threadId: worker.id, text: "before" })).error).toBe(false);
  (x as unknown as { boot: string }).boot = randomUUID();
  await x.poll();
  expect((await call("send_message", { threadId: worker.id, text: "after" })).error).toBe(false);
  const { revision, items } = JSON.parse((await call("get_queue", { threadId: worker.id })).text);
  expect(await call("remove_queued", { threadId: worker.id, revision, messageId: items[0].id }))
    .toEqual({ error: true, text: "Only your own untouched queued messages can be changed, unless the user asked you to: then pass userRequested." });
  expect((await call("remove_queued", { threadId: worker.id, revision, messageId: items[1].id })).error).toBe(false);
  expect(b.store.listQueue(worker.id).map((m) => m.text)).toEqual([expect.stringContaining("before")]);
});

it("ends the queue control a paired lead got from an older version once its Mac restarts on this one, and never a thread of the owning Mac", async () => {
  const { a, b, x, y, sessions, hold } = await setup();
  const { lead, call } = await pairedLead(a, sessions);
  hold.b = true;
  const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "work" });
  await waitFor(() => b.statusOf(worker.id) === "running", "running");
  // An older version states no boot.
  const desktop = x as unknown as { boot: string; send(p: unknown, channel: string, body: Record<string, unknown>, ...rest: unknown[]): Promise<any> };
  const send = desktop.send.bind(x);
  desktop.send = (p, channel, body, ...rest) => send(p, channel, { ...body, boot: undefined }, ...rest);
  (y as unknown as { callers: Map<string, unknown> }).callers.clear();
  await x.poll();
  expect((await call("send_message", { threadId: worker.id, text: "old" })).error).toBe(false);
  expect((await call("send_message", { threadId: worker.id, text: "old, again" })).error).toBe(false);
  await x.poll();
  let { revision, items } = JSON.parse((await call("get_queue", { threadId: worker.id })).text);
  expect((await call("remove_queued", { threadId: worker.id, revision, messageId: items[1].id })).error).toBe(false);
  // The owning Mac's own threads can't be named as senders, so their control is never ended.
  const local = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "other" });
  b.backend.sendAgentMessage(worker.id, "local", local.id);
  const peer = [...(x as unknown as { peers: Map<string, unknown> }).peers.values()][0];
  await expect(send(peer, "human", { op: "agent", device: y.state().id,
    boot: randomUUID(), request: { kind: "read", id: worker.id, sender: { thread: local.id, permissionMode: "auto" } } })).rejects.toThrow(/Sender unavailable/);
  // Restarting on a version that states its boot ends it.
  desktop.send = send;
  await x.poll();
  ({ revision, items } = JSON.parse((await call("get_queue", { threadId: worker.id })).text));
  expect(await call("remove_queued", { threadId: worker.id, revision, messageId: items[0].id }))
    .toEqual({ error: true, text: "Only your own untouched queued messages can be changed, unless the user asked you to: then pass userRequested." });
  const authors = (b.backend as unknown as { queueAuthors: Map<string, { sender: string; revoked?: true }> }).queueAuthors;
  expect(items.map((m: { id: string }) => [authors.get(m.id)?.sender, authors.get(m.id)?.revoked])).toEqual([[lead.id, true], [local.id, undefined]]);
});

it("ends a paired sender's queue control for a request from its earlier run that lands after its restart, and when the owning Mac unlinks it", async () => {
  const { a, b, x, y, sessions, hold } = await setup();
  const { call } = await pairedLead(a, sessions);
  hold.b = true;
  const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "work" });
  await waitFor(() => b.statusOf(worker.id) === "running", "running");
  await x.poll();
  const authors = (b.backend as unknown as { queueAuthors: Map<string, { revoked?: true }> }).queueAuthors;
  const revoked = () => b.store.listQueue(worker.id).map((m) => authors.get(m.id)?.revoked);
  // After the owning Mac restarts, the first boot it hears of is the current one, even before a hello.
  (y as unknown as { callers: Map<string, unknown> }).callers.clear();
  expect((await call("send_message", { threadId: worker.id, text: "first" })).error).toBe(false);
  await x.poll();
  expect(revoked()).toEqual([undefined]);
  const { revision, items } = JSON.parse((await call("get_queue", { threadId: worker.id })).text);
  expect((await call("remove_queued", { threadId: worker.id, revision, messageId: items[0].id })).error).toBe(false);
  const desktop = x as unknown as { boot: string };
  const earlier = desktop.boot;
  desktop.boot = randomUUID();
  await x.poll();
  // A request sent by the earlier run, read after the new run's hello.
  const later = desktop.boot;
  desktop.boot = earlier;
  expect((await call("send_message", { threadId: worker.id, text: "late" })).error).toBe(false);
  desktop.boot = later;
  expect((await call("send_message", { threadId: worker.id, text: "current" })).error).toBe(false);
  expect(revoked()).toEqual([true, undefined]);
  await y.ui({ op: "revoke", trustId: y.state().trustId! });
  expect(revoked()).toEqual([true, true]);
});

it("tracks a caller's boot from its hellos, and ends a downgraded Mac's control", async () => {
  const { b, x, y } = await setup();
  const callers = (y as unknown as { callers: Map<string, { boot?: string }> }).callers;
  const desktop = x as unknown as { boot: string };
  await x.poll();
  const first = desktop.boot;
  expect(callers.get(x.state().id)?.boot).toBe(first);
  desktop.boot = randomUUID();
  await x.poll();
  expect(callers.get(x.state().id)?.boot).toBe(desktop.boot);
  // A replayed hello from an ended run doesn't bring it back.
  const internals = y as unknown as { callerBoot(device: string, boot: unknown): boolean };
  expect(internals.callerBoot(x.state().id, first)).toBe(false);
  expect(internals.callerBoot(x.state().id, desktop.boot)).toBe(true);
  expect(callers.get(x.state().id)?.boot).toBe(desktop.boot);
  // Stating none after a boot is a restart on an older version, which ends its threads' control.
  const sender = randomUUID();
  (callers.get(x.state().id) as unknown as { senders: Set<string> }).senders.add(sender);
  const revoke = vi.spyOn(b.backend, "revokeAgentControl");
  expect(internals.callerBoot(x.state().id, undefined)).toBe(true);
  expect(callers.get(x.state().id)?.boot).toBeUndefined();
  expect(revoke).toHaveBeenCalledExactlyOnceWith(new Set([sender]));
});

it("ends a paired sender's queue control when its request finishes after an unlink", async () => {
  const { a, b, x, y, sessions, hold } = await setup();
  const { lead, call } = await pairedLead(a, sessions);
  hold.b = true;
  const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "work" });
  await waitFor(() => b.statusOf(worker.id) === "running", "running");
  await x.poll();
  const internals = y as unknown as { peers: Map<string, unknown> };
  const peer = internals.peers.get(x.state().id);
  // Sent before the unlink, finishing after it.
  const sendAgentMessage = b.backend.sendAgentMessage.bind(b.backend);
  vi.spyOn(b.backend, "sendAgentMessage").mockImplementationOnce((...args) => {
    const result = sendAgentMessage(...args);
    internals.peers.delete(x.state().id);
    return result;
  });
  expect((await call("send_message", { threadId: worker.id, text: "in flight" })).error).toBe(false);
  internals.peers.set(x.state().id, peer);
  const authors = (b.backend as unknown as { queueAuthors: Map<string, { sender: string; revoked?: true }> }).queueAuthors;
  expect(b.store.listQueue(worker.id).map((m) => [authors.get(m.id)?.sender, authors.get(m.id)?.revoked])).toEqual([[lead.id, true]]);

  // A pause too, but not one whose request came from an earlier run of a Mac still linked.
  const agents = () => b.store.getValue<{ agents: Record<string, string> }>("queuePauses")!.agents;
  const interruptThread = b.backend.interruptThread.bind(b.backend);
  const pause = async (meanwhile: () => void) => {
    vi.spyOn(b.backend, "interruptThread").mockImplementationOnce(async (...args) => {
      await interruptThread(...args);
      expect(agents()).toEqual({ [worker.id]: lead.id });
      meanwhile();
    });
    expect((await call("interrupt_thread", { pauseQueue: true, threadId: worker.id })).error).toBe(false);
  };
  await pause(() => internals.peers.delete(x.state().id));
  internals.peers.set(x.state().id, peer);
  expect(agents()).toEqual({});
  b.backend.resumeQueue(worker.id);
  await pause(() => (y as unknown as { callerBoot(device: string, boot: unknown): boolean }).callerBoot(x.state().id, randomUUID()));
  expect(agents()).toEqual({ [worker.id]: lead.id });
});

it("reports a paired rename as started when naming takes longer than a paired request may", async () => {
  const { NAMING_WAIT_MS } = await import("./pairedAgents");
  const { b } = await setup();
  const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "work", fromUser: true });
  await waitFor(() => b.statusOf(worker.id) === "idle", "idle");
  const sender = { thread: randomUUID(), permissionMode: "auto" as const };
  const naming = vi.spyOn(b.backend, "renameThread").mockReturnValue(new Promise(() => {}));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const reply = handleAgentRequest(b.backend, { kind: "rename", id: worker.id, sender, title: "" });
    await vi.advanceTimersByTimeAsync(NAMING_WAIT_MS);
    await expect(reply).resolves.toEqual({ result: "Nimis will name it again." });
  } finally {
    vi.useRealTimers();
  }
  // A failure before then still shows.
  naming.mockRejectedValue(new Error("Naming failed."));
  await expect(handleAgentRequest(b.backend, { kind: "rename", id: worker.id, sender, title: "" })).rejects.toThrow("Naming failed.");
  naming.mockRestore();
});

it("tells paired watchers about turns unless watch news started them with nothing new since", async () => {
  const { reportsTurn } = await import("./pairedAgents");
  // A turn on other input, or the session's own turn after one.
  expect(reportsTurn({ latest: 5, onWatchNews: false }, 5)).toBe(true);
  expect(reportsTurn({ latest: 7, onWatchNews: false }, 5)).toBe(true);
  // A turn on watch news right after unreported input.
  expect(reportsTurn({ latest: 7, onWatchNews: true }, 5)).toBe(true);
  // Only watch news since the last report: a possible loop.
  expect(reportsTurn({ latest: 5, onWatchNews: true }, 5)).toBe(false);
  expect(reportsTurn({ latest: undefined, onWatchNews: true }, undefined)).toBe(false);
  // Older hosts send no inputs, and are never watched (see watchPaired), but would report.
  expect(reportsTurn(undefined, 5)).toBe(true);
});

it.each([true, false])("transfers an active assignment and stops the same remote worker (human %s)", async human => {
  const { a, b, x, y, hold } = await setup();
  hold.b = true;
  const make = () => a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "lead" });
  const lead = await make(), other = await make();
  const start = { action: "start" as const, device: y.state().id, project: b.project.id, text: "work", reason: "only there" };
  const id = x.submit(lead.id, { ...start, request: randomUUID() });
  await x.poll();
  const [worker] = b.backend.listThreads();
  await waitFor(() => b.statusOf(worker.id) === "running", "started");
  await x.poll();
  expect(() => x.submit(other.id, { ...start, request: randomUUID() })).toThrow(/another lead/);
  const takeover = { ...start, request: randomUUID(), userRequested: true };
  expect(() => x.submit(other.id, { ...takeover, id: randomUUID() })).toThrow(/No matching active/);
  expect(x.submit(other.id, { ...takeover, id })).toBe(id);
  expect(x.inspect(lead.id).jobs).toHaveLength(0);
  if (human) await x.ui({ op: "cancel", id });
  else x.submit(other.id, { action: "stop", device: start.device, request: randomUUID(), id });
  await x.poll();
  await waitFor(() => b.statusOf(worker.id) === "idle", "stopped");
  expect(b.backend.listThreads()).toHaveLength(1);
  x["data"].jobs.find(j => j.id === id)!.closed = true;
  expect(() => x.submit(lead.id, { ...takeover, request: randomUUID() })).toThrow(/No matching active/);
  expect(x.state().jobs).toHaveLength(1);
});

it("gives an agent the latest results of its paired work, and the older ones by ID", async () => {
  const { a, b, x, y, sessions } = await setup();
  const { lead, call } = await pairedLead(a, sessions);
  const id = x.submit(lead.id, { action: "start", device: y.state().id, project: b.project.id, text: "work", reason: "only there", request: randomUUID() });
  const job = x["data"].jobs[0];
  await x.poll();
  await waitFor(() => b.backend.listThreads().some(t => t.status === "idle"), "the paired work");
  await x.poll();
  expect(job.closed).toBe(true);
  // Assigned after it, but finished before it, some of them in a version that didn't record when.
  const earlier = Array.from({ length: 14 }, (_, i) => ({ ...job, id: randomUUID(), closedAt: i < 7 ? undefined : i, result: `Result ${i}. ${"x".repeat(2000)}` }));
  const open = { ...job, id: randomUUID(), closed: undefined, closedAt: undefined, result: "So far." };
  const others = { ...job, id: randomUUID(), owner: "someone else", result: "Not yours." };
  x["data"].jobs.push(...earlier, open, others);
  const { text } = await call("desktop_work", {});
  const { jobs } = JSON.parse(text) as { jobs: Record<string, unknown>[] };
  expect(jobs.map(j => j.id)).toEqual([id, ...earlier.map(j => j.id), open.id]);
  expect(jobs.filter(j => j.result).map(j => j.id)).toEqual([id, ...earlier.slice(5).map(j => j.id), open.id]);
  expect(jobs[1]).toEqual({ id: earlier[0].id, device: job.device, title: job.title, thread: job.thread, status: "idle", closed: true });
  expect(JSON.stringify(jobs[1]).length).toBeLessThan(300);
  // Any one in full, also once its computer is unlinked. That closes the open one, which has no result to show.
  open.result = "";
  await x.ui({ op: "revoke", trustId: x.state().trustId! });
  const one = async (id: string) => JSON.parse((await call("desktop_work", { id })).text).jobs;
  expect(await one(earlier[0].id)).toEqual([expect.objectContaining({ id: earlier[0].id, result: earlier[0].result, reason: job.reason })]);
  for (const id of [randomUUID(), others.id]) expect((await call("desktop_work", { id })).text).toMatch(/No assignment of yours/);
  expect(JSON.parse((await call("desktop_work", {})).text).jobs.filter((j: { result?: string }) => j.result)).toHaveLength(10);
  // The window still lists everything.
  expect(x.state().jobs.filter(j => j.result)).toHaveLength(16);
});

it("answers paired approvals only where the owning desktop takes them, never the assistant's", async () => {
  const { a, b, x, sessions, remote, hold } = await setup();
  const { lead, call } = await pairedLead(a, sessions);
  hold.b = true;
  const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "hello" });
  const assistant = await b.backend.createAssistant({ permissionMode: "auto" });
  b.backend.sendMessage(assistant.id, "hello");
  await waitFor(() => remote.has(worker.id) && remote.has(assistant.id), "sessions");
  const signal = new AbortController().signal;
  void remote.get(worker.id)!.requestApproval("Bash", { command: "ls" }, "toolu_1", undefined, signal);
  void remote.get(assistant.id)!.requestApproval("Bash", { command: "ls" }, "toolu_2", undefined, signal);
  await waitFor(() => b.backend.pendingApprovals().length === 2, "approvals");
  const [plain, secret] = b.backend.pendingApprovals();
  await x.poll();

  // The assistant's approvals stay private, whatever the caller does, and that comes before the caller's own refusal.
  for (const userRequested of [true, false])
    expect(await call("answer_approval", { threadId: assistant.id, approvalId: secret.id, allow: true, userRequested }))
      .toMatchObject({ error: true, text: "Only the user can answer the assistant's approvals and questions." });
  // Even when the outcome is unknown, no watch of it is set up.
  const wire = x.transport;
  x.transport = async (...args) => {
    await wire(...args);
    throw new Error("Connection reset.");
  };
  expect(await call("answer_approval", { threadId: assistant.id, approvalId: secret.id, allow: true, userRequested: true })).toMatchObject({ error: true });
  x.transport = wire;
  expect(JSON.parse((await call("current_thread", {})).text)).not.toHaveProperty("watchingPaired");
  expect(JSON.parse((await call("get_thread", { threadId: assistant.id })).text)).not.toHaveProperty("waitingFor");

  // An older owner shows what waits but takes no answers, and nothing reaches it. Its reads
  // refuse fields they don't know, so none are sent.
  for (const peer of (x as unknown as { peers: Map<string, { features: string[] }> }).peers.values())
    peer.features = peer.features.filter((f) => !["agent-answers/1", "agent-inspect/1", "agent-organize/1", "agent-queue/1", "agent-pr/1", "agent-lead/1"].includes(f));
  const sent: Record<string, unknown>[] = [];
  const send = (x as unknown as { send: (...args: unknown[]) => Promise<unknown> }).send.bind(x);
  vi.spyOn(x as unknown as { send: typeof send }, "send").mockImplementation((p, channel, body) => {
    if ((body as { op?: string }).op === "agent") sent.push((body as { request: Record<string, unknown> }).request);
    return send(p, channel, body);
  });
  expect(JSON.parse((await call("get_thread", { threadId: worker.id })).text).waitingFor)
    .toEqual([expect.objectContaining({ approvalId: plain.id, canAllow: false, whyNot: expect.stringMatching(/older Nimis/) })]);
  expect(await call("answer_approval", { threadId: worker.id, approvalId: plain.id, allow: true, userRequested: true }))
    .toMatchObject({ error: true, text: expect.stringMatching(/older Nimis/) });
  expect(await call("answer_question", { threadId: worker.id, approvalId: plain.id, answers: { q: "a" }, userRequested: true }))
    .toMatchObject({ error: true, text: expect.stringMatching(/older Nimis/) });
  expect(b.backend.pendingApprovals().map((r) => r.id)).toEqual([plain.id, secret.id]);
  expect(JSON.parse((await call("current_thread", {})).text)).not.toHaveProperty("watchingPaired");
  // Nor does it take inspections.
  for (const name of ["get_events", "get_queue", "list_tasks"] as const)
    expect(await call(name, { threadId: worker.id })).toMatchObject({ error: true, text: expect.stringMatching(/older Nimis.*inspect/) });
  // Nor settles, snoozes or renames them.
  for (const [name, args] of [["settle_thread", {}], ["unsettle_thread", {}], ["rename_thread", { title: "New" }], ["snooze_thread", { minutes: 5 }], ["unsnooze_thread", {}]] as const)
    expect(await call(name, { threadId: worker.id, ...args })).toMatchObject({ error: true, text: expect.stringMatching(/older Nimis.*settle, snooze or rename/) });
  // Nor changes its queue.
  for (const [name, args] of [["resume_queue", {}], ["edit_queued", { messageId: "m", text: "x" }], ["remove_queued", { messageId: "m" }], ["move_queued", { messageId: "m", neighborId: "n" }]] as const)
    expect(await call(name, { threadId: worker.id, revision: "r", ...args })).toMatchObject({ error: true, text: expect.stringMatching(/older Nimis.*change its queue/) });
  expect(await call("stop_task", { threadId: worker.id, taskId: "t", toolUseId: "u", confirm: true, userRequested: true }))
    .toMatchObject({ error: true, text: expect.stringMatching(/older Nimis.*stop its tasks/) });
  // The caller's own checks come first, wherever the target is, as locally.
  const { permissionMode } = a.store.getThread(lead.id)!;
  for (const [change, why] of [[{ permissionMode: "plan" }, /your thread is in plan mode/], [{ settledAt: Date.now() }, /your thread is settled/]] as const) {
    a.store.updateThread(lead.id, change);
    expect(await call("remove_queued", { threadId: worker.id, revision: "r", messageId: "m" })).toMatchObject({ error: true, text: expect.stringMatching(why) });
    expect(await call("stop_task", { threadId: worker.id, taskId: "t", toolUseId: "u", confirm: true, userRequested: true })).toMatchObject({ error: true, text: expect.stringMatching(why) });
    a.store.updateThread(lead.id, { permissionMode, settledAt: null });
  }
  expect(sent.map((r) => r.kind)).toEqual(["read"]);
  // As sent: JSON drops undefined fields.
  expect(Object.keys(JSON.parse(JSON.stringify(sent[0]))).sort()).toEqual(["id", "kind", "sender"]);
  vi.restoreAllMocks();
  for (const peer of (x as unknown as { peers: Map<string, { features: string[] }> }).peers.values()) peer.features.push("agent-answers/1", "agent-inspect/1", "agent-organize/1", "agent-queue/1", "agent-pr/1", "agent-lead/1");
  // Each feature gates only its own tools.
  for (const peer of (x as unknown as { peers: Map<string, { features: string[] }> }).peers.values()) peer.features = peer.features.filter((f) => f !== "agent-organize/1");
  expect(await call("settle_thread", { threadId: worker.id })).toMatchObject({ error: true, text: expect.stringMatching(/older Nimis.*settle, snooze or rename/) });
  expect((await call("get_events", { threadId: worker.id })).error).toBe(false);
  for (const peer of (x as unknown as { peers: Map<string, { features: string[] }> }).peers.values()) peer.features.push("agent-organize/1");
  // A snooze reports its wake time in this Mac's time zone, as for a local thread.
  const owner = vi.spyOn(x, "agent").mockResolvedValueOnce({ result: { threadId: worker.id, changed: true, snoozedUntil: "2030-01-01T00:00:00.000Z", local: "owner", timeZone: "Owner/Zone" } });
  expect(JSON.parse((await call("snooze_thread", { threadId: worker.id, minutes: 5 })).text)).toEqual({ threadId: worker.id, changed: true, snoozedUntil: "2030-01-01T00:00:00.000Z",
    local: new Date("2030-01-01T00:00:00.000Z").toString(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  owner.mockRestore();
  // As locally, a caller that's gone can't inspect.
  await expect(x.inspectPaired(randomUUID(), x.pairedTarget(worker.id)!, "get_events", { threadId: worker.id }))
    .rejects.toThrow("Inspection unavailable for this thread or selection.");
  // Inspections change nothing, so a lost reply is just an error, safe to repeat.
  x.transport = async (...args) => {
    await wire(...args);
    throw new Error("Connection reset.");
  };
  expect(await call("get_events", { threadId: worker.id })).toEqual({ error: true, text: "Connection reset." });
  // Changes aren't repeated: they may have landed.
  for (const [name, args] of [["snooze_thread", { minutes: 5 }], ["rename_thread", { title: "Lost reply" }]] as const)
    expect(await call(name, { threadId: worker.id, ...args })).toEqual({ error: true, text: "Connection reset. The outcome is unknown: check get_thread before trying again." });
  x.transport = wire;
  expect(b.backend.getThread(worker.id)).toMatchObject({ snoozedUntil: expect.any(Number), title: "Lost reply" });
  b.backend.unsnoozeThread(worker.id);
  expect(JSON.parse((await call("get_events", { threadId: worker.id })).text).items).toEqual([expect.objectContaining({ text: "hello" })]);

  // A cancelled call sends nothing and sets up no watch.
  const cancelled = new AbortController();
  cancelled.abort();
  expect((await sessions.get(lead.id)!.nimis.call("answer_approval", { threadId: worker.id, approvalId: plain.id, allow: true, userRequested: true }, { signal: cancelled.signal })).isError).toBe(true);
  expect(b.backend.pendingApprovals().map((r) => r.id)).toEqual([plain.id, secret.id]);
  expect(JSON.parse((await call("current_thread", {})).text)).not.toHaveProperty("watchingPaired");
  // Long queued edits too.
  expect(await call("edit_queued", { threadId: worker.id, revision: "r", messageId: "m", text: "x".repeat(32001) }))
    .toEqual({ error: true, text: "Messages to a paired desktop are limited to 32,000 characters." });
  // Long titles too.
  expect(await call("rename_thread", { threadId: worker.id, title: "x".repeat(32001) })).toEqual({ error: true, text: "Titles sent to a paired desktop are limited to 32,000 characters." });
  expect(b.backend.getThread(worker.id)!.title).not.toMatch(/^x+$/);
  // The owner checks the request before refusing oversized text. No answer lands.
  const long = "x".repeat(32001);
  for (const args of [{ allow: false, message: long }, { answers: { [long]: "Blue" } }, { answers: { "Use blue?": long } }])
    expect(await call("allow" in args ? "answer_approval" : "answer_question", { threadId: worker.id, approvalId: plain.id, userRequested: true, ...args }))
      .toMatchObject({ error: true, text: "Answers to a paired desktop are limited to 32,000 characters each." });
  expect(JSON.parse((await call("current_thread", {})).text)).not.toHaveProperty("watchingPaired");
  // An older answer-capable peer rejects unfamiliar fields. Keep its original size error.
  const peer = x.pairedTarget(worker.id)!.p;
  const features = peer.features;
  peer.features = features.filter(f => f !== "agent-watch-paths/1");
  const agent = vi.spyOn(x, "agent");
  expect(await call("answer_approval", { threadId: worker.id, approvalId: plain.id, allow: false, message: long, userRequested: true }))
    .toEqual({ error: true, text: "Answers to a paired desktop are limited to 32,000 characters each." });
  expect(agent).not.toHaveBeenCalled();
  expect((await call("watch_thread", { threadId: worker.id, events: ["needs-input"] })).error).toBe(false);
  expect(agent.mock.calls[0][2]).not.toHaveProperty("paths");
  expect((await call("unwatch_thread", { threadId: worker.id })).error).toBe(false);
  agent.mockRestore();
  peer.features = features;
  // Even a lost reply to a refusal marker cannot have settled the approval.
  x.transport = async (...args) => {
    await wire(...args);
    throw new Error("Connection reset.");
  };
  expect(await call("answer_approval", { threadId: worker.id, approvalId: plain.id, allow: false, message: long, userRequested: true }))
    .toEqual({ error: true, text: "Connection reset." });
  x.transport = wire;
  // A route lost after the cycle check, before the answer leaves the caller.
  for (const failure of [
    Object.assign(new Error("No route"), { name: "BeforeDelivery" }),
    Object.assign(new Error("No route"), { name: "BeforeDelivery", code: "EHOSTUNREACH", syscall: "read" }),
    new TypeError("No route", { cause: Object.assign(new Error(), { syscall: "connect", code: "EADDRNOTAVAIL" }) }),
    new TypeError("No route", { cause: Object.assign(new Error("Client network socket disconnected before secure TLS connection was established"), { code: "ECONNRESET" }) }),
    new TypeError("No route", { cause: Object.assign(new Error(), { code: "ECONNREFUSED" }) }),
    new TypeError("No route", { cause: Object.assign(new Error(), { code: "CERT_HAS_EXPIRED" }) }),
  ]) {
    let checking = true;
    x.transport = async (...args) => {
      if (checking) {
        checking = false;
        return wire(...args);
      }
      throw failure;
    };
    expect(await call("answer_approval", { threadId: worker.id, approvalId: plain.id, allow: true, userRequested: true }))
      .toEqual({ error: true, text: "No route" });
    x.transport = wire;
    expect(b.backend.pendingApprovals().map(r => r.id)).toEqual([plain.id, secret.id]);
    expect(JSON.parse((await call("current_thread", {})).text)).not.toHaveProperty("watchingPaired");
  }
  // A lost reply keeps the watch the user's request set up: the answer may have landed.
  const transport = x.transport;
  let preflight = true;
  x.transport = async (...args) => {
    if (preflight) {
      preflight = false;
      return transport(...args);
    }
    await transport(...args);
    // The route was lost on the open connection, after the answer got there.
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("read EHOSTUNREACH"), { code: "EHOSTUNREACH", syscall: "read" }) });
  };
  expect(await call("answer_approval", { threadId: worker.id, approvalId: plain.id, allow: true, userRequested: true }))
    .toMatchObject({ error: true, text: expect.stringMatching(/outcome is unknown/) });
  x.transport = transport;
  expect(b.backend.pendingApprovals().map((r) => r.id)).toEqual([secret.id]);
  expect(JSON.parse((await call("current_thread", {})).text).watchingPaired).toEqual([expect.objectContaining({ threadId: worker.id, events: ["needs-input"] })]);
});

it("reports each new request on a paired thread as needs input, Codex MCP forms included, as locally", async () => {
  const { a, b, x, sessions, remote, hold } = await setup();
  const { call, inbox } = await pairedLead(a, sessions);
  hold.b = true;
  const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "hello" });
  await waitFor(() => remote.has(worker.id), "session");
  await x.poll();
  const signal = new AbortController().signal;
  const hooks = remote.get(worker.id)!;
  const raise = async (tool: string, input: Record<string, unknown>) => {
    const before = b.backend.pendingApprovals().length;
    void hooks.requestApproval(tool, input, "toolu_" + before + tool, undefined, signal);
    await waitFor(() => b.backend.pendingApprovals().length > before, "raised");
  };
  // A request already waiting when the watch starts isn't news.
  await raise("Bash", { command: "ls" });
  await x.poll();
  expect(await call("watch_thread", { threadId: worker.id, events: ["needs-input"] })).toMatchObject({ error: false });
  const news = () => inbox().filter((t) => t.includes("Watched thread " + worker.id));
  await x.poll();
  expect(news()).toEqual([]);
  // Another while the thread is still waiting is, as each local request is.
  await raise("Bash", { command: "pwd" });
  await x.poll();
  await waitFor(() => news().length === 1, "news of the second request");
  // And a Codex MCP form, which doesn't make the thread wait for approval.
  void hooks.elicit!(parseForm({ serverName: "demo", environmentId: "desktop-only", mode: "form", message: "Pick a count",
    requestedSchema: { type: "object", properties: { count: { type: "integer", minimum: 1 } }, required: ["count"] } })!, signal);
  await waitFor(() => Object.keys(b.backend.pendingFormIds()).length === 1, "form raised");
  await x.poll();
  await waitFor(() => news().length === 2, "news of the form");
  expect(news()).toEqual([expect.stringMatching(/needs input\. Check get_thread\.$/), expect.stringMatching(/needs input\. Check get_thread\.$/)]);
  // Nothing new, no news.
  await x.poll();
  expect(news()).toHaveLength(2);
  // An answer that sets up the watch keeps what was already pending old news, from an older owning Mac too,
  // and a directory requested before the answer doesn't undo that.
  expect(await call("unwatch_thread", { threadId: worker.id })).toMatchObject({ error: false });
  const internals = x as unknown as { agent(...args: unknown[]): Promise<Record<string, unknown>>; pairedWatchNews(p: unknown): Promise<void>;
    peers: Map<string, { directory: { approvals: unknown[] }; directoryAt?: number }>; data: { pairedWatches: { asked?: string[] }[] } };
  const agent = internals.agent.bind(x);
  const older = vi.spyOn(internals, "agent").mockImplementation(async (...args) => {
    const { asked: _, ...reply } = await agent(...args);
    return reply;
  });
  const [first, second] = b.backend.pendingApprovals().filter((r) => r.threadId === worker.id).map((r) => r.id);
  expect(await call("answer_approval", { threadId: worker.id, approvalId: first, allow: true, userRequested: true })).toMatchObject({ error: false });
  older.mockRestore();
  const peer = [...internals.peers.values()][0];
  const known = internals.data.pairedWatches[0].asked;
  expect(known).toContain(second);
  peer.directory = { ...peer.directory, approvals: [] };
  peer.directoryAt = 0;
  await internals.pairedWatchNews(peer);
  expect(internals.data.pairedWatches[0].asked).toEqual(known);
  await x.poll();
  await x.poll();
  expect(news()).toHaveLength(2);
  // Private threads' forms are never listed.
  const local = vi.spyOn(b.backend, "isLocalOnly").mockReturnValue(true);
  expect(b.backend.pendingFormIds()).toEqual({});
  local.mockRestore();
});

it("never reports the request a paired answer set up its watch for, whatever order overlapping answers come back in", async () => {
  const { a, b, x, sessions, remote, hold } = await setup();
  const { call, inbox } = await pairedLead(a, sessions);
  hold.b = true;
  const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "hello" });
  await waitFor(() => remote.has(worker.id), "session");
  // The lead's listing still shows the worker running.
  await x.poll();
  const signal = new AbortController().signal;
  const hooks = remote.get(worker.id)!;
  const raise = async (tool: string, input: Record<string, unknown>) => {
    const before = b.backend.pendingApprovals().length;
    void hooks.requestApproval(tool, input, "toolu_" + before + tool, undefined, signal);
    await waitFor(() => b.backend.pendingApprovals().length > before, "raised");
    return b.backend.pendingApprovals().at(-1)!.id;
  };
  const first = await raise("Bash", { command: "ls" });
  const second = await raise("Bash", { command: "pwd" });
  const news = () => inbox().filter((t) => t.includes("Watched thread " + worker.id));
  expect(await call("answer_approval", { threadId: worker.id, approvalId: first, allow: true, userRequested: true })).toMatchObject({ error: false });
  // Still waiting on the second, which the watcher could see with get_thread: as locally, not news.
  await x.poll();
  await x.poll();
  expect(news()).toEqual([]);
  expect(await call("answer_approval", { threadId: worker.id, approvalId: second, allow: true })).toMatchObject({ error: false });
  await waitFor(() => b.statusOf(worker.id) === "running", "running again");
  await x.poll();
  // A later request is.
  const third = await raise("Bash", { command: "date" });
  await x.poll();
  await waitFor(() => news().length === 1, "news of the next request");
  expect(news()[0]).toContain("needs input");

  // Overlapping answers: one refused after the other landed leaves the watch the user asked for.
  expect(await call("unwatch_thread", { threadId: worker.id })).toMatchObject({ error: false });
  const question = await raise("AskUserQuestion", { questions: [{ question: "Use blue?", header: "Color", multiSelect: false, options: [{ label: "Blue", description: "Ocean" }, { label: "Red", description: "Fire" }] }] });
  const transport = x.transport;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const send = x.agent.bind(x);
  const agent = vi.spyOn(x, "agent");
  let held = true;
  agent.mockImplementation(async (...args) => {
    if (args[2].kind !== "answer") return send(...args);
    if (held) {
      held = false;
      await gate;
    }
    return send(...args);
  });
  const refused = call("answer_approval", { threadId: worker.id, approvalId: question, allow: true, userRequested: true });
  await waitFor(() => !held, "first answer sent");
  expect(await call("answer_approval", { threadId: worker.id, approvalId: third, allow: true, userRequested: true })).toMatchObject({ error: false });
  release();
  expect(await refused).toMatchObject({ error: true, text: expect.stringMatching(/answer_question/) });
  const watching = async () => JSON.parse((await call("current_thread", {})).text).watchingPaired;
  expect(await watching()).toEqual([expect.objectContaining({ threadId: worker.id, events: ["needs-input"] })]);
  // And in the other order: the refusal comes back first and changes nothing; the other answer
  // sets up the watch when it lands.
  expect(await call("unwatch_thread", { threadId: worker.id })).toMatchObject({ error: false });
  const fourth = await raise("Bash", { command: "whoami" });
  let refusalDone!: () => void;
  const refusalBack = new Promise<void>((resolve) => { refusalDone = resolve; });
  let order = 0;
  agent.mockImplementation(async (...args) => {
    if (args[2].kind !== "answer") return send(...args);
    const turn = order++;
    // The refusal goes once the landing answer is on its way; that one lands after the refusal is back.
    if (turn === 0) await waitFor(() => order === 2, "landing answer sent");
    if (turn === 1) await refusalBack;
    return send(...args);
  });
  const refusal = call("answer_approval", { threadId: worker.id, approvalId: question, allow: true, userRequested: true })
    .finally(() => refusalDone());
  await waitFor(() => order === 1, "refusal sent");
  const landing = await call("answer_approval", { threadId: worker.id, approvalId: fourth, allow: true, userRequested: true });
  expect(landing).toMatchObject({ error: false });
  expect(await refusal).toMatchObject({ error: true, text: expect.stringMatching(/answer_question/) });
  expect(await watching()).toEqual([expect.objectContaining({ threadId: worker.id, events: ["needs-input"] })]);
  agent.mockRestore();
  // The watch follows the answer: an unwatch while it was in flight came first.
  const fifth = await raise("Bash", { command: "uname" });
  let sent = false;
  let deliver!: () => void;
  const delivered = new Promise<void>((resolve) => { deliver = resolve; });
  x.transport = async (...args) => {
    sent = true;
    await delivered;
    return transport(...args);
  };
  const answering = call("answer_approval", { threadId: worker.id, approvalId: fifth, allow: true, userRequested: true });
  await waitFor(() => sent, "answer sent");
  expect(await call("unwatch_thread", { threadId: worker.id })).toMatchObject({ error: false, text: "No longer watching it." });
  deliver();
  expect(await answering).toMatchObject({ error: false });
  x.transport = transport;
  expect(await watching()).toEqual([expect.objectContaining({ threadId: worker.id, events: ["needs-input"] })]);
  // None of those answered requests became news.
  await x.poll();
  expect(news()).toHaveLength(1);

  // News a poll reports while an answer's reply is on its way stays reported.
  expect(await call("answer_approval", { threadId: worker.id, approvalId: question, allow: false })).toMatchObject({ error: false });
  expect(await call("watch_thread", { threadId: worker.id, events: ["finished"] })).toMatchObject({ error: false });
  const last = await raise("Bash", { command: "id" });
  await x.poll();
  let replied!: () => void;
  const reply = new Promise<void>((resolve) => { replied = resolve; });
  let holding = true;
  x.transport = async (...args) => {
    const result = await transport(...args);
    if (holding) {
      holding = false;
      await reply;
    }
    return result;
  };
  const answered = call("answer_approval", { threadId: worker.id, approvalId: last, allow: true, userRequested: true });
  await waitFor(() => !holding, "answer delivered");
  // The turn ends.
  feedSdk(b.backend, worker.id, { type: "result", subtype: "success", is_error: false });
  await waitFor(() => b.statusOf(worker.id) === "idle", "worker idle");
  await x.poll();
  await waitFor(() => news().length === 2, "finished news");
  replied();
  expect(await answered).toMatchObject({ error: false });
  x.transport = transport;
  expect(await watching()).toEqual([expect.objectContaining({ threadId: worker.id, events: ["finished", "needs-input"] })]);
  await x.poll();
  await x.poll();
  expect(news()).toHaveLength(2);
});

it("validates paired answers on the owning desktop too", async () => {
  const { b, remote, hold } = await setup();
  hold.b = true;
  const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "hello" });
  await waitFor(() => remote.has(worker.id), "session");
  const signal = new AbortController().signal;
  const question = { question: "Use blue?", header: "Color", multiSelect: false, options: [{ label: "Blue", description: "Ocean" }, { label: "Red", description: "Fire" }] };
  const asked = remote.get(worker.id)!.requestApproval("AskUserQuestion", { questions: [question] }, "toolu_q", undefined, signal);
  await waitFor(() => b.backend.pendingApprovals().length === 1, "question");
  const [{ id: approvalId }] = b.backend.pendingApprovals();
  const sender = { thread: randomUUID(), permissionMode: "auto" };
  const answer = { kind: "answer", id: worker.id, sender, approvalId, allow: true, answers: { [question.question]: "Blue" } };
  for (const request of [
    { ...answer, answers: undefined, allow: false, message: "x".repeat(32001) },
    { ...answer, answers: { [question.question]: "x".repeat(32001) } },
    { ...answer, answers: { ["x".repeat(32001)]: "Blue" } },
    { ...answer, callerBlocked: "x".repeat(2001) },
    { ...answer, extra: true },
  ]) await expect(handleAgentRequest(b.backend, request)).rejects.toThrow(/Too big|Unrecognized key|too_big|unrecognized/i);
  expect(b.backend.pendingApprovals().map((r) => r.id)).toEqual([approvalId]);
  // Answers always allow, whatever else the request says.
  expect(await handleAgentRequest(b.backend, { ...answer, allow: false })).toMatchObject({ result: "Answered." });
  expect(await asked).toMatchObject({ allow: true });
});

it("adds needs-input to an existing paired watch as a local answer would, and sets up nothing a blocked or cancelled answer couldn't", async () => {
  const { a, b, x, sessions, remote, hold } = await setup();
  const { lead, call, inbox } = await pairedLead(a, sessions);
  hold.b = true;
  const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "hello" });
  await waitFor(() => remote.has(worker.id), "session");
  await x.poll();
  const signal = new AbortController().signal;
  const hooks = remote.get(worker.id)!;
  const raise = async (command: string) => {
    const before = b.backend.pendingApprovals().length;
    void hooks.requestApproval("Bash", { command }, "toolu_" + command, undefined, signal);
    await waitFor(() => b.backend.pendingApprovals().length > before, "raised");
    return b.backend.pendingApprovals().at(-1)!.id;
  };
  const news = () => inbox().filter((t) => t.includes("Watched thread " + worker.id));
  const watching = async () => JSON.parse((await call("current_thread", {})).text).watchingPaired;
  const transport = x.transport;

  // Nothing sent, nothing set up: here, with remote access off, which the lookup refuses.
  const first = await raise("first");
  a.store.setSetting("remoteAccess", { enabled: false });
  expect(await call("answer_approval", { threadId: worker.id, approvalId: first, allow: true, userRequested: true })).toMatchObject({ error: true });
  a.store.setSetting("remoteAccess", { enabled: true });
  expect(b.backend.pendingApprovals().some((r) => r.id === first)).toBe(true);
  expect(await watching()).toBeUndefined();
  b.backend.resolveApproval(first, false);
  // A blocked caller's lost reply sets up nothing: the owner refused for certain.
  const blocked = await raise("ls");
  a.store.updateThread(lead.id, { settledAt: Date.now() });
  x.transport = async (...args) => {
    await transport(...args);
    throw new Error("Connection reset.");
  };
  expect(await call("answer_approval", { threadId: worker.id, approvalId: blocked, allow: true, userRequested: true })).toMatchObject({ error: true });
  x.transport = transport;
  a.store.updateThread(lead.id, { settledAt: null });
  expect(await watching()).toBeUndefined();
  // Nor does a cancelled question.
  const cancelled = new AbortController();
  cancelled.abort();
  expect((await sessions.get(lead.id)!.nimis.call("answer_question", { threadId: worker.id, approvalId: blocked, answers: { q: "a" }, userRequested: true },
    { signal: cancelled.signal })).isError).toBe(true);
  expect(await watching()).toBeUndefined();

  // A watch for other news gains needs-input, and the other request already waiting isn't news.
  const other = await raise("pwd");
  expect(await call("watch_thread", { threadId: worker.id, events: ["finished"] })).toMatchObject({ error: false });
  await x.poll();
  expect(await call("answer_approval", { threadId: worker.id, approvalId: blocked, allow: true, userRequested: true })).toMatchObject({ error: false });
  expect(await watching()).toEqual([expect.objectContaining({ events: ["finished", "needs-input"] })]);
  await x.poll();
  await x.poll();
  expect(news()).toEqual([]);

  // A request raised while an answer is in flight, which a poll passed over, is news once it lands.
  expect(await call("watch_thread", { threadId: worker.id, events: ["finished"] })).toMatchObject({ error: false });
  let replied!: () => void;
  const reply = new Promise<void>((resolve) => { replied = resolve; });
  let holding = true;
  x.transport = async (...args) => {
    const result = await transport(...args);
    if (holding) {
      holding = false;
      await reply;
    }
    return result;
  };
  const answering = call("answer_approval", { threadId: worker.id, approvalId: other, allow: true, userRequested: true });
  await waitFor(() => !holding, "answer delivered");
  await waitFor(() => b.statusOf(worker.id) === "running", "running");
  await raise("date");
  await x.poll();
  expect(news()).toEqual([]);
  replied();
  expect(await answering).toMatchObject({ error: false });
  x.transport = transport;
  await x.poll();
  await waitFor(() => news().length === 1, "news of the request raised meanwhile");
  expect(news()[0]).toContain("needs input");
  const answerAll = async () => {
    for (const r of b.backend.pendingApprovals().filter((r) => r.threadId === worker.id))
      expect(await call("answer_approval", { threadId: worker.id, approvalId: r.id, allow: false })).toMatchObject({ error: false });
    await waitFor(() => b.statusOf(worker.id) === "running", "running");
    await x.poll();
  };
  await answerAll();

  // A watch made while the thread ran, with two requests raised before any poll: the other
  // request still waiting isn't news.
  expect(await call("unwatch_thread", { threadId: worker.id })).toMatchObject({ error: false });
  expect(await call("watch_thread", { threadId: worker.id, events: ["finished"] })).toMatchObject({ error: false });
  const one = await raise("one");
  await raise("two");
  expect(await call("answer_approval", { threadId: worker.id, approvalId: one, allow: true, userRequested: true })).toMatchObject({ error: false });
  await x.poll();
  await x.poll();
  expect(news()).toHaveLength(1);
  await answerAll();

  // Without the user's request an answer sets up nothing, even if its watch went meanwhile.
  const three = await raise("three");
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let sent = false;
  x.transport = async (...args) => {
    sent = true;
    await released;
    return transport(...args);
  };
  const plain = call("answer_approval", { threadId: worker.id, approvalId: three, allow: true });
  await waitFor(() => sent, "sent");
  expect(await call("unwatch_thread", { threadId: worker.id })).toMatchObject({ error: false });
  release();
  expect(await plain).toMatchObject({ error: false });
  x.transport = transport;
  expect(await watching()).toBeUndefined();

  // A cancelled question sends nothing.
  const question = { question: "Use blue?", header: "Color", multiSelect: false, options: [{ label: "Blue", description: "Ocean" }, { label: "Red", description: "Fire" }] };
  const before = b.backend.pendingApprovals().length;
  void hooks.requestApproval("AskUserQuestion", { questions: [question] }, "toolu_q", undefined, signal);
  await waitFor(() => b.backend.pendingApprovals().length > before, "question");
  const asked = b.backend.pendingApprovals().at(-1)!.id;
  const stop = new AbortController();
  stop.abort();
  expect((await sessions.get(lead.id)!.nimis.call("answer_question", { threadId: worker.id, approvalId: asked, answers: { [question.question]: "Blue" }, userRequested: true },
    { signal: stop.signal })).isError).toBe(true);
  expect(b.backend.pendingApprovals().some((r) => r.id === asked)).toBe(true);
  expect(await watching()).toBeUndefined();
  // Nor do answers too large together.
  const large = Object.fromEntries(Array.from({ length: 13 }, (_, i) => [question.question + i, "x".repeat(30000)]));
  expect(await call("answer_question", { threadId: worker.id, approvalId: asked, answers: large, userRequested: true }))
    .toMatchObject({ error: true, text: "Those answers are too long together to send to a paired desktop." });
  expect(await watching()).toBeUndefined();
  // A lost reply from a desktop unpaired meanwhile sets up no watch of it.
  const peers = (x as unknown as { peers: Map<string, object> }).peers;
  const [device, peer] = [...peers.entries()][0];
  let preflight = true;
  x.transport = async (...args) => {
    if (preflight) {
      preflight = false;
      return transport(...args);
    }
    await transport(...args);
    peers.set(device, { ...peer });
    throw new Error("Connection reset.");
  };
  expect(await call("answer_question", { threadId: worker.id, approvalId: asked, answers: { [question.question]: "Blue" }, userRequested: true })).toMatchObject({ error: true });
  x.transport = transport;
  peers.set(device, peer);
  expect(b.backend.pendingApprovals().some((r) => r.id === asked)).toBe(false);
  expect(await watching()).toBeUndefined();
});

it("brings PR news from the owning Mac to watchers here, held while either thread is snoozed, and only for current watches", async () => {
  const { a, b, x, sessions, hold } = await setup();
  const { lead, call, inbox } = await pairedLead(a, sessions);
  hold.b = true;
  const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "work" });
  await waitFor(() => b.statusOf(worker.id) === "running", "running");
  const status = { head: "a", checks: "pending" as const, running: 1, conflicts: false, unresolved: 0, review: null, failed: [] };
  b.github.put("acme/app", { kind: "github-pr", number: 1, title: "Change", state: "open", status });
  await b.backend.addLink(worker.id, "acme/app#1", "implementing");
  await b.backend.refreshLinks(worker.id);
  await x.poll();
  const news = () => inbox().filter((line) => line.includes("acme/app#1"));
  const change = async (patch: Record<string, unknown>) => {
    b.github.setStatus("acme/app", 1, patch);
    await b.backend.refreshLinks(worker.id);
    await x.poll();
  };
  const peers = () => [...(x as unknown as { peers: Map<string, { features: string[] }> }).peers.values()];

  // This lead did not create the worker.
  expect(await call("watch_thread", { threadId: worker.id, events: ["finished", "failed", "stopped", "needs-input", "pr"], followPr: "acme/app#1" }))
    .toEqual({ error: true, text: "Another thread delegated this worker. Take over only with userRequested." });
  // An older owner can't find PR news for this Mac: nothing is set up.
  for (const peer of peers()) peer.features = peer.features.filter((f) => f !== "agent-pr/1");
  for (const args of [{ events: ["pr-ci"] }, { events: ["finished"], verbosePr: "acme/app#1" }])
    expect(await call("watch_thread", { threadId: worker.id, ...args })).toMatchObject({ error: true, text: expect.stringMatching(/older Nimis.*watch its PRs/) });
  expect(JSON.parse((await call("current_thread", {})).text)).not.toHaveProperty("watchingPaired");
  for (const peer of peers()) peer.features.push("agent-pr/1");
  // A watch the owning Mac refuses isn't set up.
  expect(await call("watch_thread", { threadId: worker.id, events: ["pr-ci"], verbosePr: "acme/app#9" })).toEqual({ error: true, text: "Choose a linked PR by owner/repo#number." });
  expect(JSON.parse((await call("current_thread", {})).text)).not.toHaveProperty("watchingPaired");

  expect(await call("watch_thread", { threadId: worker.id, events: ["pr-ci"] })).toEqual({ error: false, text: "Watching it for: pr-ci." });
  // A paused queue leaves cancellation news with the owner for revalidation.
  a.backend.pauseForUser(lead.id);
  const cancelled = { name: "test", cancelled: true, url: null, summary: null };
  await change({ checks: "failing", running: 0, failed: [cancelled] });
  expect(a.backend.getQueue(lead.id).items).toEqual([]);
  await change({ head: "replacement", checks: "pending", running: 1, failed: [] });
  a.backend.resumeQueue(lead.id);
  await x.poll();
  expect(news()).toEqual([]);
  // News waits while the watcher is snoozed, and is sent once it wakes.
  a.store.updateThread(lead.id, { snoozedUntil: Date.now() + 60_000 });
  await change({ head: "replacement", checks: "failing", running: 0, failed: [cancelled, { name: "lint", url: null, summary: null }] });
  expect(news()).toEqual([]);
  await x.poll();
  a.store.updateThread(lead.id, { snoozedUntil: null });
  await x.poll();
  expect(news()).toEqual([expect.stringContaining("at replacement — CI rollup failing (1 failed)")]);
  // And while the watched thread is.
  b.store.updateThread(worker.id, { snoozedUntil: Date.now() + 60_000 });
  await change({ head: "a", checks: "passing", failed: [] });
  expect(news()).toHaveLength(1);
  b.store.updateThread(worker.id, { snoozedUntil: null });
  await x.poll();
  expect(news()).toEqual([expect.stringContaining("CI rollup failing"), expect.stringContaining("CI rollup passing")]);
  // Delivered news isn't sent again.
  await x.poll();
  expect(news()).toHaveLength(2);

  const delivered = vi.spyOn(a.backend, "pairedWatchNote");
  const sent = () => delivered.mock.calls.map(([, text]) => text);
  // A changed watch that keeps PR events keeps the news waiting for it, and starts no news over.
  b.store.updateThread(worker.id, { snoozedUntil: Date.now() + 60_000 });
  await change({ checks: "failing" });
  expect(await call("watch_thread", { threadId: worker.id, events: ["pr-ci", "pr-review"] })).toMatchObject({ error: false });
  b.store.updateThread(worker.id, { snoozedUntil: null });
  await x.poll();
  expect(sent()).toEqual([expect.stringContaining("CI rollup failing")]);
  await change({ checks: "passing" });
  delivered.mockClear();

  // A CI status that moved on before this Mac fetched it isn't sent, and only the latest is, as locally.
  b.github.setStatus("acme/app", 1, { checks: "failing" });
  await b.backend.refreshLinks(worker.id);
  b.github.setStatus("acme/app", 1, { checks: "pending", running: 1 });
  await b.backend.refreshLinks(worker.id);
  await x.poll();
  expect(sent()).toEqual([]);
  await change({ checks: "passing", running: 0 });
  expect(sent()).toEqual([expect.stringContaining("CI rollup passing")]);

  // A watch set up while a poll is under way is kept.
  const owner = () => JSON.stringify(b.backend.desktops["data"].prWatches ?? {});
  expect(await call("unwatch_thread", { threadId: worker.id })).toEqual({ error: false, text: "No longer watching it." });
  await waitFor(() => !owner().includes(worker.id), "unwatched there");
  await Promise.all([x.poll(), call("watch_thread", { threadId: worker.id, events: ["pr-ci"] })]);
  await x.poll();
  await change({ checks: "failing" });
  expect(sent()).toEqual([expect.stringContaining("passing"), expect.stringContaining("CI rollup failing")]);

  // Exchanges with a desktop run one at a time, so news is delivered once.
  const [peer] = (x as unknown as { peers: Map<string, unknown> }).peers.values();
  const send = (x as unknown as { send: (...args: unknown[]) => Promise<unknown> }).send.bind(x);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => release = resolve);
  let gated = false;
  const sending = vi.spyOn(x as unknown as { send: typeof send }, "send").mockImplementation(async (p, channel, body) => {
    if ((body as { op?: string }).op === "prNews" && !gated) {
      gated = true;
      await gate;
    }
    return send(p, channel, body);
  });
  b.github.setStatus("acme/app", 1, { checks: "passing" });
  await b.backend.refreshLinks(worker.id);
  const exchanges = [x["restatePr"](peer as never), x["restatePr"](peer as never)];
  await new Promise((resolve) => setTimeout(resolve, 20));
  release();
  await Promise.all(exchanges);
  sending.mockRestore();
  expect(sent()).toEqual([expect.stringContaining("passing"), expect.stringContaining("CI rollup failing"), expect.stringContaining("CI rollup passing")]);

  // An unwatch the owning Mac missed ends there on the next poll, with the news it kept.
  const wire = x.transport;
  x.transport = async () => {
    throw new Error("Offline.");
  };
  expect(await call("unwatch_thread", { threadId: worker.id })).toEqual({ error: false, text: "No longer watching it." });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(owner()).toContain(worker.id);
  b.github.setStatus("acme/app", 1, { checks: "failing" });
  await b.backend.refreshLinks(worker.id);
  x.transport = wire;
  await x.poll();
  expect(owner()).not.toContain(worker.id);
  expect(Object.values(b.backend.desktops["data"].prNews ?? {}).flat()).toEqual([]);
  expect(sent()).toHaveLength(3);
  // A Mac whose count fell behind the owning Mac's is told where to continue.
  for (const sentTo of Object.values(x["data"].prSent!)) sentTo.gen = 0;
  expect(await call("watch_thread", { threadId: worker.id, events: ["pr-ci"] })).toEqual({ error: true, text: "Paired desktop busy. Try again." });
  expect(await call("watch_thread", { threadId: worker.id, events: ["pr-ci"] })).toEqual({ error: false, text: "Watching it for: pr-ci." });
  expect(owner()).toContain(worker.id);
});

it("ends watches of another Mac's threads when it stops sharing control, and keeps no PR news for them", async () => {
  const { a, b, x, y, sessions } = await legacy();
  const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "work", fromUser: true });
  await waitFor(() => b.statusOf(worker.id) === "idle", "idle");
  b.github.put("acme/app", { kind: "github-pr", number: 1, title: "Change", state: "open",
    status: { head: "a", checks: "pending", running: 1, conflicts: false, unresolved: 0, review: null, failed: [] } });
  await b.backend.addLink(worker.id, "acme/app#1", "implementing");
  await b.backend.refreshLinks(worker.id);
  await share(y, x, "control");
  const { lead, call, inbox } = await pairedLead(a, sessions);
  const owner = (y as unknown as { data: { prWatches?: Record<string, unknown[]>; prNews?: Record<string, unknown[]> } }).data;
  const watching = async () => JSON.parse((await call("current_thread", {})).text).watchingPaired;
  expect(await call("watch_thread", { threadId: worker.id, events: ["finished", "pr-ci"] })).toMatchObject({ error: false });
  expect(owner.prWatches?.[x.state().id]).toHaveLength(1);
  // News found while sharing control, not yet fetched.
  b.github.setStatus("acme/app", 1, { checks: "failing", running: 0 });
  await b.backend.refreshLinks(worker.id);
  expect(owner.prNews?.[x.state().id]).toHaveLength(1);
  // The owning Mac stops keeping news for it at once.
  const registered = owner.prWatches![x.state().id];
  await y.ui({ op: "sharing", trustId: y.state().trustId!, access: "view" });
  expect(owner.prWatches?.[x.state().id]).toBeUndefined();
  expect(owner.prNews?.[x.state().id]).toBeUndefined();
  // Even a watch kept from before, say by an earlier version, gets none.
  owner.prWatches![x.state().id] = registered;
  b.github.setStatus("acme/app", 1, { checks: "passing" });
  await b.backend.refreshLinks(worker.id);
  expect(owner.prNews?.[x.state().id]).toBeUndefined();
  delete owner.prWatches![x.state().id];
  // A snoozed watcher keeps the watch, without news, until it can be told.
  a.store.updateThread(lead.id, { snoozedUntil: Date.now() + 60_000 });
  await x.poll();
  expect(await watching()).toBeDefined();
  a.store.updateThread(lead.id, { snoozedUntil: null });
  // The watcher's Mac ends the watch and says why.
  await x.poll();
  expect(await watching()).toBeUndefined();
  expect(inbox()).toContainEqual(expect.stringMatching(new RegExp(`Stopped watching thread ${worker.id}: .* no longer shares control\\. Watch it again once it does\\.`)));
  expect(inbox().some((line) => line.includes("acme/app#1"))).toBe(false);
  // Once control is shared again, it can watch again, and hears only new news.
  await share(y, x, "control");
  // A watch the owning Mac took just as it stopped sharing control isn't kept here.
  const peer = [...(x as unknown as { peers: Map<string, { peerSharing?: string }> }).peers.values()][0];
  const internals = y as unknown as { prNewsFor(...args: unknown[]): unknown };
  const prNewsFor = internals.prNewsFor.bind(y);
  vi.spyOn(internals, "prNewsFor").mockImplementationOnce((...args) => {
    peer.peerSharing = "view";
    return prNewsFor(...args);
  });
  expect(await call("watch_thread", { threadId: worker.id, events: ["pr-ci"] }))
    .toEqual({ error: true, text: expect.stringMatching(/no longer shares control\. Watch it again once it does\.$/) });
  expect(await watching()).toBeUndefined();
  await x.poll();
  expect(await call("watch_thread", { threadId: worker.id, events: ["pr-ci"] })).toMatchObject({ error: false });
  b.github.setStatus("acme/app", 1, { checks: "failing" });
  await b.backend.refreshLinks(worker.id);
  await x.poll();
  expect(inbox().filter((line) => line.includes("acme/app#1"))).toEqual([expect.stringContaining("CI rollup failing")]);
});

it("ends watches of another Mac's threads at once when it's unlinked, telling even a snoozed watcher", async () => {
  const { a, b, x, sessions } = await setup();
  const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "work", fromUser: true });
  await waitFor(() => b.statusOf(worker.id) === "idle", "idle");
  await x.poll();
  const { lead, call } = await pairedLead(a, sessions);
  expect(await call("watch_thread", { threadId: worker.id, events: ["finished"] })).toMatchObject({ error: false });
  // A watch taken just as the owning Mac stops sharing control isn't kept.
  const peer = [...(x as unknown as { peers: Map<string, { peerSharing?: string }> }).peers.values()][0];
  peer.peerSharing = "view";
  expect(await call("watch_thread", { threadId: worker.id, events: ["failed"] }))
    .toEqual({ error: true, text: expect.stringMatching(/no longer shares control\. Watch it again once it does\.$/) });
  peer.peerSharing = "control";
  a.store.updateThread(lead.id, { snoozedUntil: Date.now() + 60_000 });
  const note = vi.spyOn(a.backend, "pairedWatchNote");
  await x.ui({ op: "revoke", trustId: x.state().trustId! });
  expect(note).toHaveBeenCalledWith(lead.id, expect.stringMatching(new RegExp(`^Stopped watching thread ${worker.id}: .* is no longer linked\\.$`)));
  a.store.updateThread(lead.id, { snoozedUntil: null });
  expect(JSON.parse((await call("current_thread", {})).text)).not.toHaveProperty("watchingPaired");
});

it("checks PR watches from other Macs on the owning Mac as local ones, and keeps a bounded amount of their news", async () => {
  const { b, x, y } = await setup();
  const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "work" });
  const device = x.state().id;
  const watcher = randomUUID();
  const key = randomUUID();
  const owner = y as unknown as { prNewsFor(device: string, request: unknown): { items: { seq: number; line: string }[]; error?: string; verbosePr?: string }; data: Record<string, any> };
  let gen = 0;
  const exchange = (watches: Record<string, unknown>[], extra: Record<string, unknown> = {}) =>
    owner.prNewsFor(device, { op: "prNews", device: "", gen: ++gen, ack: [], watches, ...extra });
  const check = (change: Record<string, unknown>) => {
    const watch = { watcher, thread: worker.id, key, events: ["pr-ci"], ...change };
    return exchange([watch], { check: { watcher: watch.watcher, thread: watch.thread } });
  };
  // As watch_thread checks a local watch.
  expect(check({ verbosePr: "acme/app#1" })).toEqual({ items: [], error: "Choose a linked PR by owner/repo#number." });
  const assistant = await b.backend.createAssistant({ permissionMode: "auto" });
  expect(check({ thread: assistant.id })).toEqual({ items: [], error: "Other threads can't watch the assistant." });
  expect(check({ thread: "missing" })).toEqual({ items: [], error: 'No thread has the id "missing" on that desktop.' });
  expect(check({ watcher: worker.id })).toMatchObject({ error: "Sender unavailable." });
  const [peer] = (y as unknown as { peers: Map<string, { device: string }> }).peers.values();
  await expect(y["dispatch"](peer as never, "human", { op: "prNews", device: owner.data.id, gen: ++gen, ack: [], watches: [], extra: 1 })).rejects.toThrow(/Unrecognized key/);
  b.github.put("acme/app", { kind: "github-pr", number: 1, title: "Change", state: "open", status: { head: "a", checks: "pending", running: 1, conflicts: false, unresolved: 0, review: null, failed: [] } });
  await b.backend.addLink(worker.id, "acme/app#1", "implementing");
  await b.backend.refreshLinks(worker.id);
  expect(check({ verbosePr: "ACME/app#1" })).toEqual({ items: [], verbosePr: "acme/app#1" });

  // News beyond the limit drops the oldest, and the same change is kept once.
  const watch = { watcher, thread: worker.id, key, events: ["pr"] };
  exchange([watch]);
  b.github.setStatus("acme/app", 1, { conflicts: true, running: 0 });
  await b.backend.refreshLinks(worker.id);
  for (let i = 0; i < 205; i++) b.backend["watchDelivery"].tellWatchers(worker.id, { kind: "pr", ref: "acme/app#1", change: "stalled", conflictLimit: undefined, n: i } as never);
  expect(owner.data.prNews[device]).toHaveLength(200);
  const { items } = exchange([watch]);
  expect(items.length).toBeGreaterThan(0);
  expect(items[0].seq).toBeGreaterThan(5);
  // Acknowledged news is gone, and an older restatement changes nothing.
  expect(exchange([watch], { ack: items.map((i) => i.seq) }).items).toEqual([]);
  expect(owner.prNewsFor(device, { op: "prNews", device: "", gen: 1, ack: [], watches: [] })).toEqual({ items: [], applied: gen });
  expect(owner.data.prWatches[device]).toEqual([watch]);

  // News waits while the watched thread is snoozed, and is rechecked before it's sent.
  b.backend["watchDelivery"].tellWatchers(worker.id, { kind: "pr", ref: "acme/app#1", change: "conflicts" });
  b.store.updateThread(worker.id, { snoozedUntil: Date.now() + 60_000 });
  expect(exchange([watch]).items).toEqual([]);
  b.store.updateThread(worker.id, { snoozedUntil: null });
  b.github.setStatus("acme/app", 1, { conflicts: false });
  await b.backend.refreshLinks(worker.id);
  expect(exchange([watch]).items).toEqual([]);
  expect(owner.data.prNews[device] ?? []).toEqual([]);
  // A settled thread has no PR news, as for a local watcher.
  b.store.updateThread(worker.id, { settledAt: Date.now() });
  b.backend["watchDelivery"].tellWatchers(worker.id, { kind: "pr", ref: "acme/app#1", change: "merged" });
  expect(owner.data.prNews[device] ?? []).toEqual([]);
  b.store.updateThread(worker.id, { settledAt: null });
  // The same news is kept once, and a watch started again with a new key doesn't get the old one's.
  b.github.setStatus("acme/app", 1, { conflicts: true });
  await b.backend.refreshLinks(worker.id);
  for (let i = 0; i < 2; i++) b.backend["watchDelivery"].tellWatchers(worker.id, { kind: "pr", ref: "acme/app#1", change: "conflicts" });
  expect(owner.data.prNews[device]).toHaveLength(1);
  const renewed = { ...watch, key: randomUUID() };
  expect(exchange([renewed]).items).toEqual([]);
  expect(owner.data.prNews[device] ?? []).toEqual([]);
  // A refused change leaves the watch and its news as they were.
  b.backend["watchDelivery"].tellWatchers(worker.id, { kind: "pr", ref: "acme/app#1", change: "conflicts" });
  b.store.updateThread(worker.id, { snoozedUntil: Date.now() + 60_000 });
  expect(exchange([{ ...renewed, verbosePr: "acme/app#9" }], { check: { watcher, thread: worker.id } }))
    .toEqual({ items: [], error: "Choose a linked PR by owner/repo#number." });
  expect(owner.data.prWatches[device]).toEqual([renewed]);
  b.store.updateThread(worker.id, { snoozedUntil: null });
  expect(exchange([renewed]).items).toEqual([expect.objectContaining({ line: expect.stringContaining("now conflicts") })]);
  // A restatement behind the latest is refused when it checks a watch, and tells the sender where to continue.
  expect(owner.prNewsFor(device, { op: "prNews", device: "", gen: 1, ack: [], watches: [renewed], check: { watcher, thread: worker.id } }))
    .toEqual({ items: expect.any(Array), error: "Paired desktop busy. Try again.", applied: gen });

  // News that waited is rechecked as held news is before it's sent.
  const all = { ...renewed, events: ["pr", "pr-ci", "pr-review"] };
  exchange([all]);
  const [link] = b.backend.getThread(worker.id)!.links;
  const held = async (news: object, meanwhile: () => unknown, undo: () => unknown) => {
    b.store.updateThread(worker.id, { snoozedUntil: Date.now() + 60_000 });
    b.backend["watchDelivery"].tellWatchers(worker.id, news as never);
    expect(owner.data.prNews[device]).toHaveLength(1);
    await meanwhile();
    b.store.updateThread(worker.id, { snoozedUntil: null });
    const { items } = exchange([all]);
    await undo();
    return items;
  };
  const refresh = () => b.backend.refreshLinks(worker.id);
  // Not once the PR is no longer the thread's to implement.
  expect(await held({ kind: "pr", ref: "acme/app#1", change: "conflicts" }, () => b.backend.setLinkRole(worker.id, link.id, "reviewing"),
    () => b.backend.setLinkRole(worker.id, link.id, "implementing"))).toEqual([]);
  // Not a merge or close that GitHub no longer shows.
  for (const change of ["merged", "closed"]) expect(await held({ kind: "pr", ref: "acme/app#1", change }, () => {}, () => {})).toEqual([]);
  // Not other news of a settled thread, or of a PR no longer open.
  expect(await held({ kind: "pr", ref: "acme/app#1", change: "conflicts" }, () => b.store.updateThread(worker.id, { settledAt: Date.now() }),
    () => b.store.updateThread(worker.id, { settledAt: null }))).toEqual([]);
  // (Only the close itself is news then.)
  expect(await held({ kind: "pr", ref: "acme/app#1", change: "conflicts" }, async () => { b.github.setState("acme/app", 1, "closed"); await refresh(); },
    async () => { b.github.setState("acme/app", 1, "open"); await refresh(); })).toEqual([expect.objectContaining({ line: expect.stringContaining("was closed") })]);
  exchange([all], { ack: owner.data.prNews[device].map((item: { seq: number }) => item.seq) });
  expect(owner.data.prNews[device] ?? []).toEqual([]);
  // A stall only while no follow-up handles it; the conflict limit only while it still applies.
  const routes = b.backend["followUps"]["prRoutes"] as Map<string, unknown>;
  expect(await held({ kind: "pr", ref: "acme/app#1", change: "stalled" }, () => routes.set(worker.id, { linkId: link.id }), () => routes.delete(worker.id))).toEqual([]);
  expect(await held({ kind: "pr", ref: "acme/app#1", change: "stalled", conflictLimit: true }, () => {}, () => {})).toEqual([]);
  expect(owner.data.prNews[device] ?? []).toEqual([]);
  // A CI rollup still running on the same head waits; one on a head that moved on is dropped.
  b.github.setStatus("acme/app", 1, { checks: "pending", running: 1 });
  await refresh();
  expect(await held({ kind: "pr-ci", ref: "acme/app#1", head: "a" }, () => {}, () => {})).toEqual([]);
  expect(owner.data.prNews[device]).toHaveLength(1);
  b.github.setStatus("acme/app", 1, { head: "b" });
  await refresh();
  expect(exchange([all]).items).toEqual([]);
  expect(owner.data.prNews[device] ?? []).toEqual([]);
  // The conflict limit while it still applies.
  const thread = b.store.getThread(worker.id)!;
  const limited = vi.spyOn(b.store, "getThread").mockReturnValue({ ...thread,
    links: thread.links.map((l) => ({ ...l, pr: { ...l.pr!, conflicts: true }, conflictResolution: { attempts: 3 } })) } as never);
  expect(b.backend.currentPrNews(worker.id, { kind: "pr", ref: "acme/app#1", change: "stalled", conflictLimit: true })).toContain("needs follow-up");
  limited.mockRestore();
  // Waiting CI news of another PR isn't sent once verbosePr narrows the watch.
  b.github.put("acme/app", { kind: "github-pr", number: 2, title: "Other", state: "open", status: { head: "a", checks: "passing", running: 0, conflicts: false, unresolved: 0, review: null, failed: [] } });
  await b.backend.addLink(worker.id, "acme/app#2", "implementing");
  await refresh();
  b.backend["watchDelivery"].tellWatchers(worker.id, { kind: "pr-ci", ref: "acme/app#2", head: "a" });
  expect(owner.data.prNews[device]).toHaveLength(1);
  expect(exchange([{ ...all, verbosePr: "acme/app#1" }]).items).toEqual([]);
  expect(owner.data.prNews[device] ?? []).toEqual([]);
  // A retry of the same restatement gets the same answer.
  const retry = { op: "prNews", device: "", gen: ++gen, ack: [], watches: [{ ...all, verbosePr: "ACME/app#2" }], check: { watcher, thread: worker.id } };
  expect(owner.prNewsFor(device, retry)).toEqual({ items: [], verbosePr: "acme/app#2" });
  expect(owner.prNewsFor(device, retry)).toEqual({ items: [], verbosePr: "acme/app#2" });

  // Unlinking ends it all.
  for (const field of ["prWatches", "prApplied", "prNews", "prSent", "prAcks"]) (owner.data[field] ??= {})[peer.device] = [];
  y["detach"](peer as never);
  for (const field of ["prWatches", "prApplied", "prNews", "prSent", "prAcks"]) expect(owner.data[field][peer.device]).toBeUndefined();
});

it("starts threads by default only in the same-named project there that is for the same repository, and names the candidates otherwise", async () => {
  const { a, b, x, y, sessions } = await setup();
  const { call } = await pairedLead(a, sessions);
  await x.poll();
  const device = y.state().id;
  const create = (args: Record<string, unknown> = {}) => call("create_thread", { watch: [], prompt: "Work", workspace: "local", device, ...args });
  const repos = (backend: typeof a.backend) => backend["threadLinks"]["githubRepos"];
  repos(a.backend).set(a.project.path, { repo: "acme/app", sequence: 1e9 });
  repos(b.backend).set(b.project.path, { repo: "acme/other", sequence: 1e9 });
  await x.poll();
  const before = b.backend.listThreads().length;
  const name = a.project.name;
  const mismatch = await create();
  expect(mismatch).toEqual({ error: true, text: expect.stringContaining(`The project named "${name}" on `) });
  expect(mismatch.text).toContain(`is for acme/other, not acme/app as yours is. Pass project with the ID of one of: "${b.project.name}" (${b.project.id}, acme/other).`);
  // A project there for the caller's repository under another name is offered too.
  const renamed = await b.backend.addProject(makeRepo(join(b.dir, "renamed")));
  b.backend.updateProject(renamed.id, { name: "app-main" });
  repos(b.backend).set(renamed.path, { repo: "ACME/app", sequence: 1e9 });
  await x.poll();
  expect((await create()).text).toMatch(new RegExp(`one of: "${name}" \\(${b.project.id}, acme/other\\), "app-main" \\(${renamed.id}, ACME/app\\)\\.$`));
  await b.backend.removeProject(renamed.id);
  await x.poll();
  // This Mac's own project by its ID is the same choice.
  expect(await create({ project: a.project.id })).toEqual(mismatch);
  // Named there, it's the caller's choice, as locally.
  expect(JSON.parse((await create({ project: b.project.id })).text)).toMatchObject({ project: b.project.name });
  // The same repository, or one without a repository, is that project.
  repos(b.backend).set(b.project.path, { repo: "Acme/App", sequence: 1e9 });
  await x.poll();
  expect(b.backend.getThread(JSON.parse((await create()).text).id)!.projectId).toBe(b.project.id);
  repos(b.backend).delete(b.project.path);
  await x.poll();
  expect(b.backend.getThread(JSON.parse((await create()).text).id)!.projectId).toBe(b.project.id);
  repos(a.backend).delete(a.project.path);
  repos(b.backend).set(b.project.path, { repo: "Acme/App", sequence: 1e9 });
  await x.poll();
  expect(b.backend.getThread(JSON.parse((await create()).text).id)!.projectId).toBe(b.project.id);
  // One removed there since the last poll is refused by the name asked for.
  const listed = [...(x as unknown as { peers: Map<string, { projects: { id: string }[] }> }).peers.values()][0].projects;
  const id = listed[0].id;
  listed[0].id = "gone";
  expect(await create()).toEqual({ error: true, text: `No project is "${name}" on that desktop.` });
  listed[0].id = id;
  // None of that name there goes by the name, for that Mac to refuse.
  b.backend.updateProject(b.project.id, { name: "elsewhere" });
  await x.poll();
  expect(await create()).toEqual({ error: true, text: `No project is "${name}" on that desktop.` });
  b.backend.updateProject(b.project.id, { name });
  await x.poll();
  // Several of that name are named, never guessed between.
  const second = await b.backend.addProject(makeRepo(join(b.dir, "second")));
  b.backend.updateProject(second.id, { name });
  await x.poll();
  const several = await create();
  expect(several).toEqual({ error: true, text: expect.stringMatching(new RegExp(`^Several projects on .* are named "${name}"\\. Pass project with the ID of one of: .*\\(${b.project.id}, Acme/App\\).*\\(${second.id}\\)\\.$`)) });
  expect(b.backend.listThreads().length).toBe(before + 4);
});

it("starts threads on a paired desktop by its name or ID, checks the caller here first, and watches them from the start", async () => {
  const { a, b, x, y, sessions, remote } = await setup();
  const { call, inbox } = await pairedLead(a, sessions);
  const listedOn = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "listed", fromUser: true });
  await waitFor(() => b.statusOf(listedOn.id) === "idle", "idle");
  await x.poll();
  const device = (JSON.parse((await call("list_threads", {})).text) as { id: string; device?: string }[]).find((t) => t.id === listedOn.id)!.device!;
  const create = (args: Record<string, unknown>) => call("create_thread", { watch: [], prompt: "Work", workspace: "local", ...args });
  expect(await create({ device: "Nowhere" })).toEqual({ error: true, text: 'No paired desktop is "Nowhere". list_threads shows them by device.' });
  // The project named as the caller's, there; by default, and by its ID here.
  const started = JSON.parse((await create({ device, watch: ["finished"] })).text);
  expect(started).toMatchObject({ device, project: b.project.name, status: "idle" });
  expect(b.backend.getThread(started.id)).toMatchObject({ projectId: b.project.id, parentId: null });
  const byId = JSON.parse((await create({ device: y.state().id, project: a.project.id, prompt: "Again" })).text);
  expect(b.backend.getThread(byId.id)!.projectId).toBe(b.project.id);
  // Listed at once, and watched from its first turn, which can end before any poll.
  expect(JSON.parse((await call("get_thread", { threadId: started.id })).text)).toMatchObject({ device });
  await waitFor(() => b.statusOf(started.id) === "idle", "worker idle");
  await x.poll();
  await waitFor(() => inbox().some((line) => line.includes(`Watched thread ${started.id} on ${device} finished`)), "watch news");
  // It can delegate there, as a local worker can.
  const own = await remote.get(started.id)!.nimis.call("create_thread", { prompt: "Sub", workspace: "local", watch: [] });
  expect(own.isError, JSON.stringify(own.content)).toBeFalsy();

  // This Mac checks its own caller before anything is sent.
  const asked = vi.spyOn(x as unknown as { send(...args: unknown[]): Promise<unknown> }, "send");
  const inbound = vi.spyOn(x, "inbound").mockReturnValueOnce(true);
  expect(await create({ device })).toEqual({ error: true, text: "Paired workers cannot delegate again. Ask the lead to create any additional threads." });
  inbound.mockRestore();
  expect(asked.mock.calls.filter(([, , body]) => (body as { op: string }).op === "agent")).toEqual([]);
  // An older desktop, or one offline, refuses before anything is sent.
  const peer = [...(x as unknown as { peers: Map<string, { features: string[]; online: boolean }> }).peers.values()][0];
  peer.features = peer.features.filter((f) => f !== "agent-create/1");
  expect(await create({ device })).toEqual({ error: true, text: `${device} runs an older Nimis or shares view only. Update Nimis there to start threads on it from agents.` });
  peer.features.push("agent-create/1");
  peer.online = false;
  expect(await create({ device })).toEqual({ error: true, text: `${device} is offline. Try again once it reconnects.` });
  peer.online = true;
  expect(asked.mock.calls.filter(([, , body]) => (body as { op: string }).op === "agent")).toEqual([]);
  asked.mockRestore();

  // A lost reply points at list_threads, which shows whether it started.
  const before = b.backend.listThreads().length;
  const wire = x.transport;
  x.transport = async (...args) => {
    await wire(...args);
    throw new Error("Connection reset.");
  };
  expect(await create({ device })).toEqual({ error: true, text: "Connection reset. The outcome is unknown: check list_threads (a thread that started isn't watched yet) before trying again." });
  x.transport = wire;
  expect(b.backend.listThreads().length).toBe(before + 1);

  // A watch that fails once the thread has started is reported, not thrown, so it isn't started twice.
  const watching = vi.spyOn(x, "watchPaired").mockRejectedValueOnce(new Error("Paired desktop busy. Try again."));
  expect(JSON.parse((await create({ device, watch: ["pr"] })).text)).toMatchObject({ device, watch: "Not watching it: Paired desktop busy. Try again. Use watch_thread." });
  watching.mockRestore();
  expect(b.backend.listThreads().length).toBe(before + 2);
});

it("checks paired create requests on the owning desktop as for a local caller", async () => {
  const { b } = await setup();
  const sender = { thread: randomUUID(), permissionMode: "auto" as const };
  const args = { prompt: "Work", workspace: "local" };
  const start = (request: Record<string, unknown>) => handleAgentRequest(b.backend, { kind: "create", project: b.project.name, sender, args, ...request });
  const { result } = await start({});
  const created = b.backend.getThread((result as { id: string }).id)!;
  expect(created).toMatchObject({ projectId: b.project.id, parentId: null, permissionMode: "auto" });
  expect(b.backend.getEvents(created.id).find((e) => e.event.kind === "user")!.event).toMatchObject({ delegatedBy: sender.thread });
  // The sender's mode caps the new thread's, and only this Mac's projects and roles count.
  await expect(start({ args: { ...args, permissionMode: "bypassPermissions" } })).rejects.toThrow(/can't start a thread in "Bypass" mode/);
  await expect(start({ project: "missing" })).rejects.toThrow('No project is "missing" on that desktop.');
  await expect(start({ args: { ...args, roleId: "role" } })).rejects.toThrow("Worker role unavailable for this project.");
  // Never as one of this Mac's threads, and never with arguments it doesn't know.
  await expect(start({ sender: { ...sender, thread: created.id } })).rejects.toThrow("Sender unavailable.");
  await expect(start({ args: { ...args, watch: ["finished"] } })).rejects.toThrow(/Unrecognized key/);
  await expect(start({ args: { ...args, privacy: "private" } })).rejects.toThrow(/Unrecognized key/);
  await expect(start({ args: { ...args, device: "x" } })).rejects.toThrow(/Unrecognized key/);
  await expect(start({ id: b.project.name })).rejects.toThrow(/Unrecognized key/);
  // This Mac's roles, worker model rules and usage stop apply, with the sender's mode as the ceiling.
  const role = b.backend.createTemplate({ kind: "role", projectId: b.project.id, name: "Fixer", text: "Fix it.", workspace: null, permissionMode: "plan", model: "claude-haiku-5-5", effort: null });
  expect((await start({ args: { ...args, roleId: role.id } })).result).toMatchObject({ roleId: role.id, model: "claude-haiku-5-5", permissionMode: "plan" });
  await expect(start({ args: { ...args, roleId: role.id, model: "claude-opus-5-5" } })).rejects.toThrow("Conflicting role model.");
  const loose = b.backend.createTemplate({ kind: "role", projectId: b.project.id, name: "Loose", text: "Go.", workspace: null, permissionMode: "bypassPermissions", model: null, effort: null });
  await expect(start({ sender: { ...sender, permissionMode: "plan" }, args: { ...args, roleId: loose.id, permissionMode: "auto" } })).rejects.toThrow(/can't start a thread/);
  await b.backend.updateSettings({ workerModels: { ...DEFAULT_WORKER_MODELS, enabled: true } });
  await expect(start({})).rejects.toThrow(/pass complexity/);
  await b.backend.updateSettings({ workerModels: DEFAULT_WORKER_MODELS });
  await b.backend.updateSettings({ usageStopPercent: 10 });
  // Worded for an agent, as for a local one.
  await expect(start({})).rejects.toThrow(/Report the blocked work/);
  expect((await start({ args: { ...args, overrideUsageStop: true } })).result).toMatchObject({ usage: expect.stringMatching(/First turn only/) });
});

it("starts work from another computer on this one's Automatic account, never a picked one", async () => {
  const { a, b, x, y } = await setup();
  const work = b.backend.addAccount("claude", "Work");
  await b.backend.checkAccount(work);
  const threads = () => b.backend.listThreads();
  const start = async () => {
    const { result } = await handleAgentRequest(b.backend, { kind: "create", project: b.project.name, sender: { thread: randomUUID(), permissionMode: "auto" }, args: { prompt: "quiet: use a tool", workspace: "local" } });
    return b.backend.getThread((result as { id: string }).id)!;
  };
  // Not ticked, it's no one's but the user's to use.
  const first = await start();
  expect(first).not.toHaveProperty("account");
  await waitFor(() => b.backend.pendingApprovals().some((p) => p.threadId === first.id), "the first thread's approval");
  b.backend.updateAccount(work, { automatic: true });
  const second = await start();
  expect(second).toMatchObject({ account: work });
  expect(second.accountPinned).toBeFalsy();
  await expect(handleAgentRequest(b.backend, { kind: "create", project: b.project.name, sender: { thread: randomUUID(), permissionMode: "auto" }, args: { prompt: "Work", workspace: "local", account: work } })).rejects.toThrow(/Unrecognized key/);
  // The same goes for work it delegates.
  b.backend.removeAccount(work);
  const other = b.backend.addAccount("claude", "Other");
  await b.backend.checkAccount(other);
  b.backend.updateAccount(other, { automatic: true });
  const had = threads().length;
  const owner = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "lead" });
  x.submit(owner.id, { request: randomUUID(), action: "start", project: b.project.id, device: y.state().id, text: "one task", reason: "Only there" });
  await x.poll();
  await waitFor(() => threads().length === had + 1, "the delegated thread");
  const delegated = threads().find((t) => t.account === other)!;
  expect(delegated.accountPinned).toBeFalsy();
  expect(JSON.stringify(x.state().jobs)).not.toMatch(/Other|account/);
});

it("checks paired add_project requests on the owning desktop, whatever the sender's Mac let through", async () => {
  const { b } = await setup();
  const github = githubRemotes(b.dir);
  github.create("acme/tool");
  const sender = { thread: randomUUID(), permissionMode: "auto" as const };
  const add = (request: Record<string, unknown>) => handleAgentRequest(b.backend, { kind: "addProject", source: { repo: "acme/tool" }, sender, userRequested: true, ...request }, undefined, "device");
  const before = b.backend.listProjects().length;
  await expect(add({ sender: { ...sender, permissionMode: "plan" } })).rejects.toThrow(/plan mode/);
  await expect(add({ userRequested: undefined })).rejects.toThrow();
  await expect(add({ userRequested: false })).rejects.toThrow();
  const local = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "hello" });
  await expect(add({ sender: { ...sender, thread: local.id } })).rejects.toThrow("Sender unavailable.");
  for (const repo of ["acme/../../x", "ext::sh -c x/y", "--upload-pack=x/y", "https://evil.test/acme/tool"]) await expect(add({ source: { repo } }), repo).rejects.toThrow(/owner\/repo/);
  await expect(add({ source: { path: b.repo, repo: "acme/tool" } })).rejects.toThrow();
  await expect(add({ source: { repo: "acme/tool", folder: "/tmp/x" } })).rejects.toThrow();
  await expect(add({ source: { path: b.repo, cloneTo: "tool" } })).rejects.toThrow();
  await expect(add({ source: { repo: "acme/tool", cloneTo: "../up" } })).rejects.toThrow(/full path/);
  await expect(add({ folder: "/tmp/x" })).rejects.toThrow(/Unrecognized key/);
  expect(b.backend.listProjects()).toHaveLength(before);
  expect((await add({})).result).toMatchObject({ name: "tool", path: join(b.dir, "clones/tool") });
});

it("clones into the folder set on the Mac that clones, and checks it there", async () => {
  const { a, b, x, y, sessions } = await setup();
  const { call } = await pairedLead(a, sessions);
  await x.poll();
  const github = githubRemotes(b.dir);
  github.create("acme/one");
  github.create("acme/two");
  const add = (repo: string, cloneTo?: string) => call("add_project", { repo, device: y.state().id, userRequested: true, ...(cloneTo && { cloneTo }) });
  await b.backend.updateSettings({ clonesDir: join(b.dir, "chosen") });
  expect(JSON.parse((await add("acme/one")).text).path).toBe(join(b.dir, "chosen/one"));
  // The caller can name another place, which is checked there too.
  github.create("other/one");
  expect((await add("other/one")).text).toMatch(/chosen\/one is the folder of the project one\. .*pass cloneTo/);
  expect((await add("other/one", join(b.repo, "in"))).text).toMatch(/is in the project/);
  expect(JSON.parse((await add("other/one", "other-one")).text).path).toBe(join(b.dir, "chosen/other-one"));
  // One that stopped being usable since it was saved.
  await b.backend.updateSettings({ worktreesDir: join(b.dir, "chosen") });
  expect((await add("acme/two")).text).toMatch(/is in the worktrees folder/);
  // A registered repository is found wherever it is.
  expect(JSON.parse((await add("acme/one")).text).path).toBe(join(b.dir, "chosen/one"));
  expect(existsSync(join(a.dir, "clones"))).toBe(false);
});

it("keeps waiting for a slow clone on a paired desktop, clones once after a lost reply, and refuses older or view-only desktops", async () => {
  const { a, b, x, y, sessions } = await setup();
  const { call } = await pairedLead(a, sessions);
  await x.poll();
  const github = githubRemotes(b.dir);
  github.create("acme/tool");
  const device = y.state().id;
  const add = () => call("add_project", { repo: "acme/tool", device, userRequested: true });
  const peer = [...(x as unknown as { peers: Map<string, { features: string[]; host?: { control: boolean } }> }).peers.values()][0];
  const { features } = peer;
  peer.features = features.filter((f) => f !== "agent-projects/1");
  expect((await add()).text).toMatch(/runs an older Nimis or shares view only\. Update Nimis there to add projects on it from agents\.$/);
  peer.features = features;
  const host = [...(y as unknown as { peers: Map<string, { host: { control: boolean } }> }).peers.values()][0].host;
  host.control = false;
  expect(await add()).toEqual({ error: true, text: "View only on the owning computer." });
  host.control = true;
  expect(b.backend.listProjects()).toHaveLength(1);

  // The reply is lost after the clone: asking again finds the project.
  const wire = x.transport;
  x.transport = async (...args) => {
    await wire(...args);
    throw new Error("Connection reset.");
  };
  expect((await add()).text).toBe("Connection reset. The outcome is unknown. Call add_project again: it never adds or clones a project twice.");
  x.transport = wire;
  const cloning = vi.spyOn(b.backend, "cloneProject").mockResolvedValueOnce(null).mockResolvedValueOnce(null);
  const added = JSON.parse((await add()).text);
  expect(cloning).toHaveBeenCalledTimes(3);
  expect(new Set(cloning.mock.calls.map(([, holder]) => holder)).size).toBe(1);
  expect(b.backend.listProjects().map((p) => p.id)).toEqual([b.project.id, added.id]);

  // A caller switched to plan mode meanwhile stops waiting.
  cloning.mockImplementation(async () => {
    a.store.updateThread([...sessions.keys()][0], { permissionMode: "plan" });
    return null;
  });
  expect((await add()).text).toMatch(/plan mode/);
  expect(cloning).toHaveBeenCalledTimes(4);
});

it("stops waiting for a clone here or on a paired desktop once add_project is cancelled", async () => {
  const { a, b, x, y, sessions } = await setup();
  const { lead } = await pairedLead(a, sessions);
  await x.poll();
  for (const [backend, where] of [[a.backend, {}], [b.backend, { device: y.state().id }]] as const) {
    const cloning = vi.spyOn(backend, "cloneProject").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return null;
    });
    const cancel = new AbortController();
    const call = sessions.get(lead.id)!.nimis.call("add_project", { repo: "acme/tool", userRequested: true, ...where }, { signal: cancel.signal });
    await waitFor(() => cloning.mock.calls.length > 1, "it to ask again");
    cancel.abort();
    expect((await call).isError).toBe(true);
    const { length } = cloning.mock.calls;
    // Here the clone itself is told too.
    if (backend === a.backend) expect(cloning.mock.calls[0][2]!.signal!.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(cloning).toHaveBeenCalledTimes(length);
  }
  // Here too, a caller switched to plan mode meanwhile stops waiting.
  const cloning = vi.spyOn(a.backend, "cloneProject").mockClear().mockRejectedValue(new Error("Asked again.")).mockImplementationOnce(async () => {
    a.store.updateThread(lead.id, { permissionMode: "plan" });
    return null;
  });
  expect((await sessions.get(lead.id)!.nimis.call("add_project", { repo: "acme/tool", userRequested: true })).content[0].text).toMatch(/plan mode/);
  expect(cloning).toHaveBeenCalledOnce();
});

it.each([["finished"], ["finished", "pr"]])("watches a paired thread whose first turn ends before this Mac sees it (%s)", async (...watch) => {
  const { a, b, x, sessions } = await setup();
  const { call, inbox } = await pairedLead(a, sessions);
  const listedOn = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "listed", fromUser: true });
  await waitFor(() => b.statusOf(listedOn.id) === "idle", "idle");
  await x.poll();
  const device = (JSON.parse((await call("list_threads", {})).text) as { id: string; device?: string }[]).find((t) => t.id === listedOn.id)!.device!;
  // The worker's first turn is over before the directory is fetched.
  const known = new Set(b.backend.listThreads().map((t) => t.id));
  const internals = x as unknown as { refreshDirectory(p: unknown): Promise<void>; send(...args: unknown[]): Promise<unknown> };
  const refresh = internals.refreshDirectory.bind(x);
  vi.spyOn(internals, "refreshDirectory").mockImplementation(async (p) => {
    const fresh = () => b.backend.listThreads().filter((t) => !known.has(t.id));
    if (fresh().length) await waitFor(() => fresh().every((t) => b.statusOf(t.id) === "idle"), "worker idle first");
    return refresh(p);
  });
  const kinds: string[] = [];
  const send = internals.send.bind(x);
  vi.spyOn(internals, "send").mockImplementation(async (...args) => {
    const body = args[2] as { op: string; request?: { kind: string } };
    if (body.op === "agent") kinds.push(body.request!.kind);
    return send(...args);
  });
  const started = JSON.parse((await call("create_thread", { device, prompt: "Work", workspace: "local", watch })).text);
  expect(b.statusOf(started.id)).toBe("idle");
  // Nothing earlier to skip, so nothing to read first.
  expect(kinds).toEqual(["create"]);
  await x.poll();
  await waitFor(() => inbox().some((line) => line.includes(`Watched thread ${started.id} on ${device} finished`)), "watch news");
});

it("refuses paired create_thread here for a stopping caller, overlong text or an ambiguous desktop, and drops the caller's assignment once it may have delegated", async () => {
  const { a, b, x, y, sessions } = await setup();
  const { lead, call } = await pairedLead(a, sessions);
  const listedOn = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "listed", fromUser: true });
  await waitFor(() => b.statusOf(listedOn.id) === "idle", "idle");
  await x.poll();
  const device = (JSON.parse((await call("list_threads", {})).text) as { id: string; device?: string }[]).find((t) => t.id === listedOn.id)!.device!;
  const create = (args: Record<string, unknown>) => call("create_thread", { watch: [], prompt: "Work", workspace: "local", device, ...args });
  const before = b.backend.listThreads().length;
  const delegated = vi.spyOn(a.backend, "delegated");
  const internals = a.backend as unknown as { changingPermissions: Map<string, unknown>; deleting: Map<string, unknown> };
  internals.changingPermissions.set(lead.id, { pending: undefined });
  expect(await create({})).toEqual({ error: true, text: "The parent's permissions changed during setup." });
  internals.changingPermissions.delete(lead.id);
  internals.deleting.set(lead.id, Promise.resolve({ keptBranch: null }));
  expect(await create({})).toEqual({ error: true, text: "The thread that asked for this one has stopped." });
  internals.deleting.delete(lead.id);
  expect(await create({ prompt: "x".repeat(32_001) })).toEqual({ error: true, text: "Messages to a paired desktop are limited to 32,000 characters." });
  expect(await create({ title: "x".repeat(32_001) })).toEqual({ error: true, text: "Projects, titles, models, reasons, roles and links sent to a paired desktop are limited to 32,000 characters each." });
  expect(await create({ prompt: "€".repeat(32_000), title: "€".repeat(32_000), reason: "€".repeat(32_000), model: "€".repeat(32_000) }))
    .toEqual({ error: true, text: "That thread's prompt and settings are too long together to send to a paired desktop." });
  // Refused there: no dependency.
  expect(await create({ project: "missing" })).toEqual({ error: true, text: 'No project is "missing" on that desktop.' });
  expect(delegated).not.toHaveBeenCalled();
  // Trimmed as locally, so a long prompt with a trailing newline still fits.
  b.backend["threadLinks"]["githubRepos"].set(b.project.path, { repo: "acme/app", sequence: 1e9 });
  expect(JSON.parse((await create({ prompt: "x".repeat(32_000) + "\n" })).text)).toMatchObject({ device });
  expect(delegated).toHaveBeenCalledWith(lead.id);
  // Later work for its repository is routed there, as after starting one here.
  expect((x as unknown as { data: { lastUsed?: Record<string, string> } }).data.lastUsed?.["acme/app"]).toBe(y.state().id);
  // By the desktop's own name too, unless several share it.
  const peers = (x as unknown as { peers: Map<string, { device: string; name?: string }> }).peers;
  const [peer] = peers.values();
  expect(await create({ device: "" })).toMatchObject({ error: true, text: expect.stringMatching(/No paired desktop/) });
  expect(JSON.parse((await create({ device: peer.name!.toUpperCase() })).text)).toMatchObject({ device });
  peers.set("other", { ...peer, device: "other-device" });
  expect(await create({ device: peer.name })).toEqual({ error: true, text: `Several paired desktops are named "${peer.name}". Use the device list_threads shows.` });
  peers.delete("other");
  expect(b.backend.listThreads().length).toBe(before + 2);
});

it("cancels a local answer during a paired cycle check and skips that check for existing watches", async () => {
  const { a, b, x, sessions, hold } = await setup();
  const { lead, call } = await pairedLead(a, sessions);
  hold.b = true;
  const local = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "local" });
  const remote = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "remote" });
  await waitFor(() => sessions.has(local.id), "local session");
  await x.poll();
  await x.watchPaired(local.id, x.pairedTarget(remote.id)!, ["finished"]);
  const peer = x.pairedTarget(remote.id)!.p;
  const directory = peer.directory;
  peer.directory = undefined;
  expect(await call("watch_thread", { threadId: local.id, events: ["finished"] }))
    .toMatchObject({ error: true, text: expect.stringMatching(/Retry after paired desktops refresh/) });
  const assistant = await pairedLead(a, sessions, true);
  expect((await assistant.call("watch_thread", { threadId: local.id, events: ["finished"] })).error).toBe(false);
  peer.directory = directory;
  const outcome = sessions.get(local.id)!.requestApproval("Bash", { command: "pwd" }, "toolu_cancel", undefined, new AbortController().signal);
  await waitFor(() => a.backend.pendingApprovals().length === 1, "approval");
  const [{ id: approvalId }] = a.backend.pendingApprovals();
  const args = { threadId: local.id, approvalId, allow: true, userRequested: true };
  const stop = new AbortController();
  const transport = x.transport;
  x.transport = async (...params) => {
    stop.abort();
    return transport(...params);
  };
  expect((await sessions.get(lead.id)!.nimis.call("answer_approval", args, { signal: stop.signal })).isError).toBe(true);
  expect(stop.signal.aborted).toBe(true);
  expect(a.backend.pendingApprovals().map(r => r.id)).toEqual([approvalId]);
  expect(a.backend.watchesOf(lead.id).watching).toEqual([]);
  x.transport = transport;
  expect((await call("watch_thread", { threadId: local.id, events: ["finished"] })).error).toBe(false);
  x.transport = async () => { throw new Error("Offline"); };
  expect((await call("watch_thread", { threadId: local.id, events: ["failed"] })).error).toBe(false);
  expect((await call("answer_approval", args)).error).toBe(false);
  expect(await outcome).toMatchObject({ allow: true });
  x.transport = transport;
});

it("shows the user an assistant's watches on a paired Mac, and announces each change to them", async () => {
  const { a, b, x, sessions } = await setup();
  const { lead, call } = await pairedLead(a, sessions, true);
  const other = await pairedLead(a, sessions);
  const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "worker" });
  await x.poll();
  const device = x.pairedTarget(worker.id)!.device;
  const changes = () => a.events.filter(e => e.type === "assistant-tracking-changed");
  const watched = () => a.backend.getAssistantTracking(lead.id).paired;
  // An ordinary thread's watch isn't an assistant's.
  expect((await other.call("watch_thread", { threadId: worker.id, events: ["finished"] })).error).toBe(false);
  expect([changes(), watched()]).toEqual([[], []]);
  expect((await call("watch_thread", { threadId: worker.id, events: ["finished"] })).error).toBe(false);
  expect(watched()).toEqual([{ threadId: worker.id, device }]);
  expect(changes()).toEqual([{ type: "assistant-tracking-changed", threadId: lead.id }]);
  expect((await call("unwatch_thread", { threadId: worker.id })).error).toBe(false);
  expect(watched()).toEqual([]);
  expect(changes()).toHaveLength(2);
  // Deleting the thread there ends the watch, as does unpairing.
  const gone = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "gone" });
  await waitFor(() => b.statusOf(gone.id) === "idle" && b.statusOf(worker.id) === "idle", "workers done");
  await x.poll();
  for (const threadId of [gone.id, worker.id]) expect((await call("watch_thread", { threadId, events: ["finished"] })).error).toBe(false);
  expect(changes()).toHaveLength(4);
  await b.backend.deleteThread(gone.id, false);
  await x.poll();
  await waitFor(() => changes().length === 5, "deleted thread's watch ended");
  expect(watched()).toEqual([{ threadId: worker.id, device }]);
  x["detach"](x.pairedTarget(worker.id)!.p);
  expect(watched()).toEqual([]);
  expect(changes()).toHaveLength(6);
});

it("cannot restore a detached peer's watch after checking downstream paths", async () => {
  const { a, b, x, sessions } = await setup();
  const { lead, call } = await pairedLead(a, sessions);
  const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "worker" });
  await x.poll();
  const target = x.pairedTarget(worker.id)!;
  vi.spyOn(x, "watchCircle").mockImplementationOnce(async () => {
    x["detach"](target.p);
    return false;
  });
  expect(await call("watch_thread", { threadId: worker.id, events: ["needs-input"] }))
    .toMatchObject({ error: true, text: expect.stringMatching(/Access changed/) });
  expect(x.pairedWatching(lead.id)).toEqual([]);
});

it.each([["stop", true], ["Pause conflict resolution on acme/app#1", true], ["Changed instructions", false], ["hold", false], ["settle", false]] as const)(
  "requires a live lead for paid paired turns and revokes the grant on %s", async (instruction, pause) => {
  const { a, b, x, y, sessions } = await setup();
  const { call, lead } = await pairedLead(a, sessions);
  const { id } = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "work" });
  await waitFor(() => b.statusOf(id) === "idle", "worker done");
  const status = { head: "a", checks: "pending" as const, running: 1, conflicts: false, unresolved: 0, review: null, failed: [] };
  b.github.put("acme/app", { kind: "github-pr", number: 1, title: "Change", state: "open", status });
  await b.backend.addLink(id, "acme/app#1", "implementing");
  await b.backend.refreshLinks(id);
  await x.poll();
  const peer = x.pairedTarget(id)!.p;
  const features = peer.features;
  peer.features = features.filter(f => f !== "agent-lead/1");
  const watch = () => call("watch_thread", { threadId: id, events: ["finished", "failed", "stopped", "needs-input", "pr"],
    followPr: "acme/app#1", userRequested: true });
  expect(await watch()).toMatchObject({ error: true, text: expect.stringMatching(/older Nimis/) });
  expect(await call("complete_worker", { threadId: id, fullyResolved: true, completionToken: "wrong" }))
    .toMatchObject({ error: true, text: expect.stringMatching(/older Nimis/) });
  peer.features = features;
  // Abort after the owner installs the route, before its reply grants it live authority.
  const abort = new AbortController();
  const original = x.transport;
  x.transport = async (...args) => {
    const reply = await original(...args);
    if (b.backend.prFollowUp(id)) {
      const pending = vi.spyOn(y, "checkFollow");
      await b.backend.refreshLinks(id);
      await waitFor(() => pending.mock.calls.length === 1, "check during registration");
      expect(await pending.mock.results[0].value).toBeUndefined();
      pending.mockRestore();
      expect(b.backend.prFollowUp(id)?.remaining).toBe(3);
      abort.abort();
    }
    return reply;
  };
  await expect(x.watchPaired(lead.id, x.pairedTarget(id)!, ["finished", "failed", "stopped", "needs-input", "pr"],
    { followPr: "acme/app#1", userRequested: true }, abort.signal)).rejects.toThrow(/abort/i);
  expect(x.pairedFollows(lead.id)).toEqual([]);
  x.transport = original;
  await x.poll();
  expect(b.backend.prFollowUp(id)).toBeUndefined();
  expect((await watch()).error).toBe(false);
  // A former follower still has its watch until the next poll. Replacing it
  // after takeover must not pause the new owner's conflict work.
  const next = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "next" });
  await waitFor(() => b.statusOf(next.id) === "idle", "new lead ready");
  b.backend.watchThread(next.id, id, ["finished", "failed", "stopped", "needs-input", "pr"],
    { followPr: "acme/app#1", userRequested: true });
  expect((await call("watch_thread", { threadId: id, events: ["finished"] })).error).toBe(false);
  expect(b.backend.prFollowUp(id)?.parent).toBe(next.id);
  expect(b.backend.getThread(id)?.links[0].conflictResolution?.paused).not.toBe(true);
  const registered = vi.spyOn(y as unknown as { prNewsFor(...args: unknown[]): { tookOver?: boolean } }, "prNewsFor");
  expect((await watch()).error).toBe(false);
  // The owner repeats what the takeover passed if its first reply was lost.
  const [takeover] = registered.mock.calls.filter(([, request]) => !!(request as { check?: { follow?: unknown } }).check?.follow);
  expect((y as unknown as { prNewsFor(...args: unknown[]): unknown }).prNewsFor(...takeover)).toMatchObject({ tookOver: true });
  registered.mockRestore();
  const checks = vi.spyOn(y, "checkFollow");
  const transport = y.transport;
  y.transport = async () => { throw new Error("offline"); };
  b.github.setStatus("acme/app", 1, { checks: "failing", running: 0, failed: [{ name: "test", url: null, summary: null }] });
  await b.backend.refreshLinks(id);
  await waitFor(() => checks.mock.calls.length === 1, "live lead check");
  expect(await checks.mock.results[0].value).toBeUndefined();
  expect(b.backend.prFollowUp(id)?.remaining).toBe(3);
  y.transport = transport;
  const news = vi.spyOn(y, "remotePrNews");
  // A callback can see the withdrawal before the restatement reaches the owner.
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  x.transport = async (...args) => { await gate; return original(...args); };
  try {
    if (instruction === "settle") {
      feedSdk(a.backend, lead.id, { type: "result", subtype: "success", is_error: false });
      await waitFor(() => a.statusOf(lead.id) === "idle", "lead idle");
      const summary = await a.backend.settleAtUserRequest(lead.id, next.id);
      expect(summary.cleared).toContain(`${id}'s follow-up on PR acme/app#1 for it was cancelled.`);
    } else if (instruction === "hold") a.backend.sendMessage(lead.id, instruction);
    else a.backend.sendUserMessage(lead.id, instruction);
    await b.backend.refreshLinks(id);
    await waitFor(() => !b.backend.prFollowUp(id), "live grant revoked first");
  } finally {
    x.transport = original;
    release();
  }
  await x.poll();
  await waitFor(() => !b.backend.prFollowUp(id), "follow-up cancelled");
  expect(news).not.toHaveBeenCalledWith(id, expect.objectContaining({ change: "stalled" }));
  expect(!!b.backend.getThread(id)?.links[0].conflictResolution?.paused).toBe(pause);
  await b.backend.refreshLinks(id);
  expect(b.results(id)).toHaveLength(1);
});

it("requires acknowledgement of turn-only watches and registers watches kept across an upgrade", async () => {
  const { a, b, x, y, sessions } = await setup();
  const { call, lead } = await pairedLead(a, sessions);
  const { id } = await b.backend.createThread({ projectId: b.project.id, prompt: "work", workspace: "local" });
  await waitFor(() => b.statusOf(id) === "idle", "worker done");
  await x.poll();
  const watch = () => call("watch_thread", { threadId: id, events: ["finished"] });
  const wire = x as unknown as { send(...args: unknown[]): Promise<unknown> };
  const send = wire.send.bind(x);
  const dropped = vi.spyOn(wire, "send").mockImplementation(async (...args) => {
    if ((args[2] as { op?: string }).op === "prNews") throw new Error("offline");
    return send(...args);
  });
  expect(await watch()).toEqual({ error: true, text: "offline" });
  expect(x.pairedWatching(lead.id)).toEqual([]);
  expect(y.otherPairedWatcher(id, "other", undefined, null)).toBe(false);
  dropped.mockRestore();

  // A pre-upgrade watch without a PR key reaches the owner on the first compatible poll.
  const peer = x.pairedTarget(id)!.p;
  peer.features = peer.features.filter(f => f !== "agent-lead/1");
  expect((await watch()).error).toBe(false);
  expect(y.otherPairedWatcher(id, "other", undefined, null)).toBe(false);
  await x.poll();
  expect(y.otherPairedWatcher(id, "other", undefined, null)).toBe(true);
});

it("keeps ordinary PR notifications for other links when a paired lead takes over one PR", async () => {
  const { a, b, x, y, sessions } = await setup();
  const { call } = await pairedLead(a, sessions);
  await b.backend.updateSettings({ notifyPrActivity: true, autoSettleMerged: false });
  const { id } = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "work" });
  await waitFor(() => b.statusOf(id) === "idle", "worker done");
  for (const number of [1, 2]) {
    const status = { head: "a", checks: "pending" as const, running: 1, conflicts: false, unresolved: 0, review: null, failed: [] };
    b.github.put("acme/app", { kind: "github-pr", number, title: "Change", state: "open", status });
    await b.backend.addLink(id, `acme/app#${number}`, "implementing");
  }
  await b.backend.refreshLinks(id);
  await x.poll();
  expect((await call("watch_thread", { threadId: id, events: ["finished", "failed", "stopped", "needs-input", "pr"],
    followPr: "acme/app#1", userRequested: true })).error).toBe(false);
  y.transport = async () => { throw new Error("Offline"); };
  for (const number of [1, 2]) b.github.setStatus("acme/app", number, {
    checks: "failing", running: 0, failed: [{ name: "lint", url: null, summary: null }],
  });
  await b.backend.refreshLinks(id);
  await waitFor(() => b.statusOf(id) === "idle", "PR notification");
  const messages = b.backend.getEvents(id).flatMap(e => e.event.kind === "user" ? [e.event.text] : []).join("\n");
  expect(messages).toContain("Checks failed on PR acme/app#2");
  expect(messages).not.toContain("Checks failed on PR acme/app#1");
  expect(b.backend.prFollowUp(id)?.remaining).toBe(3);
});

it("waits for a fresh PR baseline after a paired watcher reopens", async () => {
  const { a, b, x, sessions } = await setup();
  const { lead, call } = await pairedLead(a, sessions);
  const { id } = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "work" });
  await waitFor(() => b.statusOf(id) === "idle", "worker done");
  const status = { head: "a", checks: "pending" as const, running: 1, conflicts: false, unresolved: 0, review: null, failed: [] };
  b.github.put("acme/app", { kind: "github-pr", number: 1, title: "Change", state: "open", status });
  await b.backend.addLink(id, "acme/app#1", "implementing");
  await b.backend.refreshLinks(id);
  await x.poll();
  const events = ["finished", "failed", "stopped", "needs-input", "pr"];
  expect((await call("watch_thread", { threadId: id, events })).error).toBe(false);
  feedSdk(a.backend, lead.id, { type: "result", subtype: "success", is_error: false });
  await waitFor(() => a.statusOf(lead.id) === "idle", "lead idle");
  await a.backend.settleThread(lead.id);
  b.github.setStatus("acme/app", 1, { checks: "failing", running: 0, failed: [{ name: "test", url: null, summary: null }] });
  const refresh = vi.spyOn(b.backend["linkStatus"], "refreshLinks").mockResolvedValue(undefined);
  a.backend.sendUserMessage(lead.id, "Resume");
  await x.poll();
  const follow = () => call("watch_thread", { threadId: id, events, followPr: "acme/app#1", userRequested: true });
  expect(await follow()).toMatchObject({ error: true, text: expect.stringMatching(/successful PR refresh/) });
  refresh.mockRestore();
  await b.backend.refreshLinks(id);
  expect(await follow()).toMatchObject({ error: false });
  await b.backend.refreshLinks(id);
  expect(b.backend.prFollowUp(id)?.remaining).toBe(3);
  await b.backend["followUps"].routePrUpdate(id, [], new Set(), true);
  expect(b.backend["followUps"]["prRoutes"].get(id)?.blockedSince).toBeDefined();
  b.github.setStatus("acme/app", 1, { head: "b" });
  await b.backend.refreshLinks(id);
  await waitFor(() => b.backend.prFollowUp(id)?.remaining === 2, "new failure");
});

it("keeps the titles of an offline Mac's ordinary threads for chips, across a restart, until it's unlinked", async () => {
  const { a, b, x } = await setup();
  const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "work", fromUser: true });
  withhold(b.store, (await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "secretWord931", fromUser: true })).id);
  await waitFor(() => b.statusOf(worker.id) === "idle", "idle");
  await x.poll();
  const peer = () => x.state().peers![0];
  // Online, chips read the directory.
  expect(peer()).toMatchObject({ online: true, directory: expect.anything() });
  expect(peer()).not.toHaveProperty("known");
  const title = b.thread(worker.id)!.title;
  const transport = x.transport;
  x.transport = async () => { throw new Error("offline"); };
  await x.poll();
  expect(peer()).toMatchObject({ online: false, known: [{ id: worker.id, title }] });
  expect(JSON.stringify(peer())).not.toContain("secretWord931");
  x.shutdown();
  const restarted = new Desktops(a.backend, a.store, undefined, true);
  onTestFinished(() => restarted.shutdown());
  expect(restarted.state().peers![0]).toMatchObject({ online: false, known: [{ id: worker.id, title }] });
  expect(JSON.stringify(a.store.getValue<{ knownThreads?: unknown }>("pairedDesktops.v1")?.knownThreads)).toContain(worker.id);
  restarted.shutdown();
  x.transport = transport;
  const again = new Desktops(a.backend, a.store, undefined, true);
  onTestFinished(() => again.shutdown());
  again.transport = transport;
  await again.ui({ op: "revoke", trustId: again.state().trustId! });
  expect(JSON.stringify(again.state())).not.toContain(title);
  expect(JSON.stringify(a.store.getValue<{ knownThreads?: unknown }>("pairedDesktops.v1")?.knownThreads ?? {})).not.toContain(worker.id);
});

it("forgets an offline Mac's thread titles when it comes back no longer sharing threads, even after a restart", async () => {
  const { a, b, x, y } = await legacy();
  const worker = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "work", fromUser: true });
  await waitFor(() => b.statusOf(worker.id) === "idle", "idle");
  await share(y, x, "control");
  const transport = x.transport;
  x.transport = async () => { throw new Error("offline"); };
  await x.poll();
  expect(x.state().peers![0]).toMatchObject({ online: false, known: [{ id: worker.id }] });
  x.shutdown();
  await y.ui({ op: "sharing", trustId: y.state().trustId!, access: "off" });
  const restarted = new Desktops(a.backend, a.store, undefined, true);
  onTestFinished(() => restarted.shutdown());
  restarted.transport = transport;
  await restarted.poll();
  expect(restarted.state().peers![0]).toMatchObject({ online: true, peerSharing: "off" });
  expect(restarted.state().peers![0]).not.toHaveProperty("known");
  expect(JSON.stringify(a.store.getValue<{ knownThreads?: unknown }>("pairedDesktops.v1")?.knownThreads ?? {})).not.toContain(worker.id);
});

it.each(["pr-ci", "revoke", "role change", "relink", "followPr", "other decision", "coordinator hold", "coordinator dismissal", "coordinator budget", "coordinator", "ci hold", "ci dismissal", "dismissed", "held", "disconnect", "queued"])("routes paired reminders through %s and only acknowledges actual delivery", async mode => {
  const { a, b, x, y, sessions } = await setup();
  const { call, lead } = await pairedLead(a, sessions);
  const runner = a.backend["runners"].get(lead.id)!;
  const send = vi.spyOn(runner, "send");
  const { id } = await b.backend.createThread({ projectId: b.project.id, workspace: "local", permissionMode: "auto", prompt: "work" });
  await waitFor(() => b.statusOf(id) === "idle", "worker");
  const ref = "acme/app#1";
  b.github.put("acme/app", { kind: "github-pr", number: 1, title: "Change", state: "open",
    status: { head: "a", checks: "pending", running: 1, conflicts: false, unresolved: 0, review: null, failed: [] } });
  await b.backend.addLink(id, ref, "implementing");
  await b.backend.refreshLinks(id);
  await x.poll();
  const blocked = ["other decision", "coordinator hold", "coordinator dismissal", "coordinator budget"].includes(mode);
  const reassigned = mode === "role change" || mode === "relink";
  const follow = mode === "followPr" || mode === "coordinator" || blocked || reassigned;
  const options = mode === "coordinator" || reassigned ? { events: ["pr", "finished"] } : !follow ? { events: ["pr-ci"] }
    : { events: ["finished", "failed", "stopped", "needs-input", "pr"], followPr: "ACME/App#1", userRequested: true };
  const result = await call("watch_thread", { threadId: id, ...options });
  expect(result.error, result.text).toBe(false);
  const finish = () => feedSdk(a.backend, lead.id, { type: "result", subtype: "success", is_error: false });
  const dismissOnLead = async () => {
    a.github.put("acme/app", { kind: "github-pr", number: 1, title: "Change", state: "open" });
    expect(await a.backend.addLink(lead.id, ref, "implementing")).toMatchObject({ kind: "github-pr" });
    const item = await a.backend.notes.markReady(lead.id, { pr: ref, changed: "Change", tested: "Tests", reviewedHead: liveHead(a.backend, lead.id, ref) });
    a.backend.dashboard.dismiss(item.id);
  };
  if (mode === "ci dismissal") await dismissOnLead();
  if (mode === "ci hold") a.store["db"].prepare("INSERT INTO dashboard_holds (target, at) VALUES (?, 1)").run("pr:" + ref);
  if (mode === "pr-ci" || mode === "revoke" || mode === "ci hold" || mode === "ci dismissal" || follow) {
    finish();
    await waitFor(() => a.statusOf(lead.id) === "idle", "lead");
  }
  b.github.setStatus("acme/app", 1, { checks: "passing", running: 0 });
  await b.backend.refreshLinks(id);
  await x.poll();
  const receipt = () => b.store.getValue("readyReminder:" + ref + ":a");
  if (mode === "ci hold" || mode === "ci dismissal") {
    expect(send.mock.calls[0][0].preferences ?? "").not.toContain("No readiness decision");
    await x.poll();
    for (const since of b.backend["linkStatus"]["passingSince"].values()) since.at -= 60_001;
    await b.backend.refreshLinks(id);
    expect(b.backend.getEvents(id).filter(e => e.event.kind === "user")).toHaveLength(1);
    if (mode === "ci dismissal") return;
    a.store["db"].prepare("DELETE FROM dashboard_holds WHERE target = ?").run("pr:" + ref);
    await x.poll();
    await b.backend.refreshLinks(id);
    expect(receipt()).toBe(id);
    return;
  }
  if (reassigned) {
    for (const since of b.backend["linkStatus"]["passingSince"].values()) since.at -= 60_001;
    await b.backend.refreshLinks(id);
    expect(Object.values(y["data"].prNews ?? {}).flat().some(i => i.decisionOnly)).toBe(true);
    expect(b.backend.pairedReadyReceipt(id, ref, "a")).toBeTruthy();
    const link = b.backend.getThread(id)!.links[0];
    if (mode === "role change") {
      b.backend.setLinkRole(id, link.id, "reviewing");
      b.backend.setLinkRole(id, link.id, "implementing", "agent", lead.id);
    } else {
      b.backend.removeLink(id, link.id);
      await b.backend.addLink(id, ref, "implementing", "agent", lead.id);
    }
    expect(b.backend["linkStatus"].confirmedOwner(link)).toBe(false);
    expect(b.backend.pairedReadyReceipt(id, ref, "a")).toBeUndefined();
    await x.poll();
    expect(send).not.toHaveBeenCalled();
    expect(receipt()).toBeFalsy();
    return;
  }
  if (blocked) {
    // Only the coordinator sees this hold, dismissal or third computer.
    const decision = vi.spyOn(x, "hasReadyDecision");
    if (mode === "other decision") decision.mockReturnValue(true);
    if (mode === "coordinator hold") a.store["db"].prepare("INSERT INTO dashboard_holds (target, at) VALUES (?, 1)").run("pr:" + ref);
    if (mode === "coordinator dismissal") await dismissOnLead();
    if (mode === "coordinator budget") a.store.setSetting("readyBudget:" + lead.id + ":" + ref, true);
    for (const since of b.backend["linkStatus"]["passingSince"].values()) since.at -= 60_001;
    for (let n = 0; n < 3; n++) {
      await b.backend.refreshLinks(id);
      await x.poll();
    }
    if (mode === "other decision") expect(decision).toHaveBeenCalledWith(ref);
    expect(send).not.toHaveBeenCalled();
    decision.mockRestore();
    return;
  }
  if (mode === "revoke") {
    expect(send.mock.calls[0][0].preferences).toContain("No readiness decision");
    expect(send.mock.calls[0][0].preferences).toContain("This reminder grants no further work and leaves the user's existing requests, such as Ship, in place");
    expect(send.mock.calls[0][0].preferences).not.toContain("No other work is authorized");
    expect(receipt()).toBeFalsy();
    await y.ui({ op: "revoke", trustId: y.state().trustId! });
    expect(receipt()).toBe(id);
    for (const since of b.backend["linkStatus"]["passingSince"].values()) since.at -= 60_001;
    await b.backend.refreshLinks(id);
    expect(b.backend.getEvents(id).filter(e => e.event.kind === "user")).toHaveLength(1);
    return;
  }
  if (mode !== "pr-ci" && !follow) {
    expect(a.queued(lead.id)).toHaveLength(1);
    await x.poll();
    expect(receipt()).toBeFalsy();
    const transport = x.transport;
    if (mode === "dismissed") {
      const item = await b.backend.notes.markReady(id, { pr: ref, changed: "Change", tested: "Tests", reviewedHead: liveHead(b.backend, id, ref) });
      b.backend.dashboard.dismiss(item.id);
    } else if (mode === "held") b.store["db"].prepare("INSERT INTO dashboard_holds (target, at) VALUES (?, 1)").run("pr:" + ref);
    else if (mode === "disconnect") x.transport = async () => { throw new Error("offline"); };
    if (mode !== "held") await x.poll();
    expect(a.queued(lead.id)).toHaveLength(1);
    finish();
    await waitFor(() => send.mock.calls.length > 0, "queued report");
    x.transport = transport;
    await x.poll();
    expect(send.mock.calls[0][0].preferences ?? "").not.toContain("No readiness decision");
    expect(receipt()).toBeFalsy();
    if (mode === "held") b.store["db"].prepare("DELETE FROM dashboard_holds WHERE target = ?").run("pr:" + ref);
    for (const since of b.backend["linkStatus"]["passingSince"].values()) since.at -= 60_001;
    await b.backend.refreshLinks(id);
    expect(receipt()).toBe(mode === "dismissed" ? null : id);
    return;
  }
  if (mode === "pr-ci") {
    expect(send.mock.calls[0][0].preferences).toContain("No readiness decision");
    // Delivery succeeded. Disconnect before acknowledging it, then change
    // permission mode before the first successful exchange.
    const transport = y.transport;
    y.transport = async () => { throw new Error("offline"); };
    await y.poll();
    y.transport = transport;
    // A rerun replaces the report while the acknowledgement is in flight.
    b.github.setStatus("acme/app", 1, { checks: "failing" });
    await b.backend.refreshLinks(id);
    a.store.updateThread(lead.id, { permissionMode: "plan" });
    await x.poll();
    expect(receipt()).toBe(id);
    b.github.setStatus("acme/app", 1, { checks: "passing" });
    await b.backend.refreshLinks(id);
  }
  for (const since of b.backend["linkStatus"]["passingSince"].values()) since.at -= 60_001;
  await b.backend.refreshLinks(id);
  if (mode === "coordinator") await b.backend.refreshLinks(id);
  await x.poll();
  await x.poll();
  await b.backend.refreshLinks(id);
  await x.poll();
  expect(send.mock.calls.filter(([input]) => input.preferences?.includes("No readiness decision"))).toHaveLength(1);
  expect(b.store.getValue("readyReminder:" + ref + ":a")).toBe(id);
  expect(b.backend.getEvents(id).filter(e => e.event.kind === "user")).toHaveLength(1);
});

it("answers another computer's refused request without naming this one's accounts", async () => {
  const { x, y } = await setup();
  vi.spyOn(y as unknown as { dispatch(): Promise<unknown> }, "dispatch").mockRejectedValue(new Error("Claude Code (Secret (Client)) is turned off. Turn it on in Settings → General on the computer Nimis runs on."));
  await expect(x.ui({ op: "human", trustId: x.state().trustId!, device: y.state().id, method: "getEvents", args: [randomUUID(), null] }))
    .rejects.toThrow("The Claude Code account this uses is turned off. Turn it on in Settings → General on the computer Nimis runs on.");
});
