import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { OptionSelect } from "./OptionSelect";

it("belongs to no form, so sending a message doesn't put it back to its first value", () => {
  const html = renderToStaticMarkup(createElement("form", null, createElement(OptionSelect<string>, { label: "Effort", options: [{ value: "low", label: "Low" }], value: "low", onChange: () => {} })));
  expect(html).toMatch(/<select[^>]* form="none"/);
});
