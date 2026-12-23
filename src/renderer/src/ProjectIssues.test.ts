import { expect, it } from "vitest";
import type { Thread, ThreadLink } from "@shared/types";
import { newThreadDraftKey } from "./drafts";
import { issueThreads } from "./ProjectIssues";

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

it("keeps a draft for each issue apart from the project's", () => {
  expect(new Set([newThreadDraftKey("p"), newThreadDraftKey("p", "octo/demo#7"), newThreadDraftKey("p", "octo/demo#70")]).size).toBe(3);
});
