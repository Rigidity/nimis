import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ASSISTANT_INSTRUCTIONS, CODING_PRESET_VERSION } from "@shared/assistantPreset";
import { CodingPresetUpdate, comparedVersion, keepCopy, presetComparison, takePreset } from "./CodingPresetUpdate";

const mine = "\n\nPrefer small changes.";
const saved = ASSISTANT_INSTRUCTIONS.replace("Check queues, snoozes and pauses.", "Check queues only.") + mine;
const next = ASSISTANT_INSTRUCTIONS + mine;

const props = (draft?: string) => ({ saved, draft, disabled: false, onUse: vi.fn(), onKeep: vi.fn() });
/** The section's buttons, by their label. */
function buttons(input: ReturnType<typeof props>) {
  const found: Record<string, ReactElement<{ onClick: () => void; disabled: boolean }>["props"]> = {};
  const visit = (node: ReactNode): void => Children.forEach(node, child => {
    if (!isValidElement<{ children?: ReactNode; onClick?: () => void }>(child)) return;
    if (child.props.onClick) found[String(child.props.children)] = child.props as never;
    else visit(child.props.children);
  });
  visit(CodingPresetUpdate(input));
  return found;
}

it("shows what the new preset changes in the copy, and lets the user take it or keep theirs", () => {
  const input = props();
  const html = renderToStaticMarkup(createElement(CodingPresetUpdate, input));
  expect(html).toContain("The Coding preset was updated");
  expect(html).toContain("− Check queues only.");
  expect(html).toContain("+ Check queues, snoozes and pauses.");
  // Only the lines next to each change are shown of the rest.
  expect(html).toMatch(/  …\n  For urgent stops [^\n]*<\/span><del/);
  expect(html).toMatch(/<\/ins><span[^>]*>  Keep private history and secrets local\.\n  …<\/span>/);
  buttons(input)["Use new preset"].onClick();
  expect(input.onUse).toHaveBeenCalledWith(next);
  buttons(input)["Keep mine"].onClick();
  expect(input.onKeep).toHaveBeenCalledOnce();
});

it("compares what's in the editor, then the saved copy once the new preset is there", () => {
  const typed = saved + "\nUse short answers.";
  expect(presetComparison(saved, undefined)).toEqual({ before: saved, after: next, used: false });
  expect(presetComparison(saved, typed)).toEqual({ before: typed, after: next + "\nUse short answers.", used: false });
  expect(presetComparison(saved, next)).toEqual({ before: saved, after: next, used: true });
  expect(buttons(props(next))["Use new preset"].disabled).toBe(true);
  expect(buttons(props(next))["Keep mine"].disabled).toBe(false);
  expect(renderToStaticMarkup(createElement(CodingPresetUpdate, props(next)))).toContain("The new preset is in the editor below");
});

it("goes back to what the user had when they keep their copy after trying the preset", () => {
  for (const draft of [undefined, saved + "\nUse short answers.", ""]) {
    const taken = takePreset({ draft }, next);
    expect(taken.draft).toBe(next);
    // Typing after it, or pressing Coding too, still goes back to before either.
    for (const edit of [taken, { ...taken, draft: next + "\nMore." }, takePreset(taken, ASSISTANT_INSTRUCTIONS)]) {
      expect(keepCopy(edit)).toEqual({ draft });
    }
    expect(keepCopy({ draft })).toEqual({ draft });
  }
});

it("leaves the update open through other edits until the user takes the preset", () => {
  expect(comparedVersion(true, {})).toBeUndefined();
  expect(comparedVersion(true, { draft: saved + "\nMore." })).toBeUndefined();
  expect(comparedVersion(true, { ...takePreset({}, next), draft: next + "\nMore." })).toBe(CODING_PRESET_VERSION);
  expect(comparedVersion(false, { draft: saved })).toBe(CODING_PRESET_VERSION);
});
