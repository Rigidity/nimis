import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { RemovedFeature } from "@shared/removed";
import { RemovedFeatures } from "./RemovedNotice";

const text = (removed: RemovedFeature[]) => renderToStaticMarkup(createElement(RemovedFeatures, { removed })).replace(/<[^>]+>/g, " ");

it("says where Beads tasks are now, and which projects used them", () => {
  const both = text([{ feature: "beads", projects: ["demo", "site"], links: 3 }]);
  expect(both).toContain("Your tasks are untouched, in each project’s .beads folder.");
  expect(both).toContain("It was on for demo and site. 3 threads were linked to a task");
  expect(text([{ feature: "beads", projects: ["demo"], links: 0 }])).not.toContain("linked");
});
