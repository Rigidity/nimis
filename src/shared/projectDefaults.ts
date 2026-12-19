import { enabledProviders, providerOfModel } from "./providers";
import { EFFORT_LEVELS, upgradePermissionMode, PERMISSION_MODES, type Project, type ProjectDefaults, type Settings, type Workspace, WORKSPACES } from "./types";

/** What a new thread in a project starts with, before a template, role or explicit choice changes it. */
export type NewThreadDefaults = Pick<Settings, "defaultModel" | "defaultEffort" | "defaultPermissionMode"> & { workspace: Workspace };

/** Only known values, so a stored or remote patch can't carry anything else. Unset keys use the global default. */
export function cleanProjectDefaults(value: unknown): ProjectDefaults {
  const given = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const out: ProjectDefaults = {};
  if (typeof given.model === "string" && given.model.trim() && given.model.length <= 200) out.model = given.model.trim();
  if (EFFORT_LEVELS.some(e => e.value === given.effort)) out.effort = given.effort as ProjectDefaults["effort"];
  const mode = PERMISSION_MODES.find(m => m.value === upgradePermissionMode(given.permissionMode));
  if (mode) out.permissionMode = mode.value;
  if (WORKSPACES.some(w => w.value === given.workspace)) out.workspace = given.workspace as Workspace;
  return out;
}

/**
 * The global Settings › New threads defaults with the project's own in their place. A project model
 * whose provider is turned off falls back to the global model.
 */
export function newThreadDefaults(
  settings: Pick<Settings, "defaultModel" | "defaultEffort" | "defaultPermissionMode" | "providers">,
  project?: Pick<Project, "defaults"> | null,
): NewThreadDefaults {
  const own = project?.defaults ?? {};
  const providers = enabledProviders(settings.providers);
  return {
    defaultModel: own.model && providers.includes(providerOfModel(own.model)) ? own.model : settings.defaultModel,
    defaultEffort: own.effort ?? settings.defaultEffort,
    defaultPermissionMode: own.permissionMode ?? settings.defaultPermissionMode,
    workspace: own.workspace ?? "worktree",
  };
}
