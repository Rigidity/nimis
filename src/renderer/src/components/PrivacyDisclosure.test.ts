import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { PrivacyDisclosure } from "./PrivacyDisclosure";

it.each(["private", "incognito"] as const)("explains %s visibility and retention before sending", (privacy) => {
  const html = renderToStaticMarkup(createElement(PrivacyDisclosure, { privacy }));
  expect(html).toContain("Other threads and paired devices");
  expect(html).toContain("provider may retain messages");
  expect(html).toContain("read and change local files");
  expect(html.includes("Unrestricted tools in other sessions")).toBe(privacy === "incognito");
  expect(html).toContain(privacy === "private" ? "reopen it after closing" : "no conversation history or memory");
  expect(html.includes("After a crash or incomplete cleanup, Nimis retries on startup")).toBe(privacy === "incognito");
});
