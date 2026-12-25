import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { type ComputerStats, type DesktopState, STATS_FEATURE } from "@shared/desktop";
import type { Project, Thread } from "@shared/types";
import { loadHint, pollStats, statsStatus } from "./computerStats";
import { ComputerDisplay, Computers } from "./dashboard/Computers";
import { RunOn } from "./PairedConversation";

const gb = 1024 ** 3;
const stats: ComputerStats = {
  cpu: 36.2, ram: { used: 8 * gb, total: 16 * gb }, disk: { free: 64 * gb, total: 256 * gb },
  details: { io: { read: 1024, write: 0 }, busiest: [{ id: "t", ram: gb, cpu: 0.1 }, { id: "gone", ram: 42, cpu: 33 }], waiting: ["gone", "t"] },
};
const offline = { device: "b", trustId: "second", online: false, features: [] } as unknown as DesktopState;
const computer = { id: "local", name: "This computer", open: vi.fn(), threads: [{ id: "t", title: "Run tests" } as Thread] };

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("shows multiple computers even without work, distinguishing stale, offline, disabled and older peers", () => {
  const old = { ...offline, online: true };
  const page = renderToStaticMarkup(createElement(Computers, { computers: [
    { ...computer, threads: [] }, { ...computer, id: "second", name: "Studio", remote: offline },
    { ...computer, id: "third", name: "Older", remote: old }, { ...computer, id: "fourth", name: "Laptop", failed: true },
  ] }));
  expect(page.match(/aria-expanded="false"/g)).toHaveLength(4);
  for (const text of ["This computer", "Studio", "Offline", "Update Nimis", "Stale"]) expect(page).toContain(text);
  expect(statsStatus({ ...old, peerSharing: "off" })).toBe("Not shared");
  expect(statsStatus({ ...old, peerSharing: "view", features: [STATS_FEATURE] })).toBeUndefined();
});

it("expands to real units, uses only currently visible titles and never substitutes zero for a failed reading", () => {
  const show = (value: ComputerStats, expanded: boolean) => renderToStaticMarkup(createElement(ComputerDisplay, {
    computer, reading: { stats: value }, expanded, toggle: vi.fn(),
  }));
  expect(show(stats, false)).not.toContain("Run tests");
  const page = show(stats, true);
  expect(page.match(/Run tests/g)).toHaveLength(2);
  for (const text of ["aria-expanded=\"true\"", "256.0 GB", "16.0 GB", "1 KB/s read", "0 B/s written", "slot · Updating…", "&lt;1%"]) expect(page).toContain(text);
  expect(page).not.toMatch(/gone|42 B|33%/);
  const pending = show({ ...stats, details: { io: null, busiest: [{ id: "gone", cpu: 1, ram: 7 }], waiting: ["gone"] } }, true);
  expect(pending).toContain("Updating thread list");
  expect(pending).not.toMatch(/slot · 0|No tracked processes|gone/);
  const missing = show({ cpu: null, ram: null, disk: null, details: { io: null, busiest: null, waiting: [] } }, true);
  expect(missing).toContain("Unavailable");
  expect(missing).not.toMatch(/0%|0 B|NaN/);
});

it("keeps native options and a text load hint without changing destination IDs or view-only choices", () => {
  expect(loadHint({ stats })).toBe("CPU 36% · RAM 50%");
  expect(loadHint({ status: "Offline" })).toBe("Offline");
  const local = [{ id: "web", name: "Web" } as Project];
  const state = { ...offline, online: true, name: "Studio", directory: { projects: local, control: false } } as DesktopState;
  const menu = renderToStaticMarkup(createElement(RunOn, { peers: [state], local, localId: "web", here: vi.fn(), there: vi.fn() }));
  expect(menu).toContain('value="local/web"');
  expect(menu).toContain('disabled="" value="second/web"');
  expect(menu).toContain("view only");
  expect(menu).toContain("Update Nimis");
});

it("expires stalled calls and ignores late answers, pauses hidden and stops on unmount", async () => {
  vi.useFakeTimers();
  const doc = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal("document", doc);
  let finish!: (stats: ComputerStats) => void;
  const fetch = vi.fn(async () => stats).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const show = vi.fn();
  const stop = pollStats(fetch, show);
  await vi.advanceTimersByTimeAsync(12_000);
  expect(show.mock.calls).toEqual([[{ status: "Stale" }], [{ stats }]]);
  finish({ ...stats, cpu: 99 });
  await vi.advanceTimersByTimeAsync(0);
  expect(show).toHaveBeenCalledTimes(2);
  doc.hidden = true;
  doc.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(show).toHaveBeenLastCalledWith({ status: "Paused" });
  doc.hidden = false;
  doc.dispatchEvent(new Event("visibilitychange"));
  stop();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(show).toHaveBeenLastCalledWith({ status: "Paused" });
});
