import { adoptCodingPreset, CODING_PRESET_VERSION } from "@shared/assistantPreset";
import { Button } from "@/components/ui/button";
import { AssistantSettingsDiff } from "./AssistantSettingsDiff";

/**
 * The unsaved instructions, and the text the preset replaced once the user takes it. That is kept even when
 * it was the saved copy, since a session switch already under way can save over it.
 */
export type InstructionsEdit = { draft?: string; replaced?: string };

export const takePreset = (edit: InstructionsEdit, text: string, preset: string): InstructionsEdit =>
  ({ draft: preset, replaced: edit.replaced ?? text });

/** The preset version to save with. An update stays open through other edits until the user takes it or keeps theirs. */
export const comparedVersion = (updated: boolean, edit: InstructionsEdit) => updated && edit.replaced === undefined ? undefined : CODING_PRESET_VERSION;

/**
 * Settings → Assistant: an edited copy of the Coding preset, compared with the preset after an update.
 * Once the new preset is in the editor, the user can only go back, which leaves the update open: keeping
 * theirs then could mean either text.
 */
export function CodingPresetUpdate({ saved, edit, disabled, setEdit, onKeep }: {
  saved: string;
  edit: InstructionsEdit;
  disabled: boolean;
  setEdit: (edit: InstructionsEdit) => void;
  onKeep: () => void;
}) {
  const { draft, replaced } = edit;
  const taken = replaced !== undefined;
  const text = draft ?? saved;
  const next = adoptCodingPreset(text);
  return (
    <section aria-label="Coding preset update" className="mb-2 space-y-2 rounded-md border p-3 text-xs">
      <p className="font-medium">The Coding preset was updated</p>
      <p className="text-muted-foreground">{taken
        ? "The new preset is in the editor below, not saved yet. This is how the editor differs from your saved copy."
        : "You edited your copy, so it wasn’t changed. Using the new preset would make these changes and keep what you added after it."}</p>
      <AssistantSettingsDiff short before={taken ? saved : text} after={taken ? text : next} />
      <div className="flex flex-wrap gap-2">
        {taken
          ? <Button size="sm" variant="outline" disabled={disabled} onClick={() => setEdit({ draft: replaced })}>Go back to my copy</Button>
          : <>
            <Button size="sm" variant="outline" disabled={disabled} onClick={() => setEdit(takePreset(edit, text, next))}>Use new preset</Button>
            <Button size="sm" variant="outline" disabled={disabled} onClick={onKeep}>Keep mine</Button>
          </>}
      </div>
    </section>
  );
}
