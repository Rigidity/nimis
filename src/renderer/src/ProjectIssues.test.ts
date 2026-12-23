import { expect, it } from "vitest";
import type { Project, Thread, ThreadLink } from "@shared/types";
import { newThreadDraftKey } from "./drafts";
import { issueThreads } from "./ProjectIssues";
import { hasTasks, taskSource } from "./ProjectTasks";

const thread = (id: string, ref: string, over: Partial<Thread> = {}, kind: ThreadLink["kind"] = "github-issue") =>
  ({ id, assistant: false, settledAt: null, links: [{ kind, ref }], ...over }) as Thread;

it("finds an issue's threads, whichever name the repository had, with settled ones last", () => {
  const threads = [
    thread("settled", "octo/demo#7", { settledAt: 1 }), thread("open", "Octo/Demo#7"), thread("renamed", "octo/old#7"),
    thread("other issue", "octo/demo#70"), thread("other repository", "octo/site#7"), thread("pull request", "octo/demo#7", {}, "github-pr"),
    thread("assistant", "octo/demo#7", { assistant: true }),
  ];
  expect(issueThreads(threads, { ref: "octo/demo#7", number: 7 }, "octo/old").map(t => t.id)).toEqual(["open", "renamed", "settled"]);
  expect(issueThreads(threads, { ref: "octo/demo#8", number: 8 }, null)).toEqual([]);
});

it("offers the sources a project has, and Beads first where there's a choice", () => {
  const project = (githubRepo: string | null, beads: Project["beads"]) => ({ githubRepo, beads }) as Project;
  expect([project(null, "off"), project("octo/demo", undefined), project(null, "read"), project("octo/demo", "write")].map(p => [hasTasks(p), taskSource(p), taskSource(p, "github")]))
    .toEqual([[false, "beads", "beads"], [true, "github", "github"], [true, "beads", "beads"], [true, "beads", "github"]]);
  expect(taskSource(project("octo/demo", "off"), "beads")).toBe("github");
});

it("keeps a draft for each issue apart from the project's", () => {
  expect(new Set([newThreadDraftKey("p"), newThreadDraftKey("p", "octo/demo#7"), newThreadDraftKey("p", "octo/demo#70")]).size).toBe(3);
});
