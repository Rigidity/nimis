import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { PROVIDERS } from "@shared/providers";
import { IncognitoSession } from "./IncognitoSession";

const api = { start: vi.fn(), send: vi.fn() };

it.each(["claude", "codex"] as const)("discloses %s terms before the first send", provider => {
  const info = { provider, model: PROVIDERS[provider].defaultModel };
  const html = renderToStaticMarkup(createElement(IncognitoSession, { api, info }));
  const disclosure = html.slice(0, html.indexOf("<textarea"));
  expect(html).toContain("<textarea");
  expect(html).toContain('aria-describedby="disclosure"');
  expect(disclosure).toContain('id="disclosure"');
  expect(disclosure).toContain("Incognito");
  expect(disclosure).toContain("Memory off");
  expect(disclosure).toContain("Close and discard");
  expect(disclosure).toContain("provider may retain messages and images");
  expect(disclosure).toContain(provider === "claude" ? "Anthropic API key" : "OpenAI API key");
  expect(disclosure).not.toContain(provider === "claude" ? "OpenAI" : "Anthropic");
  expect(disclosure).toContain("API charges may apply");
  expect(api.send).not.toHaveBeenCalled();
});

it("offers no composer or fallback when startup fails", () => {
  const html = renderToStaticMarkup(createElement(IncognitoSession, { api, info: null }));
  expect(html).toContain("No message was sent");
  expect(html).toContain("bundled list");
  expect(html).toContain("restart Nimis");
  expect(html).not.toContain("<textarea");
});

it("shows a close control without a composer during startup", () => {
  const html = renderToStaticMarkup(createElement(IncognitoSession, { api, info: undefined }));
  expect(html).toContain("Preparing a temporary session");
  expect(html).toContain("Close and discard");
  expect(html).not.toContain("<textarea");
});
