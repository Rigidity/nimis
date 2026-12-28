import { expect, it } from "vitest";
import { generalTasks, type Project, type Thread } from "@shared/types";
import { desktopName, type DesktopState } from "@shared/desktop";
import { defaultAssistantHome } from "./assistantHome";
import { ASSISTANT_ORDER, draftsKey, linkedNeeds, machines, ordered, organize, searchMacs, withAssistantOrder } from "./sidebarLayout";

const projects = [{ id: "repo", name: "demo" } as Project, generalTasks];
const threads = ["one", "two"].map(id => ({ id, projectId: "repo", settledAt: null, snoozedUntil: null, createdAt: 10 } as Thread));
it("retains per-Mac order and pins inactive destinations independently of Recent", () => {
  const layout = { orders: { a: [generalTasks.id, "repo"], "a/threads/repo": ["two", "one"] },
    flags: { ["a/pin/" + generalTasks.id]: true, "a/fold/repo": true } };
  const a = organize(layout, "a", projects, threads, false);
  expect(a.main.map(g => g.project?.id)).toEqual([generalTasks.id, "repo"]);
  expect(a.main[1].active).toEqual([]);
  expect(organize(layout, "a", projects, threads, true).main[0].activeThreads.map(t => t.id)).toEqual(["two", "one"]);
  const b = organize(layout, "b", projects, threads, false);
  expect(b.more[0].project?.id).toBe(generalTasks.id);
  expect(b.main[0].activeThreads).toEqual(threads);
});
it("orders assistants apart from projects and threads, without changing the default one", () => {
  const homes = ["a", "b", "c"].map(id => ({ id, name: id, assistant: true, ...(id === "b" && { defaultAssistant: true }) } as Project));
  const repos = ["repo", "other"].map(id => ({ id, name: id } as Project));
  const source = [homes[0], repos[0], homes[1], homes[2], repos[1]];
  const primaries = homes.map(p => ({ ...threads[0], id: p.id + "-thread", projectId: p.id, assistant: true } as Thread));
  const rows = [primaries[1], threads[0], primaries[0], threads[1], primaries[2]];
  const show = (orders: Record<string, string[]>) => {
    const { projects, threads: listed } = organize({ orders, flags: {} }, "local", source,
      withAssistantOrder(rows, ordered(source, orders[ASSISTANT_ORDER])), false);
    return { projects: projects.map(p => p.id), assistants: listed.filter(t => t.assistant).map(t => t.projectId),
      threads: listed.filter(t => !t.assistant).map(t => t.id) };
  };
  const plain = { projects: ["repo", "other"], assistants: ["a", "b", "c"], threads: ["one", "two"] };
  expect(show({})).toEqual(plain);
  const order = ["c", "a", "b"];
  expect(show({ [ASSISTANT_ORDER]: order })).toEqual({ ...plain, assistants: order });
  expect(show({ local: ["other", "repo"] })).toEqual({ ...plain, projects: ["other", "repo"] });
  // Before any drag they follow their homes. A removed assistant is skipped and one the order doesn't know goes last.
  expect(show({ [ASSISTANT_ORDER]: ["gone", "c", "a"] })).toEqual({ ...plain, assistants: ["c", "a", "b"] });
  for (const ids of [["a", "b", "c"], ["c", "b", "a"], ["c"]]) {
    expect(defaultAssistantHome(ordered(source, ids), { assistantProfiles: true })).toBe("b");
  }
});
it("names an unnamed linked computer without assuming a Mac", () => {
  expect(desktopName({ device: "0123456789" })).toBe("Computer 01234567");
  expect(machines([{ online: false, trustId: "t", device: "0123456789" } as DesktopState]).map(m => m.name)).toEqual(["This computer", "Computer"]);
});
it("restores reconnecting Macs in saved order and disambiguates only duplicate names", () => {
  const peer = (id: string) => ({ device: id, trustId: id, online: true, name: "Studio", directory: { projects, threads } } as DesktopState);
  const a = peer("a"), b = peer("b");
  const order = ["b", "local", "a"];
  // An offline Mac keeps its place with a status line, but its directory isn't listed until it reconnects.
  const offline = machines([a, { ...b, online: false }], order);
  expect(offline.map(m => [m.name, !!m.host])).toEqual([["Studio · b", false], ["This computer", false], ["Studio · a", true]]);
  expect(machines([a, b], order).map(m => m.name)).toEqual(["Studio · b", "This computer", "Studio · a"]);
});

import { projectLabels } from "./threadTree";
it("keeps the synthetic label on a Mac with a repository named No project", () => {
  const labels = projectLabels([{ ...generalTasks, id: "repo", path: "/work/repo" }, generalTasks]);
  expect(labels.get(generalTasks.id)).toBe("No project");
  expect(labels.get("repo")).toBe("work/repo");
});

it("keeps new work above manually sorted threads", () => {
  const layout = { orders: { "a/threads/repo": ["two", "one"] }, flags: {} };
  const result = organize(layout, "a", projects, [{ ...threads[0], id: "new" }, ...threads], false);
  expect(result.main[0].activeThreads.map(t => t.id)).toEqual(["new", "two", "one"]);
});

it("uses displayed Mac order for remote-only and mixed searches", () => {
  const peer = { device: "x", trustId: "x", online: true, directory: { projects, threads: [{ ...threads[1], title: "Match" }] } } as DesktopState;
  const macs = machines([peer], ["x", "local"]);
  expect(searchMacs(macs, "match", projects, threads, []).map(m => m.id)).toEqual(["x"]);
  const local = [{ threadId: "one", title: true, hits: [], hitCount: 0, links: [] }];
  expect(searchMacs(macs, "match", projects, threads, local).map(m => m.first?.threadId)).toEqual(["two", "one"]);
});

it("preserves the viewer's order when the owner wakes or restores a thread at the top", () => {
  const layout = { orders: { "a/threads/repo": ["two", "one"] }, flags: {} };
  for (const inactive of [{ snoozedUntil: 100 }, { settledAt: 100 }]) {
    const hidden = organize(layout, "a", projects, [{ ...threads[0], ...inactive }, threads[1]], false);
    expect(hidden.main[0].activeThreads).toEqual([threads[1]]);
    const restored = organize(layout, "a", projects, threads, false);
    expect(restored.main[0].activeThreads.map(t => t.id)).toEqual(["two", "one"]);
  }
});

import { foldedMacs, macSection, peerStatus } from "./sidebarLayout";
const linked = {
  device: "b", trustId: "t", id: "a", name: "Studio", online: true, features: ["decisions/1"], peerSharing: "legacy",
  jobs: [], projects: [], lan: { enabled: false, discovery: false, addresses: [], discovered: [] },
} as DesktopState;

it("gives every linked Mac a section, and limited ones never borrow this Mac's rows in search", () => {
  const macs = machines([linked, { ...linked, trustId: "u", device: "c", online: false }]);
  expect(macs.map(m => [m.name, !!m.remote, !!m.host])).toEqual([["This computer", false, false], ["Studio · b", true, false], ["Studio · c", true, false]]);
  const local = [{ threadId: "one", title: true, hits: [], hitCount: 0, links: [] }];
  expect(searchMacs(macs, "demo", projects, threads, local).map(m => m.id)).toEqual(["local"]);
  // A full directory with nothing to list gets no section.
  const empty = { ...linked, directory: { projects: [{ id: "home", name: "Home", assistant: true }], threads: [] } } as unknown as DesktopState;
  expect(machines([empty]).map(m => m.id)).toEqual(["local"]);
  // Offline, its cached directory doesn't count: the section stays with its status line.
  expect(machines([{ ...empty, online: false }]).map(m => m.id)).toEqual(["local", "t"]);
});

it("explains why a linked Mac's threads are limited or missing", () => {
  const threadsOn = ["decisions/1", "threads/1"];
  expect(peerStatus(linked, false)).toBe("Latest messages and approvals only. Update both computers for full history.");
  expect(peerStatus({ ...linked, features: threadsOn }, false)).toContain("Enable thread sharing there");
  expect(peerStatus(linked, true)).toBe("Latest messages and approvals only. Open the desktop app for full history.");
  // A phone never gets a directory, so a Mac sharing full history isn't left "Connecting…".
  expect(peerStatus({ ...linked, peerSharing: "control", features: threadsOn }, true)).toBe("Latest messages and approvals only. Open the desktop app for full history.");
  expect(peerStatus(linked, false, { view: {}, stale: true })).toMatch(/^Reconnecting… Latest messages/);
  expect(peerStatus(linked, false, { stale: true })).toMatch(/^Threads unavailable. Check the connection/);
  expect(peerStatus({ ...linked, features: [] }, false)).toBe("Threads unavailable. Update both computers.");
  expect(peerStatus({ ...linked, peerSharing: "control", features: threadsOn }, false)).toBe("Connecting…");
  expect(peerStatus({ ...linked, peerSharing: "view", features: threadsOn }, false)).toBe("Connecting…");
  // A problem means its directory may never come: say so, with the basic list it falls back to.
  expect(peerStatus({ ...linked, peerSharing: "control", features: threadsOn, error: "Incompatible work protocol" }, false))
    .toBe("Incompatible work protocol · Latest messages and approvals only. Update both computers for full history.");
  expect(peerStatus({ ...linked, online: false, error: "Connection refused." }, false)).toBe("Offline · Connection refused.");
  expect(peerStatus({ ...linked, online: false, error: "Offline. Check LAN addresses." }, false)).toBe("Offline. Check LAN addresses.");
  expect(peerStatus({ ...linked, online: false }, false)).toBe("Offline · Threads return once both computers can connect over LAN or Remote access.");
  expect(peerStatus({ ...linked, online: false, peerSharing: "off" }, false)).toContain("Check trust on both computers");
  expect(peerStatus({ ...linked, peerSharing: "off" }, false)).toBe("Not sharing threads with this computer.");
  const directory = { projects: [], threads: [], approvals: [] } as never;
  expect(peerStatus({ ...linked, directory }, false)).toBeUndefined();
});

it("lists only a linked Mac's own projects, rows and decisions in its section", () => {
  const local = { projects, threads, approvals: [{ id: "here" }] as never[] };
  expect(macSection({}, undefined, local)).toBe(local);
  // A basic Mac lists no directory, and never this Mac's projects or rows; its pending count comes from its basic list.
  const basic = macSection({ remote: linked }, { view: { approvals: [{ id: "there" }] as never[] } }, local);
  expect(basic).toEqual({ projects: null, threads: [], approvals: [{ id: "there" }] });
  expect(macSection({ remote: linked }, undefined, local)).toEqual({ projects: null, threads: [], approvals: [] });
  const directory = { projects: [generalTasks], threads: [threads[0]], approvals: [{ id: "dir" }] } as never;
  const host = { ...linked, directory };
  expect(macSection({ remote: host, host }, undefined, local)).toEqual({ projects: [generalTasks], threads: [threads[0]], approvals: [{ id: "dir" }] });
  expect(foldedMacs({ "mac/t": true, "mac/u": false, "local/fold/x": true, "mac/local": true })).toEqual(["t", "local"]);
});
it("counts what waits on the user on linked Macs, from full directories and basic lists", () => {
  const row = (id: string, patch: Partial<Thread>) => ({ ...threads[0], id, status: "idle", attentionAt: null, ...patch }) as Thread;
  const full = { trustId: "full", device: "d1", online: true, name: "Full", directory: { projects, approvals: [{ id: "a1", threadId: "asking" }], tasks: { busy: { subagents: 1, otherTasks: 0 } },
    threads: [row("new", { attentionAt: 5 }), row("quiet", {}), row("busy", { attentionAt: 5 }), row("asking", { status: "awaiting-approval", attentionAt: 5 })] } };
  const basic = { trustId: "basic", device: "d2", online: true, name: "Basic" };
  const macs = machines([full, basic] as unknown as DesktopState[]);
  const limited = { basic: { view: { approvals: [{ id: "a2" }, { id: "a3" }] } } } as unknown as Parameters<typeof linkedNeeds>[1];
  expect(linkedNeeds(macs, limited, () => false)).toBe(4);
  // The thread in front of the user doesn't wait on them.
  expect(linkedNeeds(macs, limited, (trustId, id) => trustId === "full" && id === "new")).toBe(3);
  expect(linkedNeeds(macs, limited, (trustId, id) => trustId === "full" && id === "asking")).toBe(3);
  expect(linkedNeeds(machines([]), {}, () => false)).toBe(0);
});

it("keeps what's typed for a linked computer until its pairing or thread sharing changes", () => {
  const peer = { trustId: "t", online: true, peerSharing: "control", features: ["threads/1"], directory: { grant: "one" } } as unknown as DesktopState;
  const key = draftsKey(peer);
  expect(key).toBeTruthy();
  // It restarts: offline, then connected without its threads yet, then listing them under a new grant.
  expect(draftsKey({ ...peer, online: false, directory: undefined })).toBe(key);
  expect(draftsKey({ ...peer, directory: undefined })).toBe(key);
  expect(draftsKey({ ...peer, directory: undefined, error: "Timed out" })).toBe(key);
  expect(draftsKey({ ...peer, directory: { grant: "two" } } as unknown as DesktopState)).toBe(key);
  expect(draftsKey({ ...peer, trustId: "again" })).not.toBe(key);
  // A computer sharing only the basic level still has questions to answer.
  const basic = { ...peer, directory: undefined, peerSharing: "legacy" } as DesktopState;
  expect(draftsKey(basic)).toBeTruthy();
  expect(draftsKey(basic)).not.toBe(key);
  expect(draftsKey({ ...basic, online: false })).toBe(draftsKey(basic));
  // Turned off there, whether we heard it or were refused and so count it as offline.
  for (const online of [true, false]) expect(draftsKey({ ...peer, online, directory: undefined, peerSharing: "off" })).toBe("");
  expect(draftsKey(undefined)).toBe("");
});

it("lifts pinned children above folds and restores nesting and manual order on unpin", () => {
  const rows = [...threads, { ...threads[0], id: "child", parentId: "two" }];
  const layout = { flags: { "peer/thread-pin/child": true }, orders: { "peer/threads/repo": ["two", "child", "one"] } };
  const group = (mac: string) => organize(layout, mac, projects, rows, false).main[0];
  expect(group("peer").active.map(n => n.thread.id)).toEqual(["child", "two", "one"]);
  expect(group("peer").active[1].children).toEqual([]);
  expect(group("local").active.map(n => n.thread.id)).toEqual(["one", "two"]);
  layout.flags["peer/thread-pin/child"] = false;
  expect(group("peer").active.map(n => n.thread.id)).toEqual(["two", "one"]);
  expect(group("peer").active[0].children[0].thread.id).toBe("child");
});

it("puts pins before newer Recent threads without revealing missing, snoozed or settled rows", () => {
  const rows = [...threads, { ...threads[0], projectId: generalTasks.id, id: "new", createdAt: 20 },
    { ...threads[0], id: "done", settledAt: 3 }, { ...threads[0], id: "later", snoozedUntil: 5 }];
  const flags = Object.fromEntries(["two", "done", "later", "missing"].map(id => ["local/thread-pin/" + id, true]));
  const recent = () => organize({ flags, orders: {} }, "local", projects, rows, true).main[0];
  expect(recent().activeThreads.map(t => t.id)).toEqual(["two", "new", "one"]);
  expect(recent().snoozed.map(t => t.id)).toEqual(["later"]);
  expect(recent().settled.map(t => t.id)).toEqual(["done"]);
  flags["local/thread-pin/two"] = false;
  expect(recent().activeThreads.map(t => t.id)).toEqual(["new", "one", "two"]);
});
