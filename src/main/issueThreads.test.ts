import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { type IssueFilter, issuePrompt } from "@shared/issues";
import { GitHubUnavailable } from "./github";
import { makeProject, waitFor } from "../test/helpers";
import { createHandlers } from "./api";

const open: IssueFilter = { state: "open", mine: false, text: "" };

async function fixture(repo?: string) {
  const t = await makeProject({ backend: { sweepIntervalMs: 0, snoozeTimer: false, scheduleTimer: false } });
  const remote = (name: string) => execFileSync("git", ["-C", t.project.path, "remote", "add", "origin", `https://github.com/${name}.git`]);
  if (repo) remote(repo);
  const api = createHandlers(t.backend, {} as Parameters<typeof createHandlers>[1]);
  return { ...t, api, remote };
}

it("lists a project's issues and starts a thread linked to one only when it's sent", async () => {
  const t = await fixture("octo/demo");
  t.github.put("octo/demo", { kind: "github-issue", number: 7, title: "Fix the importer", state: "open", body: "See https://elsewhere.atlassian.net/browse/AB-1 and https://github.com/octo/demo/pull/9" });
  const page = await t.api.projectIssues(t.project.id, open);
  expect(page).toMatchObject({ repo: "octo/demo", issues: [{ ref: "octo/demo#7" }] });
  const issue = await t.backend.projectIssue(t.project.id, 7);
  expect(t.backend.listThreads()).toEqual([]);
  expect(t.runnersCreated()).toBe(0);

  const prompt = issuePrompt(issue);
  const thread = await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", links: [{ target: issue.ref, role: "implementing" }], fromUser: true });
  await waitFor(() => t.statusOf(thread.id) === "idle", "the turn to end");
  // Only the issue itself: what its text links to says nothing about this thread, or the user's Jira site.
  expect(t.thread(thread.id)?.links).toEqual([expect.objectContaining({ kind: "github-issue", ref: "octo/demo#7", role: "implementing", source: "user", url: "https://github.com/octo/demo/issues/7" })]);
  expect(t.backend.getSettings().jiraSite).toBe("");
  expect(t.backend.getEvents(thread.id).find(e => e.event.kind === "user")?.event).toMatchObject({ text: prompt.trim(), fromUser: true });
});

it("explains a project without a GitHub repository, and finds one added since", async () => {
  const t = await fixture();
  await expect(t.backend.projectIssues(t.project.id, open)).rejects.toThrow("no GitHub repository");
  t.remote("octo/later");
  expect(await t.backend.projectIssues(t.project.id, open)).toMatchObject({ repo: "octo/later", issues: [] });
  await expect(t.backend.projectIssues("nope", open)).rejects.toThrow("Choose a registered project.");
});

it("passes on turned-off issues and what's wrong with gh", async () => {
  const t = await fixture("octo/demo");
  t.github.issuesOff.add("octo/demo");
  expect(await t.backend.projectIssues(t.project.id, open)).toMatchObject({ enabled: false });
  t.github.failWith = new GitHubUnavailable("gh isn't logged in (run `gh auth login`), so Nimis can't check the state of linked issues and PRs.");
  await expect(t.backend.projectIssues(t.project.id, open, { refresh: true })).rejects.toThrow("gh isn't logged in.");
});
