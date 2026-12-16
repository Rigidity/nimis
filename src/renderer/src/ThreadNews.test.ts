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
