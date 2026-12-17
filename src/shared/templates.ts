// Templates (a prompt with preset settings, to start a thread from) and snippets (a saved message to
// insert into a composer), and filling in their {{placeholders}}.

import { allModels } from "./providers";
import { type EffortLevel, effortLabel, modelLabel, type PermissionMode, permissionModeLabel, providerOfModel, type Workspace, workspaceLabel } from "./types";

export type TemplateKind = "template" | "snippet" | "role";

/** Legacy records omit this flag. Only an explicit false also allows standard coordination. */
export function requiresLookupOnly(value: object): boolean {
  return "nimisLookupOnly" in value && value.nimisLookupOnly !== false;
}

export interface PromptTemplate {
  id: string;
  kind: TemplateKind;
  /** The project it's offered in, or null for every project. */
  projectId: string | null;
  name: string;
  /** The prompt, or the snippet's message, with {{placeholders}} the user fills in when it's used. */
  text: string;
  /** What a template sets in the new-thread composer; null leaves the composer's choice (the default). Always null for a snippet. */
  workspace: Workspace | null;
  permissionMode: PermissionMode | null;
  model: string | null;
  effort: EffortLevel | null;
  /** Only worker roles can narrow Nimis coordination. Absent on legacy presets. */
  nimisLookupOnly?: boolean;
  createdAt: number;
  updatedAt: number;
}

/** What the user edits: everything but the id and timestamps. */
export type TemplateInput = Pick<PromptTemplate, "kind" | "projectId" | "name" | "text" | "workspace" | "permissionMode" | "model" | "effort" | "nimisLookupOnly">;

/** A placeholder: `{{name}}`, where the name has no braces or line breaks. */
const PLACEHOLDER = /\{\{([^{}\n]+)\}\}/g;

/** The names of the placeholders in `text`, each once, in the order they first appear. Spaces around a name don't count. */
export function templateFields(text: string): string[] {
  const names = [...text.matchAll(PLACEHOLDER)].map((m) => m[1].trim()).filter(Boolean);
  return [...new Set(names)];
}

/** `text` with each placeholder replaced by its value. One left empty stays as it was, for the user to fill in by hand. */
export function fillTemplate(text: string, values: Readonly<Record<string, string>>): string {
  return text.replace(PLACEHOLDER, (whole, name: string) => {
    const value = values[name.trim()];
    return value?.trim() ? value : whole;
  });
}

/** The templates or snippets offered in a project: its own and the global ones, in the order given (the store's, by name). */
export function templatesFor(templates: readonly PromptTemplate[], kind: TemplateKind, projectId: string | null): PromptTemplate[] {
  return templates.filter((t) => t.kind === kind && (t.projectId === null || t.projectId === projectId));
}

/** What a template can set on the new thread page. */
export type TemplatePresets = Pick<PromptTemplate, "workspace" | "permissionMode" | "model" | "effort">;

export type ComposerChoices = { [K in keyof TemplatePresets]: NonNullable<TemplatePresets[K]> };

/** Unset fields must not override a restored role or a manual choice. */
export function presetPatch(t: TemplatePresets): Partial<ComposerChoices> {
  return {
    ...(t.workspace != null && { workspace: t.workspace }),
    ...(t.permissionMode != null && { permissionMode: t.permissionMode }),
    ...(t.model != null && { model: t.model }),
    ...(t.effort != null && { effort: t.effort }),
  };
}

export function applyPresets(current: ComposerChoices, t: TemplatePresets): ComposerChoices {
  return { ...current, ...presetPatch(t) };
}

/** `text` put into `draft` in place of what's between `start` and `end` (the selection, or the cursor when they're equal), and where the cursor goes after it. */
export function insertAt(draft: string, start: number, end: number, text: string): { draft: string; cursor: number } {
  const from = Math.max(0, Math.min(start, end, draft.length));
  const to = Math.min(draft.length, Math.max(start, end, from));
  return { draft: draft.slice(0, from) + text + draft.slice(to), cursor: from + text.length };
}

/** What a template sets besides its prompt, in short, like "Local · Opus 5.5"; "" when it sets nothing. */
export function presetSummary(t: TemplatePresets & { nimisLookupOnly?: boolean }): string {
  return [t.workspace && workspaceLabel(t.workspace), t.permissionMode && permissionModeLabel(t.permissionMode, t.model ? providerOfModel(t.model) : undefined), t.model && modelLabel(t.model), t.effort && effortLabel(t.effort), t.nimisLookupOnly && "Nimis lookups only"]
    .filter(Boolean)
    .join(" · ");
}

/** Templates by name, then oldest first; how the store lists them. */
export function byName(a: PromptTemplate, b: PromptTemplate): number {
  return a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.createdAt - b.createdAt;
}

/** Portable settings only. Even custom model IDs and role names may contain private text. */
export function exportRoleSettings(role: TemplateInput): string {
  const model = allModels().find(m => m.value === role.model)?.value ?? null;
  return JSON.stringify({ kind: "role", workspace: role.workspace, model, effort: role.effort, nimisLookupOnly: !!role.nimisLookupOnly }, null, 2);
}

/** A role supplies literal starting instructions. The assignment remains a separate paragraph. */
export function rolePrompt(role: TemplateInput, assignment: string): string {
  return `${role.text.trim()}\n\n${assignment}`;
}

/** Local copies keep the editable text, but never carry over a permission preset or identity. */
export function duplicateRole(role: PromptTemplate): TemplateInput {
  const { name, text, workspace, model, effort, projectId, nimisLookupOnly } = role;
  return { kind: "role", name: name + " copy", text, workspace, model, effort, projectId, nimisLookupOnly, permissionMode: null };
}

export function workerAccess(lookupOnly?: boolean): string {
  const coordination = lookupOnly
    ? "Nimis lookups only (this thread, project list, repository code and history). No Nimis delegation, managed integrations or embedded browser."
    : "Standard Nimis coordination and delegation.";
  return coordination + " Provider tools unchanged. No assistant memory supplied.";
}
