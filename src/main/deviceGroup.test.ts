import { expect, it, onTestFinished, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { makeProject, sh, waitFor } from "../test/helpers";
import { legacyPair } from "../test/legacyPair";
import { Desktops } from "./desktops";
import { mergeGroup, members, type Group } from "./deviceGroup";
import type { RelaunchInfo } from "@shared/types";

type Mac = Awaited<ReturnType<typeof machine>>;
const mac = (name: string) => machine(name);
async function machine(name: string, options?: Parameters<typeof makeProject>[0]) {
  const t = await makeProject(options);
  t.store.setSetting("remoteAccess", { enabled: true });
  const info: RelaunchInfo = { running: { branch: "main", commit: "old" }, state: { status: "idle" } };
  const launcher = { info: async () => structuredClone(info), build: vi.fn(async () => {}), relaunch: vi.fn(async () => {}) };
  const result = { ...t, url: "https://" + name + ".demo.ts.net", online: true, d: t.backend.desktops, info, launcher };
  onTestFinished(async () => {
    result.d.shutdown();
    await t.backend.shutdown();
  });
  return result;
}
function restart(m: Mac) {
  m.d.shutdown();
  m.d = new Desktops(m.backend, m.store, m.launcher, false, event => m.events.push(event));
  Object.assign(m.backend, { desktops: m.d });
}
function connect(...macs: Mac[]) {
  for (const m of macs) m.d.transport = async (url, channel, token, body) => {
    const other = macs.find(p => p.url === url);
    if (!m.online || !other?.online) throw new Error("Offline");
    return other.d.receive(channel, token, structuredClone(body));
  };
}
async function link(a: Mac, b: Mac) {
  const invite = (await a.d.ui({ op: "invite", local: a.url, remote: b.url })).invite!;
  await b.d.ui({ op: "pair", invite });
  expect(b.d.state().device).toBeUndefined();
  expect(peer(a, b)).toBeUndefined();
  const fingerprint = b.d.state().joining!;
  expect(a.d.state().pending!.fingerprint).toBe(fingerprint);
  await expect(a.d.ui({ op: "approve", fingerprint: "stale" })).rejects.toThrow();
  await a.d.ui({ op: "approve", fingerprint });
  expect(peer(a, b)).toBeDefined();
  expect(peer(b, a)).toBeDefined();
  await expect(a.d.ui({ op: "approve", fingerprint })).rejects.toThrow();
  return invite;
}
const peer = (a: Mac, b: Mac) => a.d.state().peers!.find(p => p.device === b.d.state().id);
const log = (m: Mac) => m.store.getValue<{ group: Group }>("pairedDesktops.v1")!.group;
const sync = async (...macs: Mac[]) => {
  for (const m of macs) await m.d.poll();
};
const remove = async (a: Mac, b: Mac) => a.d.ui({ op: "revoke", trustId: peer(a, b)!.trustId! });

it("links once, syncs directly without the inviter, hides offline threads and propagates reads and dismissals", async () => {
  const [a, b, c] = await Promise.all(["a", "b", "c"].map(mac));
  connect(a, b, c);
  await link(a, b);
  const code = await link(a, c);
  a.online = false;
  await sync(c, b);
  expect(peer(c, b)?.directory?.control).toBe(true);
  expect(peer(b, c)?.directory?.control).toBe(true);
  expect(peer(c, a)?.online).toBe(false);
  await expect(b.d.ui({ op: "sharing", access: "off", trustId: peer(b, c)!.trustId! })).rejects.toThrow();
  const directory = peer(b, c)!.directory!;
  const target = { op: "thread", device: c.d.state().id, trustId: peer(b, c)!.trustId!, grant: directory.grant } as const;
  const { created } = await b.d.ui({ ...target, request: { kind: "create", id: c.project.id, operation: randomUUID(),
    revision: directory.defaults.revision, workspace: "local", text: "hello" } });
  await waitFor(() => !!c.thread(created!)?.attentionAt, "attention");
  expect(b.backend.listThreads()).toHaveLength(0);
  a.online = true;
  await sync(a, b);
  expect(peer(a, c)?.directory?.threads[0].id).toBe(created);
  const alert = b.events.find(e => e.type === "paired-attention");
  if (alert?.type !== "paired-attention") throw new Error("Missing alert");
  b.d.dismissRemote(alert.threadId);
  await b.d.poll();
  await waitFor(() => c.events.some(e => e.type === "paired-clear"), "dismissal");
  await sync(a, b);
  for (const m of [a, b]) expect(m.events.filter(e => e.type === "paired-clear")).toHaveLength(1);
  await b.d.ui({ ...target, request: { kind: "seen", id: created!, at: c.thread(created!)!.attentionAt! } });
  await sync(a);
  expect(peer(a, c)?.directory?.threads[0].attentionAt).toBeNull();
  c.online = false;
  await sync(a);
  expect(peer(a, c)?.directory).toBeUndefined();
  expect(peer(a, b)?.online).toBe(true);
  await expect(a.d.ui({ op: "pair", invite: code })).rejects.toThrow();
  c.online = true;
  restart(c);
  connect(a, b, c);
  a.online = false;
  await sync(b, c);
  expect(peer(b, c)?.directory?.threads[0].id).toBe(created);
  await expect(b.d.ui({ ...target, request: { kind: "read", id: created!, after: 0 } })).rejects.toThrow();
});

it("merges concurrent additions, survives a partition and prevents stale restoration after removal and re-enrollment", async () => {
  const [a, b, c, d] = await Promise.all(["a", "b", "c", "d"].map(mac));
  connect(a, b, c, d);
  await link(a, b);
  const [code] = await Promise.all([link(a, c), link(b, d)]);
  await sync(c, d, a, b);
  for (const m of [a, b, c, d]) expect(m.d.state().peers).toHaveLength(3);
  const old = log(c);
  const oldId = c.d.state().id;
  const oldTrust = peer(b, c)!.trustId!;
  const tampered = structuredClone(old);
  tampered.changes.at(-1)!.author = randomUUID();
  expect(() => mergeGroup(log(b), tampered)).toThrow();
  const forged = structuredClone(old);
  const entry = forged.changes[0].action;
  if ("add" in entry) entry.add.url = "https://forged.demo.ts.net";
  expect(() => mergeGroup(log(b), forged)).toThrow(/signature/);
  c.online = d.online = false;
  await remove(b, c);
  restart(b);
  connect(a, b, c, d);
  await sync(a);
  expect(peer(a, c)).toBeUndefined();
  b.online = false;
  d.online = true;
  await sync(d);
  expect(peer(d, c)).toBeUndefined();
  expect(mergeGroup(log(d), old).live.has(oldId)).toBe(false);
  c.online = true;
  await sync(c);
  expect(c.d.state().peers).toEqual([]);
  expect(c.d.state().id).not.toBe(oldId);
  await expect(c.d.ui({ op: "pair", invite: code })).rejects.toThrow();
  await link(d, c);
  b.online = true;
  await sync(c, b);
  expect(peer(b, c)?.trustId).not.toBe(oldTrust);
  expect(members(log(c)).live.has(oldId)).toBe(false);
});

it("upgrades a valid restricted pair after both update, retries a lost hello and cannot migrate a revoked pair", async () => {
  const a = await mac("a"), b = await mac("b");
  const { x, y } = await legacyPair(a, b);
  a.d = x; b.d = y;
  await x.ui({ op: "sharing", trustId: x.state().trustId!, access: "off" });
  await y.poll();
  expect(y.state().peerSharing).toBe("off");
  expect(y.state().group).toBe(false);
  connect(a, b);
  const wire = x.transport;
  x.transport = async (...args) => { await wire(...args); throw new Error("Lost"); };
  await x.poll();
  expect(y.state().group).toBe(true);
  expect(x.state().group).toBe(false);
  restart(b);
  connect(a, b);
  await sync(a, b);
  for (const m of [a, b]) expect(m.d.state()).toMatchObject({ group: true, migrated: true, directory: { control: true } });
  const c = await mac("c"), d = await mac("d");
  const legacy = await legacyPair(c, d);
  c.d = legacy.x; d.d = legacy.y;
  c.d.transport = async () => { throw new Error("Offline"); };
  await remove(c, d);
  restart(c);
  d.d.transport = (_, ...args) => c.d.receive(...args);
  await sync(d);
  expect(d.d.state().group).toBe(false);
  expect(c.d.state().peers).toEqual([]);
});

it("verifies the first restart before advancing a rollout on a third Mac", async () => {
  const [a, b, c] = await Promise.all(["a", "b", "c"].map(mac));
  for (const m of [a, b, c]) restart(m);
  connect(a, b, c);
  await link(a, b);
  await link(a, c);
  await sync(a);
  const commit = "c".repeat(40);
  const build = async (m: Mac) => {
    const device = m.d.state().id;
    const { update } = await a.d.ui({ op: "update", device, action: "health" });
    return { op: "update", device, action: "build", rolling: true, boot: update!.boot, revision: commit,
      trustId: peer(a, m)!.trustId, launchId: a.d.state().rolling?.id } as const;
  };
  const first = await build(b);
  await a.d.ui(first);
  b.info.state = { status: "ready", branch: commit, commit, subject: "demo", warning: null };
  await a.d.ui({ ...first, action: "launch", launchId: a.d.state().rolling?.id, approved: structuredClone(b.info) });
  const next = await build(c);
  await expect(a.d.ui(next)).rejects.toThrow(/verified/);
  expect(c.launcher.build).not.toHaveBeenCalled();
  restart(b);
  connect(a, b, c);
  b.info.state = { status: "idle" };
  b.info.running.commit = commit;
  await a.d.ui(next);
  expect(c.launcher.build).toHaveBeenCalledOnce();
  expect(a.d.state().rolling?.completed).toEqual([b.d.state().id]);
});

it("recovers changed LAN addresses directly among three pinned TLS listeners", async () => {
  const [a, b, c] = await Promise.all(["a", "b", "c"].map(mac));
  const enable = { op: "lan", enabled: true, discovery: false } as const;
  for (const m of [a, b, c]) {
    m.d.shutdown();
    m.d = new Desktops(m.backend, m.store, undefined, true);
    await m.d.ui(enable);
  }
  for (const m of [b, c]) {
    const { invite } = await a.d.ui({ op: "invite", local: "", remote: "", address: a.d.state().lan.addresses[0] });
    await m.d.ui({ op: "pair", invite: invite!, address: m.d.state().lan.addresses[0] });
    await a.d.ui({ op: "approve", fingerprint: a.d.state().pending!.fingerprint });
  }
  a.d.shutdown();
  await sync(c, b);
  expect(peer(b, c)?.path).toContain("LAN");
  await c.d.ui(enable);
  await sync(c, b);
  expect(peer(b, c)?.path).toBe("LAN · " + c.d.state().lan.addresses[0]);
  expect(peer(b, c)?.directory?.control).toBe(true);
  expect(peer(b, a)?.online).toBe(false);
});

it("rejects duplicate dispatch across checkouts and never resends an uncertain operation with no receipt", async () => {
  const [a, b, c] = await Promise.all(["a", "b", "c"].map(mac));
  connect(a, b, c);
  await link(a, b);
  await link(a, c);
  for (const m of [b, c]) vi.spyOn(m.backend, "listProjects").mockReturnValue([{ ...m.project, githubRepo: "org/demo" }]);
  await sync(a);
  const { id } = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "slow" });
  const start = { action: "start", project: b.project.id, device: b.d.state().id, text: "slow task", reason: "requested", request: randomUUID() } as const;
  a.d.submit(id, start);
  expect(() => a.d.submit(id, { ...start, project: c.project.id, device: c.d.state().id, request: randomUUID() })).toThrow(/another checkout/);
  const wire = a.d.transport;
  let attempts = 0;
  a.d.transport = async (...args) => {
    if (args[1] === "work") {
      attempts++;
      throw new Error("Unknown delivery");
    }
    return wire(...args);
  };
  await sync(a, a, a);
  expect(attempts).toBe(1);
  expect(a.d.state().jobs[0].status).toBe("blocked");
  expect(b.backend.listThreads()).toHaveLength(0);
  expect(c.backend.listThreads()).toHaveLength(0);
});

it("binds pending approvals to a live request, recovers lost admission on restart and rotates abandoned identities", async () => {
  const [a, b, c] = await Promise.all(["a", "b", "c"].map(mac));
  connect(a, b, c);
  const request = async (m: Mac) => {
    const { invite } = await a.d.ui({ op: "invite", local: a.url, remote: m.url });
    await m.d.ui({ op: "pair", invite: invite! });
    return { op: "approve", fingerprint: a.d.state().pending!.fingerprint } as const;
  };
  const stale = await request(b);
  const id = b.d.state().id;
  await b.d.ui({ op: "revoke", trustId: b.d.state().inviteId! });
  expect(b.d.state().id).not.toBe(id);
  await expect(a.d.ui(stale)).rejects.toThrow();
  expect(a.d.state().peers).toHaveLength(0);
  const confirm = await request(b);
  const wire = a.d.transport;
  a.d.transport = async (...args) => {
    if (args[1] === "verify" && (args[3] as { group?: Group }).group) throw new Error("Asleep");
    return wire(...args);
  };
  await a.d.ui(confirm);
  expect(b.d.state().group).toBe(false);
  restart(b);
  connect(a, b, c);
  await sync(a, b);
  expect(peer(b, a)?.directory?.control).toBe(true);
  const approved = await request(c);
  const old = c.d.state().id;
  a.d.transport = async (...args) => {
    if (args[1] === "verify" && (args[3] as { group?: Group }).group) throw new Error("Asleep");
    return wire(...args);
  };
  await a.d.ui(approved);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 700000);
  try {
    expect(c.d.state().id).not.toBe(old);
  } finally {
    clock.mockRestore();
  }
  connect(a, b, c);
  await a.d.ui({ op: "revoke", trustId: a.d.state().peers!.find(p => p.device === old)!.trustId! });
  await link(a, c);
  expect(members(log(c)).live.has(old)).toBe(false);
});

it("retains the new Serve origin when a LAN member invites a third Mac over Tailscale", async () => {
  const [a, b, c] = await Promise.all(["a", "b", "c"].map(mac));
  for (const m of [a, b]) {
    m.d.shutdown();
    m.d = new Desktops(m.backend, m.store, undefined, true);
    await m.d.ui({ op: "lan", enabled: true, discovery: false });
  }
  connect(a, b, c);
  const { invite } = await a.d.ui({ op: "invite", local: "", remote: "", address: a.d.state().lan.addresses[0] });
  await b.d.ui({ op: "pair", invite: invite!, address: b.d.state().lan.addresses[0] });
  await a.d.ui({ op: "approve", fingerprint: a.d.state().pending!.fingerprint });
  await link(b, c);
  await sync(a);
  expect(peer(a, b)?.url).toBe(b.url);
  a.d.shutdown();
  restart(c);
  connect(a, b, c);
  await sync(c);
  expect(peer(c, b)).toMatchObject({ online: true, path: "Tailscale", url: b.url });
});

it("handles revocation during a lost upgrade response and fresh linking after reciprocal removals", async () => {
  const a = await mac("a"), b = await mac("b");
  const legacy = await legacyPair(a, b);
  a.d = legacy.x; b.d = legacy.y;
  connect(a, b);
  const wire = a.d.transport;
  a.d.transport = async (...args) => { await wire(...args); throw new Error("Lost"); };
  await sync(a);
  expect(b.d.state().group).toBe(true);
  a.d.transport = wire;
  await remove(a, b);
  await waitFor(() => !b.d.state().device, "migration revoke");
  await link(b, a);
  a.online = b.online = false;
  const left = peer(a, b)!.trustId!, right = peer(b, a)!.trustId!;
  await Promise.all([a.d.ui({ op: "revoke", trustId: left }), b.d.ui({ op: "revoke", trustId: right })]);
  a.online = b.online = true;
  await link(a, b);
  await sync(a, b);
  expect(peer(a, b)?.trustId).not.toBe(left);
  expect(peer(b, a)?.trustId).not.toBe(right);
});

it("denies an interrupted legacy upgrade when the upgraded side removes the peer and allows local cleanup", async () => {
  const a = await mac("a"), b = await mac("b");
  const legacy = await legacyPair(a, b);
  a.d = legacy.x; b.d = legacy.y;
  connect(a, b);
  const wire = a.d.transport;
  a.d.transport = async (...args) => { await wire(...args); throw new Error("Lost"); };
  await sync(a);
  expect(b.d.state().group).toBe(true);
  const old = a.d.state().trustId;
  a.online = false;
  await remove(b, a);
  restart(b);
  connect(a, b);
  a.online = true;
  await sync(a);
  expect(a.d.state()).toMatchObject({ group: false, online: false, error: "Unauthorized" });
  expect(a.d.state().directory).toBeUndefined();
  expect(b.d.state().peers).toHaveLength(0);
  await remove(a, b);
  await link(b, a);
  expect(a.d.state().trustId).not.toBe(old);
});

it("keeps signed removals from an active author across a revoked carrier and excludes unwitnessed descendants", async () => {
  const [a, b, c, d] = await Promise.all(["a", "b", "c", "d"].map(mac));
  connect(a, b, c, d);
  await link(a, b);
  await link(a, c);
  await link(a, d);
  await sync(a, b, c, d);
  c.online = d.online = false;
  await remove(a, d);
  await sync(b);
  a.online = b.online = false;
  c.online = true;
  await remove(c, b);
  b.online = true;
  await sync(b);
  expect(peer(c, d)).toBeUndefined();
  expect(b.d.state().peers).toHaveLength(0);

  const [x, y, z, w] = await Promise.all(["x", "y", "z", "w"].map(mac));
  connect(x, y, z, w);
  await link(x, y);
  x.online = false;
  await link(y, z);
  await link(z, w);
  const original = log(w);
  y.online = false;
  x.online = true;
  await remove(x, y);
  const merged = mergeGroup(log(x), original);
  expect([...merged.live.keys()]).toEqual([x.d.state().id]);
  await sync(w);
  expect(w.d.state().peers).toHaveLength(0);
});

it("recognizes the same active job on another checkout after migrating a v1 journal", async () => {
  // At the default 2% pace the lead's "slow" turn (needed by the caller check) or the "slow task" worker
  // on b (which keeps the job open for the duplicate check) can end before the restart and pairing finish.
  const full = { fake: { timeScale: 1 } };
  const [a, b, c] = await Promise.all([machine("a", full), machine("b", full), mac("c")]);
  for (const m of [b, c]) vi.spyOn(m.backend, "listProjects").mockReturnValue([{ ...m.project, githubRepo: "org/demo" }]);
  const pair = await legacyPair(a, b);
  a.d = pair.x; b.d = pair.y;
  const { id } = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "slow" });
  const start = { action: "start", project: b.project.id, device: b.d.state().id, text: "slow task", reason: "requested", request: randomUUID() } as const;
  a.d.submit(id, start);
  const journal = a.store.getValue<{ jobs: { repo?: string }[] }>("pairedDesktops.v1")!;
  delete journal.jobs[0].repo;
  a.store.setSetting("pairedDesktops.v1", journal);
  restart(a);
  connect(a, b, c);
  await sync(a);
  await link(a, c);
  await sync(a);
  expect(() => a.d.submit(id, { ...start, project: c.project.id, device: c.d.state().id, request: randomUUID() })).toThrow(/another checkout/);
  expect(c.backend.listThreads()).toHaveLength(0);
});

it("authenticates encrypted requests and replies and binds each command to its host and boot", async () => {
  const [a, b, c] = await Promise.all(["a", "b", "c"].map(mac));
  connect(a, b, c);
  await link(a, b);
  await link(a, c);
  await sync(a, b, c);
  const target = peer(a, b)!;
  const command = { op: "thread", device: target.device!, trustId: target.trustId!, grant: target.directory!.grant,
    request: { kind: "create", operation: randomUUID(), id: b.project.id, text: "private message", workspace: "local",
      revision: target.directory!.defaults.revision } } as const;
  const wire = a.d.transport;
  const corrupt = (value: string) => (value[0] === "A" ? "B" : "A") + value.slice(1);
  let captured!: Parameters<typeof wire>;
  a.d.transport = async (...args) => {
    captured = args;
    const body = args[3] as { box: string };
    if (JSON.stringify(body).includes(command.request.text)) throw new Error("Unexpected plaintext");
    return wire(args[0], args[1], args[2], { ...body, box: corrupt(body.box) });
  };
  await expect(a.d.ui(command)).rejects.toThrow(/authenticat/i);
  expect(b.backend.listThreads()).toHaveLength(0);
  await expect(wire(c.url, captured[1], captured[2], captured[3])).rejects.toThrow(/Unauthorized/);
  a.d.transport = async (...args) => {
    captured = args;
    return corrupt(await wire(...args));
  };
  await expect(a.d.ui(command)).rejects.toThrow(/authenticat/i);
  expect(b.backend.listThreads()).toHaveLength(1);
  await expect(wire(...captured)).rejects.toThrow(/Already attempted/);
  restart(b);
  await expect(wire(...captured)).rejects.toThrow(/access changed/);
  expect(b.backend.listThreads()).toHaveLength(1);
  expect(c.backend.listThreads()).toHaveLength(0);
});

it("retries a declined stop once a timed-out start has finished reserving its worker", async () => {
  const [a, b] = await Promise.all(["a", "b"].map(mac));
  connect(a, b);
  await link(a, b);
  await sync(a);
  const owner = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "slow" });
  const id = randomUUID();
  a.d.submit(owner.id, { request: id, action: "start", device: b.d.state().id, project: b.project.id, text: "slow", reason: "only there" });
  let resume!: () => void;
  const delay = new Promise<void>(resolve => { resume = resolve; });
  const create = b.backend.createThread.bind(b.backend);
  const start = vi.spyOn(b.backend, "createThread").mockImplementationOnce(async (...args) => {
    await delay;
    return create(...args);
  });
  const wire = a.d.transport;
  let delivery!: Promise<unknown>;
  a.d.transport = async (...args) => {
    if (args[1] !== "work") return wire(...args);
    delivery = wire(...args);
    throw new Error("Start timed out");
  };
  await sync(a);
  expect(start).toHaveBeenCalledOnce();
  await a.d.ui({ op: "cancel", id });
  await sync(a);
  expect(a.d.state().jobs[0].pending).toBe("stop");
  resume();
  await delivery;
  restart(a);
  connect(a, b);
  await sync(a);
  expect(a.d.state().jobs[0]).toMatchObject({ status: "stopped", pending: undefined });
  expect(start).toHaveBeenCalledOnce();
});

it("preserves an active member's removal relayed before its target's introduction", async () => {
  const [a, b, c, d] = await Promise.all(["a", "b", "c", "d"].map(mac));
  connect(a, b, c, d);
  await link(a, b);
  await link(a, c);
  await sync(b, c);
  c.online = false;
  await link(a, d);
  const stale = log(d);
  const target = d.d.state().id;
  d.online = false;
  await remove(a, d);
  await sync(b);
  a.online = b.online = false;
  c.online = true;
  c.d.remember("private/history", b.d.state().id);
  await remove(c, b);
  expect(c.d.state().lastUsed).toEqual({});
  b.online = true;
  await sync(b);
  expect(b.d.state().group).toBe(false);
  restart(c);
  connect(a, b, c, d);
  expect(mergeGroup(log(c), stale).live.has(target)).toBe(false);
  d.online = true;
  await sync(d);
  expect(d.d.state().group).toBe(false);
  expect(peer(c, d)).toBeUndefined();
});

it("retains a local warning without giving a removed author power to make further removals", async () => {
  const [a, b, c] = await Promise.all(["a", "b", "c"].map(mac));
  connect(a, b, c);
  await link(a, b);
  await link(a, c);
  await sync(b, c);
  a.online = b.online = c.online = false;
  await remove(a, b);
  await remove(c, a);
  a.online = c.online = true;
  await sync(a);
  restart(a);
  expect(a.d.state().group).toBe(false);
  expect(a.d.state().checkRemovals?.[0]).toContain(b.d.state().id.slice(0, 8));
  expect(peer(c, b)).toBeDefined();
  await remove(c, b);
  expect(peer(c, b)).toBeUndefined();
});

it("rejects removals signed only by excluded introductions even when a trusted peer relays them", async () => {
  const [a, b, c, d] = await Promise.all(["a", "b", "c", "d"].map(mac));
  connect(a, b, c, d);
  await link(a, b);
  await link(a, c);
  await sync(b, c);
  a.online = false;
  await link(b, d);
  await remove(d, a);
  await sync(d);
  const relay = log(c);
  expect(peer(c, a)).toBeUndefined();
  b.online = false;
  await remove(a, b);
  const here = log(a);
  const merged = mergeGroup(here, relay);
  expect(merged.live.has(a.d.state().id)).toBe(true);
  expect(merged.live.has(d.d.state().id)).toBe(false);
  // C already accepted a removal while D was a member. A later conflict
  // must never automatically give A access to C again.
  expect(mergeGroup(relay, here).live.has(a.d.state().id)).toBe(false);
});

it.each([true, false])("retains witnessed descendants when removing two intermediaries (youngest first %s)", async youngestFirst => {
  const [a, b, c, d] = await Promise.all(["a", "b", "c", "d"].map(mac));
  connect(a, b, c, d);
  await link(a, b);
  await link(b, c);
  await link(c, d);
  await sync(d, a, b, c);
  for (const m of [a, b, c, d]) expect(m.d.state().peers).toHaveLength(3);
  b.online = c.online = d.online = false;
  for (const m of youngestFirst ? [c, b] : [b, c]) await remove(a, m);
  restart(a);
  connect(a, b, c, d);
  d.online = true;
  await sync(d, a);
  for (const m of [a, d]) expect(m.d.state().peers).toHaveLength(1);
  expect(peer(a, d)?.directory?.control).toBe(true);
  expect(peer(d, a)?.directory?.control).toBe(true);
});

it("remembers a local user start and live local delegation after preferring a linked checkout", async () => {
  const [a, b] = await Promise.all(["a", "b"].map(mac));
  for (const m of [a, b]) {
    sh(m.repo, "remote", "add", "origin", "https://github.com/acme/app.git");
    await m.backend.createThread({ projectId: m.project.id, workspace: "local", prompt: "hello" });
  }
  connect(a, b);
  await link(a, b);
  await sync(a);
  const input = { projectId: a.project.id, workspace: "local", prompt: "slow" } as const;
  const lead = await a.backend.createThread(input);
  const route = () => a.d.inspect(lead.id, { project: "acme/app" }).route?.device;
  a.d.remember("acme/app", b.d.state().id);
  expect(route()).toBe(b.d.state().id);
  await a.backend.createThread({ ...input, fromUser: true });
  expect(route()).toBe(a.d.state().id);
  restart(a);
  connect(a, b);
  await sync(a);
  expect(peer(a, b)?.online).toBe(true);
  expect(route()).toBe(a.d.state().id);
  a.d.remember("acme/app", b.d.state().id);
  await a.backend.createThread(input, lead.id);
  expect(route()).toBe(a.d.state().id);
});

it("renews an approval alert on wake and ignores a dismissal queued before the reminder", async () => {
  const [a, b, c] = await Promise.all(["a", "b", "c"].map(mac));
  connect(a, b, c);
  await link(a, b);
  await link(a, c);
  const thread = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "question" });
  await waitFor(() => !!a.backend.pendingApprovals().length, "question");
  await sync(b, c);
  for (const m of [b, c]) {
    const alert = m.events.find(e => e.type === "paired-attention");
    if (alert?.type !== "paired-attention") throw new Error("Missing question alert");
    m.d.dismissRemote(alert.threadId);
  }
  await sync(b);
  expect(peer(b, a)?.directory?.dismissed?.[thread.id]).toContain("approval:");
  const host = peer(b, a)!;
  const target = { op: "thread", device: host.device!, trustId: host.trustId!, grant: host.directory!.grant } as const;
  const read = async () => (await b.d.ui({ ...target, request: { kind: "read", id: thread.id, after: 0 } })).conversation!;
  const original = await read();
  const dismiss = (wake?: string) => b.d.ui({ ...target,
    request: { kind: "dismiss", id: thread.id, approval: original.approvals[0].id, wake } });
  a.backend.snoozeThread(thread.id, 60);
  a.backend.unsnoozeThread(thread.id);
  await expect(dismiss(original.wake)).rejects.toThrow(/changed/);
  await sync(c, b);
  for (const m of [b, c]) {
    expect(peer(m, a)?.directory?.dismissed?.[thread.id]).toBeUndefined();
    expect(m.events.filter(e => e.type === "paired-attention")).toHaveLength(2);
  }
  await dismiss((await read()).wake);
  await sync(c);
  expect(peer(c, a)?.directory?.dismissed?.[thread.id]).toContain("approval:");
  expect(a.backend.pendingApprovals()).toHaveLength(1);
});

it("batches the owning Mac's focus updates once per authorized peer through reconnect and restart", async () => {
  const [a, b, c] = await Promise.all(["a", "b", "c"].map(mac));
  connect(a, b, c);
  await link(a, b);
  await link(a, c);
  await a.backend.updateSettings({ attentionMode: "focus", alertPreview: false });
  await c.backend.updateSettings({ attentionMode: "focus" });
  for (const prompt of ["first", "second"]) {
    const t = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt });
    await waitFor(() => !!a.thread(t.id)?.attentionAt, "held alert");
  }
  const alerts = (m: Mac) => m.events.filter(e => e.type === "paired-attention");
  await sync(b, c);
  expect(alerts(b)).toEqual([]);
  b.online = false;
  await a.backend.updateSettings({ attentionMode: "normal" });
  await sync(b, c);
  expect(alerts(c)).toEqual([]);
  b.online = true;
  await c.backend.updateSettings({ attentionMode: "normal" });
  await sync(b, c);
  restart(b);
  connect(a, b, c);
  await sync(b, c, b);
  for (const m of [b, c]) expect(alerts(m)).toMatchObject([{ recap: true, hidden: true }]);
});

it("holds a linked computer's results and requests while the user sleeps, here or there", async () => {
  const [a, b, c] = await Promise.all(["owner", "asleep", "awake"].map(mac));
  connect(a, b, c);
  await link(a, b);
  await link(a, c);
  await b.backend.updateSettings({ sleepingSince: 1 });
  const alerts = (m: Mac) => m.events.filter(e => e.type === "paired-attention");
  await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "question" });
  await waitFor(() => !!a.backend.pendingApprovals().length, "question");
  const done = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "first" });
  await waitFor(() => !!a.thread(done.id)?.attentionAt, "result");
  await sync(b, c);
  expect([alerts(b).length, alerts(c).length]).toEqual([0, 2]);
  // Letting notifications through sends them like turning it off does.
  await b.backend.updateSettings({ sleepAlerts: true });
  expect(alerts(b)).toMatchObject([{ recap: true, members: [{}, {}] }]);
  await b.backend.updateSettings({ sleepingSince: null, sleepAlerts: false });
  expect(alerts(b)).toHaveLength(1);
  // Asleep on the computer that runs the thread, its alerts wait on every one.
  await a.backend.updateSettings({ sleepingSince: 1 });
  const later = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "second" });
  await waitFor(() => !!a.thread(later.id)?.attentionAt, "held result");
  await sync(b, c);
  expect([alerts(b).length, alerts(c).length]).toEqual([1, 2]);
});

it("keeps holding a linked computer's results when the user wakes into Focus", async () => {
  const [a, b] = await Promise.all(["owner", "asleep"].map(mac));
  connect(a, b);
  await link(a, b);
  await b.backend.updateSettings({ attentionMode: "focus", sleepingSince: 1 });
  const alerts = () => b.events.filter(e => e.type === "paired-attention");
  const done = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "first" });
  await waitFor(() => !!a.thread(done.id)?.attentionAt, "result");
  await sync(b);
  await b.backend.updateSettings({ sleepingSince: null });
  await sync(b);
  expect(alerts()).toEqual([]);
  await b.backend.updateSettings({ attentionMode: "normal" });
  expect(alerts()).toMatchObject([{ recap: true }]);
});

it("withdraws paired previews without replaying consumed results after temporary suppression", async () => {
  const a = await mac("owner"), b = await mac("peer");
  connect(a, b);
  await link(a, b);
  const t = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "first" });
  await waitFor(() => !!a.thread(t.id)?.attentionAt, "result");
  await sync(b);
  expect(b.events.filter(e => e.type === "paired-attention")).toHaveLength(1);
  await a.backend.updateSettings({ alertPreview: false });
  await sync(b);
  expect(b.events.filter(e => e.type === "paired-clear")).toHaveLength(1);
  await a.backend.updateSettings({ attentionMode: "focus" });
  await sync(b);
  await a.backend.updateSettings({ attentionMode: "normal" });
  await sync(b);
  expect(b.events.filter(e => e.type === "paired-attention")).toHaveLength(1);
});

it("retains held stamps across overlapping focus periods and dismisses each matching member", async () => {
  const a = await mac("origin"), b = await mac("receiver");
  connect(a, b);
  await link(a, b);
  await b.backend.updateSettings({ attentionMode: "focus" });
  for (const prompt of ["one", "two"]) {
    const t = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt });
    await waitFor(() => !!a.thread(t.id)?.attentionAt, "result");
  }
  await sync(b);
  await a.backend.updateSettings({ attentionMode: "focus" });
  await sync(b);
  await b.backend.updateSettings({ attentionMode: "normal" });
  await sync(b);
  await a.backend.updateSettings({ attentionMode: "normal" });
  await sync(b);
  const events = b.events.filter(e => e.type === "paired-attention");
  expect(events).toHaveLength(1);
  expect(events[0].members).toHaveLength(2);
  for (const { threadId, stamp } of events[0].members!) b.d.dismissRemote(threadId, stamp);
  await sync(b);
  expect(Object.keys(peer(b, a)!.directory!.dismissed!)).toHaveLength(2);
});

it("combines local and two fresh linked sources when the receiving Mac leaves focus", async () => {
  const [a, b, c] = await Promise.all(["receiver", "first", "second"].map(mac));
  connect(a, b, c);
  await link(a, b);
  await link(a, c);
  await a.backend.updateSettings({ attentionMode: "focus" });
  for (const m of [a, b, c]) {
    const t = await m.backend.createThread({ projectId: m.project.id, workspace: "local", prompt: "hello" });
    await waitFor(() => !!m.thread(t.id)?.attentionAt, "unread result");
  }
  await sync(a);
  await a.backend.updateSettings({ attentionMode: "normal" });
  await sync(a);
  const events = a.events.filter(e => e.type === "thread-attention" || e.type === "paired-attention");
  expect(events).toHaveLength(1);
  expect(events[0].members).toHaveLength(3);
  expect(events[0].members?.filter(m => m.threadId.startsWith("paired/"))).toHaveLength(2);
});

it("never replays a consumed catch-up after disabling and re-enabling its home", async () => {
  const a = await mac("owner"), b = await mac("peer");
  connect(a, b);
  await link(a, b);
  await a.backend.updateSettings({ attentionMode: "focus" });
  const assistant = await a.backend.createAssistant({});
  a.backend.sendUserMessage(assistant.id, "hello");
  await waitFor(() => !!a.thread(assistant.id)?.attentionAt, "unread result");
  await a.backend.updateSettings({ attentionMode: "normal" });
  await sync(b);
  await a.backend.manageAssistant(assistant.id, "disable");
  await sync(b);
  await a.backend.manageAssistant(assistant.id, "enable");
  await sync(b);
  expect(b.events.filter(e => e.type === "paired-attention")).toHaveLength(1);
});

it.each([false, true])("groups held peers and newly released recaps after an offline focus exit (owner focus %s)", async ownerFocus => {
  const [a, b, c] = await Promise.all(["receiver", "first", "second"].map(mac));
  connect(a, b, c);
  await link(a, b);
  await link(a, c);
  await a.backend.updateSettings({ attentionMode: "focus" });
  if (ownerFocus) await c.backend.updateSettings({ attentionMode: "focus" });
  for (const m of [b, c]) {
    const t = await m.backend.createThread({ projectId: m.project.id, workspace: "local", prompt: "hello" });
    await waitFor(() => !!m.thread(t.id)?.attentionAt, "result");
  }
  await sync(a);
  a.online = false;
  await sync(a);
  await a.backend.updateSettings({ attentionMode: "normal" });
  expect(a.events.filter(e => e.type === "paired-attention")).toHaveLength(0);
  if (ownerFocus) await c.backend.updateSettings({ attentionMode: "normal" });
  a.online = true;
  await sync(a, a);
  const events = a.events.filter(e => e.type === "paired-attention");
  expect(events).toHaveLength(1);
  expect(events[0].members).toHaveLength(2);
});

it("shares an overlapping paired directory refresh with the mode switch", async () => {
  const a = await mac("receiver"), b = await mac("sender");
  connect(a, b);
  await link(a, b);
  await a.backend.updateSettings({ attentionMode: "focus" });
  for (const m of [a, b]) {
    const t = await m.backend.createThread({ projectId: m.project.id, workspace: "local", prompt: "hello" });
    await waitFor(() => !!m.thread(t.id)?.attentionAt, "result");
  }
  await sync(a);
  const wire = a.d.transport;
  let resume!: () => void;
  const delay = new Promise<void>(resolve => { resume = resolve; });
  let queries = 0;
  a.d.transport = async (...args) => {
    if (args[1] === "human") {
      queries++;
      await delay;
    }
    return wire(...args);
  };
  const polling = a.d.poll();
  await waitFor(() => queries > 0, "directory request");
  const switching = a.backend.updateSettings({ attentionMode: "normal" });
  resume();
  await Promise.all([polling, switching]);
  expect(queries).toBe(1);
  await sync(a);
  const events = a.events.filter(e => e.type === "thread-attention" || e.type === "paired-attention");
  expect(events).toHaveLength(1);
  expect(events[0].members).toHaveLength(2);
});

it("includes an owner catch-up released since the last snapshot when the receiver leaves focus", async () => {
  const a = await mac("receiver"), b = await mac("sender");
  connect(a, b);
  await link(a, b);
  for (const m of [a, b]) {
    await m.backend.updateSettings({ attentionMode: "focus" });
    const t = await m.backend.createThread({ projectId: m.project.id, workspace: "local", prompt: "hello" });
    await waitFor(() => !!m.thread(t.id)?.attentionAt, "result");
  }
  await sync(a);
  await b.backend.updateSettings({ attentionMode: "normal" });
  await a.backend.updateSettings({ attentionMode: "normal" });
  await sync(a);
  const events = a.events.filter(e => e.type === "thread-attention" || e.type === "paired-attention");
  expect(events).toHaveLength(1);
  expect(events[0].members).toHaveLength(2);
});

it.each(["highlight", "alert"] as const)("retains %s for a snoozed Focus result across mode exit and manual wake", async delivery => {
  const a = await mac("owner"), b = await mac("receiver");
  connect(a, b);
  await link(a, b);
  const t = await a.backend.createAssistant({});
  await a.backend.updateSettings({ attentionMode: "focus", routineUpdates: { [t.projectId]: delivery } });
  a.backend.sendUserMessage(t.id, "hello");
  await waitFor(() => !!a.thread(t.id)?.attentionAt, "unread");
  a.backend.snoozeThread(t.id, 60);
  await a.backend.updateSettings({ attentionMode: "normal" });
  await sync(b);
  expect(a.events.some(e => e.type === "thread-attention")).toBe(false);
  a.backend.unsnoozeThread(t.id);
  await sync(b, b);
  expect(a.events.filter(e => e.type === "thread-attention")).toHaveLength(delivery === "alert" ? 1 : 0);
  expect(b.events.filter(e => e.type === "paired-attention")).toHaveLength(delivery === "alert" ? 1 : 0);
  // A manual wake of the same unread result must not replay the receipt.
  a.backend.snoozeThread(t.id, 60);
  await sync(b);
  a.backend.unsnoozeThread(t.id);
  await sync(b);
  expect(b.events.filter(e => e.type === "paired-attention")).toHaveLength(delivery === "alert" ? 1 : 0);
});

it("withdraws a linked catch-up before announcing a replacement received in the same poll", async () => {
  const a = await mac("owner"), b = await mac("receiver");
  connect(a, b);
  await link(a, b);
  await b.backend.updateSettings({ attentionMode: "focus" });
  const t = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "hello" });
  await waitFor(() => !!a.thread(t.id)?.attentionAt, "first result");
  await sync(b);
  await b.backend.updateSettings({ attentionMode: "normal" });
  expect(b.events.filter(e => e.type === "paired-attention")).toMatchObject([{ recap: true }]);
  const first = a.thread(t.id)!.attentionAt;
  const before = b.events.length;
  a.backend.sendUserMessage(t.id, "next");
  await waitFor(() => !!a.thread(t.id)?.attentionAt && a.thread(t.id)?.attentionAt !== first, "replacement");
  await sync(b);
  expect(b.events.slice(before).filter(e => e.type === "paired-clear" || e.type === "paired-attention")
    .map(e => e.type)).toEqual(["paired-clear", "paired-attention"]);
});
