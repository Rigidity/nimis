import { describe, expect, it } from "vitest";
import type { DiskWorktree, Project } from "@shared/types";
import { bulkTargets, byProject, diskSize, missingWorktrees, totalSize } from "./diskView";

function wt(path: string, patch: Partial<DiskWorktree> = {}): DiskWorktree {
  return { projectId: "p1", path, branch: null, thread: null, missing: false, locked: false, atRisk: null, unpushed: null, notRemovable: null, ...patch };
}

const settledThread = { id: "t", title: "T", status: "idle" as const, settled: true };
const openThread = { id: "u", title: "U", status: "running" as const, settled: false };

describe("diskSize", () => {
  it("picks a unit", () => {
    expect(diskSize(512)).toBe("512 B");
    expect(diskSize(14 * 1024)).toBe("14 KB");
    expect(diskSize(3.2 * 1024 ** 2)).toBe("3.2 MB");
    expect(diskSize(1.45 * 1024 ** 3)).toBe("1.4 GB");
  });
});

describe("bulkTargets", () => {
  const list = [
    wt("/a"),
    wt("/b", { atRisk: "it has uncommitted changes" }),
    wt("/c", { missing: true, notRemovable: "gone" }),
    wt("/d", { thread: settledThread }),
    wt("/e", { thread: settledThread, notRemovable: "A schedule sends messages to its thread." }),
    wt("/f", { thread: openThread, notRemovable: "Its thread isn't settled." }),
  ];

  it("takes worktrees without a thread that would lose nothing, counting the ones it leaves alone", () => {
    expect(bulkTargets(list, "orphaned")).toEqual({ items: [list[0]], kept: 1 });
  });

  it("takes settled threads' worktrees, never an unsettled thread's", () => {
    expect(bulkTargets(list, "settled")).toEqual({ items: [list[3]], kept: 1 });
  });

  it("lists missing worktrees for pruning, except locked ones", () => {
    expect(missingWorktrees([...list, wt("/g", { missing: true, locked: true })])).toEqual([list[2]]);
  });
});

describe("totalSize", () => {
  it("adds up measured sizes and says when some are still unmeasured", () => {
    const list = [wt("/a"), wt("/b"), wt("/c", { missing: true })];
    expect(totalSize(list, { "/a": { bytes: 10, buildBytes: 4 } })).toEqual({ bytes: 10, buildBytes: 4, partial: true });
    expect(totalSize(list, { "/a": { bytes: 10, buildBytes: 4 }, "/b": "failed" })).toEqual({ bytes: 10, buildBytes: 4, partial: true });
    expect(totalSize(list, { "/a": { bytes: 10, buildBytes: 4 }, "/b": { bytes: 5, buildBytes: 0 } })).toEqual({ bytes: 15, buildBytes: 4, partial: false });
  });
});

describe("byProject", () => {
  it("groups by project in the sidebar's order, with a removed project's last", () => {
    const projects = [{ id: "p2", name: "Two" }, { id: "p1", name: "One" }] as Project[];
    const groups = byProject([wt("/z", { projectId: "p1" }), wt("/y", { projectId: "gone" }), wt("/x", { projectId: "p2" }), wt("/a", { projectId: "p1" })], projects);
    expect(groups.map((g) => [g.projectId, g.project?.name ?? null, g.worktrees.map((w) => w.path)])).toEqual([
      ["p2", "Two", ["/x"]],
      ["p1", "One", ["/a", "/z"]],
      ["gone", null, ["/y"]],
    ]);
  });
});
