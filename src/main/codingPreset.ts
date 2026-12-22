import { createHash } from "node:crypto";
import { ASSISTANT_INSTRUCTIONS, CODING_PRESETS } from "@shared/assistantPreset";

// Assistants save the full text of their instructions. A copy of the Coding preset, with nothing but
// lines added after it, follows the preset: it's read with the current preset in place of the one it
// was saved with. What's saved is never rewritten, so any version of nimis can read it.

const longestFirst = [...CODING_PRESETS].sort((a, b) => b.length - a.length);
const presetLines = new Set(ASSISTANT_INSTRUCTIONS.split("\n").filter(line => line.trim()));

/** Saved instructions brought up to the current preset, or undefined if they don't start with one untouched. */
export function followCodingPreset(saved: string): string | undefined {
  for (const { length, sha256 } of longestFirst) {
    const added = saved.slice(length);
    // Text added to the last line could change what that line says, so it counts as an edit.
    if (saved.length < length || (added && !added.startsWith("\n"))) continue;
    if (createHash("sha256").update(saved.slice(0, length)).digest("hex") === sha256) return ASSISTANT_INSTRUCTIONS + added;
  }
  return undefined;
}

/** How many of the current preset's lines the text has word for word. */
export function codingPresetLines(text: string): number {
  const lines = new Set(text.split("\n"));
  return [...presetLines].filter(line => lines.has(line)).length;
}

/** Whether the text is recognizably the Coding preset, edited or not, rather than the user's own. */
export function fromCodingPreset(text: string): boolean {
  return codingPresetLines(text) * 2 >= presetLines.size;
}
