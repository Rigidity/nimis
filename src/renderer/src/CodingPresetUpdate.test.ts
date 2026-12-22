import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ASSISTANT_INSTRUCTIONS } from "@shared/assistantPreset";
import { CodingPresetUpdate, draftAfterKeeping, presetComparison } from "./CodingPresetUpdate";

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
  expect(html).toContain("Prefer small changes.");
  // Long unchanged parts are cut down to the lines around each change.
  expect(html).toContain("…");
  expect(html).not.toContain("Use the latest Assistant Memory snapshot");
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

it("keeps everything the user typed when they keep their copy", () => {
  expect(draftAfterKeeping(saved, next)).toBeUndefined();
  for (const draft of [undefined, saved + "\nMore.", next + "\nMore.", ""]) expect(draftAfterKeeping(saved, draft)).toBe(draft);
});
