import { adoptCodingPreset } from "@shared/assistantPreset";
import { Button } from "@/components/ui/button";
import { AssistantSettingsDiff } from "./AssistantSettingsDiff";

/** What the update shows: how the new preset changes the text in the editor or, once it's there, the saved copy. */
export function presetComparison(saved: string, draft: string | undefined) {
  const text = draft ?? saved;
  const next = adoptCodingPreset(text);
  return { before: next === text ? saved : text, after: next, used: next === text };
}

/** The editor's unsaved text once the user keeps their copy: the new preset goes, anything they typed stays. */
export function draftAfterKeeping(saved: string, draft: string | undefined) {
  return draft === adoptCodingPreset(saved) ? undefined : draft;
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
