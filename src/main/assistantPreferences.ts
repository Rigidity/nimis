import { followUp } from "./scheduleTools";
import { z } from "zod";
import { MAX_INSTRUCTIONS, MAX_PREFERENCES, MAX_PREFERENCE_LENGTH, type AssistantPreferences, type PreferenceChange } from "@shared/assistantPreferences";
import { NIMIS_NOTE } from "@shared/watchNote";
import type { Store } from "./db";

const text = z.string().trim().min(1).max(MAX_PREFERENCE_LENGTH);
const saved = z.strictObject({
  revision: z.int().positive(),
  items: z.array(text).max(MAX_PREFERENCES),
});
const index = z.int().nonnegative();
const changeSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("add"), text }),
  z.strictObject({ action: z.literal("edit"), index, text }),
  z.strictObject({ action: z.literal("delete"), index }),
]);

export const profileValue = z.string().trim().min(1).max(100).regex(/^[^\r\n]+$/);

const settingsChange = z.discriminatedUnion("action", [
  ...changeSchema.options,
  z.strictObject({ action: z.literal("automaticSaving"), enabled: z.boolean().describe("Save edits to existing memory notes automatically and request note updates before manual session changes.") }),
  z.strictObject({
    action: z.literal("create"),
    name: profileValue,
    preset: z.enum(["blank", "coding"]),
    instructions: z.string().max(MAX_INSTRUCTIONS).optional().describe("Extra instructions appended to the preset."),
  }),
  z.strictObject({
    action: z.literal("profile"),
    field: z.enum(["browserProfile", "name", "model", "effort", "permissionMode"]),
    value: profileValue.describe("Embedded browser profile (home, alternate, off), name, enabled model ID (selects its provider), effort (low, medium, high, xhigh, max) or permission mode (plan, default, acceptEdits, auto, bypassPermissions)."),
  }),
  z.strictObject({ action: z.literal("instructions"), text: z.string().max(MAX_INSTRUCTIONS) }),
  followUp,
]);

export type SettingsChange = z.infer<typeof settingsChange>;

export const settingsProposal = z.strictObject({
  primaryId: z.string().min(1).nullable().describe("Null only for create. Otherwise the exact assistant thread ID from list_threads or current_thread."),
  change: settingsChange,
});

export function readPreferences(store: Store, assistantId?: string): AssistantPreferences {
  const value = store.getValue<unknown>(store.assistantKey("assistantPreferences", assistantId));
  if (value === null) return { revision: 0, items: [] };
  const parsed = saved.safeParse(value);
  if (!parsed.success) throw new Error("Saved preferences have an unsupported format. They were left unchanged.");
  return parsed.data;
}

// Synchronous on the single backend. A stale phone cannot overwrite a desktop edit
// or delete a different entry after the list shifts.
export function changePreference(store: Store, revision: number, input: PreferenceChange, assistantId?: string): AssistantPreferences {
  const current = readPreferences(store, assistantId);
  if (revision !== current.revision) throw new Error("Preferences changed. Reopen Assistant settings to review them.");
  const parsed = changeSchema.safeParse(input);
  if (!parsed.success) throw new Error("Invalid preference change.");
  const change = parsed.data;
  const items = current.items;
  if (change.action === "add") {
    if (items.length >= MAX_PREFERENCES) throw new Error("Remove a preference before adding another.");
    items.push(change.text);
  } else {
    if (change.index >= items.length) throw new Error("Preference not found.");
    if (change.action === "edit") items[change.index] = change.text;
    else items.splice(change.index, 1);
  }
  const next = { revision: revision + 1, items };
  store.setSetting(store.assistantKey("assistantPreferences", assistantId), next);
  return next;
}

export function preferenceContext(store: Store, assistantId?: string): string | undefined {
  let items: string[];
  try {
    const current = readPreferences(store, assistantId);
    if (!current.revision) return undefined;
    items = current.items;
  } catch {
    // As with deletion, supersede earlier snapshots. Settings reports the read error.
    items = [];
  }
  return `${NIMIS_NOTE} Settings replace prior preferences. Advisory only. Current instructions win.
${JSON.stringify(items)}

End of preferences. Original message follows.

`;
}
