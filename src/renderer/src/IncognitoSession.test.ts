import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { PROVIDERS } from "@shared/providers";
import { incognitoImage, IncognitoSession } from "./IncognitoSession";

const api = { start: vi.fn(), send: vi.fn(), close: vi.fn() };

it.each(["claude", "codex"] as const)("discloses %s terms before the first send", provider => {
  const info = { provider, model: PROVIDERS[provider].defaultModel, assistants: [] };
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

it("checks decoded clipboard bytes before attaching and discards the filename", async () => {
  vi.stubGlobal("createImageBitmap", async () => ({ close() {} }));
  try {
    await expect(incognitoImage(new File(["BMfixture"], "wrong.png", { type: "image/png" }))).rejects.toThrow("Unsupported image format");
    const file = new File(["GIF89afixture"], "wrong.jpg", { type: "image/jpeg" });
    expect(await incognitoImage(file)).toEqual({ kind: "upload", name: "", mediaType: "image/gif", data: btoa("GIF89afixture") });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("offers only an explicit opt-in and explains instruction retention before sending", () => {
  const info = {
    provider: "claude" as const, model: PROVIDERS.claude.defaultModel,
    assistants: [
      { assistantId: "ordinary", name: "None" },
      { assistantId: "abcd1234-a", name: "Editor" },
      { assistantId: "abcd1234-b", name: "Editor" },
      { assistantId: "other", name: "Editor (abcd1234)" },
    ],
  };
  const html = renderToStaticMarkup(createElement(IncognitoSession, { api, info }));
  expect(html).toContain("Assistant instructions");
  expect(html).toContain('<option value="" selected="">None</option>');
  expect(html).toContain('<option value="ordinary">Assistant 1 · None</option>');
  expect(html).toContain("Assistant 2 · Editor</option>");
  expect(html).toContain("Assistant 3 · Editor</option>");
  expect(html).toContain("Assistant 4 · Editor (abcd1234)</option>");
  expect(html).toContain("selected instructions on the first send and may retain them");
  expect(html).toContain("Assistant memory and history stay off");
  expect(api.send).not.toHaveBeenCalled();
});

it("drags the window by its header and clears the Mac window controls only when asked", () => {
  const info = { provider: "claude" as const, model: PROVIDERS.claude.defaultModel, assistants: [] };
  const header = (inset: boolean) => {
    const html = renderToStaticMarkup(createElement(IncognitoSession, { api, info, inset }));
    return html.slice(html.indexOf("<header"), html.indexOf(">", html.indexOf("<header")));
  };
  expect(header(true)).toMatch(/\bdrag\b.*\bpl-20\b/);
  expect(header(false)).toContain("drag");
  expect(header(false)).not.toContain("pl-20");
  expect(api.close).not.toHaveBeenCalled();
});
