// Snippets, which Nimis no longer has: the user gets them back from the notice (see RemovedNotice).
import type { Snippet } from "@shared/removed";
import { drafts, templateDraftKey } from "./drafts";

const KEY = templateDraftKey("snippet");

/** One that was being written on this device and never created. */
export function unsavedSnippet(): Snippet | undefined {
  try {
    const { name, text } = JSON.parse(drafts.get(KEY)).fields;
    if (typeof text !== "string" || !text.trim()) return;
    return { name: typeof name === "string" && name.trim() ? `${name.trim()} (not saved yet)` : "Not saved yet", project: null, text };
  } catch {
    return;
  }
}

/** Unless it has changed since it was shown. */
export function forgetUnsavedSnippet(shown: Snippet): void {
  if (JSON.stringify(unsavedSnippet()) === JSON.stringify(shown)) drafts.save(KEY, { text: "" });
}

/** All of them as one Markdown document, each as it was written. */
export const snippetsFile = (snippets: Snippet[]) =>
  "# Nimis snippets\n\n" + snippets.map(({ name, project, text }) => `## ${name}${project ? ` (${project})` : ""}\n\n${text}\n`).join("\n");
