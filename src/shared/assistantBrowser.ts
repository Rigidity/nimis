export const ASSISTANT_BROWSER_PROFILES = ["home", "alternate", "off"] as const;
export type AssistantBrowserProfile = typeof ASSISTANT_BROWSER_PROFILES[number];

export interface AssistantBrowserSettings {
  revision: number;
  profile: AssistantBrowserProfile;
}

export const browserProfileOptions: { value: AssistantBrowserProfile; label: string }[] = [
  { value: "home", label: "Main profile" },
  { value: "alternate", label: "Second profile" },
  { value: "off", label: "Off" },
];
