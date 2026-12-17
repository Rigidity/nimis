import { Children, createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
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
      first, provider: "codex", model: "test-model", effort: "high", draft: "Initial", preset: "coding" },
    name: "Edited", draft: "Updated", busy: false, save: () => { throw new Error("Unexpected save"); },
    cancel: () => {}, setDraft: () => {}, setName: () => {},
  })));
  for (const text of ["ordinary assistant", "/new/folder", "home-id", "primary-id", "Edited", "Updated",
    first ? "first assistant" : "default assistant stays", "test-model", "high effort", "Plan (read-only + network",
    "registered project code", "eligible messages and replies", "linked MCP accounts on request", "Separate browser profile", "Provider tools", "Local memory saving is on by default", "Automatic recall from connected accounts stays off", "paired devices",
    "Blank", "Coding", "Restore proposal", "Cancel proposal", "Approve and create"]) expect(html).toContain(text);
});

it("makes preset replacement reversible and submits only the edited name and instructions on approval", () => {
  const preview = { action: "create", name: "Suggested", home: "home-id", primaryId: "primary-id", folder: "/new",
    first: true, provider: "claude", model: "test", effort: "high", draft: "Original", preset: "blank" } as const;
  const save = vi.fn();
  const cancel = vi.fn();
  let name: string = preview.name;
  let draft: string = preview.draft;
  function click(label: string) {
    const controls = new Map<string, () => void>();
    function visit(node: ReactNode) {
      Children.forEach(node, child => {
        if (!isValidElement<{ children: ReactNode; onClick?: () => void }>(child)) return;
        if (child.props.onClick) controls.set(Children.toArray(child.props.children).join(""), child.props.onClick);
        visit(child.props.children);
      });
    }
    visit(CreationEditor({ preview, name, draft, save, cancel, busy: false,
      setDraft: value => { draft = value; }, setName: value => { name = value; } }));
    controls.get(label)!();
  }
  click("Coding");
  expect(draft).toContain("Coordinate");
  click("Blank");
  expect(draft).toBe("");
  click("Restore proposal (blank)");
  expect(draft).toBe(preview.draft);
  click("Cancel proposal");
  expect(cancel).toHaveBeenCalledOnce();
  expect(save).not.toHaveBeenCalled();
  draft = "User instructions";
  name = " User name ";
  click("Approve and create");
  expect(save).toHaveBeenCalledExactlyOnceWith("User instructions", "User name");
});
