import type { Project, Settings } from "@shared/types";

export function defaultAssistantHome(projects: Pick<Project, "id" | "assistant" | "defaultAssistant">[], settings: Pick<Settings, "assistantProfiles">) {
  const homes = projects.filter(p => p.assistant);
  // Single-assistant hosts predate the default marker. Never infer by position on newer hosts.
  if (settings.assistantProfiles === undefined && homes.length === 1) return homes[0].id;
  return homes.find(p => p.defaultAssistant)?.id;
}
