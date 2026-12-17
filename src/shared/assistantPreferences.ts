export const MAX_INSTRUCTIONS = 32000;

export interface AssistantSettingsPreview {
  home: string;
  primaryId: string;
  name: string;
  action: "instructions" | PreferenceChange["action"];
  index?: number;
  before: string;
  draft: string;
}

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
