import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { AssistantSettingsDiff } from "./AssistantSettingsDiff";

it("shows removed and edited text literally, including large replacements", () => {
  for (const size of [1, 400]) {
    const before = "<old>\n".repeat(size);
    const after = "<new>\n".repeat(size);
    const html = renderToStaticMarkup(createElement(AssistantSettingsDiff, { before, after }));
    expect(html).toContain("− " + "&lt;old&gt;\n".repeat(size) + "</del>");
    expect(html).toContain("+ " + "&lt;new&gt;\n".repeat(size) + "</ins>");
  }
});
