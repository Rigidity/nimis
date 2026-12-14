// One list for this Nimis installation. Only Settings can write it.
export const MAX_PREFERENCES = 12;
export const MAX_PREFERENCE_LENGTH = 300;

export interface AssistantPreferences {
  revision: number;
  items: string[];
}

export type PreferenceChange =
  | { action: "add"; text: string }
  | { action: "edit"; index: number; text: string }
  | { action: "delete"; index: number };
