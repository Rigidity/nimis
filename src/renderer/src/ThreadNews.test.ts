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

it("shows every urgent item of a batch and counts the routine rest under +N more", () => {
  const updates = [
    ...["Failed", "Conflicts", "Needs follow-up"].map((status, i) => ({ id: "u" + i, title: "Urgent " + i, status, body: "", warning: true })),
    ...Array.from({ length: 5 }, (_, i) => ({ id: "r" + i, title: "Routine " + i, status: "Finished", body: "r" + i, routine: true })),
  ];
  const html = renderToStaticMarkup(createElement(ThreadNews, { seq: "1", text: "Original message", updates }));
  expect(html).toContain("8 thread updates");
  for (const title of ["Urgent 0", "Urgent 1", "Urgent 2", "Routine 0", "Routine 1", "Routine 2"]) expect(html).toContain(title);
  expect(html).toContain("+2 more");
});
