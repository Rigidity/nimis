import { createElement, createRef, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";

let files = false;
let keyDown: (e: object) => void;
let click: () => void;
vi.mock("./ComposerAttachments", () => ({ useHasAttachments: () => files }));
vi.mock("@/components/ai-elements/prompt-input", () => ({
  PromptInputTextarea: (props: Record<string, unknown>) => {
    keyDown = props.onKeyDownCapture as typeof keyDown;
    return createElement("textarea", { "aria-describedby": props["aria-describedby"] as string, placeholder: props.placeholder as string, "aria-label": props["aria-label"] as string, value: props.value as string, readOnly: true });
  },
}));
vi.mock("@/components/ui/button", async importOriginal => {
  const { Button } = await importOriginal<typeof import("@/components/ui/button")>();
  return { Button: (props: ComponentProps<typeof Button>) => {
    click = props.onClick as typeof click;
    return createElement(Button, props);
  } };
});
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
  const [description, dismiss] = html.match(/aria-describedby="([^"]+)"/)?.[1].split(" ") ?? [];
  expect(html).toContain(`id="${dismiss}">Press Tab or Right Arrow to accept, or Escape to dismiss.`);
  const button = html.match(/<button[^>]*>/)?.[0];
  expect(button).toContain(`id="${description}"`);
  expect(button).toContain('aria-label="Use suggestion: Run the tests"');
  expect(button).toContain('type="button"');
  expect(html).not.toContain('type="submit"');
  expect(await box({ suggestion: undefined })).not.toContain("Use suggestion");
});

it("shows none beside the user's own text, files or quote, or when nothing can be written", async () => {
  for (const props of [{ value: "Mine" }, { quoted: true }, { disabled: true }, { readOnly: true }]) {
    const html = await box(props);
    expect(html).not.toContain("Use suggestion");
    expect(html).not.toContain("aria-describedby");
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
  expect(press("Escape")).toBe(true);
  for (const props of [{ value: "Mine" }, { suggestion: undefined }]) {
    await box({ setValue, ...props });
    for (const key of ["Tab", "ArrowRight"]) expect(press(key)).toBe(false);
  }
  expect(setValue).not.toHaveBeenCalled();
});

it("leaves a draft that reached the textarea before the click alone", async () => {
  const setValue = vi.fn();
  await box({ setValue, textareaRef: { current: { value: "Already typed" } } });
  click();
  expect(setValue).not.toHaveBeenCalled();
});

it.each([true, false])("clicks the button advertising Alt+Enter only for that shortcut (touch=%s)", async (touch) => {
  window.matchMedia = () => ({ matches: touch }) as MediaQueryList;
  await box({ value: "Mine" });
  const button = { click: vi.fn() };
  const press = (alter: object, found: object | null = button) => {
    const e = { key: "Enter", nativeEvent: {}, preventDefault: vi.fn(), stopPropagation: vi.fn(), currentTarget: { form: { querySelector: (selector: string) => selector === 'button[aria-keyshortcuts~="Alt+Enter"]' ? found : null }, selectionStart: 0, selectionEnd: 0 }, ...alter };
    keyDown(e);
    return e.preventDefault.mock.calls.length;
  };
  expect(press({ altKey: true })).toBe(1);
  expect(button.click).toHaveBeenCalledTimes(1);
  for (const extra of [{ shiftKey: true }, { repeat: true }, { nativeEvent: { isComposing: true } }]) press({ altKey: true, ...extra });
  for (const [alter, found] of [[{}], [{ altKey: true, metaKey: true }], [{ altKey: true }, null]] as [object, null?][]) press(alter, found);
  expect(button.click).toHaveBeenCalledTimes(1);
});
