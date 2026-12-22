import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ASSISTANT_INSTRUCTIONS, CODING_PRESET_VERSION } from "@shared/assistantPreset";
import { CodingPresetUpdate, comparedVersion, isEdit, takePreset, type InstructionsEdit } from "./CodingPresetUpdate";

const mine = "\n\nPrefer small changes.";
const saved = ASSISTANT_INSTRUCTIONS.replace("Check queues, snoozes and pauses.", "Check queues only.") + mine;
const next = ASSISTANT_INSTRUCTIONS + mine;

const props = (edit: InstructionsEdit = {}) => ({ saved, edit, saving: false, disabled: false, setEdit: vi.fn(), onKeep: vi.fn() });
const render = (edit?: InstructionsEdit) => renderToStaticMarkup(createElement(CodingPresetUpdate, props(edit)));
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
  const html = render();
  expect(html).toContain("The Coding preset was updated");
  expect(html).toContain("− Check queues only.");
  expect(html).toContain("+ Check queues, snoozes and pauses.");
  // Only the lines next to each change are shown of the rest.
  expect(html).toMatch(/  …\n  For urgent stops [^\n]*<\/span><del/);
  expect(html).toMatch(/<\/ins><span[^>]*>  Keep private history and secrets local\.\n  …<\/span>/);
  buttons(input)["Use new preset"].onClick();
  expect(input.setEdit).toHaveBeenCalledWith({ draft: next, replaced: { draft: undefined } });
  buttons(input)["Keep mine"].onClick();
  expect(input.onKeep).toHaveBeenCalledOnce();
});

it("keeps typed text out of the preset's way, and goes back to it from any later edit", () => {
  for (const draft of [undefined, saved + "\nUse short answers.", saved.replace("## Review", "## Reviews")]) {
    const input = props({ draft });
    buttons(input)["Use new preset"].onClick();
    const taken: InstructionsEdit = input.setEdit.mock.calls[0]![0];
    expect(taken.draft).toBe(next + (draft?.endsWith("answers.") ? "\nUse short answers." : ""));
    // Editing the preset once it's there, or pressing Coding, never brings back a choice that could mean either text.
    for (const edit of [taken, { ...taken, draft: next.replace("Check queues, snoozes", "Check queues") }, takePreset(taken, ASSISTANT_INSTRUCTIONS)]) {
      const later = props(edit);
      expect(Object.keys(buttons(later))).toEqual(["Go back to my copy"]);
      buttons(later)["Go back to my copy"].onClick();
      expect(later.setEdit).toHaveBeenCalledWith({ draft });
      expect(later.onKeep).not.toHaveBeenCalled();
    }
  }
});

it("goes back to the saved copy after the editor was blank", () => {
  expect(takePreset({ draft: "" }, ASSISTANT_INSTRUCTIONS).replaced).toEqual({ draft: undefined });
});

it("offers no way back once a session is about to save the editor", () => {
  for (const edit of [takePreset({}, next), { draft: saved + "\nMore." }]) {
    const input = { ...props(edit), saving: true };
    expect(Object.values(buttons(input)).map(button => button.disabled)).not.toContain(false);
    const html = renderToStaticMarkup(createElement(CodingPresetUpdate, input));
    expect(html).toContain("The session you started will save your new instructions");
    expect(html).not.toContain("not saved yet");
    expect(html).toContain("differs from your saved copy");
  }
  // Reopened, the editor has the saved copy again, with nothing to compare.
  const html = renderToStaticMarkup(createElement(CodingPresetUpdate, { ...props(), saving: true }));
  expect(html).toContain("The session you started will save your new instructions.</p>");
  expect(html).not.toContain("Changes");
});

it("compares the editor with the saved copy once the new preset is there", () => {
  const html = render(takePreset({}, next + "\nMore."));
  expect(html).toContain("The new preset is in the editor below, not saved yet");
  expect(html).toContain("− Check queues only.");
  expect(html).toContain("More.</ins>");
});

it("keeps text put back to the saved copy while a session is about to save over it", () => {
  for (const update of [null, "open", "saving"] as const) {
    expect(isEdit(saved, saved, update)).toBe(update === "saving");
    expect(isEdit(next, saved, update)).toBe(true);
  }
});

it("leaves the update open through other edits until the user takes the preset", () => {
  expect(comparedVersion(true, {})).toBeUndefined();
  expect(comparedVersion(true, { draft: saved + "\nMore." })).toBeUndefined();
  expect(comparedVersion(true, { ...takePreset({}, next), draft: next + "\nMore." })).toBe(CODING_PRESET_VERSION);
  expect(comparedVersion(false, { draft: saved })).toBe(CODING_PRESET_VERSION);
});
