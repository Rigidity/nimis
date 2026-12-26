import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { RemovedFeature } from "@shared/removed";
import { RemovedFeatures } from "./RemovedNotice";

const text = (removed: RemovedFeature[]) => renderToStaticMarkup(createElement(RemovedFeatures, { removed })).replace(/<[^>]+>/g, " ");

it("says where Beads tasks are now, which projects used them and which threads were linked", () => {
  const both = text([{ feature: "beads", projects: ["demo", "site"], links: [{ thread: "Fix login", task: "demo-1" }] }]);
  expect(both).toContain("Your tasks are safe in each project’s folder");
  expect(both).toContain("You had this on in demo and site.");
  expect(both).toContain("Fix login (demo-1)");
  expect(text([{ feature: "beads", projects: ["demo"], links: [] }])).not.toContain("linked");
  expect(text([{ feature: "beads", projects: [], links: [{ thread: "Fix login", task: "demo-1" }] }])).not.toContain("You had this on");
});

it("shows nothing for a feature only a newer Nimis knows it removed", () => {
  expect(text([{ feature: "later" } as unknown as RemovedFeature]).trim()).toBe("");
});
