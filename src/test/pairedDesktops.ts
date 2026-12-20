// Two Nimis backends paired as desktops over an in-memory wire, or over LAN with `lan`.
// `sessions` and `remote` hold the runner hooks of threads on a and b.
import { expect, onTestFinished } from "vitest";
import { makeProject, waitFor } from "./helpers";
import { Desktops } from "../main/desktops";
import { FakeRunner } from "../sandbox/fakeRunner";
import type { RunnerHooks } from "../main/runner";

export async function unpaired(lan: boolean, both = false) {
  // Threads started on a while `hold.a` is set, or on b while `hold.b` is set, keep their turn
  // running until stopped.
  const hold = { a: true, b: false };
  const sessions = new Map<string, RunnerHooks>();
  const a = await makeProject({
    runner(t, h) {
      sessions.set(t.id, h);
      if (!hold.a) return new FakeRunner(t, h, { timeScale: 0.02 });
      const runner = new FakeRunner(t, h);
      runner.send = () => {};
      return runner;
    },
  });
  const remote = new Map<string, RunnerHooks>();
  const b = await makeProject({
    runner(t, h) {
      remote.set(t.id, h);
      const runner = new FakeRunner(t, h, { timeScale: 0.02 });
      if (hold.b) runner.send = () => {};
      return runner;
    },
  });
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
  return { a, b, x, y, sessions, remote, hold };
}
export async function approve(host: Desktops) {
  const { pending } = host.state();
  await host.ui({ op: "approve", fingerprint: pending!.fingerprint });
}
export async function setup(lan = false, both = false) {
  const { a, b, x, y, sessions, remote, hold } = await unpaired(lan, both);
  const { invite } = await x.ui({
    op: "invite",
    local: lan && !both ? "" : "https://one.demo.ts.net",
    remote: lan && !both ? "" : "https://two.demo.ts.net",
    address: x.state().lan.addresses[0],
  });
  const invitation = x.state().trustId!;
  await y.ui({ op: "pair", invite: invite!, address: y.state().lan.addresses[0] });
  await approve(x);
  await expect(x.ui({ op: "revoke", trustId: invitation })).rejects.toThrow(/Trust changed/);
  await x.poll();
  await y.poll();
  await waitFor(() => x.state().projects.length > 0 && y.state().projects.length > 0, "pair");
  return { a, b, x, y, invite, sessions, remote, hold };
}
