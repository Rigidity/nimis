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

it("shortens only longer unchanged parts, to the lines next to a change", () => {
  const diff = (unchanged: string) => renderToStaticMarkup(createElement(AssistantSettingsDiff, { short: true, before: `a\n${unchanged}b\n`, after: `A\n${unchanged}B\n` }));
  expect(diff("same\n")).toMatch(/<span[^>]*>  same<\/span>/);
  expect(diff("1\n2\n3\n")).toMatch(/<span[^>]*>  1\n  2\n  3<\/span>/);
  expect(diff("1\n2\n3\n4\n")).toMatch(/<span[^>]*>  1\n  …\n  4<\/span>/);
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
  for (const text of ["Create an assistant", "/new/folder", "home-id", "primary-id", "Edited", "Updated",
    first ? "first assistant" : "default assistant stays", "test-model", "high effort", "Plan. Read-only sandbox with network access",
    "registered project code", "eligible messages and replies in other threads, including other assistants", "Those on this computer can also read its conversation", "linked MCP accounts on request", "Separate browser profile", "Provider tools", "Local memory saving is on by default", "Automatic recall from connected accounts stays off", "paired devices",
    "Blank", "Coding", "Restore proposal", "Cancel proposal", "Approve and create"]) expect(html).toContain(text);
});

function clickControl(editor: ReactNode, label: string) {
  const controls = new Map<string, () => void>();
  function visit(node: ReactNode) {
    Children.forEach(node, child => {
      if (!isValidElement<{ children: ReactNode; onClick?: () => void }>(child)) return;
      if (child.props.onClick) controls.set(Children.toArray(child.props.children).join(""), child.props.onClick);
      visit(child.props.children);
    });
  }
  visit(editor);
  controls.get(label)!();
}

it("makes preset replacement reversible and submits only the edited name and instructions on approval", () => {
  const preview = { action: "create", name: "Suggested", home: "home-id", primaryId: "primary-id", folder: "/new",
    first: true, provider: "claude", model: "test", effort: "high", draft: "Original", preset: "blank" } as const;
  const save = vi.fn();
  const cancel = vi.fn();
  let name: string = preview.name;
  let draft: string = preview.draft;
  function click(label: string) {
    clickControl(CreationEditor({ preview, name, draft, save, cancel, busy: false,
      setDraft: value => { draft = value; }, setName: value => { name = value; } }), label);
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

it("distinguishes automatic saving from history, visibility, recall and filesystem access", () => {
  const preview = { action: "automaticSaving", home: "target-home", primaryId: "exact-thread", name: "Work", before: "off", draft: "off" } as const;
  const save = vi.fn();
  const cancel = vi.fn();
  let edited: string = preview.draft;
  const editor = (draft: string) => SettingsEditor({ preview, draft, save, cancel, setDraft: value => { edited = value; }, busy: false });
  for (const value of ["on", "off"]) {
    const html = renderToStaticMarkup(createElement(Dialog, {}, editor(value)));
    for (const text of ["target-home", "exact-thread", "Work", "recall", "filesystem access",
      value === "on" ? "spend usage" : "only on request"]) expect(html).toContain(text);
    if (value === "on") expect(html).toContain("write and commit notes without a separate request");
    else expect(html).toContain("Cancel to keep this setting");
    if (value === "off") expect(html).toMatch(/disabled[^>]*>Disable automatic saving/);
  }
  clickControl(editor("off"), "Cancel proposal");
  expect(cancel).toHaveBeenCalledOnce();
  expect(save).not.toHaveBeenCalled();
  Children.forEach(editor(edited).props.children, child => {
    if (isValidElement<{ label?: string; onChange: (value: string) => void }>(child) && child.props.label === "Automatic memory saving") child.props.onChange("on");
  });
  clickControl(editor(edited), "Enable automatic saving");
  expect(save).toHaveBeenCalledExactlyOnceWith("on");
});

import { ProfileEditor } from "./AssistantSettingsReview";
import type { AssistantProfilePreview } from "@shared/assistantPreferences";

const profilePreview: AssistantProfilePreview = {
  action: "profile", home: "ordinary-home", primaryId: "profile-thread", name: "Research", provider: "claude",
  model: "claude-opus-5-5", effort: "medium", field: "model", draft: "gpt-fixture", permissionMode: "plan",
  options: [{ value: "gpt-fixture", label: "Codex" }], hasSession: true, automaticSaving: true, busy: false,
  activeTurn: false, bypassAsks: "ask",
};

function profileMarkup(edit: Partial<AssistantProfilePreview>, draft = profilePreview.draft) {
  const preview = { ...profilePreview, ...edit };
  return renderToStaticMarkup(createElement(Dialog, {}, createElement(ProfileEditor, {
    preview, draft, busy: false, setDraft: () => {}, cancel: () => {}, save: () => { throw new Error("Unexpected save"); },
  })));
}

it("shows the edited model’s actual provider, session transition, data and cost", () => {
  const html = profileMarkup({});
  for (const text of ["ordinary-home", "profile-thread", "Research", "Claude Code", "Codex", "gpt-fixture",
    "notes", "incur charges", "read-only sandbox", "Approve provider switch", "Cancel proposal", "Schedules tied", "messages queued during the switch", "queued messages may go to the current provider", "automatically resume unfinished work"]) {
    expect(html.toLowerCase()).toContain(text.toLowerCase());
  }
  expect(profileMarkup({ hasSession: false })).not.toContain("automatically resume");
  expect(profileMarkup({ hasSession: false })).toContain("next message starts");
  expect(profileMarkup({ automaticSaving: false })).toContain("without a note update");
  expect(profileMarkup({ busy: true })).toMatch(/disabled[^>]*>Approve provider switch/);
  const sameProvider = profileMarkup({}, "claude-sonnet-5-5");
  expect(sameProvider).not.toContain("Approve provider switch");
  expect(sameProvider).toContain("next turn");
  expect(sameProvider).not.toContain("Schedules tied");
  for (const text of [html, sameProvider, profileMarkup({ field: "effort" }, "high")]) {
    expect(text).toContain("Scheduled worker roles owned by this assistant inherit");
    expect(text).toContain("unattended costs");
    expect(text).toContain("during worker setup can pause the schedule");
  }
});

it("shows provider-specific widening, effective permissions and the active Codex restriction", () => {
  const edit = { field: "permissionMode", bypassAsks: "approve" } as const;
  for (const provider of ["claude", "codex"] as const) {
    expect(profileMarkup({ ...edit, provider, bypassAsks: "reject" }, "bypassPermissions")).toContain("Settings · Reject");
  }
  const html = profileMarkup(edit, "bypassPermissions");
  for (const text of ["Increases permissions", "Approve", "allows deletion of the home folder", "Approve increased permissions", "Linked MCP tools remain available", "including Plan, without a separate Nimis prompt", "Schedules tied"]) {
    expect(html).toContain(text);
  }
  const codex = profileMarkup({ ...edit, provider: "codex", activeTurn: true }, "bypassPermissions");
  expect(codex).toContain("Full system and network access");
  expect(codex).toContain("new sandbox on its next turn");
  expect(codex).toContain("Standard MCP approval rules and delegation limits change when saved");
  for (const text of [codex, profileMarkup({ permissionMode: "auto" }), profileMarkup({ ...edit, provider: "codex" }, "auto")]) {
    expect(text).toContain("skips routine MCP tool prompts");
    expect(text).toContain("Required user decisions still apply");
  }
  expect(html).not.toContain("skips routine MCP tool prompts");
  const active = profileMarkup({ provider: "codex", activeTurn: true, activeSettings: { model: "gpt-running", effort: "high", permissionMode: "bypassPermissions" }, permissionMode: "auto", field: "effort" }, "low");
  expect(active).toContain("Selected ·");
  expect(active).toContain("Running Codex turn · gpt-running · High effort · Bypass");
  expect(active).toContain("existing sandbox permissions stay in effect");
  expect(html).not.toContain("running Codex turn");
  for (const blocked of [codex, profileMarkup({ busy: true })]) {
    expect(blocked).toContain("Cancel this proposal");
    expect(blocked).toContain("from another thread");
  }
  expect(codex).toMatch(/disabled[^>]*>Approve increased permissions/);
  expect(profileMarkup({ field: "name" }, "New name")).toContain("display name changes immediately");
  expect(profileMarkup({ field: "effort" }, "high")).toContain("high effort");
});

it("only submits the locally edited profile value on approval", () => {
  const save = vi.fn();
  const cancel = vi.fn();
  const preview = { ...profilePreview, options: [...profilePreview.options, { value: "claude-sonnet-5-5", label: "Sonnet" }] };
  let draft = preview.draft;
  const render = () => ProfileEditor({ preview, draft, busy: false, save, cancel, setDraft: value => { draft = value; } });
  function select(node: ReactNode) {
    Children.forEach(node, child => {
      if (!isValidElement<{ children: ReactNode; id?: string; onChange: (value: string) => void }>(child)) return;
      if (child.props.id === "profile-value") child.props.onChange(preview.options[1].value);
      else select(child.props.children);
    });
  }
  select(render());
  clickControl(ProfileEditor({ preview, draft: preview.draft, busy: false, save, cancel, setDraft: () => {} }), "Cancel proposal");
  expect(cancel).toHaveBeenCalledOnce();
  expect(save).not.toHaveBeenCalled();
  clickControl(render(), "Approve and save");
  expect(save).toHaveBeenCalledExactlyOnceWith("claude-sonnet-5-5");
});

import { browserProfileOptions } from "@shared/assistantBrowser";

it("discloses browser access and revocation for the edited profile", () => {
  const browser = { field: "browserProfile", browserProfile: "home", options: browserProfileOptions } as const;
  const html = profileMarkup(browser, "alternate");
  for (const text of ["Main profile", "Second profile", "Unsaved work", "saved logins", "signed-in accounts",
    "scheduled work", "next message", "Workers do not inherit", "Approve browser access"]) expect(html).toContain(text);
  expect(html).not.toContain("browser profile stay unchanged");
  const off = profileMarkup(browser, "off");
  for (const selection of [off, html]) {
    expect(selection).toContain("pause when due");
    expect(selection).toContain("development servers");
    expect(selection).toContain("Recreate them");
  }
  expect(off).toContain("Turn off browser");
  expect(off).not.toContain("Approve browser access");
  expect(profileMarkup(browser, "home")).toMatch(/disabled[^>]*>Approve browser access/);
});
