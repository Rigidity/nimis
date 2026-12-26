import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { RemovedFeature } from "@shared/removed";
import type { BeadDraft } from "./beadDrafts";
import { drafts } from "./drafts";
import { deletes, dismissNotice, RemovedFeatures, toTell } from "./RemovedNotice";
import { snippetsFile, unsavedSnippet } from "./snippets";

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

it("says what changed for re-reviews that posted and an earlier handoff", () => {
  expect(text([{ feature: "re-review-posts" }])).toMatch(/no longer post.*report it in their thread/);
  expect(text([{ feature: "handoff-percent", percent: 50 }])).toMatch(/at 50% of its context.*now does at 75%.*use more of your plan/);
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

const snippets = { feature: "snippets", snippets: [{ name: "Tests", project: null, text: "Run the {{which}} tests\n  twice" }, { name: "Ship", project: "demo", text: "# Ship it" }] } satisfies RemovedFeature;

it("gives back snippets to copy or save, and knows that dismissing the notice deletes them", () => {
  expect(text([snippets])).toMatch(/kept until you choose to delete them.*Save all as a file.*Copy all.*Tests.*Copy.*Run the \{\{which\}\} tests\n {2}twice.*Ship \(demo\).*# Ship it/s);
  expect(snippetsFile(snippets.snippets)).toBe("# Nimis snippets\n\n## Tests\n\nRun the {{which}} tests\n  twice\n\n## Ship (demo)\n\n# Ship it\n");
  expect(deletes([beads], [])).toEqual([]);
  expect(deletes([beads], typed)).toEqual(["unsent text"]);
  expect(deletes([snippets], [])).toEqual(["snippets"]);
  expect(deletes([beads, snippets], typed)).toEqual(["unsent text", "snippets"]);
});

it("gives back a snippet that was still being written on this device", async () => {
  expect(unsavedSnippet()).toBeUndefined();
  drafts.set("template:snippet", JSON.stringify({ fields: { name: "Half" }, was: {} }));
  expect(unsavedSnippet()).toBeUndefined();
  drafts.set("template:snippet", JSON.stringify({ fields: { text: "Do it" }, was: {} }));
  expect(unsavedSnippet()).toEqual({ name: "Not saved yet", project: null, text: "Do it" });
  drafts.set("template:snippet", JSON.stringify({ fields: { name: "Half", text: "Do it" }, was: {} }));
  const half = { name: "Half (not saved yet)", project: null, text: "Do it" };
  expect(toTell([], [], unsavedSnippet())).toEqual([{ feature: "snippets", snippets: [half] }]);
  expect(toTell([snippets], [], half)).toEqual([{ feature: "snippets", snippets: [...snippets.snippets, half] }]);
  vi.stubGlobal("window", { nimis: { dismissRemovedFeatures: vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined) } });
  await expect(dismissNotice([snippets], [], half)).rejects.toThrow("offline");
  expect(unsavedSnippet()).toEqual(half);
  // Changed in another tab since the notice opened.
  await dismissNotice([snippets], [], { ...half, text: "Do" });
  expect(unsavedSnippet()).toEqual(half);
  await dismissNotice([snippets], [], half);
  expect(unsavedSnippet()).toBeUndefined();
  vi.unstubAllGlobals();
});
