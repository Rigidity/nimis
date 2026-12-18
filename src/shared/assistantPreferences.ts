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
  draft: string;
};

export type AssistantProfileChange = {
  action: "profile";
  field: "browserProfile" | "name" | "model" | "effort" | "permissionMode";
  value: string;
};

export type AssistantProfilePreview = {
  action: "profile";
  field: AssistantProfileChange["field"];
  home: string;
  primaryId: string;
  name: string;
  provider: import("./providers").ProviderId;
  model: string | null;
  effort: import("./types").EffortLevel;
  permissionMode: import("./types").PermissionMode;
  bypassAsks: import("./types").BypassAsks;
  options: import("./providers").ModelChoice[];
  hasSession: boolean;
  automaticSaving: boolean;
  busy: boolean;
  browserProfile?: import("./assistantBrowser").AssistantBrowserProfile;
  activeTurn: boolean;
  activeSettings?: import("./types").Thread["activeSettings"];
  draft: string;
};

export type FollowUpPreview = {
  action: "followUp";
  home: string;
  primaryId: string;
  name: string;
  project: string;
  path: string;
  setup: boolean;
  worktreeRoot?: string;
  bypassAsks: import("./types").BypassAsks;
  beads?: import("./types").Project["beads"];
  input: import("./types").ScheduleInput & { route: import("./types").ScheduleRoute };
  watched?: Pick<import("./types").Thread, "title" | "model" | "provider" | "effort" | "permissionMode" | "workspace" | "cwd">;
  role?: Pick<import("./templates").PromptTemplate, "id" | "name" | "text" | "updatedAt">;
  browser: import("./assistantBrowser").AssistantBrowserProfile;
  timeZone: string;
};

export type AssistantSettingsPreview = FollowUpPreview | AssistantCreationPreview | AssistantProfilePreview | {
  home: string;
  primaryId: string;
  name: string;
  action: "instructions" | "automaticSaving" | PreferenceChange["action"];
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
