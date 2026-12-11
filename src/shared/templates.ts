// Templates (a prompt with preset settings, to start a thread from) and snippets (a saved message to
// insert into a composer), and filling in their {{placeholders}}.

import type { EffortLevel, PermissionMode, Workspace } from "./types";

export type TemplateKind = "template" | "snippet";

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
  createdAt: number;
  updatedAt: number;
}

/** What the user edits: everything but the id and timestamps. */
export type TemplateInput = Pick<PromptTemplate, "kind" | "projectId" | "name" | "text" | "workspace" | "permissionMode" | "model" | "effort">;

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

/** The templates or snippets offered in a project: its own and the global ones, by name. */
export function templatesFor(templates: readonly PromptTemplate[], kind: TemplateKind, projectId: string | null): PromptTemplate[] {
  return templates.filter((t) => t.kind === kind && (t.projectId === null || t.projectId === projectId)).sort(byName);
}

export function byName(a: PromptTemplate, b: PromptTemplate): number {
  return a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.createdAt - b.createdAt;
}
