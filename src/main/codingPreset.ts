import { createHash } from "node:crypto";
import { ASSISTANT_INSTRUCTIONS, CODING_PRESETS, CODING_PRESET_VERSION } from "@shared/assistantPreset";

// Assistants save the full text of their instructions. A copy of the Coding preset, with nothing but
// lines added after it, follows the preset: it's read with the current preset in place of the one it
// was saved with. What's saved is never rewritten, so any version of nimis can read it.

// Longest first, in case a preset is an earlier one with lines added at its end.
const longestFirst = CODING_PRESETS.map((preset, i) => ({ ...preset, version: i + 1 })).sort((a, b) => b.length - a.length);
const presetLines = new Set(ASSISTANT_INSTRUCTIONS.split("\n").filter(line => line.trim()));

export const textHash = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * Saved instructions brought up to the current preset, or undefined if they don't start with one
 * untouched. `version` is the preset they were saved with, when known. Text that matches an older one
 * is then an edit: deleting the lines an update added leaves exactly the preset before it. The current
 * one always matches, since an edit can arrive at it before the update does.
 */
export function followCodingPreset(saved: string, version: number | null): string | undefined {
  for (const preset of longestFirst) {
    if (version !== null && preset.version !== version && preset.version !== CODING_PRESET_VERSION) continue;
    const added = saved.slice(preset.length);
    // Text added to the last line could change what that line says, so it counts as an edit.
    if (added && !added.startsWith("\n")) continue;
    if (textHash(saved.slice(0, preset.length)) === preset.sha256) return ASSISTANT_INSTRUCTIONS + added;
  }
  return undefined;
}

/** Whether the text still has at least a quarter of the preset's lines, rather than being the user's own. */
export function fromCodingPreset(text: string): boolean {
  const lines = new Set(text.split("\n"));
  return [...presetLines].filter(line => lines.has(line)).length * 4 >= presetLines.size;
}
