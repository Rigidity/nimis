import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Streamdown } from "streamdown";
import { describe, expect, it } from "vitest";
import { LinksContext, RESPONSE_COMPONENTS } from "./Links";

/** The text of each chip a reply's markdown renders as, with the spaces between its parts collapsed. */
function chips(markdown: string): string[] {
  const html = renderToStaticMarkup(
    createElement(LinksContext.Provider, { value: { repo: "acme/app", links: [], jiraSites: [] } }, createElement(Streamdown, { components: RESPONSE_COMPONENTS }, markdown)),
  );
  return [...html.matchAll(/<a [^>]*>(.*?)<\/a>/g)].map((m) => m[1].replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim());
}

describe("ResponseLink", () => {
  it("shows a link written as its own ref once, however it's written", () => {
    const url = "https://github.com/acme/app/pull/12";
    expect(chips(`[#12](${url}) [app#12](${url}) [ACME/App#12](${url}) [\`#12\`](${url}) [ \`#12\` ](${url}) ${url}`)).toEqual(["#12", "#12", "#12", "#12", "#12", "#12"]);
  });

  it("keeps text that says something else, in front of the ref", () => {
    expect(chips("[the fix](https://github.com/acme/app/pull/12) [#11](https://github.com/acme/app/issues/12) [`npm test`](https://github.com/acme/app/pull/12)")).toEqual([
      "the fix #12",
      "#11 #12",
      "npm test #12",
    ]);
  });
});
