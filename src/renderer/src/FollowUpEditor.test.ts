import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Dialog } from "@/components/ui/dialog";
import type { FollowUpPreview } from "@shared/assistantPreferences";
import { FollowUpEditor } from "./FollowUpEditor";

const preview: FollowUpPreview = {
  action: "followUp", home: "exact-home", primaryId: "primary-id", name: "Research",
  project: "Sample", path: "/fixture/repo", setup: true, browser: "alternate", timeZone: "Local zone",
  input: {
    name: "Morning", projectId: "repo-id", threadId: null, prompt: "Report <open> items",
    when: { kind: "cron", cron: "@daily" }, workspace: "local", model: "gpt-test", effort: "high", permissionMode: "auto",
    route: { assistantId: "exact-home", primaryId: "primary-id", provider: "codex", delivery: "assistant", targetMode: null, condition: "ready" },
  },
};

function markup(p: FollowUpPreview) {
  return renderToStaticMarkup(createElement(Dialog, {}, createElement(FollowUpEditor, {
    preview: p, busy: false, save: () => { throw new Error("Unexpected save"); }, cancel: () => {},
  })));
}

it("reviews recipient, scope, timing and unattended activity before creating a schedule", () => {
  const html = markup(preview);
  for (const text of ["Research", "exact-home", "primary-id", "repo-id", "/fixture/repo", "gpt-test", "workspace writes",
    "alternate", "Report &lt;open&gt; items", "assistant conversation", "unattended", "every recurrence", "Local zone", "Next check",
    "linked accounts", "Cancel proposal", "Create recurring follow-up", "@daily"]) expect(html).toContain(text);
  const { input } = preview;
  const idle = markup({ ...preview, watched: { title: "Destination", provider: "claude", model: "test", permissionMode: "plan", effort: "low" },
    input: { ...input, threadId: "watched-id", when: { kind: "idle" },
      route: { ...input.route, targetMode: "plan", delivery: "thread", condition: "attention" } } });
  for (const text of ["Destination", "watched-id", "need attention", "Send to the watched thread", "send once"]) expect(idle).toContain(text);
  const worker = markup({ ...preview, role: { id: "role-id", name: "Reviewer", text: "Check <changes>", updatedAt: 1 },
    input: { ...input, workspace: "worktree", when: { kind: "once", at: Date.now() + 3600000 },
      route: { ...input.route, delivery: "worker", roleId: "role-id" } } });
  for (const text of ["Reviewer", "role-id", "Check &lt;changes&gt;", "latest role instructions", "setup script", "New worktree",
    "Once", "Create follow-up"]) expect(worker).toContain(text);
  expect(worker).not.toContain("Create recurring follow-up");
});
