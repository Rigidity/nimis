import type { PresetUpdate } from "@shared/types";
import { adoptCodingPreset, CODING_PRESET_VERSION } from "@shared/assistantPreset";
import { Button } from "@/components/ui/button";
import { AssistantSettingsDiff } from "./AssistantSettingsDiff";

/** The unsaved instructions, what the preset replaced there once the user takes it, and the preset version they were written with if it's an older one. */
export type InstructionsEdit = { draft?: string; replaced?: { draft?: string }; version?: number };

/** Going back from a blank editor means the saved copy. */
export const takePreset = (edit: InstructionsEdit, draft: string | undefined): InstructionsEdit =>
  ({ draft, replaced: edit.replaced ?? { draft: edit.draft || undefined } });

/** The edit once the user keeps their copy, having compared it with the current preset. */
export const keptMine = ({ version: _, ...edit }: InstructionsEdit): InstructionsEdit => edit;

/** Text that matches the saved copy isn't an edit, unless a session is about to save something else over it. */
export const isEdit = (text: string, saved: string | undefined, update: PresetUpdate | null) => text !== saved || update === "saving";

/** The preset version to save with. An update stays open through other edits until the user takes it or keeps theirs. */
export const comparedVersion = (updated: boolean, edit: InstructionsEdit) => updated && !edit.replaced ? undefined : edit.version ?? CODING_PRESET_VERSION;

/**
 * Settings → Assistant: an edited copy of the Coding preset, compared with the preset after an update.
 * Once the new preset is in the editor, the user can only go back, which leaves the update open: keeping
 * theirs then could mean either text. While `saving`, a session they started is about to save the
 * editor's text, which going back wouldn't stop.
 */
export function CodingPresetUpdate({ saved, edit, saving, disabled: off, setEdit, onKeep }: {
  saved: string;
  edit: InstructionsEdit;
  saving: boolean;
  disabled: boolean;
  setEdit: (edit: InstructionsEdit) => void;
  onKeep: () => void;
}) {
  const { draft, replaced } = edit;
  const disabled = off || saving;
  const text = draft ?? saved;
  const next = adoptCodingPreset(text);
  return (
    <section aria-label="Coding preset update" className="mb-2 space-y-2 rounded-md border p-3 text-xs">
      <p className="font-medium">The Coding preset was updated</p>
      <p className="text-muted-foreground">{saving
        ? `The session you started will save your new instructions.${text === saved ? "" : " This is how the editor differs from your saved copy."}`
        : replaced
        ? "The new preset is in the editor below, not saved yet. This is how the editor differs from your saved copy."
        : "You edited your copy, so it wasn’t changed. Using the new preset would make these changes and keep what you added after it."}</p>
      {!(saving && text === saved) && <AssistantSettingsDiff short before={saving || replaced ? saved : text} after={saving || replaced ? text : next} />}
      <div className="flex flex-wrap gap-2">
        {replaced
          ? <Button size="sm" variant="outline" disabled={disabled} onClick={() => setEdit(replaced)}>Go back to my copy</Button>
          : <>
            <Button size="sm" variant="outline" disabled={disabled} onClick={() => setEdit(takePreset(edit, next))}>Use new preset</Button>
            <Button size="sm" variant="outline" disabled={disabled} onClick={onKeep}>Keep mine</Button>
          </>}
      </div>
    </section>
  );
}
