export const ASSISTANT_BROWSER_PROFILES = ["home", "alternate", "off"] as const;
export type AssistantBrowserProfile = typeof ASSISTANT_BROWSER_PROFILES[number];

export interface AssistantBrowserSettings {
  revision: number;
  profile: AssistantBrowserProfile;
}
