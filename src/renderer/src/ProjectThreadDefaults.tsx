import { Card } from "@/components/ui/card";
import { modelOptions, modelLabel, providerOfModel } from "@shared/providers";
import { EFFORT_LEVELS, effortLabel, permissionModeLabel, permissionModes, type ProjectDefaults, type Settings, WORKSPACES } from "@shared/types";
import { modelPickerOpen, useCodexModels } from "./codexModels";
import { SettingRow, SettingWarning } from "./FormParts";
import { OptionSelect } from "./OptionSelect";

/** Radix Select items can't have an empty value. */
const GLOBAL = "global";

/** A project's own defaults for new threads, each falling back to Settings › New threads. */
export function ProjectThreadDefaults({ value, settings, onChange }: { value: ProjectDefaults; settings: Settings; onChange: (value: ProjectDefaults) => void }) {
  const codexModels = useCodexModels();
  const set = <K extends keyof ProjectDefaults>(key: K, choice: string) => {
    const next = { ...value };
    if (choice === GLOBAL) delete next[key];
    else next[key] = choice as ProjectDefaults[K];
    onChange(next);
  };
  const withGlobal = (current: string, options: { value: string; label: string }[]) => [{ value: GLOBAL, label: `Use global default (${current})` }, ...options];
  // A model whose provider is off falls back to the global one (see newThreadDefaults).
  const off = !!value.model && !settings.providers.includes(providerOfModel(value.model));
  const model = value.model && !off ? value.model : settings.defaultModel;
  return (
    <Card className="gap-0 py-0">
      <SettingRow id="project-model" title="Model"
        description={off ? <SettingWarning>Its provider is turned off, so new threads use the global default.</SettingWarning> : "New threads in this project. Overrides Settings › New threads."}>
        <OptionSelect id="project-model" label="Model" onOpenChange={settings.providers.includes("codex") ? modelPickerOpen : undefined} value={value.model ?? GLOBAL} onChange={v => set("model", v)}
          options={withGlobal(modelLabel(settings.defaultModel, codexModels), [
            ...(off ? [{ value: value.model!, label: `${modelLabel(value.model!, codexModels)} (provider off)` }] : []),
            ...modelOptions(value.model ?? null, settings.providers, codexModels),
          ])} />
      </SettingRow>
      <SettingRow id="project-permissions" title="Permissions">
        <OptionSelect id="project-permissions" label="Permission mode" value={value.permissionMode ?? GLOBAL} onChange={v => set("permissionMode", v)}
          options={withGlobal(permissionModeLabel(settings.defaultPermissionMode, providerOfModel(model)), permissionModes(providerOfModel(model)))} />
      </SettingRow>
      <SettingRow id="project-effort" title="Reasoning effort">
        <OptionSelect id="project-effort" label="Reasoning effort" value={value.effort ?? GLOBAL} onChange={v => set("effort", v)}
          options={withGlobal(effortLabel(settings.defaultEffort), EFFORT_LEVELS)} />
      </SettingRow>
      <SettingRow id="project-workspace" title="Workspace" description="Worktree creates a branch. Local works in the project folder.">
        <OptionSelect id="project-workspace" label="Workspace" value={value.workspace ?? GLOBAL} onChange={v => set("workspace", v)}
          options={withGlobal("Worktree", WORKSPACES)} />
      </SettingRow>
    </Card>
  );
}
