import { expect, it, onTestFinished, vi } from "vitest";
import type { ComputerStats, DesktopAction } from "@shared/desktop";
import { withhold } from "../test/helpers";
import { legacyPair } from "../test/legacyPair";
import { call, freePort, pair } from "../test/pairedClient";
import { setup, unpaired } from "../test/pairedDesktops";
import { ComputerMonitor } from "./computerStats";
import { RemoteAccess } from "./remote";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function connectPhone({ backend, store }: Awaited<ReturnType<typeof setup>>["a"]) {
  const port = await freePort();
  store.setSetting("remoteAccess", { enabled: true, bind: "localhost", port });
  const remote = new RemoteAccess({
    store, serveApp: (_req, res) => res.end(), onChange: () => {}, proposal: () => undefined, approvalThread: () => undefined,
  });
  onTestFinished(() => remote.stop());
  await remote.start({ desktop: action => backend.desktops.ui(action as DesktopAction) });
  const phone = { base: "http://127.0.0.1:" + port };
  const cookie = (await pair(phone, remote.startPairing().pairing!.code)).headers.get("set-cookie")!.split(";")[0];
  return { remote, query: (action: DesktopAction) => call(phone, "desktop", [action], cookie) };
}

it("shares with the owner's phone, filters on the owner for other desktops and their phones, and drops revoked phone replies", async () => {
  const { b, a, x, hold } = await setup();
  hold.b = true;
  const start = async (hideFromComputers: boolean) => (await b.backend.createThread({
    projectId: b.project.id, workspace: "local", prompt: "private words", hideFromComputers,
  })).id;
  const visible = await start(false), hidden = await start(true), withheld = await start(false);
  withhold(b.store, withheld);
  const ids = [visible, hidden, withheld];
  const table = new Map(ids.map((id, i) => ["pid-" + i, { id, time: 2, ram: 50 + i }]));
  const monitor = new ComputerMonitor(() => [], {
    cpu: () => ({ total: 42, idle: 21 }), ram: async () => 10, total: () => 100, cores: () => 4,
    disk: async () => ({ free: 20, total: 50 }), activity: async () => null, processes: async () => table,
  });
  Object.assign(b.backend, { monitor });
  vi.spyOn(b.backend.slots, "waitingThreads").mockReturnValue(ids);
  const local = { op: "stats", details: true } as const;
  const linked = { ...local, peer: { device: x.state().device!, trustId: x.state().trustId! } };
  const owner = await connectPhone(b), other = await connectPhone(a);
  const direct = await (await owner.query(local)).json() as { stats: ComputerStats };
  expect(direct.stats.details?.waiting).toEqual([visible, hidden]);
  expect(JSON.stringify(direct)).not.toContain(withheld);
  const allowed = { stats: { cpu: null, ram: { total: 100, used: 90 }, disk: { free: 20, total: 50 },
    details: { io: null, busiest: [{ id: visible, cpu: null, ram: 50 }], waiting: [visible] } } };
  expect(await x.ui(linked)).toEqual(allowed);
  expect(await (await other.query(linked)).json()).toEqual(allowed);
  b.backend.setHideFromComputers(visible, true);
  expect((await x.ui(linked)).stats?.details).toEqual({ io: null, busiest: [], waiting: [] });
  expect((await x.ui({ ...linked, details: false })).stats).not.toHaveProperty("details");
  await expect(x.ui({ ...linked, peer: { ...linked.peer, trustId: "wrong" } })).rejects.toThrow();

  const started = deferred<void>(), pending = deferred<ComputerStats>();
  vi.spyOn(b.backend, "computerStats").mockImplementationOnce(() => { started.resolve(); return pending.promise; });
  const response = owner.query(local);
  await started.promise;
  owner.remote.revoke(null);
  pending.resolve(direct.stats);
  expect(await (await response).text()).not.toContain(hidden);
  expect((await owner.query(local)).status).toBe(401);
});

it("rejects a stale view grant during sampling, disabled sharing, old versions and offline peers", async () => {
  const { a, b } = await unpaired(false);
  const { x, y } = await legacyPair(a, b);
  onTestFinished(() => { x.shutdown(); y.shutdown(); });
  const action = { op: "stats", details: true, peer: { device: x.state().device!, trustId: x.state().trustId! } } as const;
  const share = (access: "view" | "off") => y.ui({ op: "sharing", access, trustId: y.state().trustId! });
  await share("view");
  await x.poll();
  const stats = { cpu: 42, ram: null, disk: null };
  const read = vi.spyOn(b.backend, "computerStats").mockResolvedValue(stats);
  expect(await x.ui(action)).toEqual({ stats });
  expect(read).toHaveBeenCalledWith(true, true);
  const started = deferred<void>(), pending = deferred<ComputerStats>();
  read.mockImplementationOnce(() => { started.resolve(); return pending.promise; });
  const result = x.ui(action);
  await started.promise;
  await share("off");
  pending.resolve(stats);
  await expect(result).rejects.toThrow(/access changed/);
  await expect(x.ui(action)).rejects.toThrow(/disabled/);
  const wire = x.transport;
  x.transport = async (...args) => args[1] === "hello" ? { id: y.state().id, features: ["work/1", "decisions/1"] } : wire(...args);
  await x.poll();
  await expect(x.ui(action)).rejects.toThrow(/unavailable/);
  x.transport = async () => { throw new Error("Offline"); };
  await x.poll();
  expect(x.state().online).toBe(false);
  await expect(x.ui(action)).rejects.toThrow();
  expect(read).toHaveBeenCalledTimes(2);
});
