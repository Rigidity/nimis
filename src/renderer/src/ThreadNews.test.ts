import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ThreadNews } from "./ThreadNews";

it("shows GitHub and worker details in order and flags the pending request", () => {
  const html = renderToStaticMarkup(createElement(ThreadNews, {
    seq: "1", text: "Original message", updates: [
      { github: "Repository update", warning: false },
      { id: "worker", title: "Build", status: "Needs approval", body: "", request: "Run tests?" },
    ],
  }));
  expect(html).toContain("border-l-warning");
  expect(html).toMatch(/Repository update.*Needs approval.*Run tests\?/s);
});

it.each([
  ["Finished", "Finished"], ["Failed", "Failed"], ["Stopped", "Stopped"], ["Needs approval", "Needs approval"], ["Needs answer", "Needs answer"],
  ["Merged", "Merged"], ["Closed", "Closed"], ["Conflicts", "Conflicts"], ["Needs follow-up", "Needs follow-up"],
  ["CI rollup failing (1 failed)", "CI failing (1 failed)"], ["Review decision changes-requested, 2 unresolved", "Review · changes-requested, 2 unresolved"],
])("labels a %s update compactly, with its thread and PR", (status, label) => {
  const rollup = status.startsWith("CI") || status.startsWith("Review") ? { ref: "acme/app#431", head: "abc1234", kind: status.startsWith("CI") ? "ci" as const : "review" as const } : undefined;
  const update = { id: "w", title: "Search fix", status, body: "", ...(rollup ? { rollup } : { pr: "acme/app#431" }) };
  const html = renderToStaticMarkup(createElement(ThreadNews, { seq: "1", text: "Original message", updates: [update] }));
  expect(html).toContain("1 thread update");
  expect(html).toContain(`>${label}</span>`);
  expect(html).toContain("Search fix");
  expect(html).toContain(`href="https://github.com/acme/app/pull/431"`);
});
