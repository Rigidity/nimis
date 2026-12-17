import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { PrivacyDisclosure } from "./PrivacyDisclosure";

it("explains reopening, pending sends and retention for text-only Private", () => {
  const html = renderToStaticMarkup(createElement(PrivacyDisclosure, { privacy: "private" }));
  expect(html).toContain("saves completed exchanges");
  expect(html).toContain("lock button to reopen");
  expect(html).toContain("doesn’t cancel a pending send");
  expect(html).toContain("configured provider");
  expect(html).toContain("manual memory sent");
  expect(html).not.toMatch(/images|API key/);
});

it.each([{ privacy: "private" }, { privacy: "incognito", provider: "claude" }, { privacy: "incognito", provider: "codex" }] as const)(
  "explains visibility, costs and retention for $privacy $provider", props => {
    const html = renderToStaticMarkup(createElement(PrivacyDisclosure, props));
    expect(html).toContain("Only on this device in Nimis");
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
