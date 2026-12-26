import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { RemovedFeature } from "@shared/removed";
import type { BeadDraft } from "./beadDrafts";
import { RemovedFeatures, toTell } from "./RemovedNotice";

const text = (removed: RemovedFeature[], unsent?: BeadDraft[]) =>
  renderToStaticMarkup(createElement(RemovedFeatures, { removed, unsent })).replace(/<[^>]+>/g, " ");
const beads: RemovedFeature = { feature: "beads", projects: ["demo", "site"], links: [{ thread: "Fix login", task: "demo-1" }] };
const typed = [{ key: "new:p:demo-1", task: "demo-1", text: "Be careful" }];

it("says where Beads tasks are now, which projects used them and which threads were linked", () => {
  const all = text([beads]);
  expect(all).toContain("Your tasks are safe in each project’s folder");
  expect(all).toContain("Projects that used it: demo and site.");
  expect(all).toContain("Fix login (demo-1)");
  expect(all).not.toContain("hadn’t sent");
  const none = text([{ ...beads, projects: [], links: [] }]);
  expect(none).not.toMatch(/Projects that used it|linked/);
});

it("offers unsent text to copy, even after another device dismissed the notice", () => {
  const told = toTell([], typed);
  expect(told).toEqual([{ feature: "beads", projects: [], links: [] }]);
  expect(text(told, typed)).toMatch(/Thread for demo-1.*Copy.*Be careful/);
  expect(toTell([beads], typed)).toEqual([beads]);
  expect(toTell([], [])).toEqual([]);
});

it("doesn't open for a feature only a newer Nimis knows it removed", () => {
  expect(toTell([{ feature: "later" } as unknown as RemovedFeature, beads], [])).toEqual([beads]);
});
