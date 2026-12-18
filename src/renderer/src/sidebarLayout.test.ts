import { expect, it } from "vitest";
import { generalTasks, type Project, type Thread } from "@shared/types";
import type { DesktopState } from "@shared/desktop";
import { machines, organize, searchMacs } from "./sidebarLayout";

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
it("restores reconnecting Macs in saved order and disambiguates only duplicate names", () => {
  const peer = (id: string) => ({ device: id, trustId: id, online: true, name: "Studio", directory: { projects, threads } } as DesktopState);
  const a = peer("a"), b = peer("b");
  const order = ["b", "local", "a"];
  // An offline Mac keeps its place with a status line, but its directory isn't listed until it reconnects.
  const offline = machines([a, { ...b, online: false }], order);
  expect(offline.map(m => [m.name, !!m.host])).toEqual([["Studio · b", false], ["This Mac", false], ["Studio · a", true]]);
  expect(machines([a, b], order).map(m => m.name)).toEqual(["Studio · b", "This Mac", "Studio · a"]);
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
