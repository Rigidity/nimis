import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { AssistantSettingsDiff } from "./AssistantSettingsDiff";

it("shows removed and edited text literally, including large replacements", () => {
  for (const size of [1, 400]) {
    const before = "<old>\n".repeat(size);
    const after = "<new>\n".repeat(size);
    const html = renderToStaticMarkup(createElement(AssistantSettingsDiff, { before, after }));
    expect(html).toContain("− " + "&lt;old&gt;\n".repeat(size) + "</del>");
    expect(html).toContain("+ " + "&lt;new&gt;\n".repeat(size) + "</ins>");
  }
});

import { Dialog } from "@/components/ui/dialog";
import { SettingsEditor } from "./AssistantSettingsReview";

it("identifies the exact target and effect, with explicit approval and cancellation", () => {
  for (const action of ["instructions", "edit", "delete"] as const) {
    const draft = action === "delete" ? "" : "Edited";
    const html = renderToStaticMarkup(createElement(Dialog, {}, createElement(SettingsEditor, {
      preview: { action, name: "Renamed", home: "home-id", primaryId: "thread-id", before: "Old", draft: "Proposed" },
      draft, busy: false, save: () => { throw new Error("Unexpected save"); }, cancel: () => {}, setDraft: () => {},
    })));
    for (const text of ["Renamed", "home-id", "thread-id", "Cancel proposal", "− Old"]) expect(html).toContain(text);
    expect(html).toContain(action === "instructions" ? "The running session keeps its instructions. Changes apply when Nimis starts a new session or reloads the existing one." : "next message");
    expect(html).toContain(action === "delete" ? "Approve deletion" : "Approve and save");
    if (draft) expect(html).toContain("+ Edited");
  }
});

import { CreationEditor } from "./AssistantSettingsReview";

it.each([true, false])("explains the reviewed new home and access (first %s)", first => {
  const html = renderToStaticMarkup(createElement(Dialog, {}, createElement(CreationEditor, {
    preview: { action: "create", name: "Suggested", home: "home-id", primaryId: "primary-id", folder: "/new/folder",
      first, provider: "codex", model: "test-model", effort: "high", draft: "Initial", before: "", preset: "coding" },
    name: "Edited", draft: "Updated", busy: false, save: () => { throw new Error("Unexpected save"); },
    cancel: () => {}, setDraft: () => {}, setName: () => {},
  })));
  for (const text of ["ordinary assistant", "/new/folder", "home-id", "primary-id", "Edited", "Updated",
    first ? "first assistant" : "default assistant stays", "test-model", "high effort", "Plan (read-only + network",
    "No managed account grants", "Separate browser profile", "Provider tools", "Automatic memory", "paired devices",
    "Blank", "Coding", "Restore proposal", "Cancel proposal", "Approve and create"]) expect(html).toContain(text);
});
