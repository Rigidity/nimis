import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { PrivacyDisclosure } from "./PrivacyDisclosure";

it("explains that Private is a full thread kept on this Mac, and what it leaves out", () => {
  const html = renderToStaticMarkup(createElement(PrivacyDisclosure, { privacy: "private" }));
  expect(html).toContain("Only on this Mac in Nimis");
  expect(html).toContain("tools, model and permissions you choose");
  expect(html).toContain("sidebar with a lock");
  expect(html).toContain("can’t make it ordinary later");
  expect(html).toContain("out of notifications, search, usage history and assistant memory");
  expect(html).toContain("can’t be forked, linked, watched, scheduled");
  expect(html).not.toMatch(/images|API key|lock button|manual memory/);
});

it.each([{ privacy: "private" }, { privacy: "incognito", provider: "claude" }, { privacy: "incognito", provider: "codex" }] as const)(
  "explains visibility, costs and retention for $privacy $provider", props => {
    const html = renderToStaticMarkup(createElement(PrivacyDisclosure, props));
    expect(html).toContain(props.privacy === "private" ? "Only on this Mac in Nimis" : "Only on this device in Nimis");
    expect(html).toContain("Other threads and paired devices");
    expect(html).toContain("provider may retain messages");
    expect(html).toContain("API charges");
    expect(html).toContain("Unrestricted tools in other sessions can read and change local files");
    if (props.privacy === "incognito") {
      expect(html).toContain("no conversation history or memory");
      expect(html).toContain("You can’t reopen it");
      expect(html).toContain("After a crash or incomplete cleanup, Nimis retries on startup");
      expect(html).toContain(props.provider === "claude" ? "transcript saving off" : "ephemeral thread");
    }
  },
);
