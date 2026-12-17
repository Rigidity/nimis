import { expect, it } from "vitest";
import { generalTasks, type Project, type Thread } from "@shared/types";
import type { DesktopState } from "@shared/desktop";
import { machines, organize } from "./sidebarLayout";

const projects = [{ id: "repo", name: "demo" } as Project, generalTasks];
const threads = ["one", "two"].map(id => ({ id, projectId: "repo", settledAt: null, snoozedUntil: null, createdAt: 10 } as Thread));
it("retains per-Mac order and pins inactive destinations independently of Recent", () => {
  const layout = { orders: { a: [generalTasks.id, "repo"], "a/threads": ["two", "one"] },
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
  expect(machines([a, { ...b, online: false }], order).map(m => m.name)).toEqual(["This Mac", "Studio"]);
  expect(machines([a, b], order).map(m => m.name)).toEqual(["Studio · b", "This Mac", "Studio · a"]);
});

import { projectLabels } from "./threadTree";
it("keeps the synthetic label on a Mac with a repository named No project", () => {
  const labels = projectLabels([{ ...generalTasks, id: "repo", path: "/work/repo" }, generalTasks]);
  expect(labels.get(generalTasks.id)).toBe("No project");
  expect(labels.get("repo")).toBe("work/repo");
});
