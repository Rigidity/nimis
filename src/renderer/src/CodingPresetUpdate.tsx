import { adoptCodingPreset, CODING_PRESET_VERSION } from "@shared/assistantPreset";
import { Button } from "@/components/ui/button";
import { AssistantSettingsDiff } from "./AssistantSettingsDiff";

/** The unsaved instructions, and what the preset replaced there once the user takes it. */
export type InstructionsEdit = { draft?: string; replaced?: { draft?: string } };

export const takePreset = (edit: InstructionsEdit, draft: string | undefined): InstructionsEdit =>
  ({ draft, replaced: edit.replaced ?? { draft: edit.draft } });

/** Back to what was there before the preset, so it can't be saved over the copy the user keeps. */
export const keepCopy = (edit: InstructionsEdit): InstructionsEdit => ({ draft: edit.replaced ? edit.replaced.draft : edit.draft });

/** The preset version to save with. An update stays open through other edits until the user takes it or keeps theirs. */
export const comparedVersion = (updated: boolean, edit: InstructionsEdit) => updated && !edit.replaced ? undefined : CODING_PRESET_VERSION;

/** What the update shows: how the new preset changes the text in the editor or, once it's there, the saved copy. */
export function presetComparison(saved: string, draft: string | undefined) {
  const text = draft ?? saved;
  const next = adoptCodingPreset(text);
  return { before: next === text ? saved : text, after: next, used: next === text };
}

/** Settings → Assistant: an edited copy of the Coding preset, compared with the preset after an update. */
export function CodingPresetUpdate({ saved, draft, disabled, onUse, onKeep }: {
  saved: string;
  draft: string | undefined;
  disabled: boolean;
  onUse: (text: string) => void;
  onKeep: () => void;
}) {
  const { before, after, used } = presetComparison(saved, draft);
  return (
    <section aria-label="Coding preset update" className="mb-2 space-y-2 rounded-md border p-3 text-xs">
      <p className="font-medium">The Coding preset was updated</p>
      <p className="text-muted-foreground">{used
        ? "The new preset is in the editor below, not saved yet. This is how it differs from your saved copy."
        : "You edited your copy, so it wasn’t changed. Using the new preset would make these changes and keep what you added after it."}</p>
      <AssistantSettingsDiff short {...{ before, after }} />
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={disabled || used} onClick={() => onUse(after)}>Use new preset</Button>
        <Button size="sm" variant="outline" disabled={disabled} onClick={onKeep}>Keep mine</Button>
      </div>
    </section>
  );
}
