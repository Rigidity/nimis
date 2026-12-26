import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { RemovedFeature } from "@shared/removed";
import type { BeadDraft } from "./beadDrafts";
import { drafts } from "./drafts";
import { dismissNotice, RemovedFeatures, toTell } from "./RemovedNotice";

const text = (removed: RemovedFeature[], unsent?: (BeadDraft & { project?: string })[]) =>
  renderToStaticMarkup(createElement(RemovedFeatures, { removed, unsent })).replace(/<[^>]+>/g, " ");
const beads: RemovedFeature = { feature: "beads", projects: ["demo", "site"], links: [{ thread: "Fix login", task: "demo-1" }] };
const typed = [{ key: "new:p:demo-1", projectId: "p", project: "demo", task: "demo-1", text: "Be careful" }];

it("says where Beads tasks are now, which projects used them and which threads were linked", () => {
  const all = text([beads]);
  expect(all).toContain("Your tasks are safe in each project’s folder");
  expect(all).toContain("Projects that used it: demo and site.");
  expect(all).toContain("Fix login (demo-1)");
  expect(all).not.toContain("hadn’t sent");
  const none = text([{ ...beads, projects: [], links: [] }]);
  expect(none).not.toMatch(/Projects that used it|linked/);
});

it("lists the updates from GitHub that hadn't arrived", () => {
  const all = text([{ feature: "github-updates", projects: ["demo"], waiting: ['GitHub acme/app: new issue #12 "Dates".', "GitHub: 2 more not listed."] }]);
  expect(all).toMatch(/Projects that used it: demo\..*hadn’t reached your assistant.* acme\/app: new issue #12 .*2 more not listed\./);
  expect(all).not.toContain("GitHub acme");
  expect(text([{ feature: "github-updates", projects: [], waiting: [] }])).not.toMatch(/Projects that used it|hadn’t reached/);
});

it("lists the paused briefings and says what resuming one does", () => {
  const all = text([{ feature: "briefings", schedules: [{ name: "Morning briefing", project: "demo" }, { name: "Releases", project: "site" }] }]);
  expect(all).toMatch(/These are paused.*Morning briefing \(demo\).*Releases \(site\).*sends only its prompt/);
});

it("offers unsent text to copy, even after another device dismissed the notice", () => {
  const told = toTell([], typed);
  expect(told).toEqual([{ feature: "beads", projects: [], links: [] }]);
  expect(text(told, typed)).toMatch(/Thread for demo-1 in demo.*Copy.*Be careful/);
  expect(toTell([beads], typed)).toEqual([beads]);
  expect(toTell([], [])).toEqual([]);
});

it("doesn't open for a feature only a newer Nimis knows it removed", () => {
  expect(toTell([{ feature: "later" } as unknown as RemovedFeature, beads], [])).toEqual([beads]);
});

it("deletes unsent text only once Nimis has forgotten the notice", async () => {
  const dismissRemovedFeatures = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
  vi.stubGlobal("window", { nimis: { dismissRemovedFeatures } });
  drafts.set("new:p:demo-1", "Be careful");
  await expect(dismissNotice([beads], typed)).rejects.toThrow("offline");
  expect(drafts.get("new:p:demo-1")).toBe("Be careful");
  await dismissNotice([beads], typed);
  expect(dismissRemovedFeatures).toHaveBeenLastCalledWith(["beads"]);
  expect(drafts.get("new:p:demo-1")).toBe("");
  vi.unstubAllGlobals();
});
