export const MAX_INSTRUCTIONS = 32000;

export type AssistantCreation = {
  action: "create";
  name: string;
  preset: "blank" | "coding";
  instructions?: string;
};

export type AssistantCreationPreview = {
  action: "create";
  name: string;
  home: string;
  primaryId: string;
  folder: string;
  first: boolean;
  provider: import("./providers").ProviderId;
  model: string;
  effort: import("./types").EffortLevel;
  preset: AssistantCreation["preset"];
  before: "";
  draft: string;
};

export type AssistantSettingsPreview = AssistantCreationPreview | {
  home: string;
  primaryId: string;
  name: string;
  action: "instructions" | PreferenceChange["action"];
  index?: number;
  before: string;
  draft: string;
};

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
