import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";

let files = false;
let keyDown: (e: object) => void;
let click: () => void;
vi.mock("./ComposerAttachments", () => ({ useHasAttachments: () => files }));
vi.mock("@/components/ai-elements/prompt-input", () => ({
  PromptInputTextarea: (props: Record<string, unknown>) => {
    keyDown = props.onKeyDownCapture as typeof keyDown;
    return createElement("textarea", { placeholder: props.placeholder as string, "aria-label": props["aria-label"] as string, value: props.value as string, readOnly: true });
  },
}));
vi.mock("@/components/ui/button", () => ({ Button: ({ onClick }: { onClick: () => void }) => {
  click = onClick;
  return createElement("button", null, "Use suggestion");
} }));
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
  expect(html).toContain('aria-label="Reply to Claude…"');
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

it("puts it in the box with Tab, the right arrow or the button, and leaves other keys alone", async () => {
  const setValue = vi.fn();
  /** Whether the box kept the key from doing what it usually does. */
  const press = (key: string, extra: object = {}) => {
    const e = { key, nativeEvent: { isComposing: false }, preventDefault: vi.fn(), stopPropagation() {}, ...extra };
    keyDown(e);
    return e.preventDefault.mock.calls.length > 0;
  };
  await box({ setValue });
  for (const use of [() => press("Tab"), () => press("ArrowRight"), () => click()]) {
    setValue.mockClear();
    expect(use()).not.toBe(false);
    expect(setValue.mock.calls).toEqual([["Run the tests", undefined, "Run the tests".length]]);
  }
  setValue.mockClear();
  for (const extra of [{ shiftKey: true }, { ctrlKey: true }, { metaKey: true }, { altKey: true }, { nativeEvent: { isComposing: true } }]) expect(press("Tab", extra)).toBe(false);
  expect(press("Enter")).toBe(false);
  for (const props of [{ value: "Mine" }, { suggestion: undefined }]) {
    await box({ setValue, ...props });
    for (const key of ["Tab", "ArrowRight"]) expect(press(key)).toBe(false);
  }
  expect(setValue).not.toHaveBeenCalled();
});
