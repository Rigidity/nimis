import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";

let files = false;
vi.mock("./ComposerAttachments", () => ({ useHasAttachments: () => files }));
vi.mock("@/components/ai-elements/prompt-input", () => ({
  PromptInputTextarea: ({ placeholder, value }: { placeholder: string; value: string }) => createElement("textarea", { placeholder, value, readOnly: true }),
}));
beforeEach(() => {
  files = false;
  vi.stubGlobal("window", { nimis: {}, addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
});

async function box(props: object = {}) {
  const { CommandTextarea } = await import("./CommandTextarea");
  return renderToStaticMarkup(createElement(CommandTextarea, {
    textareaRef: createRef<HTMLTextAreaElement>(), value: "", setValue() {}, model: null, providers: ["claude"], onModel() {},
    threadId: "t", readOnly: false, placeholder: "Reply to Claude…", suggestion: "Run the tests", ...props,
  }));
}

it("shows a suggestion in the empty box, with a button to use it", async () => {
  const html = await box();
  expect(html).toContain('placeholder="Run the tests"');
  expect(html).toContain("Use suggestion");
  expect(await box({ suggestion: undefined })).not.toContain("Use suggestion");
});

it("shows none beside the user's own text, files or quote, or when nothing can be written", async () => {
  for (const props of [{ value: "Mine" }, { quoted: true }, { disabled: true }, { readOnly: true }]) {
    const html = await box(props);
    expect(html).not.toContain("Use suggestion");
    expect(html).toContain('placeholder="Reply to Claude…"');
  }
  files = true;
  expect(await box()).not.toContain("Use suggestion");
});
