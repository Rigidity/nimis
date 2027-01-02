import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Dialog } from "@/components/ui/dialog";
import type { FollowUpPreview } from "@shared/assistantPreferences";
import { FollowUpEditor, type FollowUpDraft } from "./FollowUpEditor";

const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const preview: FollowUpPreview = {
  action: "followUp", home: "exact-home", primaryId: "primary-id", name: "Research",
  project: "Sample", path: "/fixture/repo", setup: true, bypassAsks: "ask", browser: "alternate", timeZone: localZone,
  input: {
    name: "Morning", projectId: "repo-id", threadId: null, prompt: "Report <open> items",
    when: { kind: "cron", cron: "@daily" }, workspace: "local", model: "gpt-test", effort: "high", permissionMode: "auto",
    route: { assistantId: "exact-home", primaryId: "primary-id", provider: "codex", delivery: "assistant", targetMode: null, condition: "ready" },
  },
};

function markup(p: FollowUpPreview, draft?: FollowUpDraft) {
  return renderToStaticMarkup(createElement(Dialog, {}, createElement(FollowUpEditor, {
    preview: p, draft, setDraft: () => {}, busy: false, save: () => { throw new Error("Unexpected save"); }, cancel: () => {},
  })));
}

it("reviews recipient, scope, timing and unattended activity before creating a schedule", () => {
  const html = markup(preview);
  for (const text of ["Research", "exact-home", "primary-id", "repo-id", "/fixture/repo", "gpt-test", "effort · Auto · Browser",
    "alternate", "Report &lt;open&gt; items", "assistant conversation", "unattended", "every recurrence", localZone, "Next check",
    "Cancel proposal", "Create recurring follow-up", "@daily"]) expect(html).toContain(text);
  const { input } = preview;
  expect(markup({ ...preview, input: { ...input, permissionMode: "auto" } })).toContain("Workspace writes and network access");
  for (const [bypassAsks, label] of [["ask", "Ask"], ["approve", "Approve"], ["reject", "Reject"]] as const) {
    expect(markup({ ...preview, bypassAsks, input: { ...input, permissionMode: "bypassPermissions",
      route: { ...input.route, provider: "claude" } } })).toContain(`Settings · ${label}`);
  }
  const idle = markup({ ...preview, watched: { title: "Destination", workspace: "worktree", cwd: "/fixture/checkout", provider: "claude", model: "test", permissionMode: "plan", effort: "low" },
    input: { ...input, threadId: "watched-id", when: { kind: "idle" },
      route: { ...input.route, targetMode: "plan", delivery: "thread", condition: "attention" } } });
  for (const text of ["Destination", "Claude can explore", "watched-id", "Worktree", "/fixture/checkout", "shared project", "need attention", "Send to the watched thread", "send once"]) expect(idle).toContain(text);
  expect(idle).toContain("First check one minute after creation");
  expect(idle).toContain("resume the follow-up in Schedules");
  expect(idle).not.toContain("Next check");
  const worker = markup({ ...preview, worktreeRoot: "/fixture/worktrees", role: { id: "role-id", name: "Reviewer", text: "Check <changes>", updatedAt: 1 },
    input: { ...input, workspace: "worktree", when: { kind: "once", at: Date.now() + 3600000 },
      route: { ...input.route, delivery: "worker", roleId: "role-id" } } });
  for (const text of ["Reviewer", "role-id", "Check &lt;changes&gt;", "latest role instructions", "setup script", "New worktree under /fixture/worktrees",
    "Once", "Create follow-up"]) expect(worker).toContain(text);
  expect(worker).not.toContain("Create recurring follow-up");
});

it("shows the retained local edit on reopening a follow-up", () => {
  const html = markup(preview, { name: "Evening", prompt: "Edited", when: { kind: "cron", cron: "@hourly" } });
  for (const text of ["Edited", "Evening", "@hourly"]) expect(html).toContain(text);
  for (const text of ["Report", "Morning", "@daily"]) expect(html).not.toContain(text);
});

it("labels local one-time edits and avoids predicting owner cron times in another zone", () => {
  const timeZone = localZone === "UTC" ? "America/Los_Angeles" : "UTC";
  const remote = { ...preview, timeZone };
  const cron = markup(remote);
  expect(cron).toContain("five-field cron or macro · " + timeZone);
  expect(cron).not.toContain("Next check");
  const once = markup(remote, { name: "Check", prompt: "Report", when: { kind: "once", at: Date.now() + 3600000 } });
  expect(once).toContain("Once · date and time · " + localZone);
  expect(once).toContain("Next check");
  expect(once).not.toContain(" · " + timeZone);
});
